// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — worker-lifecycle domain
 *
 * INV-WORKER-PROGRESS-WATCHDOG-001: a page.analyze job that makes no progress for
 * `PROGRESS_WATCHDOG_MS` (= MAX_EXTENDED_TIMEOUT + DEFAULT_LOCK_EXTEND_INTERVAL, 30 min) fails with
 * `JobFailureError({ code: "JOB_STALLED" })` instead of staying active forever (TPA decision
 * 01a20dfd option A). Before this, `createLockExtender` extended the lock every 5 min regardless of
 * progress and BullMQ renewed it too, so a hung job never reached stall recovery.
 *
 *   (a) no progress for 30 min → the processor rejects with JOB_STALLED, the lock is no longer
 *       extended, the page is marked failed by the existing failure path, exactly one planned
 *       restart is requested and the worker is never paused (INV-NEXT-JOB-RACE-001).
 *   (b) every progress source resets the timer: status changes (`statusTracker.onStatusChange`),
 *       phase-boundary `extendJobLock`, the Phase 5 child heartbeats relayed through
 *       `extendJobLock`, the phase progress interpolator (`onProgress`, e.g. Phase 2.5 per
 *       capture) and each Ollama attempt of a Phase 2.5 capture (`onAttempt`, retries included;
 *       driven through `processMotionPhase`), and the Phase 1 marks right before the page Vision call
 *       and right before section-boundary detection (`defaultAnalyzeLayout`'s `onProgressMark`,
 *       wired by `processLayoutPhase`). 30+ min with progress does not fire, even when one capture's
 *       retry chain exceeds 30 min; the streamed body read of a boundary attempt is cut at its
 *       request timeout.
 *   (c) the threshold is derived from the SSOT constants and ordered:
 *       every phase cap < PROGRESS_WATCHDOG_MS < DEFAULT_LOCK_DURATION (code constants). A cap is
 *       the longest stretch between two progress marks (per call or attempt, not a phase total).
 *   (d) env lock settings never stop module load: importing types.ts with
 *       BULLMQ_LOCK_DURATION=1200000 does not throw; the runtime check only warns.
 *   (e) no new job is fetched after a fire: the worker starts `close()` before the processor
 *       throws (BullMQ then calls `moveToFailed` with `fetchNext=false`); without an IPC channel
 *       (no restart) it keeps fetching. If the supervisor drops the restart request (no `shutdown`
 *       arrives), the closed worker exits with code 1 after the shutdown timeout + restart delay so
 *       the supervisor restarts it.
 *
 * INV-WORKER-PROGRESS-WATCHDOG-001: 進捗の無いまま `PROGRESS_WATCHDOG_MS`（30 分）を過ぎた page.analyze
 * job は active のまま残らず `JOB_STALLED` で失敗する。従来は lock extender が進捗と無関係に 5 分ごとに
 * lock を延ばし、BullMQ も更新していたため、止まった job は stall recovery に届かなかった。
 *
 * Mocks are file-level (`vi.mock` + `vi.hoisted`); each test drives one mock cycle with fake
 * timers (testing-requirements.md Test Isolation §1-§3) and removes the IPC / signal listeners it
 * added.
 *
 * @see apps/mcp-server/src/workers/phases/types.ts (createLockExtender / PROGRESS_WATCHDOG_MS)
 * @see apps/mcp-server/src/workers/page-analyze-worker.ts (processPageAnalyzeJob race)
 * @see
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { assertInvName } from "../_setup/inv-assert";

const INV = "INV-WORKER-PROGRESS-WATCHDOG-001";

type IngestDriver = (ctx: {
  job: unknown;
  effectiveToken: string;
  effectiveLockDuration: number;
  statusTracker: { updatePhaseProgress: (phase: "layout", progress: number) => void };
}) => Promise<unknown>;

const h = vi.hoisted(() => {
  const holder: {
    processor: ((job: unknown, token?: string) => Promise<unknown>) | null;
    driver: ((ctx: unknown) => Promise<unknown>) | null;
    pause: Mock<(...args: unknown[]) => void>;
    events: string[];
  } = {
    processor: null,
    driver: null,
    pause: vi.fn<(...args: unknown[]) => void>(),
    events: [],
  };
  return {
    holder,
    markFailedAndAuditAtomic: vi.fn(),
    requestPlannedRestart: vi.fn(),
  };
});

// Phase 2.5 runs on CPU (the dynamic timeout is then CPU_LARGE for a full-page image) and never
// re-encodes the capture. Phase 2.5 は CPU で動き（フルページ画像の動的タイムアウトは CPU_LARGE）、
// キャプチャを再圧縮しない。
vi.mock("../../../../src/services/vision/hardware-detector", async (orig) => {
  const actual = await orig<{ HardwareType: { CPU: string } } & Record<string, unknown>>();
  class CpuOnlyDetector {
    detect(): Promise<unknown> {
      return Promise.resolve({
        type: actual.HardwareType.CPU,
        vramBytes: 0,
        isGpuAvailable: false,
      });
    }
    clearCache(): void {}
  }
  return { ...actual, HardwareDetector: CpuOnlyDetector };
});

// Phase 2.5 finds Ollama ready without probing the GPU (no nvidia-smi, no network).
// Phase 2.5 は GPU を調べずに Ollama を ready とみなす（nvidia-smi もネットワークも使わない）。
vi.mock("../../../../src/services/vision/ollama-readiness-probe", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  class ReadyProbe {
    check(): Promise<unknown> {
      return Promise.resolve({ ready: true });
    }
  }
  return { ...actual, OllamaReadinessProbe: ReadyProbe };
});

vi.mock("../../../../src/services/vision/image-optimizer", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  class NoopOptimizer {
    optimizeForCPU(): Promise<unknown> {
      return Promise.resolve({ skipped: true, reason: "test" });
    }
  }
  return { ...actual, ImageOptimizer: NoopOptimizer };
});

// Phase 0 is the hang point: the test decides what the body does while it runs.
// Phase 0 を止まる場所にする。本体が走る間に何をするかは test が決める。
vi.mock("../../../../src/workers/phases/phase-0-ingest", () => ({
  processIngestPhase: (_state: unknown, ctx: unknown): Promise<unknown> => {
    if (!h.holder.driver) throw new Error("driver not set");
    return h.holder.driver(ctx);
  },
}));

vi.mock("../../../../src/services/worker-supervisor-failure-path.service", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  markFailedAndAuditAtomic: h.markFailedAndAuditAtomic,
}));

vi.mock("../../../../src/workers/shared/planned-restart-request", () => ({
  requestPlannedRestart: h.requestPlannedRestart,
}));

