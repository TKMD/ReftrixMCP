// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 2 は Phase 0 の動きの記録（ADR-0057）を `motion_analysis_results` に保存し、記録が
 * 「canvas も WebGL の要求も 3D ライブラリも無い」ことを示すときだけ WebGL 検出用の専用ブラウザでの
 * アクセスを省く（ADR-0057 Amendment 1）。Motion が失敗しても記録は保存される。
 *
 * Phase 2 persists the Phase 0 live-motion record (ADR-0057) into `motion_analysis_results` and
 * skips the dedicated WebGL-animation browser visit only when the record shows no canvas, no WebGL
 * request and no 3D library (ADR-0057 Amendment 1). The record is saved even when Motion fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";

vi.mock("../../../src/workers/phases/types", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    extendJobLock: vi.fn().mockResolvedValue(undefined),
    tryGarbageCollect: vi.fn(),
    unloadOllamaVisionModel: vi.fn().mockResolvedValue(undefined),
  };
});

import {
  processMotionPhase,
  type MotionPhaseDeps,
} from "../../../src/workers/phases/phase-2-motion";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import { jobResultSummarySchema } from "../../../src/tools/page/output.schemas";
import {
  parseLiveMotionPayload,
  type LiveMotionInventory,
} from "../../../src/services/motion/live-motion-capture";

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";
const URL_UNDER_TEST = "https://example.com/page";

function inventory(overrides: Record<string, unknown> = {}): LiveMotionInventory {
  const inv = parseLiveMotionPayload({
    v: 1,
    hookIntact: true,
    sampledMs: 500,
    rafCalls: 0,
    intersectionObservers: 0,
    runningAnimations: 0,
    contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
    offscreen: { requested: {}, succeeded: {}, failed: {} },
    transferredToOffscreen: 0,
    trackedContexts: 0,
    offDomContexts: 0,
    canvases: { total: 0, listed: [] },
    videos: { total: 0, listed: [] },
    libraries: [],
    probe: { available: true, renderer: "SwiftShader" },
    ...overrides,
  });
  if (inv === null) throw new Error("fixture failed validation");
  return inv;
}

const WITH_CANVAS = {
  canvases: {
    total: 1,
    listed: [
      {
        width: 800,
        height: 600,
        cssWidth: 800,
        cssHeight: 600,
        contextType: "webgl",
        visible: true,
      },
    ],
  },
};

function createState(extra: Partial<PipelineState> = {}): PipelineState {
  return {
    actualWebPageId: PAGE_ID,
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
    html: "<html></html>",
    screenshotBase64: undefined,
    narrativePreDisabled: false,
    visionPreDisabled: false,
    memoryAborted: false,
    ...extra,
  };
}

function createContext(options: Record<string, unknown> = {}): PhaseContext {
  return {
    job: {
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as never,
    options: options as never,
    url: URL_UNDER_TEST,
    webPageId: PAGE_ID,
    effectiveToken: "token",
    effectiveLockDuration: 30_000,
    statusTracker: {
      startPhase: vi.fn(),
      completePhase: vi.fn(),
      failPhase: vi.fn(),
      skipPhase: vi.fn(),
    } as never,
  };
}

interface Harness {
  deps: MotionPhaseDeps;
  order: string[];
  detect: ReturnType<typeof vi.fn>;
  created: Array<{ data: Record<string, unknown> }>;
}

function createHarness(
  options: { detect?: () => Promise<unknown>; failSave?: boolean } = {}
): Harness {
  const order: string[] = [];
  const created: Harness["created"] = [];
  const delegate = {
    deleteMany: vi.fn(async () => {
      order.push("delete-old-live-row");
      return { count: 0 };
    }),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      order.push("create-live-row");
      if (options.failSave) throw new Error("db down");
      created.push(args);
      return { id: "row" };
    }),
  };
  const prisma = {
    motionAnalysisResult: delegate,
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ motionAnalysisResult: delegate, $executeRaw: vi.fn().mockResolvedValue(0) })
    ),
  };
  const detect = vi.fn(async () => {
    order.push("detect-motion");
    return options.detect
      ? options.detect()
      : { patterns: [], js_animations: { totalDetected: 0 } };
  });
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
    prisma,
  } as unknown as MotionPhaseDeps;
  return { deps, order, detect, created };
}

const BROWSER = {} as Browser;

/**
 * 検出に渡した拡張 context から abort の信号を除いた残り（何も無ければ undefined）。
 * The extended context handed to the detection without its abort signal (undefined when empty).
 */
