// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — large-page domain
 *
 * INV-BACKFILL-RESIDUAL-TRANSIENT-RECAPTURE-020 (real DB): a section whose backfill dynamic-fallback
 * re-capture failed for a TRANSIENT reason carries a persisted, NON-terminal marker, so the page
 * converges instead of sitting `in_progress` until the hourly reconciliation misattributes it
 * `supervisor_restart_orphan` and the recovery cap settles it `failed` (ryohin-keikaku.jp: one
 * blank-crop section got HTTP 429 in every `section_visual` job; TPA decision 01a239e3,
 * ADR-0018 Amendment 13 addendum).
 *
 *   (a) A 429 re-capture marks the WHOLE batch `section_visual_recapture_transient`, no permanent
 *       marker; a navigated run with per-section skips splits transient / permanent.
 *   (b) After the marking (another category job later), `writeResidualBackfillStatus` routes a page
 *       whose ONLY pending rows carry a non-terminal marker to `skipped_fork_error`.
 *   (c) An unmarked pending row mixed in keeps `in_progress`.
 *   (d) A successful re-capture clears the marker (the row gets its vector, `vision_skip_reason`
 *       NULL); a later duplicate / permanent outcome overwrites the transient marker, the transient
 *       marker never overwrites a final one and is not re-written onto itself.
 *   (e) At the retry cap a page with truncated + transient rows ends `failed`, the truncated rows
 *       are expired, the transient rows keep their marker; truncated-only still ends `not_required`
 *       (INV-TRUNCATED-RETRY-BOUNDED-TERMINAL), transient-only ends `failed`.
 *   (f) Phase 5 proper (`backfillTerminalMarkers` false) writes no marker.
 *
 * 一時的な再キャプチャ失敗の section に、非終端の印を persisted で書き、ページを収束させる。
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const { captureMock, preprocessMock, embedMock, memoryMock } = vi.hoisted(() => ({
  captureMock: vi.fn(),
  preprocessMock: vi.fn(),
  embedMock: vi.fn(),
  memoryMock: vi.fn(),
}));
vi.mock("../../../../src/services/part/section-screenshot-fallback.service", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  captureSectionScreenshots: captureMock,
}));
vi.mock("../../../../src/utils/dinov2-section-preprocess", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  preprocessSectionForDinov2: preprocessMock,
}));
// The memory-pressure gate: delegates to the real check unless a test forces an abort.
vi.mock("../../../../src/workers/phases/types", async (orig) => {
  const actual = await orig<{ checkMemoryPressure: () => unknown }>();
  memoryMock.mockImplementation(() => actual.checkMemoryPressure());
  return { ...actual, checkMemoryPressure: memoryMock };
});
vi.mock("../../../../src/services/part/part-embedding.service", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  generateVisualEmbedding: embedMock,
}));

import { assertInvName } from "../_setup/inv-assert";
import {
  cleanupSeededWebPage,
  readSectionVisionState,
  seedMinimalWebPage,
  seedSectionEmbedding,
} from "./_fixtures/seed-large-page";
import { writeResidualBackfillStatus } from "../../../../src/workers/embedding-backfill-worker";
import { SECTION_VISUAL_RECAPTURE_TRANSIENT_REASON } from "../../../../src/workers/phases/types";
import {
  computeRemainingStatusWithPrisma,
  countNonTerminalMarkedPendingWithPrisma,
  resolveResidualBackfillStatus,
} from "../../../../src/services/backfill-status.helper";
import {
  markUnresolvedDynamicFallbackSections,
  processDynamicFallbackBatch,
  writeSectionVisionSkipReason,
  type DynamicFallbackBatchParams,
  type EmbeddingPhasePrismaClient,
  type SingleSectionVisualParams,
} from "../../../../src/workers/phases/phase-5-embedding";
import { reconcileStaleBackfillJobs } from "../../../../src/services/backfill-reconciliation.service";
import {
  AUDIT_LOG_CONSTANTS,
  bootstrapAuditLogServiceForScript,
  resetAuditLogService,
} from "../../../../src/services/audit-log.service";

