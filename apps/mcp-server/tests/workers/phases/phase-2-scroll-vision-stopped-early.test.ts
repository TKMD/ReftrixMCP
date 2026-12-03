// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 2.5 のスクロール Vision が連続タイムアウトで残りを打ち切ったとき、それがジョブ結果
 * (`results.layout.scrollVisionStoppedEarly`) に載り、page.getJobStatus の出力スキーマを通ることを確かめる。
 *
 * When Phase 2.5 scroll vision skips its remaining captures after consecutive timeouts, the stop
 * reaches the job result (`results.layout.scrollVisionStoppedEarly`) and passes the
 * page.getJobStatus output schema.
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

// Phase 2.5 finds Ollama ready without probing the GPU (no nvidia-smi, no network).
// Phase 2.5 は GPU を調べずに Ollama を ready とみなす（nvidia-smi もネットワークも使わない）。
vi.mock("../../../src/services/vision/ollama-readiness-probe", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  class ReadyProbe {
    check(): Promise<unknown> {
      return Promise.resolve({ ready: true });
    }
  }
  return { ...actual, OllamaReadinessProbe: ReadyProbe };
});

import {
  processMotionPhase,
  type MotionPhaseDeps,
} from "../../../src/workers/phases/phase-2-motion";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import type { ScrollVisionResult } from "../../../src/services/vision/scroll-vision.analyzer";
import { jobResultSummarySchema } from "../../../src/tools/page/output.schemas";

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

function createState(): PipelineState {
  return {
    actualWebPageId: PAGE_ID,
    completedPhases: [],
    failedPhases: [],
    results: { layout: { sectionsDetected: 3, visionUsed: false } },
    layoutResultForNarrative: null,
    scrollVisionSaveResult: null,
    scrollVisionResultForEmbedding: null,
    scrollVisionCapturesForDeferred: [
      {
        scrollY: 0,
        sectionIndex: 0,
        screenshot: Buffer.alloc(4),
        viewportHeight: 900,
        timestamp: 0,
      },
    ],
  } as unknown as PipelineState;
}

function createContext(): PhaseContext {
  return {
    job: {
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as never,
    options: { features: { motion: false } } as never,
    url: "https://example.com/page",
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

function visionResult(extra: Partial<ScrollVisionResult> = {}): ScrollVisionResult {
  return {
    analyses: [],
    scrollTriggeredAnimations: [],
    totalProcessingTimeMs: 1,
    captureCount: 6,
    analyzedCount: 1,
    visionModelUsed: "llama3.2-vision",
    ...extra,
  };
}

function createDeps(result: ScrollVisionResult): MotionPhaseDeps {
  return {
    analyzeScrollCaptures: vi.fn().mockResolvedValue(result),
    captureScrollPositions: vi.fn(),
    defaultDetectMotion: vi.fn(),
    saveMotionPatterns: vi.fn(),
    saveJsAnimationPatterns: vi.fn(),
    saveScrollVisionResults: vi.fn(),
    saveFrameAnalysisToDb: vi.fn(),
    gpuResourceManager: { acquireForVision: vi.fn().mockResolvedValue("acquired") },
    pageIngestAdapter: { close: vi.fn().mockResolvedValue(undefined) },
    prisma: {},
  } as unknown as MotionPhaseDeps;
}

const BROWSER = {} as Browser;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Phase 2.5 scroll vision stop in the job result", () => {
  it("copies stoppedEarly into results.layout and the output schema keeps it", async () => {
    const stoppedEarly = { reason: "consecutive_timeouts" as const, skippedCaptures: 3 };
    const state = createState();

    await processMotionPhase(
      state,
      createContext(),
      BROWSER,
      createDeps(visionResult({ stoppedEarly }))
    );

    expect(state.results?.layout?.scrollVisionAnalyzed).toBe(true);
    expect(state.results?.layout?.scrollVisionStoppedEarly).toEqual(stoppedEarly);
    const parsed = jobResultSummarySchema.parse({
      webPageId: PAGE_ID,
      success: true,
      partialSuccess: false,
      completedPhases: ["layout"],
      failedPhases: [],
      results: { layout: state.results?.layout },
    });
    expect(parsed.results?.layout?.scrollVisionStoppedEarly).toEqual(stoppedEarly);
  });

  it("leaves results.layout without the field when every capture was analysed", async () => {
    const state = createState();

    await processMotionPhase(state, createContext(), BROWSER, createDeps(visionResult()));

    expect(state.results?.layout?.scrollVisionAnalyzed).toBe(true);
    expect(state.results?.layout).not.toHaveProperty("scrollVisionStoppedEarly");
  });

  it("rejects an unknown stop reason in the output schema", () => {
    const result = jobResultSummarySchema.safeParse({
      webPageId: PAGE_ID,
      success: true,
      partialSuccess: false,
      completedPhases: ["layout"],
      failedPhases: [],
      results: {
        layout: {
          sectionsDetected: 1,
          visionUsed: false,
          scrollVisionStoppedEarly: { reason: "other", skippedCaptures: 1 },
        },
      },
    });
    expect(result.success).toBe(false);
  });
});
