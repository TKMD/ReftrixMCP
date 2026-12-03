// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — large-page domain
 *
 * INV-BACKFILL-STALE-ROW-REPAIR-001 (operator CLI `src/scripts/repair-stale-backfill-rows.ts`)
 *
 * #332 / #346 より前の不具合が残した `web_pages` の backfill 行を直す CLI の契約:
 *   - completed + 失敗理由か失敗時刻あり → 失敗理由・失敗時刻だけ NULL（開始時刻・skip 時刻・
 *     retry 回数は残す、#346 M-1）
 *   - failed + supervisor_restart_orphan + retry >= 上限 → 残り 0 件なら completed、残りが
 *     あれば retry 0 + failed_with_known_reason（recovery cron が投入し直す）
 *   - 書き込みは対象の条件での CAS（条件から外れた行は書かない）
 *   - dry-run は何も書かない（audit も）。対象外の行には触れない
 *   - `--confirm` で 1 行でも変えた run は audit_logs に 1 行
 *
 * Contract of the repair CLI for backfill rows left by the bugs fixed in #332 / #346:
 * category transitions, compare-and-set writes, a dry-run that writes nothing, rows
 * outside the categories untouched, one audit row per changing `--confirm` run, and the
 * recovery cron actually re-enqueuing the rows handed to it. Real Prisma DB (testcontainer).
 *
 * @see apps/mcp-server/src/scripts/repair-stale-backfill-rows.ts
 * @see apps/mcp-server/DATA_RETENTION.md §11.15
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import { assertInvName } from "../_setup/inv-assert";
import {
  cleanupSeededWebPage,
  seedMinimalWebPage,
  seedMotionPattern,
  seedSectionEmbedding,
} from "./_fixtures/seed-large-page";
import {
  RESTART_ORPHAN_REASON,
  formatReport,
  parseArgs,
  runStaleBackfillRepair,
  type StaleRepairArgs,
} from "../../../../src/scripts/repair-stale-backfill-rows";
import {
  AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED,
  AUDIT_ACTOR_BACKFILL_STALE_ROW_REPAIR,
} from "../../../../src/audit/audit-actions";
import {
  bootstrapAuditLogServiceForScript,
  resetAuditLogPrismaClientFactory,
  resetAuditLogService,
  truncateAuditTargetId,
  type AuditLogPrismaClient,
} from "../../../../src/services/audit-log.service";
import { runRecoveryCycle } from "../../../../src/services/backfill-recovery-reconciliation.service";
import { classifyFailureReasonPolicy } from "../../../../src/utils/embedding-backfill-failure-reason-helpers";
import {
  SKIP_RECOVERY_RETRY_CAP,
  type EmbeddingBackfillJobData,
  type EmbeddingBackfillJobResult,
} from "../../../../src/queues/embedding-backfill-queue";

const INV = "INV-BACKFILL-STALE-ROW-REPAIR-001";

const CONFIRM: StaleRepairArgs = { confirm: true, dryRun: false, batchSize: 2 };
const DRY_RUN: StaleRepairArgs = { confirm: false, dryRun: true, batchSize: 2 };
const FIXED_NOW = new Date("2026-11-29T00:00:00.000Z");
const T_START = new Date("2026-11-01T00:00:00.000Z");
const T_SKIP = new Date("2026-11-02T00:00:00.000Z");
const T_FAIL = new Date("2026-11-03T00:00:00.000Z");

interface BackfillState {
  status: string;
  failureReason: string | null;
  failedAt: Date | null;
  retryCount: number;
  startedAt: Date | null;
  skippedAt: Date | null;
  updatedAt: Date;
}

interface SeedState {
  status: string;
  failureReason?: string | null;
  failedAt?: Date | null;
  retryCount: number;
}