vi.mock("../../../../src/services/worker-stall-recovery.service", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  recoverOrphanedJobs: vi.fn().mockResolvedValue({ recoveredCount: 0, failedCount: 0 }),
  createPeriodicStallCheck: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
}));

vi.mock("../../../../src/queues/page-analyze-queue", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createPageAnalyzeQueue: vi.fn(() => ({
    getJobs: vi.fn().mockResolvedValue([]),
    getJob: vi.fn().mockResolvedValue(null),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}));

// The BullMQ Worker is replaced so the real processor and the worker's pause are observable.
// processor と worker の pause を観測するため BullMQ の Worker を差し替える。
vi.mock("bullmq", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  class FakeWorker {
    constructor(_name: string, processor: (job: unknown, token?: string) => Promise<unknown>) {
      h.holder.processor = processor;
    }
    on(): this {
      return this;
    }
    once(): this {
      return this;
    }
    pause(...args: unknown[]): Promise<void> {
      h.holder.pause(...args);
      return Promise.resolve();
    }
    close(): Promise<void> {
      h.holder.events.push("close");
      return Promise.resolve();
    }
  }
  return { ...actual, Worker: FakeWorker };
});

import { createPageAnalyzeWorker } from "../../../../src/workers/page-analyze-worker";
import {
  DEFAULT_LOCK_DURATION,
  DEFAULT_LOCK_EXTEND_INTERVAL,
  PROGRESS_WATCHDOG_MS,
  PROGRESS_WATCHDOG_PHASE_CAPS_MS,
  assertProgressWatchdogOrdering,
  createPhaseProgressInterpolator,
  extendJobLock,
  warnIfLockNotLongerThanWatchdog,
} from "../../../../src/workers/phases/types";
import {
  MOTION_DETECTION_TIMEOUT_CAP_MS,
  PHASE1_BOUNDARY_DETECTION_MAX_MS,
  PHASE1_PAGE_VISION_CAP_MS,
  PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS,
  PHASE5_VISUAL_CHILD_TIMEOUT_DEFAULT_MS,
} from "../../../../src/workers/phases/phase-time-caps";
import { processLayoutPhase } from "../../../../src/workers/phases/phase-1-layout";
import { processMotionPhase } from "../../../../src/workers/phases/phase-2-motion";
import { defaultAnalyzeLayout } from "../../../../src/tools/page/handlers/layout-handler";
import { SECTION_BOUNDARY_DETECTION_PROMPT } from "../../../../src/services/vision-adapter/llama-vision.prompts";
import {
  HardwareType,
  TimeoutCalculator,
  VisionTimeouts,
} from "../../../../src/services/vision/timeout-calculator";
import { OllamaVisionClient } from "../../../../src/services/vision/ollama-vision-client";
import { analyzeScrollCaptures } from "../../../../src/services/vision/scroll-vision.analyzer";
import { DEFAULT_CONFIG as VISION_ADAPTER_DEFAULTS } from "../../../../src/services/vision-adapter/llama-vision.types";
import { MAX_EXTENDED_TIMEOUT } from "../../../../src/tools/page/handlers/timeout-utils";
import {
  JOB_FAILURE_CODES,
  JobFailureError,
  toJobFailureError,
} from "../../../../src/utils/job-failure";

const MINUTE = 60_000;

/** setTimeout before the fake timers replace it / fake timer に置き換わる前の setTimeout */
const realSetTimeout = globalThis.setTimeout;

/**
 * Advance the fake clock in 1 s steps until `done()` (at most `maxMs`), letting real I/O (dynamic
 * imports) run between steps. 1 秒ずつ fake の時計を進め、`done()` で止まる（最大 `maxMs`）。間に実際の
 * I/O（dynamic import など）を走らせる。
 */
async function advanceUntil(done: () => boolean, maxMs: number): Promise<void> {
  for (let elapsed = 0; elapsed < maxMs && !done(); elapsed += 1_000) {
    await vi.advanceTimersByTimeAsync(1_000);
    await new Promise<void>((resolveStep) => realSetTimeout(resolveStep, 1));
  }
}
const WEB_PAGE_ID = "0193a7c0-0000-7000-8000-000000000001";

interface FakeJob {
  id: string;
  token: string;
  data: { webPageId: string; url: string; options: Record<string, unknown> };
  extendLock: ReturnType<typeof vi.fn>;
  updateProgress: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
}

function createFakeJob(): FakeJob {
  return {
    id: "0193a7c0-0000-7000-8000-0000000000aa",
    token: "lock-token",
    data: { webPageId: WEB_PAGE_ID, url: "https://example.com/", options: {} },
    extendLock: vi.fn().mockResolvedValue(1),
    updateProgress: vi.fn().mockResolvedValue(undefined),
    log: vi.fn().mockResolvedValue(1),
  };
}

/** Run the real processor; the outcome is captured so a rejection is never unhandled. */
function runProcessor(job: FakeJob): { outcome: () => unknown; settled: Promise<void> } {
  createPageAnalyzeWorker({ verbose: false });
  const processor = h.holder.processor;
  if (!processor) throw new Error("processor not captured");
  let result: unknown = "pending";
  const settled = processor(job, job.token).then(
    (value) => {
      result = { resolved: value };
    },
    (error: unknown) => {
      h.holder.events.push("rejected");
      result = { rejected: error };
    }
  );
  return { outcome: () => result, settled };
}

/**
 * Wait (bounded) for the processor to settle, so code without the watchdog fails fast instead of
 * hanging until the test timeout. 処理の決着を上限付きで待つ（watchdog の無い code はすぐ失敗する）。
 */
async function waitForSettled(run: { outcome: () => unknown }): Promise<void> {
  await vi.waitFor(
    () => {
      expect(run.outcome()).not.toBe("pending");
    },
    { timeout: 2_000, interval: 10 }
  );
}

/**
 * Expected threshold, computed from the SSOT inputs (not from `PROGRESS_WATCHDOG_MS`), so the
 * behavioural tests fail on code without the watchdog instead of on a missing export.
 * 期待する閾値。SSOT の入力から計算する（`PROGRESS_WATCHDOG_MS` は使わない）ので、watchdog の無い
 * code では export の欠落ではなく振る舞いで失敗する。
 */
const THRESHOLD_MS = MAX_EXTENDED_TIMEOUT + DEFAULT_LOCK_EXTEND_INTERVAL;
const TICK_MS = DEFAULT_LOCK_EXTEND_INTERVAL;
const BEAT_MS = 10 * MINUTE;
const BEATING_MS = 60 * MINUTE;

/**
 * A body that stays in Phase 0 and calls `beat` every 10 min until `quiet()`; it never settles.
 * Phase 0 に留まり `quiet()` まで 10 分ごとに `beat` を呼ぶ本体（決着しない）。
 */
