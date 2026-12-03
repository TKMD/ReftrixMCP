// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — gdpr-delete / INV-DATA-DELETE-002
 * Phase 0 cleanup cron vs a re-analysis that starts while the cron is deleting (two real connections)
 *
 * cron の削除は「選択 → transaction 内で `FOR UPDATE` により取り直して再確認 → 子表 → ページ」の順。
 * `FOR UPDATE` が守るのは、再解析が子行を書く**前**に `web_pages` を更新する順序である
 * （`phase0-cleanup.service.ts` のヘッダー「FOR UPDATE が守るもの」）。この test は実 DB の 2 接続で、
 * その振る舞いを固定する: 再解析側（接続 A）が W0 の更新と子行の INSERT を commit 前に止め、cron
 * （接続 B）を流す。cron の `FOR UPDATE` は A の更新を待ち、A が commit した後の再評価で
 * （`analysis_status` が `pending`）対象から外れる。ページも子行も残る。
 * `FOR UPDATE` を外すと、cron は選択時の古い状態で消し、A の子行ごとページが消える（mutation で確認）。
 *
 * The cron deletes in the order: select → re-read under `FOR UPDATE` and re-check inside a transaction
 * → child tables → pages. What `FOR UPDATE` protects is the ordering "a re-analysis updates `web_pages`
 * before it writes child rows" (see the header of `phase0-cleanup.service.ts`). With two real
 * connections this test pins it: the re-analysis (connection A) does its W0 update and a child INSERT
 * and holds them uncommitted; the cron (connection B) runs. Its `FOR UPDATE` waits on A's update and,
 * after A commits, the row is re-evaluated (`analysis_status` is `pending`) and drops out; the page and
 * the child row stay. Without `FOR UPDATE` the cron deletes from the stale selection and the page goes
 * with A's child row (confirmed by mutation).
 *
 * INV-DATA-DELETE-002
 *
 * @module tests/regression/standing/gdpr-delete/inv-data-delete-002-phase0-cleanup-concurrent
 */

