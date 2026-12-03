// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — gdpr-delete / INV-DATA-DELETE-002 Phase 0 cleanup cron extension
 *
 * Phase 0 cleanup cron（`phase0-cleanup.service.ts`）は、失敗して 7 日経った**中身の無い**
 * `web_pages`（early INSERT の骨だけの行）を消す。`web_pages` への FK が `ON DELETE SET NULL` の
 * 子表（motion_patterns / js_animation_patterns / webgl_animation_patterns / motion_analysis_results /
 * background_designs / quality_benchmarks）の行は、ページだけを消すと `web_page_id IS NULL` の孤児として
 * 残り、`data.delete`（`web_page_id` をキーに消す）でも消せなくなる。この test は cron 経路でも
 * 孤児が残らないこと、子行を持つページは（選択が古くても）消えないことを実 DB で確かめる
 * （ADR-0057 Amendment 1 §2、TDA M-1）。どのページが対象かの契約は
 * `inv-data-delete-002-phase0-cleanup-keeps-analysed-pages.test.ts` が固定する。
 *
 * The Phase 0 cleanup cron deletes failed, 7-day-old `web_pages` rows with **no content** (the bare
 * early-INSERT skeleton). Rows of child tables whose FK to `web_pages` is `ON DELETE SET NULL` would
 * survive as orphans (`web_page_id IS NULL`) that `data.delete` (keyed on `web_page_id`) can no longer
 * reach. This test pins against a real DB that the cron path leaves no orphan and that a page with
 * child rows is not deleted even when the selection is stale (ADR-0057 Amendment 1 §2). Which pages
 * are in scope is pinned by `inv-data-delete-002-phase0-cleanup-keeps-analysed-pages.test.ts`.
 *
 * INV-DATA-DELETE-002
 *
 * @module tests/regression/standing/gdpr-delete/inv-data-delete-002-phase0-cleanup-orphans
 */

import * as crypto from "node:crypto";
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

import { assertInvName } from "../_setup/inv-assert";
import {
  createTestPrismaClient,
  ensureSchemaAppliedOnce,
  seedGdprFixture,
  truncateGdprDomainTables,
  type GdprFixtureIds,
} from "../_setup/gdpr-test-fixtures";
import {
  PHASE0_CLEANUP_SET_NULL_CHILD_TABLES,
  createPhase0CleanupService,
  type IPhase0CleanupPrismaClient,
} from "../../../../src/services/phase0-cleanup.service";
import {
  saveLiveMotionInventory,
  type LiveMotionPrismaClient,
} from "../../../../src/services/motion/live-motion-persistence.service";
import { parseLiveMotionPayload } from "../../../../src/services/motion/live-motion-capture";

// audit_logs への書き込みはこの test の対象外 / audit logging is out of scope here
vi.mock("../../../../src/services/audit-log.service", () => ({
  getAuditLogService: (): { log: () => Promise<undefined> } => ({
    log: async (): Promise<undefined> => undefined,
  }),
}));

let prisma: PrismaClient;

const INVENTORY = parseLiveMotionPayload({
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
});

async function countById(table: string, id: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE id = $1::uuid`,
    id
  );
  return Number(rows[0]?.count ?? 0n);
}

/** 失敗して 7 日以上前の、Phase 0 で止まったページにする / Make the page a stale Phase 0 failure */
async function markStaleFailed(pageId: string, lastAnalyzedPhase: string | null): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE web_pages
        SET analysis_status = 'failed',
            analysis_completed_at = NOW() - INTERVAL '30 days',
            last_analyzed_phase = $2
      WHERE id = $1::uuid`,
    pageId,
    lastAnalyzedPhase
  );
}

/** SET NULL の子表で web_page_id が NULL の行の数（表ごと）/ Orphan rows per SET NULL child table */
async function countOrphans(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of PHASE0_CLEANUP_SET_NULL_CHILD_TABLES) {
    const rows = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
      `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE web_page_id IS NULL`
    );
    out[table] = Number(rows[0]?.count ?? 0n);
  }
  return out;
}