function beatingDriver(beat: IngestDriver): { quiet: () => void } {
  let quiet: () => void = () => undefined;
  h.holder.driver = (ctx) =>
    new Promise(() => {
      const id = setInterval(() => {
        void beat(ctx as Parameters<IngestDriver>[0]);
      }, BEAT_MS);
      quiet = (): void => clearInterval(id);
    });
  return { quiet: () => quiet() };
}

/**
 * The source keeps the job alive for 60 min (without a reset the watchdog would fire at 35 min);
 * after its last beat the watchdog fires one threshold later, not earlier.
 * その源が 60 分 job を生かし（戻さなければ 35 分で発火する）、最後の beat から閾値の後に発火する。
 */
async function expectSourceResetsWatchdog(beat: IngestDriver): Promise<void> {
  await expectBodyResetsWatchdog(() => beatingDriver(beat));
}

/**
 * Same check for a body installed by `install` (it sets `h.holder.driver`, beats every 10 min and
 * stops beating on `quiet()`). `install` が入れた本体（10 分ごとに進捗を記録し `quiet()` で止める）で同じ確認をする。
 */
async function expectBodyResetsWatchdog(install: () => { quiet: () => void }): Promise<void> {
  const body = install();
  const job = createFakeJob();
  const run = runProcessor(job);

  await vi.advanceTimersByTimeAsync(BEATING_MS);
  expect(run.outcome()).toBe("pending");
  // The extender kept extending on every tick (extendJobLock sources add their own extensions).
  // extender は毎周期延長した（extendJobLock の源はそれ自体でも延長する）。
  expect(job.extendLock.mock.calls.length).toBeGreaterThanOrEqual(BEATING_MS / TICK_MS);

  // Progress stops at 60 min; still alive when exactly one threshold has passed.
  // 60 分で進捗が止まる。ちょうど閾値が過ぎた時点ではまだ生きている。
  body.quiet();
  await vi.advanceTimersByTimeAsync(THRESHOLD_MS);
  expect(run.outcome()).toBe("pending");
  expect(h.requestPlannedRestart).not.toHaveBeenCalled();

  // The next tick fires / 次の周期で発火する
  await vi.advanceTimersByTimeAsync(TICK_MS);
  await waitForSettled(run);
  const outcome = run.outcome() as { rejected?: unknown };
  expect(outcome.rejected).toBeInstanceOf(JobFailureError);
  expect((outcome.rejected as JobFailureError).failure).toEqual({ code: "JOB_STALLED" });
  expect(h.requestPlannedRestart).toHaveBeenCalledTimes(1);
  expect(h.holder.pause).not.toHaveBeenCalled();
}

/** Full-page capture (>= 500 KB → CPU_LARGE on CPU) / フルページのキャプチャ（CPU では CPU_LARGE） */
const FULL_PAGE_CAPTURE = {
  scrollY: 0,
  sectionIndex: 0,
  screenshot: Buffer.alloc(600_000, 1),
  viewportHeight: 900,
  timestamp: 0,
};

/**
 * Fake Ollama: `/api/tags` answers at once; the first `timeouts` `/api/generate` attempts hang until
 * the client aborts them (TIMEOUT, retryable), the next one answers after `answerAfterMs`.
 * 偽の Ollama: `/api/tags` はすぐ答え、最初の `timeouts` 回の `/api/generate` は client が abort する
 * まで返らない（TIMEOUT、リトライ対象）。その次は `answerAfterMs` 後に答える。
 */
function stubOllamaFetch(timeouts: number, answerAfterMs: number): { generateCalls: () => number } {
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    (url: unknown, init?: { signal?: AbortSignal; body?: unknown }): Promise<Response> => {
      // `/api/tags` and the keep_alive:"0" unload answer at once / `/api/tags` と unload はすぐ答える
      if (!String(url).endsWith("/api/generate") || isUnloadRequest(init?.body)) {
        return Promise.resolve(new Response("{}", { status: 200 }));
      }
      calls += 1;
      if (calls > timeouts) {
        // One NDJSON line with done:true, as Ollama streams it / Ollama の stream と同じ done:true の 1 行
        const body = `${JSON.stringify({ response: '{"scrollTriggeredElements":[]}', done: true })}\n`;
        return new Promise((resolve) => {
          setTimeout(() => resolve(new Response(body, { status: 200 })), answerAfterMs);
        });
      }
      return untilAborted(init?.signal);
    }
  );
  return { generateCalls: () => calls };
}

function isUnloadRequest(body: unknown): boolean {
  return typeof body === "string" && body.includes('"keep_alive":"0"');
}

/** A promise that is rejected when `signal` aborts / `signal` の abort で reject される promise */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
  });
}

/** Phase 1 screenshot (>= 500 KB → CPU_LARGE on CPU) / Phase 1 のスクリーンショット（CPU で CPU_LARGE） */
const PHASE1_SCREENSHOT = {
  base64: Buffer.alloc(600_000, 1).toString("base64"),
  mimeType: "image/png",
};

/**
 * Fake Ollama for the Phase 1 Vision step (vision-adapter `LlamaVisionAdapter`): `/api/tags` lists
 * the model, the page analysis answers `pageAnswerAfterMs` after its request, and every
 * section-boundary attempt sends its headers and one partial NDJSON line, then hangs until the
 * client aborts it (so the request timeout must cover the streamed body read).
 * Phase 1 の Vision 用の偽の Ollama: `/api/tags` はモデルを返し、ページの解析は `pageAnswerAfterMs` 後に
 * 答え、セクション境界検出の各試行は header と途中までの NDJSON を 1 行送ってから client の abort まで
 * 止まる（request timeout が stream の本文の読み取りも覆う必要がある）。
 */
function stubPhase1Ollama(pageAnswerAfterMs: number): {
  calls: Array<{ kind: "page" | "boundary"; at: number }>;
} {
  const calls: Array<{ kind: "page" | "boundary"; at: number }> = [];
  vi.stubGlobal(
    "fetch",
    (url: unknown, init?: { signal?: AbortSignal; body?: unknown }): Promise<Response> => {
      if (String(url).endsWith("/api/tags")) {
        const tags = JSON.stringify({ models: [{ name: "llama3.2-vision:latest" }] });
        return Promise.resolve(new Response(tags, { status: 200 }));
      }
      const prompt = (JSON.parse(String(init?.body)) as { prompt?: string }).prompt;
      if (prompt === SECTION_BOUNDARY_DETECTION_PROMPT) {
        calls.push({ kind: "boundary", at: Date.now() });
        const aborted = untilAborted(init?.signal);
        aborted.catch(() => undefined);
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new TextEncoder().encode('{"response":"{","done":false}\n'));
            aborted.catch((error: unknown) => controller.error(error));
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }
      calls.push({ kind: "page", at: Date.now() });
      const line = `${JSON.stringify({ response: '{"layout_structure":{}}', done: true })}\n`;
      return new Promise((resolve) => {
        setTimeout(() => resolve(new Response(line, { status: 200 })), pageAnswerAfterMs);
      });
    }
  );
  return { calls };
}