async function seedPage(prisma: PrismaClient, state: SeedState): Promise<string> {
  const { webPageId } = await seedMinimalWebPage(prisma);
  await prisma.webPage.update({
    where: { id: webPageId },
    data: {
      embeddingBackfillStatus: state.status as never,
      embeddingBackfillFailureReason: state.failureReason ?? null,
      embeddingBackfillFailedAt: state.failedAt ?? null,
      embeddingBackfillRetryCount: state.retryCount,
      embeddingBackfillStartedAt: T_START,
      embeddingBackfillSkippedAt: T_SKIP,
    },
  });
  return webPageId;
}

async function readState(prisma: PrismaClient, webPageId: string): Promise<BackfillState> {
  const row = await prisma.webPage.findUniqueOrThrow({
    where: { id: webPageId },
    select: {
      embeddingBackfillStatus: true,
      embeddingBackfillFailureReason: true,
      embeddingBackfillFailedAt: true,
      embeddingBackfillRetryCount: true,
      embeddingBackfillStartedAt: true,
      embeddingBackfillSkippedAt: true,
      updatedAt: true,
    },
  });
  return {
    status: row.embeddingBackfillStatus,
    failureReason: row.embeddingBackfillFailureReason,
    failedAt: row.embeddingBackfillFailedAt,
    retryCount: row.embeddingBackfillRetryCount,
    startedAt: row.embeddingBackfillStartedAt,
    skippedAt: row.embeddingBackfillSkippedAt,
    updatedAt: row.updatedAt,
  };
}

async function countRunAudits(prisma: PrismaClient): Promise<number> {
  return prisma.auditLog.count({ where: { action: AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED } });
}

/**
 * `webPage.updateMany` が `raceId` の行に書く直前に、その行の状態を `in_progress` に変える
 * client（他の書き手が先に動いた状況）/ a client where another writer moves `raceId` first.
 */
