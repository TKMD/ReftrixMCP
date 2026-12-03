// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 4 は Narrative に、ページの実際の色の根拠（`visualFeatures`、スクリーンショットから決定論的に
 * 抽出した色・テーマ）を渡す。以前は Vision API の `visionFeatures` を誤って渡していたため、
 * Vision が使えないときの色彩印象が何にも基づかず、どのページも同じ既定値になった。
 *
 * Phase 4 hands Narrative the page's actual colour evidence (`visualFeatures`: colours / theme
 * extracted deterministically from the screenshot). It used to pass the Vision API's `visionFeatures`
 * by mistake, so without Vision the colour impression rested on nothing and every page got the same
 * default.
 */
import { describe, expect, it, vi } from "vitest";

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
  processNarrativePhase,
  type NarrativePhaseDeps,
} from "../../../src/workers/phases/phase-4-narrative";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import type { NarrativeHandlerInput } from "../../../src/tools/page/handlers/types";

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

const VISUAL_FEATURES = {
  colors: {
    dominant: ["#0a3d2a"],
    accent: ["#f2c94c"],
    palette: [{ color: "#0a3d2a", percentage: 60 }],
    source: "deterministic",
    confidence: 0.95,
  },
};
const VISION_FEATURES = { success: true, features: [{ type: "layout_structure" }] };

function state(): PipelineState {
  return {
    actualWebPageId: PAGE_ID,
    normalizedUrl: "https://example.com/page",
    completedPhases: [],
    failedPhases: [],
    results: {},
    layoutResultForNarrative: {
      sections: [],
      sectionCount: 0,
      visualFeatures: VISUAL_FEATURES,
      visionFeatures: VISION_FEATURES,
      cssVariables: { variables: [], clampValues: [], calcExpressions: [] },
      externalCssContent: "body{color:#000}",
    },
    sectionSaveResult: null,
    motionSaveResult: null,
    jsSaveResult: null,
    bgSaveResult: null,
    motionResultForEmbedding: null,
    jsAnimationsForEmbedding: null,
    scrollVisionSaveResult: null,
    scrollVisionResultForEmbedding: null,
    scrollVisionCapturesForDeferred: null,
    html: "<html><body>x</body></html>",
    screenshotBase64: undefined,
    narrativePreDisabled: false,
    visionPreDisabled: false,
    memoryAborted: false,
  } as never;
}

function ctx(): PhaseContext {
  return {
    job: {
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
      extendLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    options: { narrativeOptions: { enabled: true }, responsiveOptions: { enabled: false } },
    url: "https://example.com/page",
    webPageId: PAGE_ID,
    effectiveToken: "t",
    effectiveLockDuration: 30_000,
    statusTracker: {
      startPhase: vi.fn(),
      completePhase: vi.fn(),
      failPhase: vi.fn(),
      skipPhase: vi.fn(),
    } as never,
  } as never;
}

describe("Phase 4 narrative evidence", () => {
  it("passes visualFeatures (not visionFeatures), cssVariables and the external CSS", async () => {
    let seen: NarrativeHandlerInput | undefined;
    const deps = {
      handleNarrativeAnalysis: vi.fn(async (input: NarrativeHandlerInput) => {
        seen = input;
        return {
          success: true,
          narrative: { worldView: { moodCategory: "organic" }, confidence: 0.7 },
        };
      }),
    } as unknown as NarrativePhaseDeps;

    await processNarrativePhase(state(), ctx(), deps);

    expect(seen).toBeDefined();
    const existing = seen!.existingAnalysis as { visualFeatures?: unknown; cssVariables?: unknown };
    expect(existing.visualFeatures).toBe(VISUAL_FEATURES);
    expect(existing.visualFeatures).not.toBe(VISION_FEATURES);
    expect(existing.cssVariables).toBeDefined();
    expect(seen!.externalCss).toBe("body{color:#000}");
    expect(seen!.html).toContain("<body>");
  });

  it("omits visualFeatures when the layout result has none", async () => {
    let seen: NarrativeHandlerInput | undefined;
    const s = state();
    delete s.layoutResultForNarrative?.visualFeatures;
    const deps = {
      handleNarrativeAnalysis: vi.fn(async (input: NarrativeHandlerInput) => {
        seen = input;
        return { success: true, narrative: { worldView: { moodCategory: "organic" } } };
      }),
    } as unknown as NarrativePhaseDeps;

    await processNarrativePhase(s, ctx(), deps);
    expect(seen!.existingAnalysis).not.toHaveProperty("visualFeatures");
  });
});