/** Pipeline state with one deferred Phase 2.5 capture / Phase 2.5 の 1 枚を持つ pipeline の状態 */
function motionPhaseState(): never {
  return {
    actualWebPageId: WEB_PAGE_ID,
    completedPhases: [],
    failedPhases: [],
    results: {},
    layoutResultForNarrative: null,
    scrollVisionCapturesForDeferred: [FULL_PAGE_CAPTURE],
  } as never;
}

/** Phase 2 deps: real analyzeScrollCaptures, everything else inert / 実物の analyzeScrollCaptures、他は無害 */
function motionPhaseDeps(): never {
  return {
    analyzeScrollCaptures,
    captureScrollPositions: vi.fn(),
    defaultDetectMotion: vi.fn(),
    saveMotionPatterns: vi.fn(),
    saveJsAnimationPatterns: vi.fn(),
    saveScrollVisionResults: vi.fn(),
    saveFrameAnalysisToDb: vi.fn(),
    gpuResourceManager: { acquireForVision: vi.fn().mockResolvedValue("acquired") },
    pageIngestAdapter: { close: vi.fn().mockResolvedValue(undefined) },
    prisma: {},
  } as never;
}

/** Pipeline state entering Phase 1 / Phase 1 に入る pipeline の状態 */
function layoutPhaseState(): never {
  return {
    actualWebPageId: WEB_PAGE_ID,
    completedPhases: [],
    failedPhases: [],
    results: {},
    html: "<html><body><main><h1>Title</h1></main></body></html>",
    layoutHtml: null,
    screenshotBase64: PHASE1_SCREENSHOT.base64,
    sectionGeometry: null,
  } as never;
}

/** Phase 1 deps around a given layout analysis / 与えたレイアウト解析を囲む Phase 1 の deps */
function layoutPhaseDeps(analyze: (...args: unknown[]) => Promise<unknown>): never {
  return {
    defaultAnalyzeLayout: analyze,
    saveBackgroundDesigns: vi.fn(),
    saveSectionPatterns: vi.fn(),
    postProcessSections: vi.fn(),
    extractPartsFromSection: vi.fn(),
    saveExtractedParts: vi.fn(),
    prisma: {},
  } as never;
}

/**
 * Process events the worker code subscribes to (IPC, signals). A test leaves none behind: the restart
 * safety exit subscribes to "message" and its timer never fires once fake timers are dropped.
 * worker のコードが購読する process のイベント（IPC とシグナル）。test は 1 つも残さない（再起動の安全策は
 * "message" を購読し、fake timer を外すとその timer は発火しない）。
 */
const WORKER_PROCESS_EVENTS = ["message", "disconnect", "SIGTERM", "SIGINT", "beforeExit"] as const;

type ProcessListener = (...args: unknown[]) => void;

/** `process` seen as a plain emitter (its typed overloads do not take a union of events) */
const processEvents: NodeJS.EventEmitter = process;

function processListeners(): Map<string, ProcessListener[]> {
  return new Map(
    WORKER_PROCESS_EVENTS.map((event) => [
      event,
      processEvents.listeners(event) as ProcessListener[],
    ])
  );
}

/** Remove the listeners added since `before` / `before` の後に足された listener を外す */
function removeListenersAddedSince(before: Map<string, ProcessListener[]>): void {
  for (const event of WORKER_PROCESS_EVENTS) {
    const kept = before.get(event) ?? [];
    for (const listener of processEvents.listeners(event) as ProcessListener[]) {
      if (!kept.includes(listener)) processEvents.removeListener(event, listener);
    }
  }
}

function listenerCounts(): Record<string, number> {
  return Object.fromEntries(WORKER_PROCESS_EVENTS.map((e) => [e, process.listenerCount(e)]));
}

/** Counts after the imports, before any test / import の後、どの test よりも前の数 */
const FILE_LISTENER_COUNTS = listenerCounts();

