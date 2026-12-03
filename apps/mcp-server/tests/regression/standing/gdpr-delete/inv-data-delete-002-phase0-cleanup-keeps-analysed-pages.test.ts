// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — gdpr-delete / INV-DATA-DELETE-002
 * Phase 0 cleanup cron deletes only the empty Phase 0 skeleton, never an analysed page
 *
 * 旧: cron は `analysisStatus='failed'` + 7 日経過 + `lastAnalyzedPhase IS NULL` で消していたが、worker は
 * `lastAnalyzedPhase` を設定しない（early INSERT の update が毎回 null に戻す）ため、どのフェーズまで
 * 進んだページも、以前に完了していて再解析が失敗したページも、7 日後にページごと消えた（データ損失）。
 * 新: 中身（Phase 0.5 の html / screenshot、セクション・パーツ・モーション等の子行）が無い行だけを消す。
 * この test は worker の実際の書き込み経路（early INSERT の upsert → `markFailedAndAuditAtomic`）で
 * 失敗した行を作り、実 DB で cron の対象になるかを固定する。
 *
 * Before: the cron deleted `failed` + 7 days + `lastAnalyzedPhase IS NULL` rows, but the worker never
 * sets `lastAnalyzedPhase` (the early-INSERT update resets it to null every run), so every failed page,
 * however far it got — including a previously completed page whose re-analysis failed — was deleted
 * after 7 days. Now only rows with no content (Phase 0.5 html / screenshot, child rows of sections,
 * parts, motion and so on) are deleted. These tests build failed rows through the worker's real write
 * path (early-INSERT upsert → `markFailedAndAuditAtomic`) and pin against a real DB what the cron takes.
 *
 * INV-DATA-DELETE-002
 *
 * @module tests/regression/standing/gdpr-delete/inv-data-delete-002-phase0-cleanup-keeps-analysed-pages
 */

import * as crypto from "node:crypto";
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type * as AuditLogModule from "../../../../src/services/audit-log.service";

import { assertInvName } from "../_setup/inv-assert";
import {
  createTestPrismaClient,
  ensureSchemaAppliedOnce,
  seedGdprFixture,
  truncateGdprDomainTables,
  type GdprFixtureIds,
} from "../_setup/gdpr-test-fixtures";
import {
  PHASE0_CLEANUP_CONTENT_CHILD_TABLES,
  PHASE0_CLEANUP_NON_CONTENT_CHILD_TABLES,
  PHASE0_CLEANUP_NON_CONTENT_TARGET_TABLES,
  createPhase0CleanupService,
  type IPhase0CleanupPrismaClient,
} from "../../../../src/services/phase0-cleanup.service";
import {
  buildEarlyInsertUpsertArgs,
  buildPhase05UpsertArgs,
} from "../../../../src/workers/phases/web-page-ingest-writes";
import {
  markFailedAndAuditAtomic,
  type FailurePathPrismaClient,
  type PhaseN,
} from "../../../../src/services/worker-supervisor-failure-path.service";

// audit_logs への書き込み（cron 側）はこの test の対象外 / cron-side audit logging is out of scope here
vi.mock("../../../../src/services/audit-log.service", async (importOriginal) => ({
  ...(await importOriginal<typeof AuditLogModule>()),
  getAuditLogService: (): { log: () => Promise<undefined> } => ({
    log: async (): Promise<undefined> => undefined,
  }),
}));

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

let prisma: PrismaClient;

