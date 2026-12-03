// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-MOTION-PHASE-DEADLINE-001 (large-page)
 *
 * Phase 2 の motion 検出には motionTimeout（既定 180 秒、最大 600 秒）の締め切りが効く。検出が
 * 返らなくても motion を失敗にして段を終え、共有ブラウザを閉じる（残った evaluate を止める）。
 * 2026-11-23 の開発環境の再解析で、返らない検出のために page.analyze が約 5 時間止まった
 * （lock は延長され続け、stall recovery も気付かなかった）。
 *
 * Phase 2's motion detection is bound by motionTimeout (180 s default, 600 s at most). A detection
 * that never returns fails the motion phase, the phase ends, and the shared browser is closed
 * (aborting the pending evaluate). In the 2026-11-23 dev re-analysis a never-returning detection
 * held page.analyze for about 5 hours while the lock kept being extended.
 *
 * P0 standing regression. `.skip()` / `.todo()` are prohibited.
 */
import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";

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
import {
  processMotionPhase,
  type MotionPhaseDeps,
} from "../../../../src/workers/phases/phase-2-motion";
import type { PhaseContext, PipelineState } from "../../../../src/workers/phases/types";
import { MOTION_DETECTION_TIMEOUT_CAP_MS } from "../../../../src/workers/phases/phase-time-caps";

const INV = "INV-MOTION-PHASE-DEADLINE-001";
const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

function initialState(): PipelineState {
  return {
    actualWebPageId: PAGE_ID,
    normalizedUrl: "https://fixture.reftrix.test/motion-deadline",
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
    html: "<html><body></body></html>",
    screenshotBase64: undefined,
    narrativePreDisabled: false,
    visionPreDisabled: false,
    memoryAborted: false,
  } as PipelineState;
}

function context(timeoutMs: number): PhaseContext {
  return {
    job: {
      id: "inv-motion-phase-deadline",
      updateProgress: vi.fn().mockResolvedValue(undefined),
      extendLock: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as unknown as PhaseContext["job"],
    options: { motionOptions: { timeout: timeoutMs } } as PhaseContext["options"],
    url: "https://fixture.reftrix.test/motion-deadline",
    webPageId: PAGE_ID,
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

function deps(detect: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>): MotionPhaseDeps {
  const delegate = {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    create: vi.fn().mockResolvedValue({ id: "row" }),
  };
  return {
    captureScrollPositions: vi.fn(),
    defaultDetectMotion: detect,
    analyzeScrollCaptures: vi.fn(),
    saveMotionPatterns: vi.fn(),
    saveJsAnimationPatterns: vi.fn(),
    saveScrollVisionResults: vi.fn(),
    saveFrameAnalysisToDb: vi.fn(),
    gpuResourceManager: {},
    pageIngestAdapter: { close },
    prisma: {
      motionAnalysisResult: delegate,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ motionAnalysisResult: delegate, $executeRaw: vi.fn().mockResolvedValue(0) })
      ),
    },
  } as unknown as MotionPhaseDeps;
}

