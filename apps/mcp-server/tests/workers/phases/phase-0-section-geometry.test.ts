// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0: セクションの実測（ADR-0056）を state に渡し、番号付き HTML は保存に出さない。
 * Phase 0 hands section geometry (ADR-0056) to the state and never persists numbered HTML.
 */
import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { processIngestPhase } from "../../../src/workers/phases/phase-0-ingest";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import type { SectionGeometry } from "../../../src/services/section/section-geometry";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";

const REQUESTED_ID = "01234567-89ab-7def-8123-456789abcdef";
const ACTUAL_ID = "fedcba98-7654-7210-bedc-ba9876543210";
const NUMBERED_HTML = `<html><head><title>T</title></head><body ${PART_PID_ATTR}="0"><section ${PART_PID_ATTR}="1"><h1>Hi</h1></section></body></html>`;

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

function createPhaseContext(): PhaseContext {
  return {
    job: {
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as never,
    options: {},
    url: "https://example.com/page",
    webPageId: REQUESTED_ID,
    effectiveToken: "test-token",
    effectiveLockDuration: 30_000,
    statusTracker: { startPhase: vi.fn(), completePhase: vi.fn() } as never,
  };
}

function deps(ingestResult: Record<string, unknown>): {
  ingest: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  value: Parameters<typeof processIngestPhase>[2];
} {
  const ingest = vi.fn().mockResolvedValue({ success: true, ...ingestResult });
  const upsert = vi.fn().mockResolvedValue({ id: ACTUAL_ID });
  return {
    ingest,
    upsert,
    value: {
      pageIngestAdapter: {
        ingest,
        getSharedBrowser: vi.fn().mockResolvedValue({ isConnected: () => true } as Browser),
      },
      prisma: { webPage: { upsert } },
    } as never,
  };
}

const GEOMETRY: SectionGeometry = {
  viewport: { width: 1440, height: 900 },
  documentHeight: 1200,
  elements: new Map([[1, { x: 0, y: 0, width: 1440, height: 600 }]]),
};

describe("Phase 0 section geometry (ADR-0056)", () => {
  it("always asks the ingest for section geometry, independent of part live geometry", async () => {
    const d = deps({ html: "<html><body>x</body></html>" });
    await processIngestPhase(createPipelineState(), createPhaseContext(), d.value);
    expect(d.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ captureSectionGeometry: true })
    );
  });

  it("keeps numbered HTML for layout only and strips it everywhere else", async () => {
    const state = createPipelineState();
    const d = deps({ html: NUMBERED_HTML, sectionGeometry: GEOMETRY });
    await processIngestPhase(state, createPhaseContext(), d.value);

    expect(state.sectionGeometry).toBe(GEOMETRY);
    expect(state.layoutHtml).toBe(NUMBERED_HTML);
    expect(state.partGeometry ?? null).toBeNull();
    expect(state.html).not.toContain(PART_PID_ATTR);
    // 保存する HTML にも番号は無い / the persisted HTML carries no pid
    expect(JSON.stringify(d.upsert.mock.calls)).not.toContain(PART_PID_ATTR);
  });

  it("leaves the state untouched without any geometry", async () => {
    const state = createPipelineState();
    const d = deps({ html: "<html><body>x</body></html>" });
    await processIngestPhase(state, createPhaseContext(), d.value);
    expect(state.sectionGeometry ?? null).toBeNull();
    expect(state.layoutHtml ?? null).toBeNull();
  });
});
