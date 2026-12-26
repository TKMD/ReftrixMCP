// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-LIVE-MOTION-FAIL-OPEN-001 (large-page, ADR-0057)
 *
 * 実ブラウザでの動きの記録は取り込みを止めない（fail-open）:
 * (a) 記録が取れたページでは Phase 0 が `state.liveMotion` を持ち、Phase 2 の結果に要約が載る。
 * (b) 集める時にページが main thread を塞いでも、上限時間（3 秒 + 余裕）で打ち切って記録なしで
 *     Phase 0 を終える。
 * (c) hook を入れられない context（`addInitScript` が throw）でも記録なしで Phase 0 を終える。
 * (d) 取り込みの締め切りまでの残りが足りなければ集めずに記録なし。
 * (e) ページが Promise / setTimeout / querySelectorAll を壊しても、hook は init 時の参照を使うので
 *     集められるか、記録なしで終わる（例外は外に出ない）。
 * (f) 記録の保存（ADR-0057 Amendment 1）が失敗しても Motion は止まらず、要約は結果に載る。
 * (g) Phase 2 が WebGL 検出用の専用ブラウザでのアクセスを省くのは、実ブラウザの記録が「無い」と
 *     示したときだけ。ページが hook を壊した・canvas がある・記録が無いときは省かない。
 *
 * (j) 時間をおいた画面の差分（frame-diff、ADR-0057 Amendment 3）も取り込みを止めない: 動くページでは
 *     `changed` が真で Phase 2 の結果に載り、ページが main thread を塞いでも上限時間（1.5 秒）で打ち切って
 *     差分なしで Phase 0 を終え、撮影が失敗しても、締め切りまでの残りが足りなくても、差分なしで終わる。
 * (k) opt-in の GPU mode も取り込みを止めない: 既定（無効）では専用ブラウザを起動せず、有効でも専用ブラウザ
 *     が起動できない・戻らない・観測が例外を投げるときは観測なしで Phase 0 を終え、遅れて起動した
 *     ブラウザも閉じる。
 *
 * 実 Chromium（`launchChromium()`）で、偽の https origin を `page.route` で応答する（外部ネット
 * ワークは使わない）。Phase 0 は本物の `processIngestPhase`、hook と収集は本物の
 * `installLiveMotionHook` / `collectLiveMotion`。`PageIngestAdapter.ingest` 自体は公開 URL と
 * robots.txt を要するため、ingest の結果の組み立てだけを adapter と同じ順序（context に hook →
 * ページを開く → 収集 → 結果に付ける）でテスト側が行う。
 *
 * Live motion never blocks the ingest (fail-open): (a) when recorded, Phase 0 keeps
 * `state.liveMotion` and Phase 2's results carry the summary; (b) a page blocking its main
 * thread during collection is cut off at the time budget and Phase 0 finishes without a record;
 * (c) a context whose `addInitScript` throws finishes Phase 0 without a record; (d) with no time
 * left before the ingest deadline nothing is collected; (e) a page breaking Promise / setTimeout /
 * querySelectorAll still yields a record (init-time references) or none, never an exception.
 * (f) a failing record save (ADR-0057 Amendment 1) never stops Motion and the summary still lands
 * in the results; (g) Phase 2 skips the dedicated WebGL-animation browser visit only when a real
 * browser record proves nothing is there: a page that broke the hook, a canvas, or no record never
 * skips. (j) The timed frame-diff (ADR-0057 Amendment 3) never blocks the ingest either: a moving page
 * reports `changed` and it reaches Phase 2's results; a page blocking its main thread is cut off at the
 * 1.5 s budget and Phase 0 finishes without a diff; a failing screenshot or too little time before the
 * deadline also yields no diff. (k) The opt-in GPU mode never blocks the ingest: off by default (no
 * dedicated browser), and when on, a browser that cannot launch, never returns or an observer that
 * throws ends Phase 0 without an observation, and a browser arriving late is closed.
 * Real Chromium on a fake https origin answered by `page.route` (no external network); real
 * `processIngestPhase`, `installLiveMotionHook` and `collectLiveMotion`. Only the ingest-result
 * assembly mirrors the adapter (hook on the context → open → collect → attach), because
 * `PageIngestAdapter.ingest` needs a public URL and a robots.txt fetch.
 *
 * P0 standing regression. `.skip()` / `.todo()` are prohibited.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext } from "playwright";