describe(INV, () => {
  it(`${INV}: a detection that never returns fails the motion phase at motionTimeout and the shared browser is closed`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const state = initialState();
    let resolveLate: (value: unknown) => void = () => undefined;
    const detect = vi.fn(() => new Promise((resolve) => (resolveLate = resolve)));
    const close = vi.fn().mockResolvedValue(undefined);
    const ctx = context(50);
    const started = Date.now();
    await processMotionPhase(state, ctx, {} as Browser, deps(detect, close));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(state.failedPhases).toContain("motion");
    expect(state.completedPhases).not.toContain("motion");
    // 失敗の理由は締め切り / the failure is the deadline, not another error
    const failPhase = ctx.statusTracker.failPhase as unknown as ReturnType<typeof vi.fn>;
    expect(failPhase).toHaveBeenCalledWith("motion", expect.stringMatching(/timed out after 50ms/));
    // close は motion の失敗の後 / close comes after the motion failure
    expect(close.mock.invocationCallOrder[0]).toBeGreaterThan(
      failPhase.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
    // 締め切りの後で検出が返っても state に載らない / a late result never reaches the state
    resolveLate({ patterns: [{ id: "late" }], js_animations: { totalDetected: 0 } });
    await new Promise((r) => setTimeout(r, 0));
    expect(state.motionResultForEmbedding).toBeNull();
    // 締め切りで検出に渡した信号が abort される（検出が裏で続かない）
    // The signal handed to the detection is aborted at the deadline (it does not keep running)
    const firstCall = detect.mock.calls[0] as unknown[] | undefined;
    const extendedContext = firstCall?.[4] as { abortSignal?: AbortSignal } | undefined;
    expect(extendedContext?.abortSignal?.aborted).toBe(true);
  });

  // motionTimeout は最大 600 秒に頭打ち（users-guide の「最大 600 秒」）。上を渡しても検出と締め切りは 600 秒
  // motionTimeout is capped at 600 s (users-guide "600 s at most"); a larger value still yields 600 s
  it(`${INV}: a motionTimeout above the cap is clamped to ${MOTION_DETECTION_TIMEOUT_CAP_MS}ms for the detection options`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    expect(MOTION_DETECTION_TIMEOUT_CAP_MS).toBe(600_000);
    const detect = vi.fn().mockResolvedValue({ patterns: [], js_animations: { totalDetected: 0 } });
    const close = vi.fn().mockResolvedValue(undefined);
    await processMotionPhase(
      initialState(),
      context(MOTION_DETECTION_TIMEOUT_CAP_MS * 10),
      {} as Browser,
      deps(detect, close)
    );
    const firstCall = detect.mock.calls[0] as unknown[] | undefined;
    const detectionOptions = firstCall?.[2] as
      | { timeout?: number; video_options?: { timeout?: number } }
      | undefined;
    expect(detectionOptions?.timeout).toBe(MOTION_DETECTION_TIMEOUT_CAP_MS);
    expect(detectionOptions?.video_options?.timeout).toBe(MOTION_DETECTION_TIMEOUT_CAP_MS);
  });

  it(`${INV}: with a motionTimeout above the cap the phase deadline fires at ${MOTION_DETECTION_TIMEOUT_CAP_MS}ms, not later`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const state = initialState();
      const detect = vi.fn(() => new Promise(() => undefined));
      const close = vi.fn().mockResolvedValue(undefined);
      const ctx = context(MOTION_DETECTION_TIMEOUT_CAP_MS * 10);
      const failPhase = ctx.statusTracker.failPhase as unknown as ReturnType<typeof vi.fn>;
      const pending = processMotionPhase(state, ctx, {} as Browser, deps(detect, close));
      await vi.advanceTimersByTimeAsync(MOTION_DETECTION_TIMEOUT_CAP_MS - 1);
      expect(failPhase).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(failPhase).toHaveBeenCalledWith(
        "motion",
        expect.stringMatching(new RegExp(`timed out after ${MOTION_DETECTION_TIMEOUT_CAP_MS}ms`))
      );
      expect(state.failedPhases).toContain("motion");
      const extendedContext = (detect.mock.calls[0] as unknown[] | undefined)?.[4] as
        | { abortSignal?: AbortSignal }
        | undefined;
      expect(extendedContext?.abortSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it(`${INV}: a detection that returns in time completes the motion phase`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const state = initialState();
    const detect = vi.fn().mockResolvedValue({ patterns: [], js_animations: { totalDetected: 0 } });
    const close = vi.fn().mockResolvedValue(undefined);
    await processMotionPhase(state, context(5_000), {} as Browser, deps(detect, close));
    expect(state.failedPhases).not.toContain("motion");
    expect(state.completedPhases).toContain("motion");
  });
});