function racingClient(prisma: PrismaClient, raceId: string): PrismaClient {
  const webPage = new Proxy(prisma.webPage, {
    get(target, key): unknown {
      if (key === "updateMany") {
        return async (args: { where: { id?: string } }): Promise<unknown> => {
          if (args.where.id === raceId) {
            await prisma.webPage.update({
              where: { id: raceId },
              data: { embeddingBackfillStatus: "in_progress" },
            });
          }
          return target.updateMany(args as never);
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
  return new Proxy(prisma, {
    get(target, key): unknown {
      if (key === "webPage") return webPage;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}

type MockedQueue = Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;

/** recovery cron 用の queue mock (queued-rescue-014 と同じ fail-open 経路) */
function buildQueueMock(): { queue: MockedQueue; add: ReturnType<typeof vi.fn> } {
  const add = vi.fn(async () => ({ id: "mock-job" }));
  const queue = {
    getJob: vi.fn(async () => null),
    getJobCountByTypes: vi.fn(async () => 0),
    get client() {
      return Promise.reject(new Error("redis-unavailable (test fail-open)"));
    },
    add,
  } as unknown as MockedQueue;
  return { queue, add };
}

describe(`${INV}: stale backfill row repair CLI`, () => {
  beforeEach(() => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
  });

  describe(`${INV}: argument parsing and constants (no DB)`, () => {
    it(`${INV}: dry-run is the default, --confirm writes, unknown / conflicting args are rejected`, () => {
      expect(parseArgs(["node", "s"])).toMatchObject({ confirm: false, dryRun: true });
      expect(parseArgs(["node", "s", "--confirm", "--batch", "50"])).toEqual({
        confirm: true,
        dryRun: false,
        batchSize: 50,
      });
      expect(() => parseArgs(["node", "s", "--apply"])).toThrow(/Unknown argument/);
      expect(() => parseArgs(["node", "s", "--confirm", "--dry-run"])).toThrow(/exclusive/);
      expect(() => parseArgs(["node", "s", "--batch", "0"])).toThrow(/--batch/);
      expect(() => parseArgs(["node", "s", "--batch"])).toThrow(/--batch/);
    });

    it(`${INV}: the reason handed to the recovery cron is auto-recoverable`, () => {
      expect(classifyFailureReasonPolicy(RESTART_ORPHAN_REASON)).toBe("auto_recoverable");
    });
  });

  describe(`${INV}: real DB`, () => {
    let prisma: PrismaClient;
    const seeded: string[] = [];

    async function seed(state: SeedState): Promise<string> {
      const id = await seedPage(prisma, state);
      seeded.push(id);
      return id;
    }

    beforeAll(async () => {
      if (!process.env.DATABASE_URL) {
        throw new Error(
          `[${INV}] DATABASE_URL not set by globalSetup (testcontainer boot failure?)`
        );
      }
      prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
      await prisma.$connect();
      bootstrapAuditLogServiceForScript(prisma as unknown as AuditLogPrismaClient);
      // 他のテストファイルが残した対象行を先に片付け、件数の assert を自分の行だけにする
      // (clear rows of the categories left by other files so counts cover only this file's rows)
      await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });
    }, 180_000);

    afterAll(async () => {
      try {
        for (const id of seeded) await cleanupSeededWebPage(prisma, id);
        await prisma.auditLog.deleteMany({
          where: { action: AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED },
        });
        await prisma.$disconnect();
      } finally {
        resetAuditLogService();
        resetAuditLogPrismaClientFactory();
      }
    }, 60_000);

    it(`${INV}: dry-run counts every category and writes nothing (rows and audit unchanged)`, async () => {
      const a = await seed({
        status: "completed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      const b = await seed({ status: "completed", failedAt: T_FAIL, retryCount: 5 });
      const c = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      const d = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP + 2,
      });
      await seedMotionPattern(prisma, d, { withEmbedding: false });
      const ids = [a, b, c, d];
      const before = await Promise.all(ids.map((id) => readState(prisma, id)));
      const auditsBefore = await countRunAudits(prisma);

      const result = await runStaleBackfillRepair(prisma, DRY_RUN, { now: () => FIXED_NOW });

      expect(result.completedStale).toEqual({ found: 2, cleared: 2 });
      expect(result.cappedRestartOrphan).toEqual({
        found: 2,
        toCompleted: 1,
        toRecovery: 1,
        leftForReanalysis: 0,
      });
      expect(result.auditEmitted).toBe(false);
      expect(formatReport(result)).toMatch(/dry-run/);
      expect(await Promise.all(ids.map((id) => readState(prisma, id)))).toEqual(before);
      expect(await countRunAudits(prisma)).toBe(auditsBefore);

      // 後続テストに残さない / repair them so later tests start from a clean set
      await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });
    }, 60_000);

    it(`${INV}: completed rows lose only the failure reason / time (start, skip time and retry kept)`, async () => {
      const withReason = await seed({
        status: "completed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      const failedAtOnly = await seed({ status: "completed", failedAt: T_FAIL, retryCount: 5 });

      const result = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });

      expect(result.completedStale).toEqual({ found: 2, cleared: 2 });
      for (const id of [withReason, failedAtOnly]) {
        const s = await readState(prisma, id);
        expect(s.status).toBe("completed");
        expect(s.failureReason).toBeNull();
        expect(s.failedAt).toBeNull();
        expect(s.startedAt).toEqual(T_START);
        expect(s.skippedAt).toEqual(T_SKIP);
        expect(s.retryCount).toBe(5);
      }
    }, 60_000);

    it(`${INV}: capped restart-orphan failure with nothing remaining becomes completed`, async () => {
      const id = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      await seedMotionPattern(prisma, id, { withEmbedding: true });

      const result = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });

      expect(result.cappedRestartOrphan).toEqual({
        found: 1,
        toCompleted: 1,
        toRecovery: 0,
        leftForReanalysis: 0,
      });
      const s = await readState(prisma, id);
      expect(s.status).toBe("completed");
      expect(s.failureReason).toBeNull();
      expect(s.failedAt).toBeNull();
      expect(s.startedAt).toEqual(T_START);
      expect(s.retryCount).toBe(SKIP_RECOVERY_RETRY_CAP);
    }, 60_000);

    it(`${INV}: capped restart-orphan failure with items remaining goes to the recovery cron, which re-enqueues it`, async () => {
      const id = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      await seedMotionPattern(prisma, id, { withEmbedding: false });

      const result = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });

      expect(result.cappedRestartOrphan).toEqual({
        found: 1,
        toCompleted: 0,
        toRecovery: 1,
        leftForReanalysis: 0,
      });
      const handed = await readState(prisma, id);
      expect(handed.status).toBe("failed_with_known_reason");
      expect(handed.failureReason).toBe(RESTART_ORPHAN_REASON);
      expect(handed.failedAt).toEqual(FIXED_NOW);
      expect(handed.retryCount).toBe(0);

      // 既存の recovery cron がこの行を拾い、上限で failed に戻さず投入し直す
      // (the existing recovery cron picks it up and re-enqueues instead of pinning it failed)
      const { queue, add } = buildQueueMock();
      await runRecoveryCycle({ prisma, queue });
      const after = await readState(prisma, id);
      expect(after.status).toBe("queued");
      expect(after.retryCount).toBe(1);
      expect(
        add.mock.calls.some((call) => (call[1] as { webPageId?: string })?.webPageId === id),
        "the recovery cron enqueued a job for the handed row"
      ).toBe(true);
    }, 60_000);

    it(`${INV}: rows without a screenshot and with only screenshot-requiring items left are left unchanged and counted (they need re-analysis)`, async () => {
      const noShot = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      await seedSectionEmbedding(prisma, noShot, { positionIndex: 0 });
      const withShot = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      await seedSectionEmbedding(prisma, withShot, { positionIndex: 0 });
      await prisma.webPage.update({
        where: { id: withShot },
        data: { screenshotStoragePath: `/tmp/reftrix-test/phase5/${withShot}.png` },
      });

      const result = await runStaleBackfillRepair(prisma, DRY_RUN, { now: () => FIXED_NOW });

      expect(result.cappedRestartOrphan).toEqual({
        found: 2,
        toCompleted: 0,
        toRecovery: 1,
        leftForReanalysis: 1,
      });
      expect(formatReport(result)).toMatch(/need re-analysis\): 1/);

      // --confirm でも screenshot の無い行は書かない (recovery に渡しても retry を使い切って failed に戻るだけ)
      // (with --confirm the screenshot-less row is still not written: recovery would only burn its retries)
      const confirmed = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });
      expect(confirmed.cappedRestartOrphan.leftForReanalysis).toBe(1);
      expect(confirmed.cappedRestartOrphan.toRecovery).toBe(1);
      const untouched = await readState(prisma, noShot);
      expect(untouched.status).toBe("failed");
      expect(untouched.retryCount).toBe(SKIP_RECOVERY_RETRY_CAP);
      const handed = await readState(prisma, withShot);
      expect(handed.status).toBe("failed_with_known_reason");
      expect(handed.retryCount).toBe(0);
      // 書き換えずに残した行は後のテストの走査に入るので、ここで消す
      // (the row left unchanged would show up in later tests' scans, so remove it here)
      await cleanupSeededWebPage(prisma, noShot);
    }, 60_000);

    it(`${INV}: rows outside the categories are untouched`, async () => {
      const outside = [
        await seed({ status: "completed", retryCount: SKIP_RECOVERY_RETRY_CAP }),
        await seed({
          status: "failed",
          failureReason: RESTART_ORPHAN_REASON,
          failedAt: T_FAIL,
          retryCount: SKIP_RECOVERY_RETRY_CAP - 1,
        }),
        await seed({
          status: "failed",
          failureReason: "vision_unload_timeout",
          failedAt: T_FAIL,
          retryCount: SKIP_RECOVERY_RETRY_CAP,
        }),
        await seed({
          status: "failed_with_known_reason",
          failureReason: RESTART_ORPHAN_REASON,
          failedAt: T_FAIL,
          retryCount: SKIP_RECOVERY_RETRY_CAP,
        }),
        await seed({
          status: "in_progress",
          failureReason: RESTART_ORPHAN_REASON,
          failedAt: T_FAIL,
          retryCount: SKIP_RECOVERY_RETRY_CAP,
        }),
      ];
      const before = await Promise.all(outside.map((id) => readState(prisma, id)));

      const result = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });

      expect(result.completedStale.found + result.cappedRestartOrphan.found).toBe(0);
      expect(await Promise.all(outside.map((id) => readState(prisma, id)))).toEqual(before);
    }, 60_000);

    it(`${INV}: a row another writer changed after the scan is not overwritten (CAS)`, async () => {
      // 1 行ずつ seed して競合させる (対象の行が 1 つだけの run にする)
      // seed and race one row at a time so each run sees only that row
      const cases: Array<{ state: SeedState; retry: number }> = [
        {
          state: {
            status: "completed",
            failureReason: RESTART_ORPHAN_REASON,
            failedAt: T_FAIL,
            retryCount: 5,
          },
          retry: 5,
        },
        {
          state: {
            status: "failed",
            failureReason: RESTART_ORPHAN_REASON,
            failedAt: T_FAIL,
            retryCount: SKIP_RECOVERY_RETRY_CAP,
          },
          retry: SKIP_RECOVERY_RETRY_CAP,
        },
      ];
      for (const { state, retry } of cases) {
        const id = await seed(state);
        const result = await runStaleBackfillRepair(racingClient(prisma, id), CONFIRM, {
          now: () => FIXED_NOW,
        });
        expect(result.concurrentUpdatesSkipped).toBe(1);
        expect(result.changedIdsTruncated).toEqual([]);
        const s = await readState(prisma, id);
        expect(s.status, "the concurrent writer's status survives").toBe("in_progress");
        expect(s.failureReason).toBe(RESTART_ORPHAN_REASON);
        expect(s.failedAt).toEqual(T_FAIL);
        expect(s.retryCount).toBe(retry);
      }
    }, 60_000);

    it(`${INV}: a changing --confirm run writes one audit row; a run that changes nothing writes none`, async () => {
      const a = await seed({ status: "completed", failedAt: T_FAIL, retryCount: 5 });
      const b = await seed({
        status: "failed",
        failureReason: RESTART_ORPHAN_REASON,
        failedAt: T_FAIL,
        retryCount: SKIP_RECOVERY_RETRY_CAP,
      });
      await prisma.auditLog.deleteMany({
        where: { action: AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED },
      });

      const first = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });
      expect(first.auditEmitted).toBe(true);

      const rows = await prisma.auditLog.findMany({
        where: { action: AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED },
      });
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.actor).toBe(AUDIT_ACTOR_BACKFILL_STALE_ROW_REPAIR);
      expect(row.targetType).toBe("web_page");
      expect(row.targetId).toBe("all");
      const details = row.details as Record<string, unknown>;
      expect(details.completedStaleCleared).toBe(1);
      expect(details.cappedRestartOrphanToCompleted).toBe(1);
      expect(details.webPageIdsTruncated).toEqual(
        expect.arrayContaining([truncateAuditTargetId(a), truncateAuditTargetId(b)])
      );
      expect(JSON.stringify(details)).not.toContain(a);
      expect(JSON.stringify(details)).not.toContain(b);

      const second = await runStaleBackfillRepair(prisma, CONFIRM, { now: () => FIXED_NOW });
      expect(second.auditEmitted).toBe(false);
      expect(await countRunAudits(prisma)).toBe(1);
    }, 60_000);
  });
});