describe("INV-WORKER-PROGRESS-WATCHDOG-001: a page.analyze job without progress fails instead of staying active", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let listenersBefore: Map<string, ProcessListener[]> = new Map();

  beforeEach(() => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    listenersBefore = processListeners();
    vi.useFakeTimers();
    vi.stubEnv("PHASE0_EARLY_INSERT", "false");
    h.holder.processor = null;
    h.holder.driver = null;
    h.holder.pause.mockReset();
    h.holder.events = [];
    h.markFailedAndAuditAtomic.mockReset().mockResolvedValue({ committed: true });
    h.requestPlannedRestart.mockReset().mockImplementation(() => {
      h.holder.events.push("restart");
      return true;
    });
    // The restart safety exit must never end the test process / 再起動の安全策で test を終わらせない
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      h.holder.events.push("exit");
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    removeListenersAddedSince(listenersBefore);
  });

  afterAll(() => {
    // No IPC or signal listener outlives the file / IPC とシグナルの listener をファイルの後に残さない
    expect(listenerCounts()).toEqual(FILE_LISTENER_COUNTS);
  });

  // --- (a) no progress → JOB_STALLED ---------------------------------------

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (a): 30 min without progress → JOB_STALLED, lock no longer extended, one restart request, no pause", async () => {
    // Phase 0 never settles and reports nothing / Phase 0 が返らず何も報告しない
    h.holder.driver = () => new Promise(() => undefined);
    const job = createFakeJob();
    const run = runProcessor(job);

    // At exactly the threshold the job is still alive (the check is strict).
    // ちょうど閾値ではまだ生きている（判定は「超えたら」）。
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS);
    expect(run.outcome()).toBe("pending");
    const extendsBeforeFire = job.extendLock.mock.calls.length;
    expect(extendsBeforeFire).toBe(THRESHOLD_MS / TICK_MS);

    // The next tick fires the watchdog / 次の周期で watchdog が発火する
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await waitForSettled(run);
    const outcome = run.outcome() as { rejected?: unknown };
    expect(outcome.rejected).toBeInstanceOf(JobFailureError);
    expect((outcome.rejected as JobFailureError).failure).toEqual({ code: "JOB_STALLED" });

    // No further lock extension, even an hour later / 1 時間後も lock は延ばさない
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(job.extendLock.mock.calls.length).toBe(extendsBeforeFire);

    // The existing failure path marked the page failed / 既存の失敗経路でページを失敗にした
    expect(h.markFailedAndAuditAtomic).toHaveBeenCalledTimes(1);
    expect(h.markFailedAndAuditAtomic.mock.calls[0]?.[1]).toMatchObject({ webPageId: WEB_PAGE_ID });

    // Same planned restart as maxJobsBeforeRestart, and never a pause (INV-NEXT-JOB-RACE-001)
    expect(h.requestPlannedRestart).toHaveBeenCalledTimes(1);
    expect(h.requestPlannedRestart).toHaveBeenCalledWith("page", "progress_watchdog");
    expect(h.holder.pause).not.toHaveBeenCalled();
  });

  // --- (b) each progress source resets the timer ---------------------------

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b1): status changes (statusTracker.onStatusChange) reset the watchdog", async () => {
    let progress = 0;
    await expectSourceResetsWatchdog(async (ctx) => {
      progress = Math.min(progress + 1, 99);
      ctx.statusTracker.updatePhaseProgress("layout", progress);
    });
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b2): phase-boundary extendJobLock resets the watchdog", async () => {
    await expectSourceResetsWatchdog(async (ctx) => {
      await extendJobLock(
        ctx.job as never,
        ctx.effectiveToken,
        ctx.effectiveLockDuration,
        "phase-boundary"
      );
    });
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b3): Phase 5 child heartbeats (relayed through extendJobLock) reset the watchdog", async () => {
    // The fork orchestrator relays each child heartbeat as extendJobLock(..., `${label}-heartbeat`).
    // fork orchestrator は子の heartbeat を extendJobLock(..., `${label}-heartbeat`) として中継する。
    const orchestrator = readFileSync(
      resolve(__dirname, "../../../../src/workers/phases/phase-5-fork-orchestrator.ts"),
      "utf-8"
    );
    expect(orchestrator).toMatch(/extendJobLock\([^)]*`\$\{label\}-heartbeat`\)/);

    await expectSourceResetsWatchdog(async (ctx) => {
      await extendJobLock(
        ctx.job as never,
        ctx.effectiveToken,
        ctx.effectiveLockDuration,
        "visual-heartbeat"
      );
    });
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b4): the onProgress interpolator (Phase 2.5 per capture) resets the watchdog", async () => {
    // Phase 2.5 analyses captures serially (up to 20 min each on CPU) and reports each one through
    // createPhaseProgressInterpolator only. Phase 2.5 は 1 枚ずつ解析し、その報告は interpolator だけ。
    let analysed = 0;
    await expectSourceResetsWatchdog(async (ctx) => {
      analysed += 1;
      createPhaseProgressInterpolator(ctx.job as never, 70, 80)(analysed, 20);
    });
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b5): a Phase 2.5 capture (processMotionPhase) whose Ollama retry chain exceeds 30 min (each attempt shorter) does not fire; per-attempt progress", async () => {
    // Two CPU_LARGE timeouts (20 min each) + backoff, then an answer after 1 min: ~41 min for one
    // capture. CPU_LARGE の timeout 2 回（各 20 分）とバックオフの後、1 分で答える: 1 枚で約 41 分。
    // The real processMotionPhase runs Phase 2.5 only (no layout → no Phase 1.5, motion off), so its
    // own wiring of onProgress / onAttempt to the job is what keeps the watchdog quiet.
    // 実物の processMotionPhase で Phase 2.5 だけを走らせる（layout 無しで Phase 1.5 無し、motion 無効）。
    // watchdog を黙らせるのはこの段自身の onProgress / onAttempt の配線になる。
    const ollama = stubOllamaFetch(2, MINUTE);
    let analysedAt: number | null = null;
    h.holder.driver = async (ctx) => {
      await processMotionPhase(
        motionPhaseState(),
        { ...(ctx as object), options: { features: { motion: false } } } as never,
        {} as never,
        motionPhaseDeps()
      );
      analysedAt = Date.now();
      return new Promise(() => undefined); // then hang / その後は止まる
    };
    const startedAt = Date.now();
    const run = runProcessor(createFakeJob());

    await vi.advanceTimersByTimeAsync(2 * VisionTimeouts.CPU_LARGE + 2 * MINUTE);
    expect(ollama.generateCalls()).toBe(3);
    expect(analysedAt).not.toBeNull();
    const chainMs = (analysedAt ?? 0) - startedAt;
    expect(chainMs).toBeGreaterThan(THRESHOLD_MS + TICK_MS); // longer than the watchdog / watchdog より長い
    expect(run.outcome()).toBe("pending"); // no JOB_STALLED during the chain / 連鎖の間は発火しない
    expect(h.requestPlannedRestart).not.toHaveBeenCalled();

    // After the capture the body hangs: the watchdog still fires, a threshold later.
    // 1 枚の後で本体が止まると、閾値の後に watchdog は発火する。
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS + 2 * TICK_MS);
    await waitForSettled(run);
    expect((run.outcome() as { rejected?: JobFailureError }).rejected?.failure).toEqual({
      code: "JOB_STALLED",
    });
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b6): OllamaVisionClient calls onAttempt at the start of every attempt; consecutive attempt starts stay within the Phase 2.5 per-attempt cap", async () => {
    stubOllamaFetch(Number.POSITIVE_INFINITY, 0); // every attempt times out / 全試行が timeout
    const client = new OllamaVisionClient({
      hardwareDetector: {
        detect: () =>
          Promise.resolve({ type: "CPU", vramBytes: 0, isGpuAvailable: false } as never),
        clearCache: () => undefined,
      },
    });
    const attemptStarts: number[] = [];
    const call = client
      .generateWithImageSize("aW1hZ2U=", "prompt", FULL_PAGE_CAPTURE.screenshot.length, {
        onAttempt: () => attemptStarts.push(Date.now()),
      })
      .then(
        () => "resolved",
        (error: unknown) => error
      );
    await vi.advanceTimersByTimeAsync(5 * VisionTimeouts.CPU_LARGE);
    const settled = await call;
    expect((settled as { code?: string }).code).toBe("TIMEOUT");

    // One call per attempt; the whole chain is longer than the watchdog, each gap is within the cap.
    // 試行ごとに 1 回。連鎖全体は watchdog より長く、各間隔は上限以内。
    expect(attemptStarts.length).toBeGreaterThan(1);
    const chainMs = Date.now() - (attemptStarts[0] ?? Date.now());
    expect(chainMs).toBeGreaterThan(THRESHOLD_MS);
    for (let i = 1; i < attemptStarts.length; i += 1) {
      const gap = (attemptStarts[i] ?? 0) - (attemptStarts[i - 1] ?? 0);
      expect(gap).toBeLessThanOrEqual(PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS);
    }
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b7): Phase 1 marks progress right before the page Vision call and right before section-boundary detection; each stretch is within its cap (the request timeout covers the streamed body read)", async () => {
    const PAGE_ANSWER_MS = 30_000;
    const ollama = stubPhase1Ollama(PAGE_ANSWER_MS);
    const marks: number[] = [];
    const startedAt = Date.now();
    let doneAt: number | null = null;
    void defaultAnalyzeLayout(
      "<html><body><main><h1>Title</h1></main></body></html>",
      { useVision: true } as never,
      PHASE1_SCREENSHOT,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => marks.push(Date.now())
    ).finally(() => {
      doneAt = Date.now();
    });
    await advanceUntil(() => doneAt !== null, 10 * MINUTE);
    expect(doneAt).not.toBeNull();

    const page = ollama.calls.filter((c) => c.kind === "page");
    const boundary = ollama.calls.filter((c) => c.kind === "boundary");
    const { requestTimeout, retryDelay, maxRetries } = VISION_ADAPTER_DEFAULTS;
    expect(page).toHaveLength(1);
    expect(boundary).toHaveLength(maxRetries + 1);

    // Two marks: one before the page Vision call, one after it and before boundary detection.
    // 進捗の記録は 2 回: ページの Vision の前と、その後で境界検出の前。
    expect(marks).toHaveLength(2);
    const [visionMark = Number.NaN, boundaryMark = Number.NaN] = marks;
    expect(visionMark).toBeGreaterThanOrEqual(startedAt);
    expect(visionMark).toBeLessThanOrEqual(page[0]?.at ?? Number.NaN);
    expect(boundaryMark).toBeGreaterThanOrEqual((page[0]?.at ?? Number.NaN) + PAGE_ANSWER_MS);
    expect(boundaryMark).toBeLessThanOrEqual(boundary[0]?.at ?? Number.NaN);
    expect(boundaryMark - visionMark).toBeLessThanOrEqual(PHASE1_PAGE_VISION_CAP_MS);

    // Each boundary attempt hangs mid-body and is cut at the request timeout (the abort timer
    // covers the streamed body read), so the whole chain stays within its cap.
    // 境界検出の各試行は本文の途中で止まり request timeout で切れる（abort の timer が stream の本文の
    // 読み取りも覆う）ので、連鎖全体が上限以内に収まる。
    for (let i = 1; i < boundary.length; i += 1) {
      const gap = (boundary[i]?.at ?? Number.NaN) - (boundary[i - 1]?.at ?? Number.NaN);
      expect(gap).toBe(requestTimeout + retryDelay);
    }
    const boundaryStretch = (doneAt ?? Number.NaN) - boundaryMark;
    expect(boundaryStretch).toBeGreaterThanOrEqual((maxRetries + 1) * requestTimeout);
    expect(boundaryStretch).toBeLessThanOrEqual(PHASE1_BOUNDARY_DETECTION_MAX_MS);
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (b8): Phase 1 (processLayoutPhase) wires the Vision progress marks to the job's watchdog", async () => {
    await expectBodyResetsWatchdog(() => {
      let quiet: () => void = () => undefined;
      h.holder.driver = (ctx) =>
        processLayoutPhase(
          layoutPhaseState(),
          ctx as never,
          layoutPhaseDeps(
            (...args: unknown[]) =>
              new Promise(() => {
                // The 11th argument of defaultAnalyzeLayout is the progress marker
                // defaultAnalyzeLayout の 11 番目の引数が進捗の記録
                const mark = args[10] as (() => void) | undefined;
                const id = setInterval(() => mark?.(), BEAT_MS);
                quiet = (): void => clearInterval(id);
              })
          )
        );
      return { quiet: () => quiet() };
    });
  });

  // --- (c) threshold derivation and ordering --------------------------------

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (c): threshold is derived from the SSOT constants and every phase cap < threshold < lock duration", async () => {
    expect(PROGRESS_WATCHDOG_MS).toBe(MAX_EXTENDED_TIMEOUT + DEFAULT_LOCK_EXTEND_INTERVAL);
    expect(PROGRESS_WATCHDOG_MS).toBe(30 * MINUTE); // default env / 既定の env

    // Phase 1 page vision and boundary detection, Phase 2 motion, Phase 2.5 per-attempt vision,
    // Phase 5 visual child default
    expect(PROGRESS_WATCHDOG_PHASE_CAPS_MS).toEqual([
      PHASE1_PAGE_VISION_CAP_MS,
      PHASE1_BOUNDARY_DETECTION_MAX_MS,
      MOTION_DETECTION_TIMEOUT_CAP_MS,
      PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS,
      PHASE5_VISUAL_CHILD_TIMEOUT_DEFAULT_MS,
    ]);
    // Caps are per call / attempt, not phase totals / 上限は呼び出し・試行ごとで段の合計ではない
    // Phase 1: the page Vision call (after its own progress mark, b7) is raced against one overall
    // timeout from the TimeoutCalculator (never above CPU_LARGE; the worker passes no override); the
    // section-boundary detection (after its own mark) runs the adapter's retry chain.
    // Phase 1: ページの Vision（自分の進捗の記録の後、b7）は TimeoutCalculator の全体タイムアウト
    // （CPU_LARGE を超えない。worker は上書きしない）と race し、境界検出（自分の記録の後）は adapter の
    // リトライ連鎖を走る。
    const layoutHandler = readFileSync(
      resolve(__dirname, "../../../../src/tools/page/handlers/layout-handler.ts"),
      "utf-8"
    );
    expect(layoutHandler).toMatch(
      /visionTimeoutMs \?\? timeoutCalculator\.calculate\(hardwareType, originalImageSize\)/
    );
    expect(layoutHandler).toMatch(
      /markVisionProgress\(onProgressMark\);\n\s*const visionResult = await analyzeWithTimeout\(\);/
    );
    expect(
      readFileSync(resolve(__dirname, "../../../../src/workers/phases/phase-1-layout.ts"), "utf-8")
    ).toMatch(/undefined, \/\/ visionOptions\n/);
    const calculator = new TimeoutCalculator();
    for (const hardware of Object.values(HardwareType)) {
      for (const size of [undefined, 0, 1, 99_999, 100_000, 499_999, 500_000, 50_000_000]) {
        expect(calculator.calculate(hardware, size)).toBeLessThanOrEqual(PHASE1_PAGE_VISION_CAP_MS);
      }
    }
    expect(PHASE1_PAGE_VISION_CAP_MS).toBe(VisionTimeouts.CPU_LARGE);
    const boundaryChainMs =
      (VISION_ADAPTER_DEFAULTS.maxRetries + 1) * VISION_ADAPTER_DEFAULTS.requestTimeout +
      VISION_ADAPTER_DEFAULTS.maxRetries * VISION_ADAPTER_DEFAULTS.retryDelay;
    expect(PHASE1_BOUNDARY_DETECTION_MAX_MS).toBe(boundaryChainMs);
    // Phase 2.5: one attempt (<= CPU_LARGE) plus the longest backoff before it (5 s × 2^(retries-1)).
    // Phase 2.5: 1 回の試行（<= CPU_LARGE）とその前の最長のバックオフ。
    const retryPolicy = await import("../../../../src/services/vision/ollama-retry-policy");
    expect(retryPolicy.OLLAMA_VISION_MAX_RETRY_BACKOFF_MS).toBe(
      retryPolicy.OLLAMA_VISION_RETRY_BASE_DELAY_MS *
        2 ** (retryPolicy.OLLAMA_VISION_MAX_RETRIES - 1)
    );
    expect(PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS).toBe(
      VisionTimeouts.CPU_LARGE + retryPolicy.OLLAMA_VISION_MAX_RETRY_BACKOFF_MS
    );
    for (const cap of PROGRESS_WATCHDOG_PHASE_CAPS_MS) {
      expect(PROGRESS_WATCHDOG_MS).toBeGreaterThan(cap);
    }
    expect(PROGRESS_WATCHDOG_MS).toBeLessThan(DEFAULT_LOCK_DURATION);

    // The phases read those caps (no duplicated literal) / 段はその上限を読む（literal の重複なし）
    const src = (p: string): string =>
      readFileSync(resolve(__dirname, "../../../../src/workers/phases", p), "utf-8");
    expect(src("phase-2-motion.ts")).toMatch(/MOTION_DETECTION_TIMEOUT_CAP_MS \/\/ 最大10分/);
    expect(src("phase-5-fork-orchestrator.ts")).toMatch(
      /process\.env\.PHASE5_VISUAL_TIMEOUT_MS,\s*PHASE5_VISUAL_CHILD_TIMEOUT_DEFAULT_MS/
    );

    // The ordering check rejects a bad ordering / 順序が崩れたら throw する
    expect(() =>
      assertProgressWatchdogOrdering(
        MOTION_DETECTION_TIMEOUT_CAP_MS,
        [MOTION_DETECTION_TIMEOUT_CAP_MS],
        DEFAULT_LOCK_DURATION
      )
    ).toThrow();
    expect(() =>
      assertProgressWatchdogOrdering(
        DEFAULT_LOCK_DURATION,
        PROGRESS_WATCHDOG_PHASE_CAPS_MS,
        DEFAULT_LOCK_DURATION
      )
    ).toThrow();
    expect(() =>
      assertProgressWatchdogOrdering(
        PROGRESS_WATCHDOG_MS,
        PROGRESS_WATCHDOG_PHASE_CAPS_MS,
        DEFAULT_LOCK_DURATION
      )
    ).not.toThrow();

    // JOB_STALLED is an existing code and survives the processor wrapper (no new enum value)
    // JOB_STALLED は既存の code で、processor の包み直しでも保たれる（enum は増やさない）
    expect(JOB_FAILURE_CODES).toContain("JOB_STALLED");
    const stalled = new JobFailureError({ code: "JOB_STALLED" });
    expect(toJobFailureError(stalled)).toBe(stalled);
    expect(toJobFailureError(stalled).failure.code).toBe("JOB_STALLED");
  });

  // --- (d) env lock settings never stop module load -------------------------

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (d): importing types.ts with BULLMQ_LOCK_DURATION=1200000 does not throw; the runtime check only warns", async () => {
    vi.stubEnv("BULLMQ_LOCK_DURATION", "1200000"); // the old default (20 min) / 旧既定値
    vi.resetModules();
    const fresh = await import("../../../../src/workers/phases/types");
    expect(fresh.DEFAULT_LOCK_DURATION).toBe(1_200_000);
    expect(fresh.warnIfLockNotLongerThanWatchdog(fresh.DEFAULT_LOCK_DURATION)).toBe(true);
    expect(warnIfLockNotLongerThanWatchdog(DEFAULT_LOCK_DURATION)).toBe(false);
  });

  // --- (e) no new job is fetched after a fire ------------------------------

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e1): after a fire the worker starts close() before the processor throws, so BullMQ does not fetch the next job", async () => {
    // BullMQ fetches the next job in moveToFailed only while the worker is not closing.
    // BullMQ は closing でないときだけ moveToFailed で次の job を取る。
    const bullmqWorker = readFileSync(
      resolve(require.resolve("bullmq/package.json"), "../dist/cjs/classes/worker.js"),
      "utf-8"
    );
    expect(bullmqWorker).toMatch(
      /moveToFailed\(err, token, fetchNextCallback\(\) && !\(this\.closing \|\| this\.paused\)\)/
    );
    expect(bullmqWorker).toMatch(
      /if \(this\.closing\) \{\s*return this\.closing;\s*\}\s*this\.closing = /
    );

    h.holder.driver = () => new Promise(() => undefined);
    const run = runProcessor(createFakeJob());
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS + TICK_MS);
    await waitForSettled(run);

    expect(h.holder.events).toEqual(["restart", "close", "rejected"]);
    expect(h.holder.pause).not.toHaveBeenCalled();
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e2): without an IPC channel (no restart) the worker keeps fetching", async () => {
    h.requestPlannedRestart.mockImplementation(() => {
      h.holder.events.push("no-ipc");
      return false;
    });
    h.holder.driver = () => new Promise(() => undefined);
    const run = runProcessor(createFakeJob());
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS + TICK_MS);
    await waitForSettled(run);

    expect(h.holder.events).toEqual(["no-ipc", "rejected"]);
    // Nothing closed, so the process never exits on its own / 閉じていないので自分では終了しない
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  // --- (e3-e5) a dropped restart request does not leave a closed worker ----

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e3): when no shutdown arrives after the close, the worker exits with code 1 after the supervisor's shutdown timeout + restart delay", async () => {
    const delayMs = await supervisorSafetyDelayMs();
    h.holder.driver = () => new Promise(() => undefined);
    const run = runProcessor(createFakeJob());
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS + TICK_MS);
    await waitForSettled(run);
    expect(h.holder.events).toEqual(["restart", "close", "rejected"]);
    expect(exitSpy).not.toHaveBeenCalled();

    // The close settled at the fire; the exit comes `delayMs` later, not before.
    // close は発火時に決着した。終了はその `delayMs` 後で、それより前ではない。
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(h.holder.events).toEqual(["restart", "close", "rejected", "exit"]);
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e4): when the supervisor's shutdown arrives, the worker never exits on its own", async () => {
    h.holder.driver = () => new Promise(() => undefined);
    const run = runProcessor(createFakeJob());
    await vi.advanceTimersByTimeAsync(THRESHOLD_MS + TICK_MS);
    await waitForSettled(run);
    process.emit("message", { type: "shutdown" }, undefined);

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e5): the safety delay reads the env exactly as the supervisor does (no env var of its own), within the same bounds, below the setTimeout maximum", async () => {
    const safety = await import("../../../../src/workers/shared/restart-safety-exit");
    expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    expect(safety.restartSafetyExitDelayMs()).toBe(13_000); // default env / 既定の env

    vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", "20000");
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "5000");
    expect(safety.restartSafetyExitDelayMs()).toBe(25_000);
    expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());

    // Upper bounds (restart delay 24 h, shutdown timeout 1 h): at the bound the value is kept, above
    // it the default is used, on both sides, so no delay can overflow setTimeout (2^31 - 1 ms → 1 ms).
    // 上限（再起動の待ち 24 時間、shutdown timeout 1 時間）: 上限ちょうどは使い、超えたら既定値。両側で
    // 同じなので、setTimeout が溢れる待ち（2^31 - 1 ms 超 → 1 ms）にはならない。
    const { getRestartDelayMsForType } =
      await import("../../../../src/services/worker-supervisor.service");
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "86400000");
    expect(getRestartDelayMsForType("page")).toBe(86_400_000);
    expect(safety.restartSafetyExitDelayMs()).toBe(20_000 + 86_400_000);
    expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    for (const above of ["86400001", "2147483648", "99999999999"]) {
      vi.stubEnv("WORKER_RESTART_DELAY_MS", above);
      expect(getRestartDelayMsForType("page")).toBe(3_000);
      expect(safety.restartSafetyExitDelayMs()).toBe(20_000 + 3_000);
      expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    }
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "86400000");
    vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", "3600000");
    expect(safety.restartSafetyExitDelayMs()).toBe(3_600_000 + 86_400_000);
    expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    expect(safety.restartSafetyExitDelayMs()).toBeLessThanOrEqual(safety.MAX_TIMER_DELAY_MS);
    expect(safety.MAX_TIMER_DELAY_MS).toBe(2 ** 31 - 1);
    for (const above of ["3600001", "99999999999"]) {
      vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", above);
      expect(safety.restartSafetyExitDelayMs()).toBe(10_000 + 86_400_000);
      expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    }

    // Below the supervisor's minimums → its defaults / supervisor の最小値未満は既定値
    vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", "999");
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "499");
    expect(safety.restartSafetyExitDelayMs()).toBe(await supervisorSafetyDelayMs());
    expect(safety.restartSafetyExitDelayMs()).toBe(13_000);
  });

  it("INV-WORKER-PROGRESS-WATCHDOG-001 (e6): the page restart delay (500..86 400 000 ms) and the shutdown timeout (1 000..3 600 000 ms) are bounded, so the restart and the safety exit never overflow setTimeout", async () => {
    // A delay above 2^31 - 1 ms overflows setTimeout, which then fires after 1 ms.
    // 2^31 - 1 ms を超える待ちは setTimeout が溢れて 1 ms で発火する。
    const { getRestartDelayMsForType } =
      await import("../../../../src/services/worker-supervisor.service");
    const safety = await import("../../../../src/workers/shared/restart-safety-exit");

    vi.stubEnv("WORKER_RESTART_DELAY_MS", "86400000");
    expect(getRestartDelayMsForType("page")).toBe(86_400_000);
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "2147483648"); // 2^31 → default / 既定値
    expect(getRestartDelayMsForType("page")).toBe(3_000);
    expect(safety.restartSafetyExitDelayMs()).toBe(10_000 + 3_000);

    vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", "2147483648");
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "2147483648");
    expect(safety.restartSafetyExitDelayMs()).toBe(13_000);

    vi.stubEnv("WORKER_SHUTDOWN_TIMEOUT_MS", "3600000");
    vi.stubEnv("WORKER_RESTART_DELAY_MS", "86400000");
    expect(safety.restartSafetyExitDelayMs()).toBe(90_000_000);
    expect(safety.restartSafetyExitDelayMs()).toBeLessThan(2 ** 31 - 1);
  });
});