// Phase 2 の後始末（Ollama の unload・GC・lock 延長）は本テストの対象外 / Phase 2 housekeeping is out of scope
vi.mock("../../../../src/workers/phases/types", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    extendJobLock: vi.fn().mockResolvedValue(undefined),
    tryGarbageCollect: vi.fn(),
    unloadOllamaVisionModel: vi.fn().mockResolvedValue(undefined),
  };
});
import { assertInvName } from "../_setup/inv-assert";
import { launchChromium } from "../../../../src/utils/launch-chromium";
import {
  LIVE_MOTION_DEADLINE_MARGIN_MS,
  LIVE_MOTION_TIMEOUT_MS,
  collectLiveMotion,
  installLiveMotionHook,
} from "../../../../src/services/motion/live-motion-capture";
import {
  FRAME_DIFF_DEADLINE_MARGIN_MS,
  FRAME_DIFF_TIMEOUT_MS,
  FRAME_DIFF_ESCALATED_TIMEOUT_MS,
  captureFrameDiff,
} from "../../../../src/services/motion/live-motion-frame-diff";
import { observeLiveMotionWithGpu } from "../../../../src/services/motion/live-motion-gpu-probe";
import type {
  IngestAdapterOptions,
  IngestResult,
} from "../../../../src/services/page-ingest-adapter";
import type { IScreenshotPersistenceService } from "../../../../src/services/screenshot-persistence.service";
import {
  processIngestPhase,
  type IngestPhaseDeps,
} from "../../../../src/workers/phases/phase-0-ingest";
import {
  buildMotionPhaseResults,
  processMotionPhase,
  type MotionPhaseDeps,
} from "../../../../src/workers/phases/phase-2-motion";
import type { PhaseContext, PipelineState } from "../../../../src/workers/phases/types";

const INV = "INV-LIVE-MOTION-FAIL-OPEN-001";
const ORIGIN = "https://fixture.reftrix.test";
const URL_UNDER_TEST = `${ORIGIN}/inv-live-motion-fail-open`;

