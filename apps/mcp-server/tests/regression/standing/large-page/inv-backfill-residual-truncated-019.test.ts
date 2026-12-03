// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — large-page domain
 *
 * INV-BACKFILL-RESIDUAL-TRUNCATED-019 (real DB): the page status the backfill worker writes
 * after a category job is symmetric with what the work side left behind.
 *
 *   (A) When every pending row of the page is a `screenshot_truncated` row (the bounded-retry
 *       marker of ADR-0018 Amendment 13), the page goes to the retry bucket
 *       `skipped_fork_error` with a skip time, so the skip recovery re-enqueues it and its retry
 *       cap converges the rows to `screenshot_truncated_expired` / the page to `not_required`.
 *       Before the fix the page stayed `in_progress`, the hourly reconciliation failed it as
 *       `supervisor_restart_orphan` and the recovery cap settled it `failed` with the rows never
 *       converged (2026-11-29 re-analysis: 45rpm.jp / kprverse.com / wired.jp).
 *       The write is one CAS UPDATE: only from `in_progress` / `skipped_fork_error`, never over
 *       `failed_with_known_reason` or `queued`; a stale skip time from an earlier run is replaced
 *       (it would trip the 7-day TTL before the retry cap), an existing one of a skipped row kept.
 *   (B) Any other pending row (a NULL section, an unembedded motion …) keeps `in_progress`.
 *   (C) Only duplicates and permanent re-capture failures of a backfill's dynamic fallback are
 *       marked (off-screen of a truncated run → `screenshot_truncated`, in range →
 *       `section_visual_blank`, duplicate → `section_visual_duplicate`). Transient failures
 *       (HTTP 503, navigation timeout / exception, cumulative_timeout / memory / capture_failed)
 *       get the NON-terminal `section_visual_recapture_transient` marker instead of a final one
 *       (see INV-BACKFILL-RESIDUAL-TRANSIENT-RECAPTURE-020), Phase 5 proper writes nothing.
 *       Driven through `processDynamicFallbackBatch` with a faked capture service. Before the fix such sections stayed NULL and pending for good
 *       (2026-11-29: jeanbragantin.com / digiday.com / nytimes.com / ryohin-keikaku.jp, HTTP 403).
 *
 * 作業側が残したものと、ページに書く状態を対称にする。残りが `screenshot_truncated` だけなら
 * 再試行の bucket に入れ、動的 Fallback で恒久的に作れなかった section には印を書く。
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn() }));
vi.mock("../../../../src/services/part/section-screenshot-fallback.service", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  captureSectionScreenshots: captureMock,
}));

import { assertInvName } from "../_setup/inv-assert";
import {
  cleanupSeededWebPage,
  seedMinimalWebPage,
  seedMotionPattern,
  seedSectionEmbedding,
  readSectionVisionState,
} from "./_fixtures/seed-large-page";
import {
  jobResultSkipReason,
  routeResidualToRetryBucket,
  writeResidualBackfillStatus,
} from "../../../../src/workers/embedding-backfill-worker";
import {
  computeRemainingStatusWithPrisma,
  countNonTerminalMarkedPendingWithPrisma,
  resolveResidualBackfillStatus,
} from "../../../../src/services/backfill-status.helper";
import {
  classifyPermanentCaptureFailures,
  markUnresolvedDynamicFallbackSections,
  processDynamicFallbackBatch,
  type DynamicFallbackBatchParams,
  type EmbeddingPhasePrismaClient,
} from "../../../../src/workers/phases/phase-5-embedding";

const INV_NAME = "INV-BACKFILL-RESIDUAL-TRUNCATED-019";
const DAY_MS = 24 * 60 * 60 * 1000;

/** 768-dim unit vector literal (pgvector). */
function unitVector(): string {
  const v = new Array<number>(768).fill(0);
  v[0] = 1;
  return `[${v.join(",")}]`;
}

/** One component part + embedding row with visual NULL and the given skip reason. */
async function seedPartVisualRow(
  prisma: PrismaClient,
  webPageId: string,
  sectionPatternId: string,
  visualSkipReason: string | null
): Promise<void> {
  const partId = randomUUID();
  await prisma.componentPart.create({
    data: {
      id: partId,
      webPageId,
      sectionPatternId,
      partType: "button",
      partSubtype: "primary",
      computedStyles: {},
      attributes: {},
      boundingBox: { x: 0, y: 1500, width: 100, height: 40 },
      interactionInfo: {},
      piiRiskLevel: "low",
      extractedAt: new Date(),
    },
  });
  await prisma.$executeRawUnsafe(
    `INSERT INTO component_part_embeddings
       (id, component_part_id, text_embedding, text_representation, visual_model_version,
        text_model_version, embedding_timestamp, created_at, updated_at, visual_skip_reason)
     VALUES ($1::uuid, $2::uuid, $3::vector, 'part fixture', 'mock-dinov2-vit-b14',
        'mock-e5-base-multilingual',
        NOW(), NOW(), NOW(), $4)`,
    randomUUID(),
    partId,
    unitVector(),
    visualSkipReason
  );
}

