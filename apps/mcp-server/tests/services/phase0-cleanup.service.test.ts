// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 Cleanup Service Tests (v0.4.0 PR7e PR-B / LCC-M3-03)
 *
 * Phase 0 層で失敗した、中身の無い `web_pages` 行の TTL ベース削除を検証する。
 *   - 対象条件 (failed + cutoff + lastAnalyzedPhase IS NULL + Phase 0.5 成果物なし + 解析結果の子行なし)
 *   - transaction 内の取り直し (FOR UPDATE) と再確認
 *   - maxBatchSize による上限制御
 *   - deletedCount > 0 のみ audit_logs 記録 (GDPR Art.30)
 *   - deletedCount === 0 の no-op パス
 *   - NaN / 負値の防御
 *   - Prisma エラー時の fail-open
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createPhase0CleanupService,
  DEFAULT_PHASE0_BATCH_SIZE,
  ABSOLUTE_PHASE0_BATCH_SIZE,
  PHASE0_CLEANUP_CONTENT_CHILD_TABLES,
  PHASE0_CLEANUP_NON_CONTENT_CHILD_TABLES,
  PHASE0_CLEANUP_SET_NULL_CHILD_TABLES,
  phase0StaleSkeletonPredicate,
  type IPhase0CleanupPrismaClient,
} from "../../src/services/phase0-cleanup.service";

// Hoisted audit log mock / audit-log のモック
const auditLogMock = vi.hoisted(() => ({
  log: vi.fn(async () => undefined),
}));
vi.mock("../../src/services/audit-log.service", () => ({
  getAuditLogService: (): { log: typeof auditLogMock.log } => auditLogMock,
}));

/**
 * @param rowIds 選択が返す id / ids the selection returns
 * @param confirmedIds transaction 内の再確認が返す id（既定は rowIds）/ ids the in-transaction re-check returns
 */
function buildPrismaMock(
  rowIds: string[] = [],
  confirmedIds: string[] = rowIds
): {
  prisma: IPhase0CleanupPrismaClient;
  select: ReturnType<typeof vi.fn>;
  recheck: ReturnType<typeof vi.fn>;
  deleteMany: ReturnType<typeof vi.fn>;
  executeRaw: ReturnType<typeof vi.fn>;
  order: string[];
} {
  const order: string[] = [];
  const select = vi.fn(async () => rowIds.map((id) => ({ id })));
  const recheck = vi.fn(async (query: string) => {
    order.push(query);
    return confirmedIds.map((id) => ({ id }));
  });
  const deleteMany = vi.fn(async () => {
    order.push("webPage.deleteMany");
    return { count: confirmedIds.length };
  });
  const executeRaw = vi.fn(async (query: string) => {
    order.push(query);
    return 0;
  });
  const tx = {
    webPage: { deleteMany },
    $queryRawUnsafe: recheck,
    $executeRawUnsafe: executeRaw,
  };
  const prisma = {
    $queryRawUnsafe: select,
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
      order.push("begin");
      const out = await fn(tx);
      order.push("commit");
      return out;
    }),
  } as unknown as IPhase0CleanupPrismaClient;
  return { prisma, select, recheck, deleteMany, executeRaw, order };
}