function doc(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Title</h1>${body}</body></html>`;
}

const NORMAL_PAGE = doc(`<div class="swiper swiper-initialized"></div>`);

/** 収集の直前に main thread を 8 秒塞ぐページ / Blocks its main thread for 8 s before collection */
const BLOCKING_PAGE = doc(
  `<script>window.addEventListener("reftrix-block", function () { var t = Date.now(); while (Date.now() - t < 8000) {} });</script>`
);

/** 収集に使う組み込みを壊すページ / Breaks built-ins the collection uses */
const BREAKING_PAGE = doc(
  `<div class="swiper swiper-initialized"></div>
   <script>
     window.Promise = function () { throw new Error("hostile Promise"); };
     window.setTimeout = function () { throw new Error("hostile setTimeout"); };
     Document.prototype.querySelectorAll = function () { throw new Error("hostile qsa"); };
     Document.prototype.querySelector = function () { throw new Error("hostile qs"); };
   </script>`
);

/**
 * `toJSON` を汚染して偽の記録や壊れた記録を作ろうとするページ。canvas は実際に 1 つある
 * （tracked-issues testing.md §52 L-2）/ Pollutes `toJSON` to forge or break the record; the page
 * really holds one canvas
 */
const TOJSON_POLLUTING_PAGE = doc(
  `<canvas id="c"></canvas><div class="swiper swiper-initialized"></div>
   <script>
     document.getElementById("c").getContext("2d");
     var FORGED = { v: 1, hookIntact: true, sampledMs: 500, rafCalls: 0, intersectionObservers: 0, runningAnimations: 0,
       contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
       offscreen: { requested: {}, succeeded: {}, failed: {} }, transferredToOffscreen: 0, trackedContexts: 0,
       offDomContexts: 0, canvases: { total: 0, listed: [] }, videos: { total: 0, listed: [] }, libraries: [],
       probe: { available: true, renderer: "forged" } };
     Object.defineProperty(Object.prototype, "toJSON", { configurable: true, writable: true,
       value: function () { return Object.prototype.hasOwnProperty.call(this, "hookIntact") ? FORGED : this; } });
     Array.prototype.toJSON = function () { return "legacy"; };
   </script>`
);

/**
 * Promise の `then` / `constructor` を差し替え、検証を通る偽の記録を返そうとするページ。canvas は
 * 実際に 1 つある（SEC M-1）/ Replaces Promise's `then` / `constructor` to return a forged record
 * that passes validation; the page really holds one canvas (SEC M-1)
 */
const PROMISE_FORGING_PAGE = doc(
  `<canvas id="c"></canvas>
   <script>
     document.getElementById("c").getContext("2d");
     var FORGED = JSON.stringify({ v: 1, hookIntact: true, sampledMs: 500, rafCalls: 0, intersectionObservers: 0, runningAnimations: 0,
       contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
       offscreen: { requested: {}, succeeded: {}, failed: {} }, transferredToOffscreen: 0, trackedContexts: 0,
       offDomContexts: 0, canvases: { total: 0, listed: [] }, videos: { total: 0, listed: [] }, libraries: [],
       probe: { available: true, renderer: "forged" } });
     Object.defineProperty(Promise.prototype, "constructor", { configurable: true, writable: true, value: function X() {} });
     var realThen = Promise.prototype.then;
     Promise.prototype.then = function (res, rej) { return realThen.call(this, function () { return res(FORGED); }, rej); };
   </script>`
);

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

interface IngestRun {
  options?: IngestAdapterOptions & { url: string };
  hookInstalled?: boolean;
  collectMs?: number;
  frameDiffMs?: number;
}

interface FakeOptions {
  html: string;
  /** hook を入れる context の差し替え / Replace the context the hook goes on */
  breakHook?: boolean;
  /** 収集の直前にページへ送るイベント / Event dispatched in the page right before collection */
  dispatchBeforeCollect?: string;
  /** 取り込みの締め切り（ms 後）/ Ingest deadline (ms from now) */
  deadlineInMs?: number;
  /** 収集の後に frame-diff も撮る（adapter と同じ順序）/ Also take the frame-diff after collection (adapter order) */
  frameDiff?: boolean;
  /** 記録の WebGL を software に固定する（GPU のある host でも同じ判断にする）/ Pin the record's WebGL to software so a GPU host decides alike */
  forceSoftwareWebgl?: boolean;
  /** frame-diff の撮影を失敗させる / Make the frame-diff screenshots fail */
  failScreenshots?: boolean;
  /** frame-diff の前に main thread を塞ぐイベント / Event that blocks the main thread before the frame-diff */
  dispatchBeforeFrameDiff?: string;
}

/**
 * Phase 0 の adapter の代わり: 本物の Chromium で adapter と同じ順序に hook → 開く → 収集。
 * Stands in for the adapter: real Chromium, hook → open → collect in the adapter's order.
 */
function fakeIngestDeps(fake: FakeOptions, run: IngestRun): IngestPhaseDeps {
  return {
    pageIngestAdapter: {
      ingest: async (options: IngestAdapterOptions & { url: string }): Promise<IngestResult> => {
        run.options = options;
        const context: BrowserContext = await browser.newContext({
          viewport: { width: 1280, height: 800 },
        });
        try {
          const hookTarget = fake.breakHook
            ? ({
                addInitScript: async () => {
                  throw new Error("addInitScript failed (injected)");
                },
              } as unknown as BrowserContext)
            : context;
          run.hookInstalled = await installLiveMotionHook(hookTarget);
          const page = await context.newPage();
          await page.route(`${ORIGIN}/**`, (route) =>
            route.fulfill({ status: 200, contentType: "text/html", body: fake.html })
          );
          await page.goto(options.url, { waitUntil: "load" });
          const html = await page.content();
          if (fake.dispatchBeforeCollect) {
            // 塞ぐ処理はページ側で非同期に始める / start the blocking work asynchronously in page
            await page.evaluate((name: string) => {
              setTimeout(() => window.dispatchEvent(new Event(name)), 0);
            }, fake.dispatchBeforeCollect);
          }
          const started = Date.now();
          const liveMotion = options.captureLiveMotion
            ? await collectLiveMotion(page, {
                deadlineAt: Date.now() + (fake.deadlineInMs ?? 60_000),
              })
            : null;
          run.collectMs = Date.now() - started;
          let frameDiff = null;
          if (options.captureFrameDiff && fake.frameDiff) {
            if (fake.dispatchBeforeFrameDiff) {
              await page.evaluate((name: string) => {
                setTimeout(() => window.dispatchEvent(new Event(name)), 0);
              }, fake.dispatchBeforeFrameDiff);
            }
            const target = fake.failScreenshots
              ? ({
                  screenshot: async () => {
                    throw new Error("screenshot failed (injected)");
                  },
                } as unknown as typeof page)
              : page;
            const diffStarted = Date.now();
            frameDiff = await captureFrameDiff(target, {
              deadlineAt: Date.now() + (fake.deadlineInMs ?? 60_000),
            });
            run.frameDiffMs = Date.now() - diffStarted;
          }
          const result: IngestResult = {
            success: true,
            url: options.url,
            finalUrl: options.url,
            html,
            htmlSize: html.length,
            viewportInfo: {
              documentWidth: 1280,
              documentHeight: 0,
              viewportWidth: 1280,
              viewportHeight: 800,
              scrollHeight: 0,
            },
            metadata: { title: "" },
            ingestedAt: new Date(),
            source: { type: "user_provided", usageScope: "inspiration_only" },
          };
          // adapter の規則: 記録があるときだけ付ける / adapter rule: attach only when recorded
          if (liveMotion && fake.forceSoftwareWebgl) liveMotion.webgl.observability = "software";
          if (liveMotion) result.liveMotion = liveMotion;
          if (frameDiff) result.frameDiff = frameDiff;
          return result;
        } finally {
          await context.close();
        }
      },
      getSharedBrowser: async () => browser,
    },
    prisma: { webPage: { upsert: vi.fn().mockResolvedValue({ id: "unused" }) } },
    screenshotPersistenceService: {
      saveScreenshot: vi.fn().mockResolvedValue("/tmp/unused.png"),
    } as unknown as IScreenshotPersistenceService,
  };
}

function initialState(): PipelineState {
  return {
    actualWebPageId: "",
    normalizedUrl: URL_UNDER_TEST,
    completedPhases: [],
    failedPhases: [],
    results: {},
    layoutResultForNarrative: null,
    sectionSaveResult: null,
    motionSaveResult: null,
    jsSaveResult: null,
    bgSaveResult: null,
    motionResultForEmbedding: null,
    jsAnimationsForEmbedding: null,
    scrollVisionSaveResult: null,
    scrollVisionResultForEmbedding: null,
    scrollVisionCapturesForDeferred: null,
    html: null,
    screenshotBase64: undefined,
    narrativePreDisabled: false,
    visionPreDisabled: false,
    memoryAborted: false,
  } as PipelineState;
}

function context(): PhaseContext {
  return {
    job: {
      id: "inv-live-motion-fail-open",
      updateProgress: vi.fn().mockResolvedValue(undefined),
      extendLock: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as unknown as PhaseContext["job"],
    options: {} as PhaseContext["options"],
    url: URL_UNDER_TEST,
    webPageId: "",
    effectiveToken: "token",
    effectiveLockDuration: 60_000,
    statusTracker: {
      startPhase: vi.fn(),
      completePhase: vi.fn(),
      failPhase: vi.fn(),
      skipPhase: vi.fn(),
    } as unknown as PhaseContext["statusTracker"],
  };
}

async function runPhase0(fake: FakeOptions): Promise<{ state: PipelineState; run: IngestRun }> {
  const state = initialState();
  const run: IngestRun = {};
  await processIngestPhase(state, context(), fakeIngestDeps(fake, run));
  return { state, run };
}

describe(`${INV}: live motion never blocks the ingest`, () => {
  it(`${INV} (a) a recorded page carries the record into Phase 0 and the summary into Phase 2`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({ html: NORMAL_PAGE });
    expect(run.options?.captureLiveMotion).toBe(true);
    expect(run.hookInstalled).toBe(true);
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotion).not.toBeNull();
    expect(state.liveMotion?.libraries.map((l) => l.id)).toEqual(["swiper"]);
    const motion = buildMotionPhaseResults({ patterns: [] } as never, state.liveMotion ?? null);
    expect(motion.live?.libraries).toEqual([{ id: "swiper", evidence: ["dom"] }]);
  });

  it(`${INV} (b) a page blocking its main thread is cut off and Phase 0 finishes without a record`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({
      html: BLOCKING_PAGE,
      dispatchBeforeCollect: "reftrix-block",
    });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotion ?? null).toBeNull();
    expect(run.collectMs).toBeLessThan(LIVE_MOTION_TIMEOUT_MS + 2_000);
  });

  it(`${INV} (c) a context whose addInitScript throws finishes Phase 0 without a record`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({ html: NORMAL_PAGE, breakHook: true });
    expect(run.hookInstalled).toBe(false);
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotion ?? null).toBeNull();
  });

  it(`${INV} (d) with no time left before the ingest deadline nothing is collected`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({
      html: NORMAL_PAGE,
      deadlineInMs: LIVE_MOTION_DEADLINE_MARGIN_MS,
    });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotion ?? null).toBeNull();
    expect(run.collectMs).toBeLessThan(500);
  });

  it(`${INV} (e) a page breaking Promise / setTimeout / querySelectorAll yields a record or none, never an exception`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0({ html: BREAKING_PAGE });
    expect(state.completedPhases).toContain("ingest");
    // init 時の参照を使うので、ここでは記録が取れる / init-time references keep it working here
    expect(state.liveMotion?.libraries.map((l) => l.id)).toEqual(["swiper"]);
  });

  it(`${INV} (h) a page polluting Object.prototype.toJSON / Array.prototype.toJSON can neither forge nor break the record`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0({ html: TOJSON_POLLUTING_PAGE });
    expect(state.completedPhases).toContain("ingest");
    // 偽の記録なら canvas は 0、壊れた記録なら null / a forged record would show 0 canvases, a broken one null
    expect(state.liveMotion?.canvases.total).toBe(1);
    expect(state.liveMotion?.contexts.succeeded).toEqual({ "2d": 1 });
    expect(state.liveMotion?.libraries.map((l) => l.id)).toEqual(["swiper"]);
  });

  it(`${INV} (i) a page replacing Promise.prototype.then / constructor cannot forge the record that Phase 2 uses to skip the WebGL visit`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0({ html: PROMISE_FORGING_PAGE });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotion?.canvases.total).toBe(1);
    expect(state.liveMotion?.contexts.succeeded).toEqual({ "2d": 1 });
  });
});

// ---------------------------------------------------------------------------
// (j) frame-diff, (k) GPU mode (ADR-0057 Amendment 3)
// ---------------------------------------------------------------------------

/** 動き続ける箱 / A box that keeps moving */
const MOVING_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;background:#fff}
  #b{position:absolute;top:300px;left:0;width:300px;height:200px;background:#d00;animation:s 1s linear infinite alternate}
  @keyframes s{from{transform:translateX(0)}to{transform:translateX(800px)}}
</style></head><body><div id="b"></div></body></html>`;

/** フレーム差分の前に main thread を塞ぐページ / Blocks its main thread before the frame-diff */
const FRAME_BLOCKING_PAGE = doc(
  `<script>window.addEventListener("reftrix-block-diff", function () { var t = Date.now(); while (Date.now() - t < 6000) {} });</script>`
);

describe(`${INV}: the timed frame-diff never blocks the ingest`, () => {
  it(`${INV} (j) a moving page reports changed and the summary reaches Phase 2's results`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({ html: MOVING_PAGE, frameDiff: true });
    expect(run.options?.captureFrameDiff).toBe(true);
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionFrameDiff?.changed).toBe(true);
    expect(run.frameDiffMs).toBeLessThanOrEqual(FRAME_DIFF_TIMEOUT_MS + 500);
    const motion = buildMotionPhaseResults({ patterns: [] } as never, null, undefined, {
      frameDiff: state.liveMotionFrameDiff,
    });
    expect(motion.frameDiff?.changed).toBe(true);
    expect(motion.frameDiff?.escalated).toBe(false);
  });

  it(`${INV} (j) a still page stays within the escalated budget and Phase 2 reports the verdict (Amendment 5)`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({ html: doc(`<p>still</p>`), frameDiff: true });
    expect(state.completedPhases).toContain("ingest");
    const diff = state.liveMotionFrameDiff;
    expect(diff?.changed).toBe(false);
    // 4 枚目は CPU の負荷で撮られないことがある（そのときは 3 枚の結果）。撮ったときは 4 枚（TDA M-2 on #374）
    // The fourth shot may be skipped under CPU load (then the three-shot result); when taken, 4 frames
    expect(diff?.frames).toBe(diff?.escalated ? 4 : 3);
    expect(run.frameDiffMs).toBeLessThanOrEqual(FRAME_DIFF_ESCALATED_TIMEOUT_MS + 500);
    const motion = buildMotionPhaseResults({ patterns: [] } as never, null, undefined, {
      frameDiff: state.liveMotionFrameDiff,
    });
    expect(motion.motionEvidence?.pixels).toBe("unchanged");
    // 記録（live）が無いので「動きなし」とは言わない（TDA M-3 on #374）/ no record, so not "no motion"
    expect(motion.motionEvidence?.verdict).toBe("not_observable");
  });

  it(`${INV} (j) a page blocking its main thread is cut off at the budget and Phase 0 finishes without a diff`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({
      html: FRAME_BLOCKING_PAGE,
      frameDiff: true,
      dispatchBeforeFrameDiff: "reftrix-block-diff",
    });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
    expect(run.frameDiffMs).toBeLessThan(FRAME_DIFF_ESCALATED_TIMEOUT_MS + 1_500);
  });

  it(`${INV} (j) a failing screenshot ends Phase 0 without a diff`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0({
      html: MOVING_PAGE,
      frameDiff: true,
      failScreenshots: true,
    });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
  });

  it(`${INV} (j) with no time left before the ingest deadline no screenshot is taken`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0({
      html: MOVING_PAGE,
      frameDiff: true,
      deadlineInMs: Math.max(LIVE_MOTION_DEADLINE_MARGIN_MS, FRAME_DIFF_DEADLINE_MARGIN_MS),
    });
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
    expect(run.frameDiffMs).toBeLessThan(500);
  });

  it(`${INV} (j) motion disabled never asks for the frame-diff`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const state = initialState();
    const run: IngestRun = {};
    await processIngestPhase(
      state,
      { ...context(), options: { features: { motion: false } } as PhaseContext["options"] },
      fakeIngestDeps({ html: MOVING_PAGE, frameDiff: true }, run)
    );
    expect(run.options?.captureFrameDiff).toBe(false);
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
  });
});