async function readPageStatus(
  prisma: PrismaClient,
  webPageId: string
): Promise<{ status: string; skippedAt: Date | null }> {
  const row = await prisma.webPage.findUniqueOrThrow({
    where: { id: webPageId },
    select: { embeddingBackfillStatus: true, embeddingBackfillSkippedAt: true },
  });
  return { status: row.embeddingBackfillStatus, skippedAt: row.embeddingBackfillSkippedAt };
}

describe(`${INV_NAME}: residual pending is symmetric with the work side`, () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error(`[${INV_NAME}] DATABASE_URL not set by globalSetup (testcontainer)`);
    }
    const { PrismaClient: Client } = await import("@prisma/client");
    prisma = new Client({ datasources: { db: { url: process.env.DATABASE_URL } } });
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect().catch(() => undefined);
  });

  beforeEach(() => {
    assertInvName(expect.getState().currentTestName ?? "", INV_NAME);
    captureMock.mockReset();
  });

  it(`${INV_NAME}: (A) only screenshot_truncated rows left → skipped_fork_error with a skip time`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const section = await seedSectionEmbedding(prisma, webPageId, {
        positionIndex: 0,
        startY: 1540,
        height: 300,
        visionSkipReason: "screenshot_truncated",
      });
      await seedPartVisualRow(prisma, webPageId, section.sectionPatternId, "screenshot_truncated");
      await seedPartVisualRow(prisma, webPageId, section.sectionPatternId, "screenshot_truncated");
      // Terminal markers do not count as pending.
      await seedPartVisualRow(prisma, webPageId, section.sectionPatternId, "bbox_unresolvable");

      const { finalStatus, pendingSnapshot } = await computeRemainingStatusWithPrisma(
        webPageId,
        prisma
      );
      expect(finalStatus).toBe("in_progress");
      expect(pendingSnapshot.part_visual).toBe(2);
      expect(pendingSnapshot.section_visual).toBe(1);
      const truncated = await countNonTerminalMarkedPendingWithPrisma(webPageId, prisma);
      expect(truncated).toBe(3);
      expect(resolveResidualBackfillStatus(pendingSnapshot, truncated)).toBe("skipped_fork_error");

      const written = await writeResidualBackfillStatus(webPageId, finalStatus, pendingSnapshot);
      expect(written).toBe("skipped_fork_error");
      const row = await readPageStatus(prisma, webPageId);
      expect(row.status).toBe("skipped_fork_error");
      // The skip recovery (`fetchStaleSkippedPages`) only picks rows whose skip time is set.
      expect(row.skippedAt).not.toBeNull();
      // L-3: the job result names the routing for observability.
      expect(jobResultSkipReason(false, undefined, written)).toBe("residual_screenshot_truncated");
      expect(jobResultSkipReason(false, undefined, "in_progress")).toBeUndefined();
      expect(jobResultSkipReason(false, "bbox_unresolvable", written)).toBe("bbox_unresolvable");
      expect(jobResultSkipReason(true, "bbox_unresolvable", written)).toBe("parity_check_failed");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (A) skip time — a stale one from in_progress is replaced, a skipped row's is kept`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      // A 10-day-old skip time left by an earlier run would trip the 7-day TTL first.
      const stale = new Date(Date.now() - 10 * DAY_MS);
      await prisma.webPage.update({
        where: { id: webPageId },
        data: { embeddingBackfillSkippedAt: stale },
      });
      expect(await routeResidualToRetryBucket(webPageId)).toBe(true);
      const first = await readPageStatus(prisma, webPageId);
      expect(first.status).toBe("skipped_fork_error");
      expect(first.skippedAt!.getTime()).toBeGreaterThan(Date.now() - DAY_MS);

      // Already skipped_fork_error with a time (an earlier job of the same run): kept.
      const kept = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await prisma.webPage.update({
        where: { id: webPageId },
        data: { embeddingBackfillSkippedAt: kept },
      });
      expect(await routeResidualToRetryBucket(webPageId)).toBe(true);
      const second = await readPageStatus(prisma, webPageId);
      expect(second.status).toBe("skipped_fork_error");
      expect(second.skippedAt!.getTime()).toBe(kept.getTime());
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (A) CAS — never over failed_with_known_reason or a re-analysis's queued`, async () => {
    for (const status of ["failed_with_known_reason", "queued", "completed"] as const) {
      const { webPageId } = await seedMinimalWebPage(prisma, { embeddingBackfillStatus: status });
      try {
        const section = await seedSectionEmbedding(prisma, webPageId, {
          positionIndex: 0,
          startY: 1540,
          visionSkipReason: "screenshot_truncated",
        });
        await seedPartVisualRow(
          prisma,
          webPageId,
          section.sectionPatternId,
          "screenshot_truncated"
        );
        const { finalStatus, pendingSnapshot } = await computeRemainingStatusWithPrisma(
          webPageId,
          prisma
        );
        const written = await writeResidualBackfillStatus(webPageId, finalStatus, pendingSnapshot);
        expect(written).toBe("in_progress");
        const row = await readPageStatus(prisma, webPageId);
        expect(row.status).toBe(status);
        expect(row.skippedAt).toBeNull();
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    }
  });

  it(`${INV_NAME}: (B) any other pending row keeps in_progress`, async () => {
    const { webPageId } = await seedMinimalWebPage(prisma, {
      embeddingBackfillStatus: "in_progress",
    });
    try {
      const truncatedSection = await seedSectionEmbedding(prisma, webPageId, {
        positionIndex: 0,
        startY: 1540,
        visionSkipReason: "screenshot_truncated",
      });
      await seedPartVisualRow(
        prisma,
        webPageId,
        truncatedSection.sectionPatternId,
        "screenshot_truncated"
      );
      // An unmarked (NULL) section is still workable → not only-truncated.
      await seedSectionEmbedding(prisma, webPageId, { positionIndex: 1, startY: 0 });

      const first = await computeRemainingStatusWithPrisma(webPageId, prisma);
      expect(
        await writeResidualBackfillStatus(webPageId, first.finalStatus, first.pendingSnapshot)
      ).toBe("in_progress");

      // An unembedded motion pattern is pending too.
      await prisma.$executeRawUnsafe(
        `UPDATE section_embeddings SET vision_skip_reason = 'section_visual_blank'
          WHERE section_pattern_id IN (SELECT id FROM section_patterns WHERE web_page_id = $1::uuid)
            AND vision_skip_reason IS NULL`,
        webPageId
      );
      await seedMotionPattern(prisma, webPageId, { withEmbedding: false });
      const second = await computeRemainingStatusWithPrisma(webPageId, prisma);
      expect(second.pendingSnapshot.motion).toBe(1);
      expect(
        await writeResidualBackfillStatus(webPageId, second.finalStatus, second.pendingSnapshot)
      ).toBe("in_progress");
      expect((await readPageStatus(prisma, webPageId)).status).toBe("in_progress");
    } finally {
      await cleanupSeededWebPage(prisma, webPageId);
    }
  });

  it(`${INV_NAME}: (C) classify — permanent only, keyed by sectionEmbeddingId`, () => {
    const batch = [
      { sectionEmbeddingId: "emb-a", sectionPatternId: "pat-a" },
      { sectionEmbeddingId: "emb-b", sectionPatternId: "pat-b" },
    ];
    expect([...classifyPermanentCaptureFailures(batch, { httpStatus: 403, results: [] })]).toEqual([
      "emb-a",
      "emb-b",
    ]);
    for (const httpStatus of [404, 410]) {
      expect(classifyPermanentCaptureFailures(batch, { httpStatus, results: [] }).size).toBe(2);
    }
    for (const httpStatus of [429, 500, 503]) {
      expect(classifyPermanentCaptureFailures(batch, { httpStatus, results: [] }).size).toBe(0);
    }
    // Not navigated (exception / timeout / SSRF): nothing, even with skipped results.
    expect(
      classifyPermanentCaptureFailures(batch, {
        results: [{ sectionId: "pat-a", skipped: true, skipReason: "height_too_small" }],
      }).size
    ).toBe(0);
    // Navigated: per-section reason decides; results are keyed by pattern id, output by
    // embedding id (a pattern id is never returned).
    const navigated = classifyPermanentCaptureFailures(batch, {
      navigated: true,
      results: [
        { sectionId: "pat-a", skipped: true, skipReason: "clip_height_zero" },
        { sectionId: "pat-b", skipped: true, skipReason: "cumulative_timeout" },
      ],
    });
    expect([...navigated]).toEqual(["emb-a"]);
    expect(navigated.has("pat-a")).toBe(false);
  });

  describe(`${INV_NAME}: (C) driven through processDynamicFallbackBatch (faked capture)`, () => {
    const IMG_HEIGHT = 1080;

    async function runScenario(
      capture: () => Promise<unknown>,
      opts: { backfillTerminalMarkers?: boolean } = {}
    ): Promise<{ offScreen: string | null; inRange: string | null; marked: number }> {
      const { webPageId } = await seedMinimalWebPage(prisma, {
        embeddingBackfillStatus: "in_progress",
      });
      try {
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
        captureMock.mockReset();
        captureMock.mockImplementation(capture);
        const db = prisma as unknown as EmbeddingPhasePrismaClient;
        const batchResult = await processDynamicFallbackBatch({
          dynamicFallbackSections: [
            { ...offScreen, startY: 1540, height: 50 },
            { ...inRange, startY: 200, height: 300 },
          ],
          sectionFallbackCapturedCount: 0,
          sectionPositionMap: new Map(),
          url: "https://example.com/inv-019",
          job: { data: {} },
          params: {},
          dinov2Service: {},
          prisma: db,
          recentSectionVisualEmbeddings: [],
          duplicateThreshold: 0.995,
          maxRecentEmbeddings: 10,
          fallbackTimeoutMs: 1000,
        } as unknown as DynamicFallbackBatchParams);
        expect(captureMock).toHaveBeenCalledTimes(1);
        const marked = await markUnresolvedDynamicFallbackSections({
          prisma: db,
          backfillTerminalMarkers: opts.backfillTerminalMarkers ?? true,
          isTruncatedRun: true,
          imgHeight: IMG_HEIGHT,
          batchResult,
        });
        return {
          offScreen: (await readSectionVisionState(prisma, offScreen.sectionEmbeddingId))
            .visionSkipReason,
          inRange: (await readSectionVisionState(prisma, inRange.sectionEmbeddingId))
            .visionSkipReason,
          marked,
        };
      } finally {
        await cleanupSeededWebPage(prisma, webPageId);
      }
    }

    const empty = { results: [], capturedCount: 0, skippedCount: 0, robotsDisallowed: false };

    it(`${INV_NAME}: (C) HTTP 403 → off-screen screenshot_truncated, in range section_visual_blank`, async () => {
      const r = await runScenario(async () => ({ ...empty, httpStatus: 403 }));
      expect(r).toEqual({
        offScreen: "screenshot_truncated",
        inRange: "section_visual_blank",
        marked: 2,
      });
    });

    it(`${INV_NAME}: (C) Phase 5 proper (no backfill flag) writes nothing even on 403`, async () => {
      const r = await runScenario(async () => ({ ...empty, httpStatus: 403 }), {
        backfillTerminalMarkers: false,
      });
      expect(r).toEqual({ offScreen: null, inRange: null, marked: 0 });
    });

    it(`${INV_NAME}: (C) transient — 503, timeout / exception, memory / capture_failed get only the non-terminal transient marker`, async () => {
      const transients: Array<() => Promise<unknown>> = [
        async () => ({ ...empty, httpStatus: 503 }),
        // The service catches a navigation timeout / launch failure and returns the empty result.
        async () => empty,
        // An exception escaping the service is caught by processDynamicFallbackBatch.
        async () => {
          throw new Error("browser context lease failed");
        },
        // Navigated, but each section stopped for a transient reason.
        async (...args: unknown[]): Promise<unknown> => {
          const sections = (args[0] as { sections: Array<{ id: string; startY: number }> })
            .sections;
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
              skipReason: s.startY >= IMG_HEIGHT ? "memory_pressure" : "capture_failed",
            })),
          };
        },
      ];
      for (const capture of transients) {
        // Never a permanent marker (blank / truncated); only the non-terminal transient one.
        expect(await runScenario(capture)).toEqual({
          offScreen: "section_visual_recapture_transient",
          inRange: "section_visual_recapture_transient",
          marked: 2,
        });
      }
    });

    it(`${INV_NAME}: (C) navigated — per-section reason decides (cumulative_timeout vs height_too_small)`, async () => {
      // The pattern ids are only known inside the scenario, so derive them from the call args.
      const r = await runScenario(async (...args: unknown[]) => {
        const sections = (args[0] as { sections: Array<{ id: string; startY: number }> }).sections;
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
      });
      expect(r).toEqual({
        offScreen: "section_visual_recapture_transient",
        inRange: "section_visual_blank",
        marked: 2,
      });
    });
  });
});
