// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — gdpr-delete / INV-DATA-DELETE-002 live-motion inventory extension
 *
 * ADR-0057 Amendment 1: Phase 2 は Phase 0 の動きの記録を `motion_analysis_results`
 * （`result_type = 'live_motion_inventory'`）に保存する。この行は `web_page_id` の FK が
 * `ON DELETE SET NULL` のため、`data.delete` が明示的に消さないと `web_page_id = NULL` の孤児行として
 * 残る。この test は実際の保存関数で書いた行が `data.delete(target=page)` で消え、別ページの行は
 * 残ることを実 DB で確かめる。
 *
 * ADR-0057 Amendment 1: Phase 2 persists the Phase 0 live-motion record into
 * `motion_analysis_results` (`result_type = 'live_motion_inventory'`). The `web_page_id` FK is
 * `ON DELETE SET NULL`, so unless `data.delete` removes the row explicitly it would survive as an
 * orphan with `web_page_id = NULL`. This test writes rows with the production save function against
 * a real DB and asserts `data.delete(target=page)` removes them while another page's row stays.
 *
 * INV-DATA-DELETE-002 (cross-tag: INV-LIVE-MOTION-FAIL-OPEN-001 storage side)
 *
 * @see ADR-0057 Amendment 1
 * @module tests/regression/standing/gdpr-delete/inv-data-delete-002-live-motion-inventory
 */

import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import type { PrismaClient } from "@prisma/client";

import { assertInvName } from "../_setup/inv-assert";
import {
  createTestPrismaClient,
  ensureSchemaAppliedOnce,
  truncateGdprDomainTables,
} from "../_setup/gdpr-test-fixtures";
import {
  dataDeleteHandler,
  setDataDeleteServiceFactory,
  resetDataDeleteServiceFactory,
} from "../../../../src/tools/data/data.tool";
import {
  GdprDeletionService,
  setGdprPrismaClientFactory,
  resetGdprPrismaClientFactory,
  setGdprScreenshotPersistenceFactory,
  resetGdprScreenshotPersistenceFactory,
  resetGdprDeletionService,
  type GdprPrismaClient,
} from "../../../../src/services/gdpr-deletion.service";
import {
  setAuditLogPrismaClientFactory,
  resetAuditLogPrismaClientFactory,
  resetAuditLogService,
  type AuditLogPrismaClient,
} from "../../../../src/services/audit-log.service";
import {
  createScreenshotPersistenceService,
  type IScreenshotPersistencePrismaClient,
} from "../../../../src/services/screenshot-persistence.service";
import {
  prepareLiveMotionInventoryMerge,
  saveLiveMotionInventory,
  type LiveMotionPrismaClient,
  type LiveMotionPrismaTx,
} from "../../../../src/services/motion/live-motion-persistence.service";
import { parseLiveMotionPayload } from "../../../../src/services/motion/live-motion-capture";

let prisma: PrismaClient;

const INVENTORY = parseLiveMotionPayload({
  v: 1,
  hookIntact: true,
  sampledMs: 500,
  rafCalls: 12,
  intersectionObservers: 1,
  runningAnimations: 0,
  contexts: { requested: { webgl2: 1 }, succeeded: { webgl2: 1 }, failed: {}, mismatched: {} },
  offscreen: { requested: {}, succeeded: {}, failed: {} },
  transferredToOffscreen: 0,
  trackedContexts: 1,
  offDomContexts: 0,
  canvases: {
    total: 1,
    listed: [
      {
        width: 640,
        height: 360,
        cssWidth: 640,
        cssHeight: 360,
        contextType: "webgl2",
        visible: true,
      },
    ],
  },
  videos: { total: 0, listed: [] },
  libraries: [{ id: "three", evidence: ["global"], version: "160", activity: null }],
  probe: { available: true, renderer: "SwiftShader" },
});