async function countById(table: string, id: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE id = $1::uuid`,
    id
  );
  return Number(rows[0]?.count ?? 0n);
}

async function pageRow(id: string): Promise<{
  analysis_status: string;
  last_analyzed_phase: string | null;
} | null> {
  const rows = await prisma.$queryRawUnsafe<
    Array<{ analysis_status: string; last_analyzed_phase: string | null }>
  >(`SELECT analysis_status, last_analyzed_phase FROM web_pages WHERE id = $1::uuid`, id);
  return rows[0] ?? null;
}

/**
 * worker が再解析（または初回解析）の冒頭で行う early INSERT の upsert（W0）。引数は worker と同じ
 * `buildEarlyInsertUpsertArgs` で作る（worker のコードを写さない、tracked-issues testing.md §58 L-3）。
 * The worker's early-INSERT upsert (W0), built with the very function the worker calls.
 */
async function earlyInsert(url: string, webPageId: string): Promise<string> {
  const row = (await prisma.webPage.upsert(
    buildEarlyInsertUpsertArgs({ webPageId, normalizedUrl: url })
  )) as { id: string };
  return row.id;
}

/** worker が例外で終わったときの失敗記録（実装そのもの）/ The worker's real failure write */
async function failInPhase(url: string, webPageId: string, phaseN: PhaseN): Promise<void> {
  const result = await markFailedAndAuditAtomic(prisma as unknown as FailurePathPrismaClient, {
    webPageId,
    normalizedUrl: url,
    errorMessage: "simulated failure",
    phaseN,
    childPid: process.pid,
  });
  expect(result.committed).toBe(true);
}

/** 失敗から 30 日経った状態にする / Age the failure past the retention window */
async function ageFailure(pageId: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `UPDATE web_pages SET analysis_completed_at = NOW() - INTERVAL '30 days' WHERE id = $1::uuid`,
    pageId
  );
}

/** Phase 0.5（W1）が書く html / hash。worker と同じ `buildPhase05UpsertArgs` で書く / Phase 0.5 (W1), built with the worker's function */
async function writePhase05Html(pageId: string, url: string): Promise<void> {
  await prisma.webPage.upsert(
    buildPhase05UpsertArgs({
      webPageId: pageId,
      normalizedUrl: url,
      sanitizedHtml: "<html></html>",
      htmlHash: "a".repeat(64),
      phase0EarlyInsertEnabled: true,
    })
  );
}

async function runCron(): Promise<number> {
  return createPhase0CleanupService({
    prisma: prisma as unknown as IPhase0CleanupPrismaClient,
  }).cleanupStaleFailedRows(SEVEN_DAYS_MS);
}

describe("INV-DATA-DELETE-002: Phase 0 cleanup cron deletes only the empty Phase 0 skeleton", () => {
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

  it("INV-DATA-DELETE-002: a page that failed in Phase 0 with nothing stored (the early-INSERT skeleton) is still deleted / Phase 0 で失敗した中身の無い行は従来どおり消える", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // robots.txt / SSRF で止まった行: early INSERT の骨だけがある
    const skeletonId = crypto.randomUUID();
    const skeletonUrl = `https://example.com/phase0/${skeletonId}`;
    await earlyInsert(skeletonUrl, skeletonId);
    await failInPhase(skeletonUrl, skeletonId, "0");
    await ageFailure(skeletonId);

    // early INSERT が無かった失敗（行が無く、失敗記録が行を作る）/ NOROW closure: the failure write creates the row
    const norowId = crypto.randomUUID();
    const norowUrl = `https://example.com/phase0-norow/${norowId}`;
    await failInPhase(norowUrl, norowId, "0");
    await ageFailure(norowId);

    // 実際に worker が書いた形（lastAnalyzedPhase は null のまま）/ the shape the worker really writes
    expect((await pageRow(skeletonId))?.last_analyzed_phase).toBeNull();
    expect((await pageRow(skeletonId))?.analysis_status).toBe("failed");

    expect(await runCron()).toBe(2);
    expect(await countById("web_pages", skeletonId)).toBe(0);
    expect(await countById("web_pages", norowId)).toBe(0);
  });

  it("INV-DATA-DELETE-002: a page that failed after Phase 0 (html stored, nothing else yet) is kept / Phase 0 より後で失敗したページは残る", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    const afterPhase0 = crypto.randomUUID();
    const afterPhase0Url = `https://example.com/after-phase0/${afterPhase0}`;
    await earlyInsert(afterPhase0Url, afterPhase0);
    await writePhase05Html(afterPhase0, afterPhase0Url); // Phase 0.5 が通った
    await failInPhase(afterPhase0Url, afterPhase0, "1"); // Phase 1 で失敗
    await ageFailure(afterPhase0);

    // 同じ cron 実行で、骨だけの行は消え、これは残る / a skeleton in the same run goes, this stays
    const skeleton = crypto.randomUUID();
    const skeletonUrl = `https://example.com/phase0/${skeleton}`;
    await earlyInsert(skeletonUrl, skeleton);
    await failInPhase(skeletonUrl, skeleton, "0");
    await ageFailure(skeleton);

    expect(await runCron()).toBe(1);
    expect(await countById("web_pages", afterPhase0)).toBe(1);
    expect(await countById("web_pages", skeleton)).toBe(0);
    expect((await pageRow(afterPhase0))?.analysis_status).toBe("failed");
  });

  it("INV-DATA-DELETE-002: a page that failed after Phase 1 keeps its sections, parts, motion and embeddings / Phase 1 以降の解析結果は残る", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // html は NULL のまま（fixture は Phase 0.5 を通さない）。セクション等の子行と screenshot だけで守られる
    const full: GdprFixtureIds = await seedGdprFixture(prisma);
    const url = `https://example.com/test/${full.webPageId}`;
    await earlyInsert(url, full.webPageId);
    await failInPhase(url, full.webPageId, "4"); // Narrative で失敗
    await ageFailure(full.webPageId);

    expect(await runCron()).toBe(0);
    expect(await countById("web_pages", full.webPageId)).toBe(1);
    expect(await countById("section_patterns", full.sectionPatternId)).toBe(1);
    expect(await countById("component_parts", full.componentPartId)).toBe(1);
    expect(await countById("motion_patterns", full.motionPatternId)).toBe(1);
    expect(await countById("motion_analysis_results", full.motionAnalysisResultId)).toBe(1);
    expect(await countById("design_narratives", full.designNarrativeId)).toBe(1);
    expect(await countById("quality_benchmarks", full.qbDirectId)).toBe(1);
  });

  it("INV-DATA-DELETE-002: a previously completed page whose re-analysis fails is kept, in both the robots-failure and mid-pipeline cases / 完了済みページの再解析が失敗しても消えない", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // 完了済みページを 2 つ作る（解析結果と html を持つ）/ two completed pages with results and html
    const early: GdprFixtureIds = await seedGdprFixture(prisma);
    const mid: GdprFixtureIds = await seedGdprFixture(prisma);
    for (const page of [early, mid]) {
      await writePhase05Html(page.webPageId, `https://example.com/test/${page.webPageId}`);
      await prisma.$executeRawUnsafe(
        `UPDATE web_pages SET analysis_status = 'completed', analysis_phase_status = 'completed',
                analysis_completed_at = NOW() - INTERVAL '60 days', last_analyzed_phase = NULL
          WHERE id = $1::uuid`,
        page.webPageId
      );
    }

    // 再解析: early INSERT が状態を戻し、その後 Phase 0（robots.txt）/ Phase 2.5 で失敗する
    const earlyUrl = `https://example.com/test/${early.webPageId}`;
    await earlyInsert(earlyUrl, early.webPageId);
    await failInPhase(earlyUrl, early.webPageId, "0");
    await ageFailure(early.webPageId);

    const midUrl = `https://example.com/test/${mid.webPageId}`;
    await earlyInsert(midUrl, mid.webPageId);
    await failInPhase(midUrl, mid.webPageId, "2_5");
    await ageFailure(mid.webPageId);

    // 失敗状態になっていること（cron の旧条件を満たす）/ both match the old cron condition
    for (const page of [early, mid]) {
      const row = await pageRow(page.webPageId);
      expect(row?.analysis_status).toBe("failed");
      expect(row?.last_analyzed_phase).toBeNull();
    }

    expect(await runCron()).toBe(0);
    for (const page of [early, mid]) {
      expect(await countById("web_pages", page.webPageId)).toBe(1);
      expect(await countById("section_patterns", page.sectionPatternId)).toBe(1);
      expect(await countById("motion_analysis_results", page.motionAnalysisResultId)).toBe(1);
    }
  });

  it("INV-DATA-DELETE-002: a failed page that is not yet past the retention window is kept, and an empty one stays kept while still pending / 期限内と未完了の行は消えない", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    const recent = crypto.randomUUID();
    const recentUrl = `https://example.com/recent/${recent}`;
    await earlyInsert(recentUrl, recent);
    await failInPhase(recentUrl, recent, "0"); // 失敗は今（30 日経っていない）

    const pending = crypto.randomUUID();
    await earlyInsert(`https://example.com/pending/${pending}`, pending); // まだ pending

    expect(await runCron()).toBe(0);
    expect(await countById("web_pages", recent)).toBe(1);
    expect(await countById("web_pages", pending)).toBe(1);
  });

  it("INV-DATA-DELETE-002: every one of the content tables alone is enough to keep an otherwise empty failed page / 子表のどれか 1 つだけでも残す", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // component_parts は section_pattern_id が NOT NULL（セクション無しでは存在できない）ため、単独では
    // 試せない。セクション側で守られる。 / component_parts cannot exist without a section
    // (section_pattern_id is NOT NULL), so it cannot be tried alone; the section protects it.
    const tables = PHASE0_CLEANUP_CONTENT_CHILD_TABLES.filter((t) => t !== "component_parts");
    expect(tables.length).toBeGreaterThan(0);

    for (const keep of tables) {
      await truncateGdprDomainTables(prisma);
      await prisma.$executeRawUnsafe(
        `TRUNCATE TABLE motion_analysis_results, quality_evaluations CASCADE`
      );
      const page: GdprFixtureIds = await seedGdprFixture(prisma);
      // fixture が持つ screenshot path も外し、残す子表の行だけで守られる状態にする
      await prisma.$executeRawUnsafe(
        `UPDATE web_pages SET screenshot_storage_path = NULL WHERE id = $1::uuid`,
        page.webPageId
      );
      // 他の子表の行を消す（FK の都合で section_patterns は最後）
      const others = [...tables, "component_parts"].filter(
        (t) => t !== keep && t !== "section_patterns"
      );
      for (const table of others) {
        if (table === "quality_benchmarks") {
          await prisma.$executeRawUnsafe(
            `DELETE FROM quality_benchmarks WHERE web_page_id = $1::uuid`,
            page.webPageId
          );
        } else if (table === "quality_evaluations") {
          await prisma.$executeRawUnsafe(
            `DELETE FROM quality_evaluations WHERE target_id = $1::uuid`,
            page.webPageId
          );
        } else {
          await prisma.$executeRawUnsafe(
            `DELETE FROM ${table} WHERE web_page_id = $1::uuid`,
            page.webPageId
          );
        }
      }
      if (keep !== "section_patterns") {
        await prisma.$executeRawUnsafe(
          `DELETE FROM quality_benchmarks WHERE section_pattern_id = $1::uuid`,
          page.sectionPatternId
        );
        await prisma.$executeRawUnsafe(
          `DELETE FROM section_patterns WHERE web_page_id = $1::uuid`,
          page.webPageId
        );
      }
      if (keep === "quality_evaluations") {
        await prisma.$executeRawUnsafe(
          `INSERT INTO quality_evaluations (id, target_type, target_id, overall_score, grade, anti_ai_cliche, evaluator_version)
           VALUES ($1::uuid, 'web_page', $2::uuid, 80, 'B', '{}'::jsonb, 'test')`,
          crypto.randomUUID(),
          page.webPageId
        );
      }
      await prisma.$executeRawUnsafe(
        `UPDATE web_pages SET analysis_status = 'failed', last_analyzed_phase = NULL,
                analysis_completed_at = NOW() - INTERVAL '30 days'
          WHERE id = $1::uuid`,
        page.webPageId
      );

      const remaining = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
        keep === "quality_evaluations"
          ? `SELECT COUNT(*)::bigint AS count FROM quality_evaluations WHERE target_id = $1::uuid`
          : `SELECT COUNT(*)::bigint AS count FROM ${keep} WHERE web_page_id = $1::uuid`,
        page.webPageId
      );
      expect(Number(remaining[0]!.count), `fixture must still hold a ${keep} row`).toBeGreaterThan(
        0
      );

      expect(await runCron(), `a page holding only ${keep} must be kept`).toBe(0);
      expect(await countById("web_pages", page.webPageId)).toBe(1);
    }
  });

  it("INV-DATA-DELETE-002: every table whose FK points at web_pages is classified as content or as operational / web_pages を指す FK の子表がすべて分類されている", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // pg_constraint から実際の定義を引く。新しい子表が足されたのにどちらにも無ければ赤になる
    // （中身として数え忘れると、その表だけを持つページが消える）。
    // Read the real definition from pg_constraint; a newly added child in neither list turns this red
    // (forgetting to count it as content would let a page holding only that table be deleted).
    const rows = await prisma.$queryRawUnsafe<Array<{ child: string }>>(
      `SELECT DISTINCT c.conrelid::regclass::text AS child
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.confrelid = 'web_pages'::regclass`
    );
    const actual = rows.map((r) => r.child.replace(/^public\./, "")).sort();
    // quality_evaluations は FK が無く target_id で紐づくため、FK の一覧には出ない
    const expected = [
      ...PHASE0_CLEANUP_CONTENT_CHILD_TABLES.filter((t) => t !== "quality_evaluations"),
      ...PHASE0_CLEANUP_NON_CONTENT_CHILD_TABLES,
    ].sort();
    expect(expected).toEqual(actual);
  });

  it("INV-DATA-DELETE-002: every table with target_type and target_id (no FK) is classified as content or as not content / target_type と target_id を持つ FK 無しの表がすべて分類されている", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // FK の無い「target_type + target_id」型の表は pg_constraint の検査に出ない。information_schema から
    // 両方の列を持つ表を集め、content 一覧か明示の対象外に無ければ赤にする（中身として数え忘れると、
    // その表だけを持つページが消える）。 / Tables of the FK-less target_type + target_id shape are
    // invisible to the pg_constraint check. Collect every table with both columns and require it to be in
    // the content list or the explicit exclusion; forgetting to count one would let a page holding only
    // that table be deleted.
    const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT c.table_name
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'target_type'
          AND EXISTS (
            SELECT 1 FROM information_schema.columns d
             WHERE d.table_schema = c.table_schema AND d.table_name = c.table_name AND d.column_name = 'target_id')`
    );
    const actual = rows.map((r) => r.table_name).sort();
    expect(actual.length).toBeGreaterThan(0); // 検知が空振りしていない / the probe finds something

    const classifiedContent = new Set<string>(PHASE0_CLEANUP_CONTENT_CHILD_TABLES);
    const classifiedNot = new Set<string>(PHASE0_CLEANUP_NON_CONTENT_TARGET_TABLES);
    const unclassified = actual.filter((t) => !classifiedContent.has(t) && !classifiedNot.has(t));
    expect(
      unclassified,
      `unclassified target_type/target_id tables: ${unclassified.join(", ")}`
    ).toEqual([]);

    // 対象外の一覧に古い名前が残っていないこと（表が消えた / 名前が変わったら気づく）
    // the exclusion list holds no stale name
    for (const t of PHASE0_CLEANUP_NON_CONTENT_TARGET_TABLES) {
      expect(actual, `${t} no longer has target_type/target_id`).toContain(t);
    }
    // content 側の target 型の表は、cron の SQL が target_type で引くものだけ
    expect(actual).toContain("quality_evaluations");
  });
});