const INV_NAME = "INV-BACKFILL-RESIDUAL-TRANSIENT-RECAPTURE-020";
const TRANSIENT = SECTION_VISUAL_RECAPTURE_TRANSIENT_REASON;
const IMG_HEIGHT = 1080;

const empty = { results: [], capturedCount: 0, skippedCount: 0, robotsDisallowed: false };

async function readPageStatus(prisma: PrismaClient, webPageId: string): Promise<string> {
  const row = await prisma.webPage.findUniqueOrThrow({
    where: { id: webPageId },
    select: { embeddingBackfillStatus: true },
  });
  return row.embeddingBackfillStatus;
}

describe(`${INV_NAME}: transient re-capture failures converge via a persisted non-terminal marker`, () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error(`[${INV_NAME}] DATABASE_URL not set by globalSetup (testcontainer)`);
    }
    const { PrismaClient: Client } = await import("@prisma/client");
    prisma = new Client({ datasources: { db: { url: process.env.DATABASE_URL } } });
    await prisma.$connect();
    // Persist the reconciliation's audit rows into the testcontainer DB.
    bootstrapAuditLogServiceForScript(prisma as never);
  });

  afterAll(async () => {
    resetAuditLogService();
    await prisma?.$disconnect().catch(() => undefined);
  });

  beforeEach(() => {
    assertInvName(expect.getState().currentTestName ?? "", INV_NAME);
    captureMock.mockReset();
    preprocessMock.mockReset();
    embedMock.mockReset();
    memoryMock.mockReset();
    // Default: the real memory check (the mock factory's delegate is reset above).
    memoryMock.mockReturnValue({
      shouldDegrade: false,
      shouldAbort: false,
      rssMb: 1,
      heapUsedMb: 1,
    });
  });

  /** Seed two sections (off-screen + in range) and run one backfill dynamic-fallback batch. */
  async function runBatch(
    webPageId: string,
    capture: (...args: unknown[]) => Promise<unknown>,
    sections: Array<{ sectionPatternId: string; sectionEmbeddingId: string }>,
    opts: {
      backfillTerminalMarkers?: boolean;
      sectionPositionMap?: DynamicFallbackBatchParams["sectionPositionMap"];
      recent?: DynamicFallbackBatchParams["recentSectionVisualEmbeddings"];
      db?: EmbeddingPhasePrismaClient;
    } = {}
  ): Promise<{
    marked: number;
    batchResult: Awaited<ReturnType<typeof processDynamicFallbackBatch>>;
  }> {
    captureMock.mockReset();
    captureMock.mockImplementation(capture);
    const db = opts.db ?? (prisma as unknown as EmbeddingPhasePrismaClient);
    const batchResult = await processDynamicFallbackBatch({
      dynamicFallbackSections: sections.map((s, i) => ({
        ...s,
        startY: i === 0 ? 1540 : 200,
        height: i === 0 ? 50 : 300,
      })),
      sectionFallbackCapturedCount: 0,
      sectionPositionMap: opts.sectionPositionMap ?? new Map(),
      url: `https://example.com/inv-020/${webPageId}`,
      job: { data: {} },
      params: {},
      dinov2Service: {},
      prisma: db,
      recentSectionVisualEmbeddings: opts.recent ?? [],
      duplicateThreshold: 0.995,
      maxRecentEmbeddings: 10,
      fallbackTimeoutMs: 1000,
    } as unknown as DynamicFallbackBatchParams);
    const marked = await markUnresolvedDynamicFallbackSections({
      prisma: db,
      backfillTerminalMarkers: opts.backfillTerminalMarkers ?? true,
      isTruncatedRun: true,
      imgHeight: IMG_HEIGHT,
      batchResult,
    });
    return { marked, batchResult };
  }

  async function seedTwo(webPageId: string): Promise<{
    offScreen: { sectionPatternId: string; sectionEmbeddingId: string };
    inRange: { sectionPatternId: string; sectionEmbeddingId: string };
  }> {
    const offScreen = await seedSectionEmbedding(prisma, webPageId, {
      positionIndex: 0,
      startY: 1540,
      height: 50,
    });
    const inRange = await seedSectionEmbedding(prisma, webPageId, {
      positionIndex: 1,
      startY: 200,
      height: 300,
    });
    return { offScreen, inRange };
  }

  const reason = async (id: string): Promise<string | null> =>
    (await readSectionVisionState(prisma, id)).visionSkipReason;

  it(`${INV_NAME}: (a) HTTP 429 marks the whole batch transient, no permanent marker`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      const { marked } = await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [
        offScreen,
        inRange,
      ]);
      expect(marked).toBe(2);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
      expect(await reason(inRange.sectionEmbeddingId)).toBe(TRANSIENT);
      // A second identical run does not re-write the marker (count not inflated).
      const again = await runBatch(webPageId, async () => ({ ...empty, httpStatus: 503 }), [
        offScreen,
        inRange,
      ]);
      expect(again.marked).toBe(0);
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (a) other transient shapes (not navigated, exception, memory / timeout skips) all mark transient`, async () => {
    const shapes: Array<(...args: unknown[]) => Promise<unknown>> = [
      async () => empty,
      async () => {
        throw new Error("browser context lease failed");
      },
      async (...args: unknown[]) => {
        const sections = (args[0] as { sections: Array<{ id: string }> }).sections;
        return {
          ...empty,
          navigated: true,
          skippedCount: sections.length,
          results: sections.map((s) => ({
            sectionId: s.id,
            screenshotBuffer: null,
            width: 0,
            height: 0,
            skipped: true,
            skipReason: "memory_pressure",
          })),
        };
      },
    ];
    for (const shape of shapes) {
      const { webPageId } = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "in_progress",
      });
      try {
        const { offScreen, inRange } = await seedTwo(webPageId);
        const { marked } = await runBatch(webPageId, shape, [offScreen, inRange]);
        expect(marked).toBe(2);
        expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
        expect(await reason(inRange.sectionEmbeddingId)).toBe(TRANSIENT);
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    }
  });

  it(`${INV_NAME}: (a) navigated — per-section reason splits transient (cumulative_timeout) and permanent (height_too_small)`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      const { marked } = await runBatch(
        webPageId,
        async (...args: unknown[]) => {
          const sections = (args[0] as { sections: Array<{ id: string; startY: number }> })
            .sections;
          return {
            ...empty,
            navigated: true,
            skippedCount: 2,
            results: sections.map((s) => ({
              sectionId: s.id,
              screenshotBuffer: null,
              width: 0,
              height: 0,
              skipped: true,
              skipReason: s.startY >= IMG_HEIGHT ? "cumulative_timeout" : "height_too_small",
            })),
          };
        },
        [offScreen, inRange]
      );
      expect(marked).toBe(2);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
      expect(await reason(inRange.sectionEmbeddingId)).toBe("section_visual_blank");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (b) a later category job routes a page whose only pending rows are non-terminally marked to skipped_fork_error`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [offScreen, inRange]);

      // The last category job of the same page (a different process in production) only has the
      // persisted marker to go on.
      const { finalStatus, pendingSnapshot } = await computeRemainingStatusWithPrisma(
        webPageId,
        prisma
      );
      expect(finalStatus).toBe("in_progress");
      expect(pendingSnapshot.section_visual).toBe(2);
      const marked = await countNonTerminalMarkedPendingWithPrisma(webPageId, prisma);
      expect(marked).toBe(2);
      expect(resolveResidualBackfillStatus(pendingSnapshot, marked)).toBe("skipped_fork_error");
      expect(await writeResidualBackfillStatus(webPageId, finalStatus, pendingSnapshot)).toBe(
        "skipped_fork_error"
      );
      expect(await readPageStatus(prisma, webPageId)).toBe("skipped_fork_error");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (c) an unmarked pending row mixed in keeps in_progress`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      await seedSectionEmbedding(prisma, webPageId, {
        positionIndex: 0,
        startY: 1540,
        visionSkipReason: TRANSIENT,
      });
      await seedSectionEmbedding(prisma, webPageId, { positionIndex: 1, startY: 0 });
      const { finalStatus, pendingSnapshot } = await computeRemainingStatusWithPrisma(
        webPageId,
        prisma
      );
      expect(pendingSnapshot.section_visual).toBe(2);
      expect(await countNonTerminalMarkedPendingWithPrisma(webPageId, prisma)).toBe(1);
      expect(await writeResidualBackfillStatus(webPageId, finalStatus, pendingSnapshot)).toBe(
        "in_progress"
      );
      expect(await readPageStatus(prisma, webPageId)).toBe("in_progress");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (d) a successful re-capture clears the marker; a final outcome overwrites it, the transient marker never overwrites a final one`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [offScreen, inRange]);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);

      // Retry job: the re-capture works for the off-screen section (a vector is generated) and
      // answers 403 (permanent) for the in-range one (the whole-batch 403 is permanent).
      preprocessMock.mockResolvedValue(Buffer.from("crop"));
      const vector = new Array<number>(768).fill(0);
      vector[0] = 1;
      embedMock.mockResolvedValue(vector);
      await runBatch(
        webPageId,
        async (...args: unknown[]) => {
          const sections = (args[0] as { sections: Array<{ id: string }> }).sections;
          return {
            ...empty,
            navigated: true,
            capturedCount: 1,
            results: sections.map((s) => ({
              sectionId: s.id,
              screenshotBuffer: s.id === offScreen.sectionPatternId ? Buffer.from("png") : null,
              width: 10,
              height: 10,
              skipped: s.id !== offScreen.sectionPatternId,
              skipReason: s.id !== offScreen.sectionPatternId ? "height_too_small" : undefined,
            })),
          };
        },
        [offScreen, inRange]
      );
      const off = await readSectionVisionState(prisma, offScreen.sectionEmbeddingId);
      expect(off).toEqual({ hasVision: true, visionSkipReason: null });
      // The transient marker was overwritten by the permanent outcome.
      expect(await reason(inRange.sectionEmbeddingId)).toBe("section_visual_blank");

      // A transient failure later never overwrites a final marker.
      await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [inRange]);
      expect(await reason(inRange.sectionEmbeddingId)).toBe("section_visual_blank");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (d) a DINOv2 failure after a good capture is transient`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen } = await seedTwo(webPageId);
      preprocessMock.mockResolvedValue(Buffer.from("crop"));
      embedMock.mockRejectedValue(new Error("onnx session failed"));
      const { marked } = await runBatch(
        webPageId,
        async (...args: unknown[]) => {
          const sections = (args[0] as { sections: Array<{ id: string }> }).sections;
          return {
            ...empty,
            navigated: true,
            capturedCount: 1,
            results: sections.map((s) => ({
              sectionId: s.id,
              screenshotBuffer: Buffer.from("png"),
              width: 10,
              height: 10,
              skipped: false,
            })),
          };
        },
        [offScreen]
      );
      expect(marked).toBe(1);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (f) Phase 5 proper (no backfill flag) writes no marker even on 429`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      const { marked } = await runBatch(
        webPageId,
        async () => ({ ...empty, httpStatus: 429 }),
        [offScreen, inRange],
        { backfillTerminalMarkers: false }
      );
      expect(marked).toBe(0);
      expect(await reason(offScreen.sectionEmbeddingId)).toBeNull();
      expect(await reason(inRange.sectionEmbeddingId)).toBeNull();
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (a) a memory-pressure abort marks the whole batch transient`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      memoryMock.mockReturnValue({
        shouldDegrade: true,
        shouldAbort: true,
        rssMb: 99999,
        heapUsedMb: 1,
      });
      const { marked } = await runBatch(webPageId, async () => {
        throw new Error("the capture must not run on a memory abort");
      }, [offScreen, inRange]);
      expect(captureMock).not.toHaveBeenCalled();
      expect(marked).toBe(2);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
      expect(await reason(inRange.sectionEmbeddingId)).toBe(TRANSIENT);
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (b) a dynamic-fallback duplicate overwrites a transient marker`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen } = await seedTwo(webPageId);
      await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [offScreen]);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);

      // The re-capture works, but its vector equals one already stored for the same section type.
      const vector = new Array<number>(768).fill(0);
      vector[0] = 1;
      preprocessMock.mockResolvedValue(Buffer.from("crop"));
      embedMock.mockResolvedValue(vector);
      const { marked } = await runBatch(
        webPageId,
        async (...args: unknown[]) => {
          const sections = (args[0] as { sections: Array<{ id: string }> }).sections;
          return {
            ...empty,
            navigated: true,
            capturedCount: 1,
            results: sections.map((x) => ({
              sectionId: x.id,
              screenshotBuffer: Buffer.from("png"),
              width: 10,
              height: 10,
              skipped: false,
            })),
          };
        },
        [offScreen],
        {
          sectionPositionMap: new Map([
            [offScreen.sectionPatternId, { startY: 1540, height: 300, sectionType: "feature" }],
          ]),
          recent: [{ embedding: vector, sectionType: "feature" }],
        }
      );
      expect(marked).toBe(1);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe("section_visual_duplicate");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (c) robots-disallowed dynamic-fallback writes overwrite a transient marker with screenshot_truncated_expired`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      await runBatch(webPageId, async () => ({ ...empty, httpStatus: 429 }), [offScreen, inRange]);
      expect(await reason(inRange.sectionEmbeddingId)).toBe(TRANSIENT);

      const { marked } = await runBatch(
        webPageId,
        async () => ({ ...empty, robotsDisallowed: true }),
        [offScreen, inRange]
      );
      // The robots writes did the finalising; the later settle step marks nothing more.
      expect(marked).toBe(0);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe("screenshot_truncated_expired");
      expect(await reason(inRange.sectionEmbeddingId)).toBe("screenshot_truncated_expired");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (c) a robots-disallowed section whose expired write failed is marked transient, not left NULL`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const { offScreen, inRange } = await seedTwo(webPageId);
      // Every `screenshot_truncated_expired` write fails (a DB error); other statements pass.
      const failingDb = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === "$executeRawUnsafe") {
            return (sql: string, ...params: unknown[]) =>
              params[0] === "screenshot_truncated_expired"
                ? Promise.reject(new Error("simulated write failure"))
                : target.$executeRawUnsafe(sql, ...params);
          }
          const v = Reflect.get(target, prop, receiver) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as unknown as EmbeddingPhasePrismaClient;
      const { marked } = await runBatch(
        webPageId,
        async () => ({ ...empty, robotsDisallowed: true }),
        [offScreen, inRange],
        { db: failingDb }
      );
      expect(marked).toBe(2);
      expect(await reason(offScreen.sectionEmbeddingId)).toBe(TRANSIENT);
      expect(await reason(inRange.sectionEmbeddingId)).toBe(TRANSIENT);
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (c) every vision_skip_reason writer in phase-5-embedding.ts uses the transient-aware guard (incl. the off-screen robots write)`, () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../../../src/workers/phases/phase-5-embedding.ts"),
      "utf8"
    );
    // No plain "unmarked only" per-id writer is left ...
    expect(src).not.toMatch(
      /SET vision_skip_reason = \$1\s+WHERE id = \$2::uuid AND vision_skip_reason IS NULL/
    );
    // ... the in-loop writer, both robots-disallowed writers and the dynamic-fallback marker use the guard.
    const guarded = src.match(
      /SET vision_skip_reason = \$1\s+WHERE id = \$2::uuid AND \$\{SECTION_MARKER_WRITABLE_GUARD\}/g
    );
    expect(guarded?.length).toBe(3);
    expect(src).toMatch(/AND vision_embedding IS NULL AND \$\{guard\}/);
  });

  it(`${INV_NAME}: the in-loop terminal writer finalises a row left transient by an earlier run, and never overwrites a final marker`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const terminals = [
        "section_visual_blank",
        "section_visual_uncroppable",
        "section_visual_no_position",
        "section_visual_duplicate",
      ] as const;
      for (const [i, terminal] of terminals.entries()) {
        const sec = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: i,
          visionSkipReason: TRANSIENT,
        });
        const p = {
          prisma,
          section: { id: sec.sectionEmbeddingId },
        } as unknown as SingleSectionVisualParams;
        await writeSectionVisionSkipReason(p, terminal);
        expect(await reason(sec.sectionEmbeddingId)).toBe(terminal);
        // A final marker is never overwritten (not by another final one, not by the transient one).
        await writeSectionVisionSkipReason(p, "section_visual_blank");
        await writeSectionVisionSkipReason(p, TRANSIENT);
        expect(await reason(sec.sectionEmbeddingId)).toBe(terminal);
      }
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  describe(`${INV_NAME}: (e) retry-cap convergence`, () => {
    async function capPage(webPageId: string): Promise<void> {
      await prisma.$executeRawUnsafe(
        `UPDATE web_pages SET embedding_backfill_retry_count = 6,
           embedding_backfill_skipped_at = NOW() - INTERVAL '1 hour',
           embedding_backfill_started_at = NULL
         WHERE id = $1::uuid`,
        webPageId
      );
    }
    const reconcile = (): Promise<unknown> =>
      reconcileStaleBackfillJobs({
        prisma,
        queue: { getJob: async () => null, add: async () => ({ id: "noop" }) } as never,
        dryRun: false,
        batchLimit: 100,
      });

    it(`${INV_NAME}: (e) truncated + transient rows at the cap → page failed, truncated expired, transient keeps its marker`, async () => {
      const { webPageId } = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "skipped_fork_error",
      });
      try {
        await capPage(webPageId);
        const truncated = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 0,
          startY: 1540,
          visionSkipReason: "screenshot_truncated",
        });
        const transient = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 1,
          startY: 200,
          visionSkipReason: TRANSIENT,
        });
        await reconcile();
        expect(await readPageStatus(prisma, webPageId)).toBe("failed");
        expect(await reason(truncated.sectionEmbeddingId)).toBe("screenshot_truncated_expired");
        expect(await reason(transient.sectionEmbeddingId)).toBe(TRANSIENT);
        // `failed` is the CAS-pinned page state: a second tick leaves it alone.
        await reconcile();
        expect(await readPageStatus(prisma, webPageId)).toBe("failed");
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    });

    it(`${INV_NAME}: (e) transient-only at the cap → failed; truncated-only at the cap → not_required (unchanged)`, async () => {
      const transientPage = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "skipped_fork_error",
      });
      const truncatedPage = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "skipped_fork_error",
      });
      try {
        await capPage(transientPage.webPageId);
        await capPage(truncatedPage.webPageId);
        const t = await seedSectionEmbedding(prisma, transientPage.webPageId, {
          positionIndex: 0,
          visionSkipReason: TRANSIENT,
        });
        const x = await seedSectionEmbedding(prisma, truncatedPage.webPageId, {
          positionIndex: 0,
          startY: 1540,
          visionSkipReason: "screenshot_truncated",
        });
        await reconcile();
        expect(await readPageStatus(prisma, transientPage.webPageId)).toBe("failed");
        expect(await reason(t.sectionEmbeddingId)).toBe(TRANSIENT);
        expect(await readPageStatus(prisma, truncatedPage.webPageId)).toBe("not_required");
        expect(await reason(x.sectionEmbeddingId)).toBe("screenshot_truncated_expired");
      } finally {
        await cleanupSeededWebPage(prisma, transientPage.webPageId);
        await cleanupSeededWebPage(prisma, truncatedPage.webPageId);
      }
    });

    it(`${INV_NAME}: (e) fail-closed — a failed transient count read at the cap falls back to failed, nothing is expired`, async () => {
      const { webPageId } = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "skipped_fork_error",
      });
      try {
        await capPage(webPageId);
        const truncated = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 0,
          startY: 1540,
          visionSkipReason: "screenshot_truncated",
        });
        // The transient-count query (and only it) fails.
        const failingDb = new Proxy(prisma, {
          get(target, prop, receiver) {
            if (prop === "$queryRawUnsafe") {
              return (sql: string, ...params: unknown[]) =>
                sql.includes(`vision_skip_reason = '${TRANSIENT}'`)
                  ? Promise.reject(new Error("simulated count failure"))
                  : target.$queryRawUnsafe(sql, ...params);
            }
            const v = Reflect.get(target, prop, receiver) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        }) as unknown as PrismaClient;
        await reconcileStaleBackfillJobs({
          prisma: failingDb,
          queue: { getJob: async () => null, add: async () => ({ id: "noop" }) } as never,
          dryRun: false,
          batchLimit: 100,
        });
        // Not a fake `not_required`: the legacy failed pin; the rows were not touched.
        expect(await readPageStatus(prisma, webPageId)).toBe("failed");
        expect(await reason(truncated.sectionEmbeddingId)).toBe("screenshot_truncated");
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    });

    it(`${INV_NAME}: (e) dry-run reports the counters a real run does and writes nothing; the legacy audit keeps its action and actor`, async () => {
      const mk = async (): Promise<{ webPageId: string; transientId: string }> => {
        const { webPageId } = await seedMinimalWebPage(prisma, {
          embeddingBackfillStatus: "skipped_fork_error",
        });
        await capPage(webPageId);
        await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 0,
          startY: 1540,
          visionSkipReason: "screenshot_truncated",
        });
        const t = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 1,
          visionSkipReason: TRANSIENT,
        });
        return { webPageId, transientId: t.sectionEmbeddingId };
      };
      const run = (dryRun: boolean): Promise<Record<string, number | boolean>> =>
        reconcileStaleBackfillJobs({
          prisma,
          queue: { getJob: async () => null, add: async () => ({ id: "noop" }) } as never,
          dryRun,
          batchLimit: 100,
        }) as unknown as Promise<Record<string, number | boolean>>;

      const dryPage = await mk();
      let dry: Record<string, number | boolean>;
      try {
        dry = await run(true);
        expect(await readPageStatus(prisma, dryPage.webPageId)).toBe("skipped_fork_error");
      } finally {
        await cleanupSeededWebPage(prisma, dryPage.webPageId);
      }
      const realPage = await mk();
      try {
        const real = await run(false);
        for (const counter of ["screenshotTruncatedExpired", "retryCapExhausted", "remediated"]) {
          expect(dry[counter], counter).toBe(real[counter]);
        }
        expect(real.screenshotTruncatedExpired).toBe(1);
        expect(real.retryCapExhausted).toBe(1);
        expect(await readPageStatus(prisma, realPage.webPageId)).toBe("failed");
        // The emitted audit keeps the pre-existing action and the legacy (bare) actor.
        const prefix = realPage.webPageId.slice(0, AUDIT_LOG_CONSTANTS.TARGET_ID_TRUNCATE_LENGTH);
        const rows = await prisma.$queryRawUnsafe<Array<{ actor: string; details: unknown }>>(
          `SELECT actor, details FROM audit_logs
            WHERE action = 'backfill_retry_exhausted' AND target_id LIKE $1`,
          `${prefix}%`
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.actor).toBe("backfill-reconciliation-cron");
        expect(rows[0]!.details).toMatchObject({ transientRemaining: 1, truncatedExpired: 1 });
      } finally {
        await cleanupSeededWebPage(prisma, realPage.webPageId);
      }
    });

    it(`${INV_NAME}: (e) the plain pin (no truncated rows) emits exactly the earlier audit details and counts once, dry-run too`, async () => {
      const { webPageId } = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "skipped_fork_error",
      });
      try {
        await capPage(webPageId);
        await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 0,
          visionSkipReason: TRANSIENT,
        });
        const dry = (await reconcileStaleBackfillJobs({
          prisma,
          queue: { getJob: async () => null, add: async () => ({ id: "noop" }) } as never,
          dryRun: true,
          batchLimit: 100,
        })) as unknown as { retryCapExhausted: number };
        expect(dry.retryCapExhausted).toBe(1);
        expect(await readPageStatus(prisma, webPageId)).toBe("skipped_fork_error");
        await reconcile();
        expect(await readPageStatus(prisma, webPageId)).toBe("failed");
        const prefix = webPageId.slice(0, AUDIT_LOG_CONSTANTS.TARGET_ID_TRUNCATE_LENGTH);
        const rows = await prisma.$queryRawUnsafe<Array<{ actor: string; details: unknown }>>(
          `SELECT actor, details FROM audit_logs
            WHERE action = 'backfill_retry_exhausted' AND target_id LIKE $1`,
          `${prefix}%`
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.actor).toBe("backfill-reconciliation-cron");
        expect(Object.keys(rows[0]!.details as object).sort()).toEqual([
          "retryCap",
          "retryCount",
          "status",
        ]);
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    });
  });
});