async function insertWebPage(client: PrismaClient, id: string, label: string): Promise<void> {
  await client.$executeRawUnsafe(
    `INSERT INTO web_pages (id, url, source_type, usage_scope, updated_at)
     VALUES ($1::uuid, $2, 'user_provided', 'inspiration_only', NOW())`,
    id,
    `https://example.com/${label}/${id}`
  );
}

async function countResults(
  client: PrismaClient,
  webPageId: string,
  resultType?: string
): Promise<number> {
  const rows =
    resultType === undefined
      ? await client.$queryRawUnsafe<Array<{ count: bigint }>>(
          `SELECT COUNT(*)::bigint AS count FROM motion_analysis_results WHERE web_page_id = $1::uuid`,
          webPageId
        )
      : await client.$queryRawUnsafe<Array<{ count: bigint }>>(
          `SELECT COUNT(*)::bigint AS count FROM motion_analysis_results
           WHERE web_page_id = $1::uuid AND result_type = $2`,
          webPageId,
          resultType
        );
  return Number(rows[0]?.count ?? 0n);
}

async function countOrphanLiveRows(client: PrismaClient): Promise<number> {
  const rows = await client.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint AS count FROM motion_analysis_results
     WHERE web_page_id IS NULL AND result_type = 'live_motion_inventory'`
  );
  return Number(rows[0]?.count ?? 0n);
}

/**
 * 保存を `create` の後・commit の前で止める接続（lock は本物の `$executeRaw` で取る）。
 * A connection that holds a save after `create` and before commit (the lock is taken for real).
 */
function holdAfterCreate(client: PrismaClient): {
  client: LiveMotionPrismaClient;
  created: Promise<void>;
  release: () => void;
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markCreated!: () => void;
  const created = new Promise<void>((resolve) => {
    markCreated = resolve;
  });
  const holding = {
    $transaction: <T>(fn: (tx: never) => Promise<T>): Promise<T> =>
      client.$transaction(async (tx) => {
        const wrapped = {
          $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) =>
            tx.$executeRaw(query, ...values),
          motionAnalysisResult: {
            deleteMany: (args: Parameters<typeof tx.motionAnalysisResult.deleteMany>[0]) =>
              tx.motionAnalysisResult.deleteMany(args),
            create: async (args: Parameters<typeof tx.motionAnalysisResult.create>[0]) => {
              const row = await tx.motionAnalysisResult.create(args);
              markCreated();
              await gate;
              return row;
            },
          },
        };
        return fn(wrapped as never);
      }),
  } as unknown as LiveMotionPrismaClient;
  return { client: holding, created, release };
}

async function waitingAdvisoryLocks(client: PrismaClient): Promise<number> {
  const rows = await client.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint AS count FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
  );
  return Number(rows[0]?.count ?? 0n);
}

describe("INV-DATA-DELETE-002: live_motion_inventory rows in motion_analysis_results (ADR-0057 Amendment 1)", () => {
  beforeAll(async () => {
    await ensureSchemaAppliedOnce(process.env.DATABASE_URL!);

    prisma = createTestPrismaClient();
    await prisma.$connect();

    setGdprPrismaClientFactory(() => prisma as unknown as GdprPrismaClient);
    setAuditLogPrismaClientFactory(() => prisma as unknown as AuditLogPrismaClient);
    const screenshotSvc = createScreenshotPersistenceService({
      prisma: prisma as unknown as IScreenshotPersistencePrismaClient,
    });
    setGdprScreenshotPersistenceFactory(() => screenshotSvc);

    const gdprSvc = new GdprDeletionService();
    setDataDeleteServiceFactory(() => gdprSvc);
  });

  afterAll(async () => {
    resetDataDeleteServiceFactory();
    resetGdprPrismaClientFactory();
    resetGdprScreenshotPersistenceFactory();
    resetAuditLogPrismaClientFactory();
    resetGdprDeletionService();
    resetAuditLogService();
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await truncateGdprDomainTables(prisma);
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE motion_analysis_results CASCADE`);
  });

  it("INV-DATA-DELETE-002: data.delete(target=page) removes the live_motion_inventory row written by the production save function and leaves another page's row / data.delete が保存済みの live_motion_inventory 行を消し、別ページの行は残す", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const targetId = crypto.randomUUID();
    const bystanderId = crypto.randomUUID();
    await insertWebPage(prisma, targetId, "live-target");
    await insertWebPage(prisma, bystanderId, "live-bystander");

    // 実際の保存関数で書く（fixture の raw INSERT ではなく）/ written by the production save function
    const client = prisma as unknown as LiveMotionPrismaClient;
    expect(await saveLiveMotionInventory(client, targetId, INVENTORY)).toEqual({ saved: true });
    expect(await saveLiveMotionInventory(client, bystanderId, INVENTORY)).toEqual({ saved: true });
    // 同じ表の別 result_type の行も一緒に消えること / a row of another result_type goes too
    await prisma.$executeRawUnsafe(
      `INSERT INTO motion_analysis_results (id, web_page_id, result_type, frame_index, result_data, updated_at)
       VALUES ($1::uuid, $2::uuid, 'animation_zone', 0, '{}'::jsonb, NOW())`,
      crypto.randomUUID(),
      targetId
    );

    expect(await countResults(prisma, targetId, "live_motion_inventory")).toBe(1);
    expect(await countResults(prisma, targetId)).toBe(2);
    expect(await countResults(prisma, bystanderId, "live_motion_inventory")).toBe(1);

    const result = await dataDeleteHandler({
      target: "page",
      id: targetId,
      reason: "GDPR Art.17 — INV-DATA-DELETE-002 live_motion_inventory extension",
      confirm: true,
    });
    expect(result.success).toBe(true);

    // 対象ページの行は全 result_type で 0、孤児（web_page_id NULL）も残らない
    expect(await countResults(prisma, targetId)).toBe(0);
    expect(await countOrphanLiveRows(prisma)).toBe(0);
    // 別ページの行は残る / the other page's row stays
    expect(await countResults(prisma, bystanderId, "live_motion_inventory")).toBe(1);
  });

  it("INV-DATA-DELETE-002: re-saving for the same page replaces the row instead of accumulating (one live_motion_inventory row per page) / 再保存は置き換えで 1 ページ 1 行", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const pageId = crypto.randomUUID();
    await insertWebPage(prisma, pageId, "live-resave");
    const client = prisma as unknown as LiveMotionPrismaClient;

    expect(await saveLiveMotionInventory(client, pageId, INVENTORY)).toEqual({ saved: true });
    expect(await saveLiveMotionInventory(client, pageId, INVENTORY)).toEqual({ saved: true });
    expect(await countResults(prisma, pageId, "live_motion_inventory")).toBe(1);

    // 保存した JSON が検証済みの記録そのもので、サイトを特定する文字列を含まない
    const rows = await prisma.$queryRawUnsafe<
      Array<{ result_data: unknown; source_url: string | null; metadata: unknown }>
    >(
      `SELECT result_data, source_url, metadata FROM motion_analysis_results
       WHERE web_page_id = $1::uuid AND result_type = 'live_motion_inventory'`,
      pageId
    );
    expect(rows[0]?.source_url).toBeNull();
    expect(JSON.stringify(rows[0]?.result_data)).not.toMatch(/https?:|example\.com/);
    expect(rows[0]?.metadata).toEqual({ schemaVersion: 1, source: "phase-0-live-motion" });
  });

  it("INV-DATA-DELETE-002: two concurrent saves for the same page leave one live_motion_inventory row (advisory lock; tracked-issues testing.md §56) / 並行する 2 つの保存でも 1 ページ 1 行", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const pageId = crypto.randomUUID();
    await insertWebPage(prisma, pageId, "live-concurrent");

    // 2 本目の接続 / the second connection
    const prismaB = createTestPrismaClient();
    await prismaB.$connect();

    // 接続 A は create の後、commit の前で止める / connection A is held after `create`, before commit
    const held = holdAfterCreate(prisma);
    const holdingA = held.client;
    const aCreated = held.created;
    const releaseA = held.release;

    try {
      const saveA = saveLiveMotionInventory(holdingA, pageId, INVENTORY);
      await aCreated;
      const saveB = saveLiveMotionInventory(
        prismaB as unknown as LiveMotionPrismaClient,
        pageId,
        INVENTORY
      );

      // B が完了するか、advisory lock を待つまで見る / until B finishes or waits on the advisory lock
      let bFinished = false;
      void saveB.then(() => {
        bFinished = true;
      });
      let sawWaiter = false;
      for (let i = 0; i < 40 && !bFinished && !sawWaiter; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        sawWaiter = (await waitingAdvisoryLocks(prisma)) > 0;
      }
      releaseA();

      expect(await saveA).toEqual({ saved: true });
      expect(await saveB).toEqual({ saved: true });
      // ロックが無ければ B は A の未コミットの行を見ずに先に完了する / without the lock B finishes first
      expect(sawWaiter).toBe(true);
      expect(await countResults(prisma, pageId, "live_motion_inventory")).toBe(1);
    } finally {
      releaseA();
      await prismaB.$disconnect();
    }
  });

  it("INV-DATA-DELETE-002: merging duplicate URLs keeps one live_motion_inventory row when both pages hold one (cleanup-duplicate-urls step 5; tracked-issues testing.md §56) / 重複 URL の統合後も 1 ページ 1 行", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const canonicalId = crypto.randomUUID();
    const duplicateId = crypto.randomUUID();
    const quietId = crypto.randomUUID();
    await insertWebPage(prisma, canonicalId, "merge-canonical");
    await insertWebPage(prisma, duplicateId, "merge-duplicate");
    await insertWebPage(prisma, quietId, "merge-quiet");
    const client = prisma as unknown as LiveMotionPrismaClient;
    expect(await saveLiveMotionInventory(client, canonicalId, INVENTORY)).toEqual({ saved: true });
    expect(await saveLiveMotionInventory(client, duplicateId, INVENTORY)).toEqual({ saved: true });
    expect(await saveLiveMotionInventory(client, quietId, INVENTORY)).toEqual({ saved: true });
    // 重複側にだけ別 result_type の行（移すだけで衝突しない）/ a row of another type on the duplicate only
    await prisma.$executeRawUnsafe(
      `INSERT INTO motion_analysis_results (id, web_page_id, result_type, frame_index, result_data, updated_at)
       VALUES ($1::uuid, $2::uuid, 'animation_zone', 0, '{}'::jsonb, NOW())`,
      crypto.randomUUID(),
      duplicateId
    );

    // script の手順 5 と同じ形: 移す前に、移し先の同じ種類の行を空ける
    // The shape of the script's step 5: clear the target's live row before the move
    await prisma.$transaction(async (tx) => {
      await prepareLiveMotionInventoryMerge(
        tx as unknown as LiveMotionPrismaTx,
        canonicalId,
        duplicateId
      );
      await tx.motionAnalysisResult.updateMany({
        where: { webPageId: duplicateId },
        data: { webPageId: canonicalId },
      });
    });
    expect(await countResults(prisma, canonicalId, "live_motion_inventory")).toBe(1);
    expect(await countResults(prisma, canonicalId)).toBe(2);
    expect(await countResults(prisma, duplicateId)).toBe(0);
    expect(await countOrphanLiveRows(prisma)).toBe(0);

    // 重複側に live の行が無いときは、移し先の行に触れない / without a live row on the duplicate the target's row stays
    const emptyDuplicateId = crypto.randomUUID();
    await insertWebPage(prisma, emptyDuplicateId, "merge-empty-duplicate");
    await prisma.$transaction(async (tx) => {
      await prepareLiveMotionInventoryMerge(
        tx as unknown as LiveMotionPrismaTx,
        quietId,
        emptyDuplicateId
      );
    });
    expect(await countResults(prisma, quietId, "live_motion_inventory")).toBe(1);
  });

  it("INV-DATA-DELETE-002: a duplicate-URL merge waits for a worker save on the duplicate page and leaves no orphan live row (both ids are locked; tracked-issues testing.md §56) / 重複側の保存を待ち、孤児の live 行を残さない", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    expect(INVENTORY).not.toBeNull();

    const canonicalId = crypto.randomUUID();
    const duplicateId = crypto.randomUUID();
    await insertWebPage(prisma, canonicalId, "merge-race-canonical");
    await insertWebPage(prisma, duplicateId, "merge-race-duplicate");
    const client = prisma as unknown as LiveMotionPrismaClient;
    expect(await saveLiveMotionInventory(client, canonicalId, INVENTORY)).toEqual({ saved: true });
    expect(await saveLiveMotionInventory(client, duplicateId, INVENTORY)).toEqual({ saved: true });

    const prismaC = createTestPrismaClient();
    await prismaC.$connect();
    // worker が重複側のページに再保存している途中（create 済み、commit 前）
    // A worker re-saving the duplicate page: `create` done, not yet committed
    const worker = holdAfterCreate(prisma);
    try {
      const workerSave = saveLiveMotionInventory(worker.client, duplicateId, INVENTORY);
      await worker.created;

      // script の手順 5 と、ページ自体の削除（FK は SET NULL）/ the script's step 5, then the page delete (FK is SET NULL)
      let mergeDone = false;
      const merge = prismaC
        .$transaction(async (tx) => {
          await prepareLiveMotionInventoryMerge(
            tx as unknown as LiveMotionPrismaTx,
            canonicalId,
            duplicateId
          );
          await tx.motionAnalysisResult.updateMany({
            where: { webPageId: duplicateId },
            data: { webPageId: canonicalId },
          });
          await tx.$executeRawUnsafe(`DELETE FROM web_pages WHERE id = $1::uuid`, duplicateId);
        })
        .then(() => {
          mergeDone = true;
        });

      // 統合が重複側の lock を待つのを見る。lock が無ければ待たずに進む
      // The merge is seen waiting on the duplicate's lock; without it the merge does not wait there
      let sawWaiter = false;
      for (let i = 0; i < 40 && !mergeDone && !sawWaiter; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        sawWaiter = (await waitingAdvisoryLocks(prisma)) > 0;
      }
      worker.release();
      expect(await workerSave).toEqual({ saved: true });
      await merge;

      expect(sawWaiter).toBe(true);
      // 孤児（web_page_id NULL）は残らず、正規側のページの live 行は 1 行
      // No orphan (web_page_id NULL) remains and the canonical page holds a single live row
      expect(await countOrphanLiveRows(prisma)).toBe(0);
      expect(await countResults(prisma, canonicalId, "live_motion_inventory")).toBe(1);
    } finally {
      worker.release();
      await prismaC.$disconnect();
    }
  });

  it("INV-DATA-DELETE-002: cleanup-duplicate-urls.ts calls prepareLiveMotionInventoryMerge before it moves motion_analysis_results (the script runs main() on import, so the call order is pinned from source) / script は移す前に helper を呼ぶ", () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");
    const script = readFileSync(
      path.resolve(__dirname, "../../../../scripts/cleanup-duplicate-urls.ts"),
      "utf8"
    );
    const prepare = script.indexOf("prepareLiveMotionInventoryMerge(");
    const move = script.indexOf("tx.motionAnalysisResult.updateMany(");
    expect(prepare).toBeGreaterThan(-1);
    expect(move).toBeGreaterThan(prepare);
  });
});
