// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0: `web_pages.title` / `description` の保存と、パーツ style の測定の依頼・受け渡し。
 * Phase 0 persists the page title / description (sanitized, capped) and asks for / hands over the
 * part computed styles.
 *
 * 2026-11-09 の検証: page.analyze 後に全ページの `title` / `description` が空だった（upsert が常に
 * null を書いていた）。パーツの `computed_styles` が 573 / 663 件空だった（パーツ実測が無効の既定では
 * style を測る経路が無かった）。
 */
import { describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";
import { processIngestPhase } from "../../../src/workers/phases/phase-0-ingest";
import type { PipelineState, PhaseContext } from "../../../src/workers/phases/types";
import type { PartStylesMap } from "../../../src/services/part/part-style-capture";
import {
  PAGE_DESCRIPTION_MAX_CHARS,
  PAGE_TITLE_MAX_CHARS,
} from "../../../src/utils/page-meta-text";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";

const REQUESTED_ID = "01234567-89ab-7def-8123-456789abcdef";
const ACTUAL_ID = "fedcba98-7654-7210-bedc-ba9876543210";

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

describe("Phase 0 persists the page title and description", () => {
  it("writes the sanitized title and description on create and update", async () => {
    const d = deps({
      html: "<html><body>x</body></html>",
      metadata: {
        title: "  Stay <b>Worker</b> | Home\u0000 ",
        description: "Find a place to work",
      },
    });
    await processIngestPhase(createPipelineState(), createPhaseContext(), d.value);

    const args = d.upsert.mock.calls[0]![0] as {
      create: { title: string | null; description: string | null };
      update: { title?: string; description?: string };
    };
    expect(args.create.title).toBe("Stay Worker | Home");
    expect(args.create.description).toBe("Find a place to work");
    expect(args.update.title).toBe("Stay Worker | Home");
    expect(args.update.description).toBe("Find a place to work");
  });

  it("caps the stored length", async () => {
    const d = deps({
      html: "<html><body>x</body></html>",
      metadata: { title: "T".repeat(5_000), description: "D".repeat(50_000) },
    });
    await processIngestPhase(createPipelineState(), createPhaseContext(), d.value);
    const args = d.upsert.mock.calls[0]![0] as {
      create: { title: string; description: string };
    };
    expect(args.create.title.length).toBeLessThanOrEqual(PAGE_TITLE_MAX_CHARS);
    expect(args.create.description.length).toBeLessThanOrEqual(PAGE_DESCRIPTION_MAX_CHARS);
  });

  it("ignores values the page returned that are not strings, and keeps the old title on update", async () => {
    const d = deps({
      html: "<html><body>x</body></html>",
      metadata: { title: { evil: true }, description: 42 },
    });
    await processIngestPhase(createPipelineState(), createPhaseContext(), d.value);
    const args = d.upsert.mock.calls[0]![0] as {
      create: { title: string | null; description: string | null };
      update: Record<string, unknown>;
    };
    expect(args.create.title).toBeNull();
    expect(args.create.description).toBeNull();
    expect(args.update).not.toHaveProperty("title");
    expect(args.update).not.toHaveProperty("description");
  });
});

describe("Phase 0 and part computed styles", () => {
  it("asks the ingest to read part styles (works with part live geometry off)", async () => {
    const d = deps({ html: "<html><body>x</body></html>" });
    await processIngestPhase(createPipelineState(), createPhaseContext(), d.value);
    expect(d.ingest).toHaveBeenCalledWith(expect.objectContaining({ capturePartStyles: true }));
  });

  it("moves partStyles into the state, keeps numbered HTML for layout only, never persists a pid", async () => {
    const state = createPipelineState();
    const numbered = `<html><body ${PART_PID_ATTR}="0"><h1 ${PART_PID_ATTR}="1">Hi</h1></body></html>`;
    const styles: PartStylesMap = new Map([[1, { "font-size": "40px" }]]);
    const d = deps({ html: numbered, partStyles: styles });
    await processIngestPhase(state, createPhaseContext(), d.value);

    expect(state.partStyles).toBe(styles);
    expect(state.layoutHtml).toBe(numbered);
    expect(state.html).not.toContain(PART_PID_ATTR);
    expect(JSON.stringify(d.upsert.mock.calls)).not.toContain(PART_PID_ATTR);
  });
});