describe("INV-DATA-DELETE-002: Phase 0 cleanup cron leaves no orphan rows in SET NULL child tables", () => {
  beforeAll(async () => {
    await ensureSchemaAppliedOnce(process.env.DATABASE_URL!);
    prisma = createTestPrismaClient();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await truncateGdprDomainTables(prisma);
    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE motion_analysis_results, quality_evaluations CASCADE`
    );
  });

  it("INV-DATA-DELETE-002: the cleanup service covers every table whose FK to web_pages is ON DELETE SET NULL / cron の掃除対象が SET NULL の子表を網羅する", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // pg_constraint から実際の定義を引く（confdeltype 'n' = SET NULL）。新しい SET NULL の子表が
    // 足されたのに掃除の一覧に無ければ赤になる。
    // Read the real definition from pg_constraint ('n' = SET NULL); a newly added SET NULL child
    // missing from the cleanup list turns this red.
    const rows = await prisma.$queryRawUnsafe<Array<{ child: string }>>(
      `SELECT DISTINCT c.conrelid::regclass::text AS child
         FROM pg_constraint c
        WHERE c.contype = 'f'
          AND c.confrelid = 'web_pages'::regclass
          AND c.confdeltype = 'n'`
    );
    const actual = rows.map((r) => r.child.replace(/^public\./, "")).sort();
    expect([...PHASE0_CLEANUP_SET_NULL_CHILD_TABLES].sort()).toEqual(actual);
  });

  it("INV-DATA-DELETE-002: the cron deletes a stale empty skeleton, leaves no orphan row behind, and keeps a bystander with every child row (incl. live_motion_inventory) / cron 経路でも孤児が残らない", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const skeleton = crypto.randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO web_pages (id, url, source_type, usage_scope, updated_at)
       VALUES ($1::uuid, $2, 'user_provided', 'inspiration_only', NOW())`,
      skeleton,
      `https://example.com/skeleton/${skeleton}`
    );
    await markStaleFailed(skeleton, null);

    // 同じく古い失敗でも、解析結果（子行）を持つページは対象外 / a page with child rows is out of scope
    const bystander: GdprFixtureIds = await seedGdprFixture(prisma);
    const client = prisma as unknown as LiveMotionPrismaClient;
    expect(await saveLiveMotionInventory(client, bystander.webPageId, INVENTORY)).toEqual({
      saved: true,
    });
    await prisma.$executeRawUnsafe(
      `INSERT INTO quality_evaluations (id, target_type, target_id, overall_score, grade, anti_ai_cliche, evaluator_version)
       VALUES ($1::uuid, 'web_page', $2::uuid, 80, 'B', '{}'::jsonb, 'test')`,
      crypto.randomUUID(),
      bystander.webPageId
    );
    await markStaleFailed(bystander.webPageId, null);

    const orphansBefore = await countOrphans();
    const deleted = await createPhase0CleanupService({
      prisma: prisma as unknown as IPhase0CleanupPrismaClient,
    }).cleanupStaleFailedRows(7 * 24 * 60 * 60 * 1000);
    expect(deleted).toBe(1);

    // 骨だけの行が消え、孤児（web_page_id NULL の SET NULL 子表の行）が増えていない
    // The skeleton is gone and no SET NULL child row became an orphan
    expect(await countById("web_pages", skeleton)).toBe(0);
    expect(await countOrphans()).toEqual(orphansBefore);

    // 対象外のページの行は全部残る / the bystander keeps everything
    expect(await countById("web_pages", bystander.webPageId)).toBe(1);
    expect(await countById("motion_patterns", bystander.motionPatternId)).toBe(1);
    expect(await countById("js_animation_patterns", bystander.jsAnimationPatternId)).toBe(1);
    expect(await countById("webgl_animation_patterns", bystander.webglAnimationPatternId)).toBe(1);
    expect(await countById("motion_analysis_results", bystander.motionAnalysisResultId)).toBe(1);
    expect(await countById("background_designs", bystander.backgroundDesignId)).toBe(1);
    expect(await countById("quality_benchmarks", bystander.qbDirectId)).toBe(1);
    expect(await countById("quality_benchmarks", bystander.qbIndirectId)).toBe(1);
    const bystanderLive = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
      `SELECT COUNT(*)::bigint AS count FROM motion_analysis_results
        WHERE web_page_id = $1::uuid AND result_type = 'live_motion_inventory'`,
      bystander.webPageId
    );
    expect(Number(bystanderLive[0]!.count)).toBe(1);
    const evaluations = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
      `SELECT COUNT(*)::bigint AS count FROM quality_evaluations WHERE target_id = $1::uuid`,
      bystander.webPageId
    );
    expect(Number(evaluations[0]!.count)).toBe(1);
  });

  it("INV-DATA-DELETE-002: a stale selection cannot delete a page that has child rows: the transaction re-checks under lock and leaves the page and its children untouched / 選択が古くても、子行を持つページは transaction 内の再確認で消えない", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    const page: GdprFixtureIds = await seedGdprFixture(prisma);
    await markStaleFailed(page.webPageId, null);

    // 選択だけが、子行を持つページを返す（選択の後に子行が commit された状況の再現。再解析が
    // 始まって web_pages を更新する場合の並行テストは tracked-issues testing.md §58）。
    // transaction 内の再確認は実際の prisma で動く。
    // Only the selection returns the page that has child rows (children committed after selection;
    // the concurrent case where a re-analysis starts and updates web_pages is tracked-issues
    // testing.md §58). The re-check in the transaction runs on real prisma.
    const real = prisma as unknown as IPhase0CleanupPrismaClient;
    const staleSelection: IPhase0CleanupPrismaClient = {
      $queryRawUnsafe: (async () => [
        { id: page.webPageId },
      ]) as IPhase0CleanupPrismaClient["$queryRawUnsafe"],
      $transaction: real.$transaction.bind(real),
    };
    const deleted = await createPhase0CleanupService({
      prisma: staleSelection,
    }).cleanupStaleFailedRows(7 * 24 * 60 * 60 * 1000);

    expect(deleted).toBe(0);
    expect(await countById("web_pages", page.webPageId)).toBe(1);
    expect(await countById("section_patterns", page.sectionPatternId)).toBe(1);
    expect(await countById("motion_patterns", page.motionPatternId)).toBe(1);
    expect(await countById("motion_analysis_results", page.motionAnalysisResultId)).toBe(1);
    expect(await countById("quality_benchmarks", page.qbDirectId)).toBe(1);
  });
});