function visitContextOf(context: unknown): unknown {
  if (context === undefined || context === null) return undefined;
  const { abortSignal: _abortSignal, ...rest } = context as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function extendedContextOf(h: Harness): unknown {
  return visitContextOf(h.detect.mock.calls[0]?.[4]);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Phase 2 persists the live-motion record", () => {
  it("saves it before motion detection runs", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(h.order).toEqual(["delete-old-live-row", "create-live-row", "detect-motion"]);
    expect(h.created[0]?.data).toMatchObject({
      webPageId: PAGE_ID,
      resultType: "live_motion_inventory",
    });
  });

  it("saves it even when motion detection fails, and the failed result carries no summary", async () => {
    const h = createHarness({
      detect: async () => {
        throw new Error("detector crashed");
      },
    });
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(h.created).toHaveLength(1);
    expect(state.failedPhases).toContain("motion");
    expect(state.results?.motion).toBeUndefined();
  });

  it("does not save when motionOptions.saveToDb is false", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(
      state,
      createContext({ motionOptions: { saveToDb: false } }),
      BROWSER,
      h.deps
    );
    expect(h.created).toHaveLength(0);
    // 要約は結果に載る / the summary still reaches the result
    expect(state.results?.motion?.live).toBeDefined();
  });

  it("does not save when Phase 0 recorded nothing", async () => {
    const h = createHarness();
    await processMotionPhase(createState(), createContext(), BROWSER, h.deps);
    expect(h.created).toHaveLength(0);
    expect(h.order).toEqual(["detect-motion"]);
  });

  it("does not save when motion is disabled", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(
      state,
      createContext({ features: { motion: false } }),
      BROWSER,
      h.deps
    );
    expect(h.created).toHaveLength(0);
    expect(h.detect).not.toHaveBeenCalled();
  });

  it("keeps the job going when the save fails", async () => {
    const h = createHarness({ failSave: true });
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(state.completedPhases).toContain("motion");
    expect(state.failedPhases).not.toContain("motion");
    expect(state.results?.motion?.live).toBeDefined();
  });

  it("drops the in-memory record afterwards", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(state.liveMotion).toBeNull();
    expect(state.ingestWebglDetection ?? null).toBeNull();
  });
});

describe("Phase 2 WebGL animation visit", () => {
  it("tells the detector to skip the dedicated visit when the record shows nothing to analyse", async () => {
    const h = createHarness();
    await processMotionPhase(
      createState({ liveMotion: inventory() }),
      createContext(),
      BROWSER,
      h.deps
    );
    expect(extendedContextOf(h)).toEqual({
      webglAnimationSkip: { reason: "phase0_no_canvas_no_webgl_request" },
    });
  });

  it("passes no extended context when a canvas is present (behaviour unchanged)", async () => {
    const h = createHarness();
    await processMotionPhase(
      createState({ liveMotion: inventory(WITH_CANVAS) }),
      createContext(),
      BROWSER,
      h.deps
    );
    expect(extendedContextOf(h)).toBeUndefined();
  });

  it("passes no extended context without a record (behaviour unchanged)", async () => {
    const h = createHarness();
    await processMotionPhase(createState(), createContext(), BROWSER, h.deps);
    expect(extendedContextOf(h)).toBeUndefined();
  });

  it("uses the Phase 0 ingest WebGL result as a second source that can veto the skip", async () => {
    const h = createHarness();
    const state = createState({
      liveMotion: inventory(),
      ingestWebglDetection: {
        detected: true,
        canvasCount: 1,
        webgl1Count: 1,
        webgl2Count: 0,
        threeJsDetected: false,
        detectionTimeMs: 3,
      },
    });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(extendedContextOf(h)).toBeUndefined();
  });

  it("does not mark a skip when WebGL animation detection is turned off anyway", async () => {
    const h = createHarness();
    await processMotionPhase(
      createState({ liveMotion: inventory() }),
      createContext({ motionOptions: { detectWebglAnimations: false } }),
      BROWSER,
      h.deps
    );
    expect(extendedContextOf(h)).toBeUndefined();
  });
});

// M-2 (ADR-0057 Amendment 1 §6): ワーカーは検出の warnings を結果に載せないため、「アクセスを省いた」
// ジョブと「アクセスして 0 件」のジョブは results.motion.webglVisitSkipped で区別する。
// The worker drops detector warnings from the job result, so a skipped visit is told apart from a
// visit that found nothing by `results.motion.webglVisitSkipped`.
describe("Phase 2 results.motion.webglVisitSkipped", () => {
  it("is set with the reason when the dedicated visit was skipped", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(state.results?.motion?.webglVisitSkipped).toEqual({
      reason: "phase0_no_canvas_no_webgl_request",
    });
  });

  it("is absent when the visit happened (canvas present)", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory(WITH_CANVAS) });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(state.results?.motion).toBeDefined();
    expect(state.results?.motion).not.toHaveProperty("webglVisitSkipped");
  });

  it("is absent without a record", async () => {
    const h = createHarness();
    const state = createState();
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    expect(state.results?.motion).not.toHaveProperty("webglVisitSkipped");
  });

  it("is absent when WebGL animation detection is turned off", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(
      state,
      createContext({ motionOptions: { detectWebglAnimations: false } }),
      BROWSER,
      h.deps
    );
    expect(state.results?.motion).not.toHaveProperty("webglVisitSkipped");
  });

  it("survives the page.getJobStatus output schema, and a bad reason does not", async () => {
    const h = createHarness();
    const state = createState({ liveMotion: inventory() });
    await processMotionPhase(state, createContext(), BROWSER, h.deps);
    const summary = {
      webPageId: PAGE_ID,
      success: true,
      partialSuccess: false,
      completedPhases: ["motion"],
      failedPhases: [],
      results: { motion: state.results?.motion },
    };
    const parsed = jobResultSummarySchema.parse(summary);
    expect(parsed.results?.motion?.webglVisitSkipped).toEqual({
      reason: "phase0_no_canvas_no_webgl_request",
    });
    const bad = {
      ...summary,
      results: { motion: { ...state.results?.motion, webglVisitSkipped: { reason: "x" } } },
    };
    expect(jobResultSummarySchema.safeParse(bad).success).toBe(false);
  });
});
