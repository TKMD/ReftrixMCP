// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 は動きの記録（ADR-0057）を要求して state に渡し、Phase 2 はその要約を
 * `results.motion.live` に載せる。
 * Phase 0 requests live motion (ADR-0057) and hands it to the state; Phase 2 puts its summary
 * in `results.motion.live`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { processIngestPhase } from "../../../src/workers/phases/phase-0-ingest";
import { buildMotionPhaseResults } from "../../../src/workers/phases/phase-2-motion";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import {
  parseLiveMotionPayload,
  type LiveMotionInventory,
} from "../../../src/services/motion/live-motion-capture";

const REQUESTED_ID = "01234567-89ab-7def-8123-456789abcdef";

function createPipelineState(): PipelineState {
  return {
    actualWebPageId: REQUESTED_ID,
    normalizedUrl: "https://example.com/page",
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
  };
}

function createPhaseContext(options: Record<string, unknown> = {}): PhaseContext {
  return {
    job: {
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as never,
    options: options as never,
    url: "https://example.com/page",
    webPageId: REQUESTED_ID,
    effectiveToken: "test-token",
    effectiveLockDuration: 30_000,
    statusTracker: { startPhase: vi.fn(), completePhase: vi.fn() } as never,
  };
}

function deps(ingestResult: Record<string, unknown>): {
  ingest: ReturnType<typeof vi.fn>;
  value: Parameters<typeof processIngestPhase>[2];
} {
  const ingest = vi.fn().mockResolvedValue({
    success: true,
    html: "<html><body><h1>x</h1></body></html>",
    ...ingestResult,
  });
  return {
    ingest,
    value: {
      pageIngestAdapter: {
        ingest,
        getSharedBrowser: vi.fn().mockResolvedValue({ isConnected: () => true } as Browser),
      },
      prisma: { webPage: { upsert: vi.fn().mockResolvedValue({ id: REQUESTED_ID }) } },
    } as never,
  };
}

const INVENTORY: LiveMotionInventory = parseLiveMotionPayload({
  v: 1,
  hookIntact: true,
  sampledMs: 500,
  rafCalls: 0,
  intersectionObservers: 0,
  runningAnimations: 1,
  contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
  offscreen: { requested: {}, succeeded: {}, failed: {} },
  transferredToOffscreen: 0,
  trackedContexts: 0,
  offDomContexts: 0,
  canvases: { total: 0, listed: [] },
  videos: { total: 0, listed: [] },
  libraries: [{ id: "swiper", evidence: ["dom"], version: null, activity: null }],
  probe: { available: true, renderer: "SwiftShader" },
}) as LiveMotionInventory;

describe("Phase 0 live motion", () => {
  it("requests live motion when motion is enabled and stores the record", async () => {
    const state = createPipelineState();
    const d = deps({ liveMotion: INVENTORY });
    await processIngestPhase(state, createPhaseContext(), d.value);
    expect(d.ingest.mock.calls[0]?.[0]).toMatchObject({ captureLiveMotion: true });
    expect(state.liveMotion).toBe(INVENTORY);
  });

  it("does not request it when motion is disabled", async () => {
    const state = createPipelineState();
    const d = deps({});
    await processIngestPhase(state, createPhaseContext({ features: { motion: false } }), d.value);
    expect(d.ingest.mock.calls[0]?.[0]).toMatchObject({ captureLiveMotion: false });
    expect(state.liveMotion ?? null).toBeNull();
  });

  it("leaves the state empty when the adapter returned no record", async () => {
    const state = createPipelineState();
    await processIngestPhase(state, createPhaseContext(), deps({}).value);
    expect(state.liveMotion ?? null).toBeNull();
  });
});

// ADR-0057 Amendment 1: Phase 0 の WebGL の判定結果は捨てず、Phase 2 の判断に渡す
// ADR-0057 Amendment 1: the Phase 0 WebGL result is kept and handed to Phase 2's decision
describe("Phase 0 WebGL detection hand-off", () => {
  const DETECTION = {
    detected: true,
    canvasCount: 2,
    webgl1Count: 0,
    webgl2Count: 2,
    threeJsDetected: true,
    detectionTimeMs: 4,
  };

  it("moves the ingest WebGL detection into the state", async () => {
    const state = createPipelineState();
    await processIngestPhase(
      state,
      createPhaseContext(),
      deps({ webglDetection: DETECTION }).value
    );
    expect(state.ingestWebglDetection).toEqual(DETECTION);
  });

  it("leaves it empty when the adapter reported none", async () => {
    const state = createPipelineState();
    await processIngestPhase(state, createPhaseContext(), deps({}).value);
    expect(state.ingestWebglDetection ?? null).toBeNull();
  });
});

describe("Phase 2 results.motion", () => {
  const motionResult = {
    patterns: [{}, {}],
    js_animations: { totalDetected: 3 },
    webgl_animation_summary: { totalPatterns: 0 },
  } as never;

  it("adds the live summary when Phase 0 recorded one", () => {
    const out = buildMotionPhaseResults(motionResult, INVENTORY);
    expect(out.patternsDetected).toBe(2);
    expect(out.jsAnimationsDetected).toBe(3);
    expect(out.webglAnimationsDetected).toBeUndefined();
    expect(out.live?.libraries).toEqual([{ id: "swiper", evidence: ["dom"] }]);
    expect(out.live?.webgl.observability).toBe("software");
  });

  it("omits live when there is no record", () => {
    const out = buildMotionPhaseResults(motionResult, null);
    expect(out).not.toHaveProperty("live");
  });
});

// ADR-0057 Amendment 3: 時間をおいた画面の差分と、opt-in の GPU mode
// ADR-0057 Amendment 3: the timed frame-diff and the opt-in GPU mode
const FRAME_DIFF = {
  frames: 3,
  intervalMs: 300,
  elapsedMs: 900,
  viewport: { width: 1280, height: 800 },
  changedRatio: 0.12,
  changed: true,
  bbox: { x: 0, y: 300, width: 1200, height: 200 },
  escalated: false,
  spanMs: 600,
};

describe("Phase 0 frame-diff", () => {
  it("requests the frame-diff when motion is enabled and stores it", async () => {
    const state = createPipelineState();
    const d = deps({ frameDiff: FRAME_DIFF });
    await processIngestPhase(state, createPhaseContext(), d.value);
    expect(d.ingest.mock.calls[0]?.[0]).toMatchObject({ captureFrameDiff: true });
    expect(state.liveMotionFrameDiff).toEqual(FRAME_DIFF);
  });

  it("does not request it when motion is disabled", async () => {
    const state = createPipelineState();
    const d = deps({});
    await processIngestPhase(state, createPhaseContext({ features: { motion: false } }), d.value);
    expect(d.ingest.mock.calls[0]?.[0]).toMatchObject({ captureFrameDiff: false });
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
  });

  it("leaves the state empty when the adapter returned no frame-diff", async () => {
    const state = createPipelineState();
    await processIngestPhase(state, createPhaseContext(), deps({}).value);
    expect(state.liveMotionFrameDiff ?? null).toBeNull();
  });
});

const GPU_OBSERVATION = {
  observability: "hardware" as const,
  contextsRequested: 1,
  contextsSucceeded: 1,
  contextsFailed: 0,
  notObservableHeadless: false,
  reasons: [],
  elapsedMs: 2_000,
};

describe("Phase 0 GPU mode (opt-in)", () => {
  const WEBGL_INVENTORY: LiveMotionInventory = {
    ...INVENTORY,
    webgl: { ...INVENTORY.webgl, contextsRequested: 1, contextsFailed: 1 },
  };

  function withGpu(
    ingestResult: Record<string, unknown>,
    observe: ReturnType<typeof vi.fn>
  ): Parameters<typeof processIngestPhase>[2] {
    return { ...deps(ingestResult).value, observeLiveMotionGpu: observe } as never;
  }

  afterEach(() => vi.unstubAllEnvs());

  it("never observes by default, even for a page that used WebGL", async () => {
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    const state = createPipelineState();
    await processIngestPhase(
      state,
      createPhaseContext(),
      withGpu({ liveMotion: WEBGL_INVENTORY }, observe)
    );
    expect(observe).not.toHaveBeenCalled();
    expect(state.liveMotionGpu ?? null).toBeNull();
  });

  it("observes with the page URL and the ingest viewport when enabled and WebGL was involved", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    const state = createPipelineState();
    await processIngestPhase(
      state,
      createPhaseContext(),
      withGpu(
        {
          liveMotion: WEBGL_INVENTORY,
          viewportInfo: { viewportWidth: 1440, viewportHeight: 900 },
        },
        observe
      )
    );
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]?.[0]).toBe("https://example.com/page");
    expect(observe.mock.calls[0]?.[1]).toMatchObject({ viewport: { width: 1440, height: 900 } });
    expect(state.liveMotionGpu).toEqual(GPU_OBSERVATION);
  });

  it("hands the ingest deadline (the job timeout, default 60 s) to the observation so it cannot outlive the job", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    const before = Date.now();
    await processIngestPhase(
      createPipelineState(),
      createPhaseContext(),
      withGpu({ liveMotion: WEBGL_INVENTORY }, observe)
    );
    const deadlineAt = observe.mock.calls[0]?.[1]?.deadlineAt as number;
    expect(deadlineAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("derives the deadline from options.timeout", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    const before = Date.now();
    await processIngestPhase(
      createPipelineState(),
      createPhaseContext({ timeout: 20_000 }),
      withGpu({ liveMotion: WEBGL_INVENTORY }, observe)
    );
    const deadlineAt = observe.mock.calls[0]?.[1]?.deadlineAt as number;
    expect(deadlineAt).toBeGreaterThanOrEqual(before + 20_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 20_000);
  });

  it("skips the observation when the record shows no WebGL involvement", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    await processIngestPhase(
      createPipelineState(),
      createPhaseContext(),
      withGpu({ liveMotion: INVENTORY }, observe)
    );
    expect(observe).not.toHaveBeenCalled();
  });

  it("skips it when motion is disabled", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockResolvedValue(GPU_OBSERVATION);
    await processIngestPhase(
      createPipelineState(),
      createPhaseContext({ features: { motion: false } }),
      withGpu({ liveMotion: WEBGL_INVENTORY }, observe)
    );
    expect(observe).not.toHaveBeenCalled();
  });

  it("never fails Phase 0 when the observer throws (fail-open)", async () => {
    vi.stubEnv("LIVE_MOTION_GPU_MODE", "true");
    const observe = vi.fn().mockRejectedValue(new Error("gpu exploded (injected)"));
    const state = createPipelineState();
    await processIngestPhase(
      state,
      createPhaseContext(),
      withGpu({ liveMotion: WEBGL_INVENTORY }, observe)
    );
    expect(state.completedPhases).toContain("ingest");
    expect(state.liveMotionGpu ?? null).toBeNull();
  });
});

describe("Phase 2 results.motion: frame-diff and GPU observation", () => {
  const motionResult = {
    patterns: [],
    js_animations: { totalDetected: 0 },
    webgl_animation_summary: { totalPatterns: 0 },
  } as never;

  it("carries the frame-diff even when there is no live record", () => {
    const out = buildMotionPhaseResults(motionResult, null, undefined, { frameDiff: FRAME_DIFF });
    expect(out.frameDiff).toEqual(FRAME_DIFF);
    expect(out).not.toHaveProperty("live");
    expect(out).not.toHaveProperty("liveGpu");
  });

  it("carries the GPU observation as liveGpu", () => {
    const out = buildMotionPhaseResults(motionResult, INVENTORY, undefined, {
      gpu: GPU_OBSERVATION,
    });
    expect(out.liveGpu).toEqual(GPU_OBSERVATION);
    expect(out).not.toHaveProperty("frameDiff");
  });

  it("is unchanged for callers that pass no extras", () => {
    const out = buildMotionPhaseResults(motionResult, INVENTORY);
    expect(out).not.toHaveProperty("frameDiff");
    expect(out).not.toHaveProperty("liveGpu");
  });
});