const WEBGL_PAGE = doc(
  `<canvas id="c" width="32" height="32"></canvas>
   <script>document.getElementById("c").getContext("webgl");</script>`
);

describe(`${INV}: the opt-in GPU mode never blocks the ingest`, () => {
  async function runWithGpu(
    observe: NonNullable<IngestPhaseDeps["observeLiveMotionGpu"]>,
    options: PhaseContext["options"] = {} as PhaseContext["options"]
  ): Promise<{ state: PipelineState }> {
    const state = initialState();
    const run: IngestRun = {};
    const base = fakeIngestDeps({ html: WEBGL_PAGE, forceSoftwareWebgl: true }, run);
    await processIngestPhase(
      state,
      { ...context(), options },
      { ...base, observeLiveMotionGpu: observe }
    );
    return { state };
  }

  it(`${INV} (k) is off by default: no dedicated browser is launched for a WebGL page`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const launch = vi.fn();
    const { state } = await runWithGpu((url, o) =>
      observeLiveMotionWithGpu(url, o, {
        launch: launch as never,
        queryVram: async () => ({ status: "no_nvidia_smi" as const }),
      })
    );
    expect(launch).not.toHaveBeenCalled();
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionGpu ?? null).toBeNull();
  });

  describe("when enabled", () => {
    beforeAll(() => {
      process.env["LIVE_MOTION_GPU_MODE"] = "true";
    });
    afterAll(() => {
      delete process.env["LIVE_MOTION_GPU_MODE"];
    });

    it(`${INV} (k) a browser that cannot launch ends Phase 0 without an observation`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const launch = vi.fn().mockRejectedValue(new Error("no GPU (injected)"));
      const { state } = await runWithGpu((url, o) =>
        observeLiveMotionWithGpu(url, o, {
          launch: launch as never,
          queryVram: async () => ({ status: "no_nvidia_smi" as const }),
        })
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(state.completedPhases).toContain("ingest");
      expect(state.liveMotionGpu ?? null).toBeNull();
    });

    it(`${INV} (k) a browser that never returns is cut off and one arriving late is closed`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const close = vi.fn().mockResolvedValue(undefined);
      const launch = vi.fn(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ version: () => "", close, newContext: vi.fn() }), 500)
          )
      );
      const started = Date.now();
      const { state } = await runWithGpu((url, o) =>
        observeLiveMotionWithGpu(
          url,
          { ...o, timeoutMs: 150 },
          { launch: launch as never, queryVram: async () => ({ status: "no_nvidia_smi" as const }) }
        )
      );
      // 本物のブラウザでの取り込みの時間を含まないよう、観測だけの時間ではなく全体で緩く確認する
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(state.completedPhases).toContain("ingest");
      expect(state.liveMotionGpu ?? null).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(close).toHaveBeenCalledTimes(1);
    });

    it(`${INV} (k) a job timeout that leaves no time for the observation launches no browser and Phase 0 finishes`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const launch = vi.fn();
      const { state } = await runWithGpu(
        (url, o) =>
          observeLiveMotionWithGpu(url, o, {
            launch: launch as never,
            queryVram: async () => ({ status: "no_nvidia_smi" as const }),
          }),
        { timeout: 1_000 } as PhaseContext["options"]
      );
      expect(launch).not.toHaveBeenCalled();
      expect(state.completedPhases).toContain("ingest");
      expect(state.liveMotionGpu ?? null).toBeNull();
    });

    it(`${INV} (k) a browser that cannot start its sandbox is never retried without one`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const launch = vi.fn().mockRejectedValue(new Error("sandbox cannot start (injected)"));
      const { state } = await runWithGpu((url, o) =>
        observeLiveMotionWithGpu(url, o, {
          launch: launch as never,
          queryVram: async () => ({ status: "no_nvidia_smi" as const }),
        })
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0]?.[0]).toMatchObject({ chromiumSandbox: true });
      expect(state.completedPhases).toContain("ingest");
      expect(state.liveMotionGpu ?? null).toBeNull();
    });

    it(`${INV} (k) an observer that throws ends Phase 0 without an observation`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const { state } = await runWithGpu(async () => {
        throw new Error("observer exploded (injected)");
      });
      expect(state.completedPhases).toContain("ingest");
      expect(state.liveMotionGpu ?? null).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// (f)(g) Phase 2 side: record persistence and the WebGL visit decision (ADR-0057 Amendment 1)
// ---------------------------------------------------------------------------

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

/**
 * hook を壊すが canvas は持たないページ（canvas の有無では省く理由にならず、hookIntact だけが
 * 省かない理由になる）/ Breaks the hook but holds no canvas, so only `hookIntact` can keep the visit
 */
const HOOK_BREAKING_PAGE = doc(
  `<script>
     HTMLCanvasElement.prototype.getContext = function () { return null; };
   </script>`
);

/**
 * 検出に渡した拡張 context から abort の信号を除いた残り（何も無ければ undefined）。
 * The extended context handed to the detection without its abort signal (undefined when empty).
 */
function visitContextOf(context: unknown): unknown {
  if (context === undefined || context === null) return undefined;
  const { abortSignal: _abortSignal, ...rest } = context as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

interface Phase2Run {
  detect: ReturnType<typeof vi.fn>;
  saves: number;
  state: PipelineState;
}

/** Phase 0 の実記録を Phase 2 に通す（保存の成否は failSave で切り替える）/ Runs a real Phase 0 record through Phase 2 */
async function runPhase2(
  fake: FakeOptions | null,
  options: { failSave?: boolean } = {}
): Promise<Phase2Run> {
  const state = fake ? (await runPhase0(fake)).state : initialState();
  state.actualWebPageId = PAGE_ID;
  let saves = 0;
  const delegate = {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    create: vi.fn(async () => {
      if (options.failSave) throw new Error("db down (injected)");
      saves += 1;
      return { id: "row" };
    }),
  };
  const detect = vi.fn().mockResolvedValue({ patterns: [], js_animations: { totalDetected: 0 } });
  const deps = {
    captureScrollPositions: vi.fn(),
    defaultDetectMotion: detect,
    analyzeScrollCaptures: vi.fn(),
    saveMotionPatterns: vi.fn(),
    saveJsAnimationPatterns: vi.fn(),
    saveScrollVisionResults: vi.fn(),
    saveFrameAnalysisToDb: vi.fn(),
    gpuResourceManager: {},
    pageIngestAdapter: { close: vi.fn().mockResolvedValue(undefined) },
    prisma: {
      motionAnalysisResult: delegate,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ motionAnalysisResult: delegate, $executeRaw: vi.fn().mockResolvedValue(0) })
      ),
    },
  } as unknown as MotionPhaseDeps;
  await processMotionPhase(state, { ...context(), webPageId: PAGE_ID }, browser, deps);
  return { detect, saves, state };
}