import * as crypto from "node:crypto";
import { describe, it, beforeAll, afterAll, beforeEach, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type * as AuditLogModule from "../../../../src/services/audit-log.service";

import { assertInvName } from "../_setup/inv-assert";
import {
  createTestPrismaClient,
  ensureSchemaAppliedOnce,
  truncateGdprDomainTables,
} from "../_setup/gdpr-test-fixtures";
import {
  createPhase0CleanupService,
  type IPhase0CleanupPrismaClient,
} from "../../../../src/services/phase0-cleanup.service";
import { buildEarlyInsertUpsertArgs } from "../../../../src/workers/phases/web-page-ingest-writes";
import { logger } from "../../../../src/utils/logger";

// audit_logs への書き込み（cron 側）はこの test の対象外 / cron-side audit logging is out of scope here
vi.mock("../../../../src/services/audit-log.service", async (importOriginal) => ({
  ...(await importOriginal<typeof AuditLogModule>()),
  getAuditLogService: (): { log: () => Promise<undefined> } => ({
    log: async (): Promise<undefined> => undefined,
  }),
}));

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const WAIT_FOR_LOCK_TIMEOUT_MS = 15_000;

/** 接続 A（再解析側）。cron 側は B / Connection A is the re-analysis; B is the cron */
let connA: PrismaClient;
let connB: PrismaClient;

async function countById(client: PrismaClient, table: string, id: string): Promise<number> {
  const rows = await client.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint AS count FROM ${table} WHERE id = $1::uuid`,
    id
  );
  return Number(rows[0]?.count ?? 0n);
}

/**
 * cron の接続が A（`aPid`）の持つロックを待つまで待つ。`pg_blocking_pids` で A を名指しするので、無関係な
 * ロック待ちでは進まない（TDA L-2a）。待ちの種類は問わない: `FOR UPDATE` があれば再確認の SELECT が、
 * 無ければ DELETE が待つ（どちらでも A の commit 後に結果が分かれ、assert が赤になる）。
 * Wait until some backend is blocked by A (`aPid`). Naming A through `pg_blocking_pids` keeps an unrelated
 * lock wait from releasing A early (TDA L-2a). The kind of wait does not matter: with `FOR UPDATE` the
 * re-check SELECT waits; without it the DELETE does (either way the outcome after A commits differs and
 * the assertions turn red).
 */
async function waitUntilCronIsBlockedOnRowLock(aPid: number): Promise<void> {
  const deadline = Date.now() + WAIT_FOR_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const rows = await connA.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT COUNT(*)::bigint AS n
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND pg_blocking_pids(pid) @> ARRAY[$1::int]`,
      aPid
    );
    if (Number(rows[0]?.n ?? 0n) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("the cron never blocked on the web_pages row lock");
}

describe("INV-DATA-DELETE-002: Phase 0 cleanup cron does not delete a page whose re-analysis starts while it runs", () => {
  beforeAll(async () => {
    await ensureSchemaAppliedOnce(process.env.DATABASE_URL!);
    connA = createTestPrismaClient();
    connB = createTestPrismaClient();
    await Promise.all([connA.$connect(), connB.$connect()]);
  });

  afterAll(async () => {
    await Promise.all([connA?.$disconnect(), connB?.$disconnect()]);
  });

  beforeEach(async () => {
    await truncateGdprDomainTables(connA);
  });

  it("INV-DATA-DELETE-002: the cron waits on the W0 update, re-evaluates after it commits, and keeps the page and its new child row / cron は W0 の更新を待ち、commit 後の再評価で対象から外してページと子行を残す", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-DATA-DELETE-002");

    // 失敗して 30 日経った、中身の無い行（cron の対象）/ an empty failed row past retention (a cron target)
    const pageId = crypto.randomUUID();
    const url = `https://example.com/concurrent/${pageId}`;
    await connA.$executeRawUnsafe(
      `INSERT INTO web_pages (id, url, source_type, usage_scope, analysis_status, analysis_completed_at, updated_at)
       VALUES ($1::uuid, $2, 'user_provided', 'inspiration_only', 'failed', NOW() - INTERVAL '30 days', NOW())`,
      pageId,
      url
    );
    const sectionId = crypto.randomUUID();

    let releaseA!: () => void;
    const aMayCommit = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aHoldsLock!: (pid: number) => void;
    const aHoldsLockSignal = new Promise<number>((resolve) => {
      aHoldsLock = resolve;
    });

    // 接続 A: 再解析の冒頭（W0 の更新）→ 子行の INSERT → commit を止める
    const reanalysis = connA.$transaction(
      async (tx) => {
        await tx.webPage.upsert(
          buildEarlyInsertUpsertArgs({ webPageId: pageId, normalizedUrl: url })
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO section_patterns (id, web_page_id, section_type, position_index, layout_info, updated_at)
           VALUES ($1::uuid, $2::uuid, 'hero', 0, '{}'::jsonb, NOW())`,
          sectionId,
          pageId
        );
        const pidRows = await tx.$queryRawUnsafe<Array<{ pid: number }>>(
          `SELECT pg_backend_pid() AS pid`
        );
        aHoldsLock(Number(pidRows[0]?.pid));
        await aMayCommit;
      },
      { timeout: 60_000, maxWait: 15_000 }
    );
    const aPid = await aHoldsLockSignal;

    // cron は失敗を握りつぶして 0 を返すので、warn が出ていないことも確かめる（TDA L-2b）
    // The cron swallows failures and returns 0, so also require that it logged no warning (TDA L-2b)
    const warnSpy = vi.spyOn(logger, "warn");

    // 接続 B: cron。選択は A の未コミットの更新を見ず（失敗の行）、`FOR UPDATE` で A を待つ
    const cron = createPhase0CleanupService({
      prisma: connB as unknown as IPhase0CleanupPrismaClient,
    }).cleanupStaleFailedRows(SEVEN_DAYS_MS);

    // 失敗しても A の transaction とロックを残さない（TDA L-1）/ never leave A's transaction and lock behind on failure (TDA L-1)
    let deleted: number;
    let warnings: unknown[][];
    try {
      // 待っていることを確かめてから A を commit する / confirm the cron is blocked, then let A commit
      await waitUntilCronIsBlockedOnRowLock(aPid);
      releaseA();
      await reanalysis;
      deleted = await cron;
    } finally {
      warnings = [...warnSpy.mock.calls];
      releaseA();
      await Promise.allSettled([reanalysis, cron]);
      warnSpy.mockRestore();
    }

    // 待った後の再評価で対象から外れる: 何も消さず、ページも子行も残る
    expect(deleted).toBe(0);
    expect(warnings).toEqual([]);
    expect(await countById(connA, "web_pages", pageId)).toBe(1);
    expect(await countById(connA, "section_patterns", sectionId)).toBe(1);
    const row = await connA.$queryRawUnsafe<Array<{ analysis_status: string }>>(
      `SELECT analysis_status FROM web_pages WHERE id = $1::uuid`,
      pageId
    );
    expect(row[0]?.analysis_status).toBe("pending");
  });
});