describe("Phase0CleanupService (v0.4.0 PR7e PR-B)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("target selection contract", () => {
    const ID = "11111111-1111-4111-8111-111111111111";

    it("selects failed, old, empty rows with one parameterised statement (cutoff and limit are bound)", async () => {
      const { prisma, select, deleteMany } = buildPrismaMock([ID]);
      const service = createPhase0CleanupService({ prisma });

      await service.cleanupStaleFailedRows(7 * 24 * 60 * 60 * 1000);

      expect(select).toHaveBeenCalledTimes(1);
      const [query, cutoff, limit] = select.mock.calls[0]! as unknown as [string, Date, number];
      expect(query).toContain("wp.analysis_status = 'failed'");
      expect(query).toContain("wp.analysis_completed_at < $1::timestamptz");
      expect(query).toContain("wp.last_analyzed_phase IS NULL");
      expect(cutoff).toBeInstanceOf(Date);
      expect(limit).toBe(DEFAULT_PHASE0_BATCH_SIZE);
      expect(deleteMany).toHaveBeenCalledTimes(1);
    });

    it("requires that no Phase 0.5 artifact and no analysis-result child row exists", () => {
      const predicate = phase0StaleSkeletonPredicate();
      expect(predicate).toContain("wp.html_content IS NULL");
      expect(predicate).toContain("wp.html_hash IS NULL");
      expect(predicate).toContain("wp.screenshot_storage_path IS NULL");
      for (const table of PHASE0_CLEANUP_CONTENT_CHILD_TABLES) {
        if (table === "quality_evaluations") {
          expect(predicate).toContain(
            "NOT EXISTS (SELECT 1 FROM quality_evaluations c WHERE c.target_type = 'web_page' AND c.target_id = wp.id)"
          );
        } else {
          expect(predicate, table).toContain(
            `NOT EXISTS (SELECT 1 FROM ${table} c WHERE c.web_page_id = wp.id)`
          );
        }
      }
      // 実行記録は中身として数えない（Phase 0 で失敗した行にも書かれる）/ run records are not content
      for (const table of PHASE0_CLEANUP_NON_CONTENT_CHILD_TABLES) {
        expect(predicate, table).not.toContain(table);
      }
    });

    it("does NOT delete when no rows match (selection returns empty)", async () => {
      const { prisma, deleteMany } = buildPrismaMock([]);
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(0);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("re-reads the targets FOR UPDATE inside the transaction and deletes only the confirmed ones", async () => {
      const OTHER = "22222222-2222-4222-8222-222222222222";
      const { prisma, recheck, deleteMany, executeRaw, order } = buildPrismaMock([ID, OTHER], [ID]);
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(1);
      const recheckQuery = String(recheck.mock.calls[0]![0]);
      expect(recheckQuery).toContain("FOR UPDATE OF wp");
      expect(recheckQuery).toContain("wp.analysis_status = 'failed'");
      expect(recheckQuery).toContain("wp.html_content IS NULL");
      expect(recheck.mock.calls[0]![2]).toEqual([ID, OTHER]);
      // 子表の削除とページの削除は、確認できた id だけ / only the confirmed ids reach the deletes
      for (const call of executeRaw.mock.calls) {
        expect(call[1]).toEqual([ID]);
      }
      expect(deleteMany.mock.calls[0]![0]).toEqual({ where: { id: { in: [ID] } } });
      expect(order.indexOf(recheckQuery)).toBeLessThan(order.indexOf("webPage.deleteMany"));
    });

    it("deletes nothing and records no audit entry when the re-check confirms none (the page gained content after selection)", async () => {
      const { prisma, executeRaw, deleteMany } = buildPrismaMock([ID], []);
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(0);
      expect(executeRaw).not.toHaveBeenCalled();
      expect(deleteMany).not.toHaveBeenCalled();
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });
  });

  describe("maxBatchSize cap", () => {
    it("uses default 1000 when maxBatchSize is not provided", async () => {
      const { prisma, select } = buildPrismaMock([]);
      const service = createPhase0CleanupService({ prisma });

      await service.cleanupStaleFailedRows(1000);

      expect(select.mock.calls[0]![2]).toBe(DEFAULT_PHASE0_BATCH_SIZE);
    });

    it("clamps maxBatchSize to absolute cap (100_000)", async () => {
      const { prisma, select } = buildPrismaMock([]);
      const service = createPhase0CleanupService({ prisma });

      await service.cleanupStaleFailedRows(1000, { maxBatchSize: 999_999_999 });

      expect(select.mock.calls[0]![2]).toBe(ABSOLUTE_PHASE0_BATCH_SIZE);
    });

    it("falls back to default when maxBatchSize is NaN / negative / zero", async () => {
      const { prisma, select } = buildPrismaMock([]);
      const service = createPhase0CleanupService({ prisma });

      await service.cleanupStaleFailedRows(1000, { maxBatchSize: NaN });
      await service.cleanupStaleFailedRows(1000, { maxBatchSize: -5 });
      await service.cleanupStaleFailedRows(1000, { maxBatchSize: 0 });

      for (const call of select.mock.calls) {
        expect(call[2]).toBe(DEFAULT_PHASE0_BATCH_SIZE);
      }
    });
  });

  describe("audit_logs recording (GDPR Art.30)", () => {
    it("records audit entry when deletedCount > 0", async () => {
      const { prisma } = buildPrismaMock([
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ]);
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(2);
      expect(auditLogMock.log).toHaveBeenCalledTimes(1);
      const entry = auditLogMock.log.mock.calls[0]![0];
      expect(entry.action).toBe("phase0_stale_cleanup");
      expect(entry.actor).toBe("system:phase0-cleanup-cron");
      expect(entry.targetType).toBe("web_page");
      expect(entry.result).toBe("success");
      expect(entry.details).toMatchObject({ deletedCount: 2 });
    });

    it("does NOT record audit entry on zero-delete runs", async () => {
      const { prisma } = buildPrismaMock([]);
      const service = createPhase0CleanupService({ prisma });

      await service.cleanupStaleFailedRows(1000);

      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("audit log failure does not block the returned deletedCount", async () => {
      const { prisma } = buildPrismaMock(["11111111-1111-4111-8111-111111111111"]);
      const service = createPhase0CleanupService({ prisma });
      auditLogMock.log.mockRejectedValueOnce(new Error("audit sink unavailable"));

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(1);
    });
  });

  describe("defensive guards", () => {
    it("throws when olderThanMs is negative", async () => {
      const { prisma } = buildPrismaMock();
      const service = createPhase0CleanupService({ prisma });

      await expect(service.cleanupStaleFailedRows(-1)).rejects.toThrow(
        /non-negative finite number/i
      );
    });

    it("throws when olderThanMs is NaN", async () => {
      const { prisma } = buildPrismaMock();
      const service = createPhase0CleanupService({ prisma });

      await expect(service.cleanupStaleFailedRows(NaN)).rejects.toThrow(
        /non-negative finite number/i
      );
    });

    it("throws when olderThanMs is Infinity", async () => {
      const { prisma } = buildPrismaMock();
      const service = createPhase0CleanupService({ prisma });

      await expect(service.cleanupStaleFailedRows(Infinity)).rejects.toThrow(
        /non-negative finite number/i
      );
    });
  });

  describe("fail-open on Prisma errors", () => {
    it("returns 0 when the selection throws", async () => {
      const { prisma, select } = buildPrismaMock();
      select.mockRejectedValueOnce(new Error("connection refused"));
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(0);
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });

    it("returns 0 when deleteMany throws", async () => {
      const { prisma, deleteMany } = buildPrismaMock(["11111111-1111-4111-8111-111111111111"]);
      deleteMany.mockRejectedValueOnce(new Error("deadlock detected"));
      const service = createPhase0CleanupService({ prisma });

      const deleted = await service.cleanupStaleFailedRows(1000);

      expect(deleted).toBe(0);
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });
  });
  // M-1 (ADR-0057 Amendment 1): web_pages への FK が ON DELETE SET NULL の子表の行は、ページを消すと
  // web_page_id NULL の孤児になり data.delete でも消せなくなる。ページと同じ transaction で先に消す。
  // M-1: rows of child tables whose FK to web_pages is ON DELETE SET NULL would become orphans
  // (web_page_id NULL) that even data.delete cannot reach, so they are deleted first, in the same
  // transaction as the page.
  describe("SET NULL child tables (orphan prevention)", () => {
    const ID = "11111111-1111-4111-8111-111111111111";

    it("lists the tables whose FK to web_pages is SET NULL, including the live motion rows", () => {
      expect([...PHASE0_CLEANUP_SET_NULL_CHILD_TABLES].sort()).toEqual(
        [
          "background_designs",
          "js_animation_patterns",
          "motion_analysis_results",
          "motion_patterns",
          "quality_benchmarks",
          "webgl_animation_patterns",
        ].sort()
      );
    });

    it("deletes every child table's rows for the target ids before the pages, in one transaction", async () => {
      const { prisma, order, executeRaw } = buildPrismaMock([ID]);
      await createPhase0CleanupService({ prisma }).cleanupStaleFailedRows(1000);

      expect(order[0]).toBe("begin");
      expect(order[order.length - 1]).toBe("commit");
      const pageDelete = order.indexOf("webPage.deleteMany");
      expect(pageDelete).toBeGreaterThan(0);
      for (const table of PHASE0_CLEANUP_SET_NULL_CHILD_TABLES) {
        const at = order.findIndex((q) => q.includes(`DELETE FROM ${table} `));
        expect(at, table).toBeGreaterThan(0);
        expect(at, table).toBeLessThan(pageDelete);
      }
      // id は文字列に埋め込まず、パラメータで渡す / ids are bound, never interpolated
      for (const call of executeRaw.mock.calls) {
        expect(String(call[0])).not.toContain(ID);
        expect(call[1]).toEqual([ID]);
      }
    });

    it("also removes quality_benchmarks reached through the page's sections and quality_evaluations", async () => {
      const { prisma, order } = buildPrismaMock([ID]);
      await createPhase0CleanupService({ prisma }).cleanupStaleFailedRows(1000);
      const benchmarks = order.find((q) => q.includes("DELETE FROM quality_benchmarks "));
      expect(benchmarks).toContain("section_pattern_id IN (SELECT id FROM section_patterns");
      expect(order.some((q) => q.includes("DELETE FROM quality_evaluations "))).toBe(true);
    });

    it("does not open a transaction when nothing matched", async () => {
      const { prisma } = buildPrismaMock([]);
      await createPhase0CleanupService({ prisma }).cleanupStaleFailedRows(1000);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("returns 0 without deleting pages when a child delete fails, and records no audit entry", async () => {
      const { prisma, executeRaw, deleteMany } = buildPrismaMock([ID]);
      executeRaw.mockRejectedValueOnce(new Error("lock timeout"));
      const deleted = await createPhase0CleanupService({ prisma }).cleanupStaleFailedRows(1000);
      expect(deleted).toBe(0);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(auditLogMock.log).not.toHaveBeenCalled();
    });
  });
});