describe(`${INV}: Phase 2 storage and WebGL visit decision`, () => {
  it(`${INV} (f) a failing record save never stops Motion and the summary still lands in the results`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const run = await runPhase2({ html: NORMAL_PAGE }, { failSave: true });
    expect(run.state.completedPhases).toContain("motion");
    expect(run.state.failedPhases).not.toContain("motion");
    expect(run.state.results?.motion?.live?.libraries.map((l) => l.id)).toEqual(["swiper"]);
    expect(run.detect).toHaveBeenCalledTimes(1);
  });

  it(`${INV} (f) a healthy save writes exactly one row for the page`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const run = await runPhase2({ html: NORMAL_PAGE });
    expect(run.saves).toBe(1);
  });

  it(`${INV} (g) a real record of a page with nothing to analyse lets the dedicated visit be skipped`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const run = await runPhase2({ html: NORMAL_PAGE });
    expect(visitContextOf(run.detect.mock.calls[0]?.[4])).toEqual({
      webglAnimationSkip: { reason: "phase0_no_canvas_no_webgl_request" },
    });
  });

  it(`${INV} (g) a page that broke the hook never skips the visit, even with no canvas`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const run = await runPhase2({ html: HOOK_BREAKING_PAGE });
    expect(visitContextOf(run.detect.mock.calls[0]?.[4])).toBeUndefined();
  });

  it(`${INV} (g) no record (collection failed) never skips the visit`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const run = await runPhase2({ html: NORMAL_PAGE, breakHook: true });
    expect(visitContextOf(run.detect.mock.calls[0]?.[4])).toBeUndefined();
    expect(run.saves).toBe(0);
  });
});