/**
 * The supervisor's view: shutdown timeout (parsed like `getWorkerSupervisor`, read from its source as
 * docs-generate does) + `getRestartDelayMsForType("page")`.
 * supervisor 側の値: shutdown timeout（`getWorkerSupervisor` と同じ読み方。docs-generate と同じく
 * source から読む）+ `getRestartDelayMsForType("page")`。
 */
async function supervisorSafetyDelayMs(): Promise<number> {
  const source = readFileSync(
    resolve(__dirname, "../../../../src/services/worker-supervisor.service.ts"),
    "utf-8"
  );
  // The whole code of the `getWorkerSupervisor` option (not a comment or a substring), exactly once,
  // and its bounds from their `const` lines. `getWorkerSupervisor` の option のコード全体（コメントや
  // 部分一致ではない）が 1 回だけあり、範囲はその `const` の行から読む。
  const matches = [
    ...source.matchAll(
      /^ {6}shutdownTimeoutMs: safeParseInt\(\n {8}process\.env\.WORKER_SHUTDOWN_TIMEOUT_MS,\n {8}(\d+),\n {8}SHUTDOWN_TIMEOUT_MS_MIN,\n {8}SHUTDOWN_TIMEOUT_MS_MAX\n {6}\),$/gm
    ),
  ];
  if (matches.length !== 1) {
    throw new Error(`supervisor shutdownTimeoutMs parsing found ${matches.length} times`);
  }
  const defaultMs = Number(matches[0]?.[1]);
  const minMs = constantOf(source, "SHUTDOWN_TIMEOUT_MS_MIN");
  const maxMs = constantOf(source, "SHUTDOWN_TIMEOUT_MS_MAX");
  const raw = Number.parseInt(process.env.WORKER_SHUTDOWN_TIMEOUT_MS ?? "", 10);
  const shutdownMs = Number.isNaN(raw) || raw < minMs || raw > maxMs ? defaultMs : raw;
  const { getRestartDelayMsForType } =
    await import("../../../../src/services/worker-supervisor.service");
  return shutdownMs + getRestartDelayMsForType("page");
}

/** The value of `const <name> = <digits>;` in `source`, found exactly once / ちょうど 1 回ある定数の値 */
function constantOf(source: string, name: string): number {
  const found = [...source.matchAll(new RegExp(`^const ${name} = ([\\d_]+);$`, "gm"))];
  if (found.length !== 1 || !found[0]?.[1]) {
    throw new Error(`${name} found ${found.length} times`);
  }
  return Number(found[0][1].replaceAll("_", ""));
}
