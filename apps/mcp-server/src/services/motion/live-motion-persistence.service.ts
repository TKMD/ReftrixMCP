// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 で集めた実ブラウザでの動きの記録を `motion_analysis_results` に保存する
 * （ADR-0057 Amendment 1）。
 *
 * - `result_type = 'live_motion_inventory'`、1 ページ 1 行。再解析は同じ transaction で古い行を消して
 *   から書く（置き換え）。他の result_type の行には触れない。並行する保存は、transaction の最初に
 *   ページごとの advisory lock（`pg_advisory_xact_lock`）を取って直列にする（tracked-issues
 *   testing.md §56）。READ COMMITTED では 2 つの `deleteMany` が互いの未コミットの行を見ないので、
 *   lock が無いと 2 行になる。重複 URL の統合（`scripts/cleanup-duplicate-urls.ts`）も同じ lock と
 *   `prepareLiveMotionInventoryMerge` を使う。
 * - 列は既存のまま（migration なし）。`result_data` に検証済みの記録を入れ、`source_url` は書かない
 *   （ページの URL は web_pages にあり、ここに複製しない）。script の URL や本文、renderer の文字列は
 *   記録の段階で既に持っていない。
 * - この表の `web_page_id` の FK は `ON DELETE SET NULL` なので、行の削除は `data.delete`
 *   （`gdpr-deletion.service` の `PAGE_RELATED_PATTERN_TABLES`）が明示的に行う
 *   （`INV-DATA-DELETE-002`）。
 * - 保存の失敗はジョブを止めない（例外を投げず、結果で返す）。
 *
 * Persists the Phase 0 live-motion record into `motion_analysis_results` (ADR-0057 Amendment 1):
 * `result_type = 'live_motion_inventory'`, one row per page, replaced on re-analysis in a single
 * transaction (other result types untouched). Concurrent saves are serialised by a per-page advisory
 * lock (`pg_advisory_xact_lock`) taken first in the transaction (tracked-issues testing.md §56):
 * under READ COMMITTED two `deleteMany` calls do not see each other's uncommitted rows, so without
 * the lock the page ends up with two rows. The duplicate-URL merge
 * (`scripts/cleanup-duplicate-urls.ts`) uses the same lock and `prepareLiveMotionInventoryMerge`.
 * No migration; the validated record goes into
 * `result_data` and `source_url` is never written. The FK on `web_page_id` is `ON DELETE SET NULL`,
 * so `data.delete` removes the rows explicitly (`INV-DATA-DELETE-002`). A save failure never
 * throws.
 *
 * @module services/motion/live-motion-persistence.service
 */

import { v7 as uuidv7 } from "uuid";
import { logger } from "../../utils/logger";
import { DEFAULT_FPS, RESULT_TYPES } from "./motion-db.service";
import type { LiveMotionInventory } from "./live-motion-capture";

/** `metadata.schemaVersion`。`result_data` の形を変えるときに上げる / Bump when the shape changes */
export const LIVE_MOTION_INVENTORY_SCHEMA_VERSION = 1 as const;

const METADATA_SOURCE = "phase-0-live-motion" as const;

/**
 * advisory lock の第 1 キー（この表の live 行専用の名前空間。第 2 キーはページごとの `hashtext`）。
 * First key of the advisory lock (a namespace for this table's live rows; the second key is the
 * per-page `hashtext`).
 */
export const LIVE_MOTION_ADVISORY_LOCK_CLASS = 0x4c4d49;

/** UUID（v4 / v7）/ UUID (v4 / v7) */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 保存に使う Prisma の最小の形 / The minimal Prisma shape used here */
export interface LiveMotionPrismaClient {
  $transaction: <T>(fn: (tx: LiveMotionPrismaTx) => Promise<T>) => Promise<T>;
}

/** transaction 内の delegate / Delegate inside the transaction */
export interface LiveMotionPrismaTx {
  $executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  motionAnalysisResult: {
    count: (args: { where: { webPageId: string; resultType: string } }) => Promise<number>;
    deleteMany: (args: {
      where: { webPageId: string; resultType: string };
    }) => Promise<{ count: number }>;
    create: (args: {
      data: {
        id: string;
        webPageId: string;
        resultType: string;
        frameIndex: number;
        fps: number;
        resultData: unknown;
        affectedRegions: unknown;
        metadata: unknown;
        usageScope: string;
      };
    }) => Promise<{ id: string }>;
  };
}

/** 保存の結果 / Save outcome */
export interface LiveMotionSaveResult {
  saved: boolean;
  /** 保存しなかった理由（失敗ではない）/ Why nothing was saved (not a failure) */
  skipped?: "no_web_page_id" | "no_live_record";
  /** 失敗したときの理由（サーバーのログ用）/ Failure reason (server-side logs only) */
  error?: string;
}

/**
 * そのページの live 行について、transaction が終わるまで続く advisory lock を取る。同じページの別の
 * transaction は、この transaction が commit か rollback するまでここで待つ。
 * Takes a transaction-scoped advisory lock for the page's live row: another transaction for the same
 * page waits here until this one commits or rolls back.
 */
export async function lockLiveMotionInventory(
  tx: Pick<LiveMotionPrismaTx, "$executeRaw">,
  webPageId: string
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LIVE_MOTION_ADVISORY_LOCK_CLASS}::int, hashtext(${webPageId}))`;
}

/**
 * 重複 URL の統合で `motion_analysis_results` を移す前に呼ぶ。重複側が live 行を持つとき、移し先の
 * live 行を先に消す（そのまま移すと 1 ページに live 行が 2 行になる）。両方のページの lock を取る。重複側に
 * live 行が無ければ何も消さない。消した行数を返す。
 * Call before moving `motion_analysis_results` in a duplicate-URL merge: when the duplicate holds a
 * live row the target's live row is cleared first (moving as-is would leave two on one page). Also
 * takes the lock of both pages. Nothing is deleted when the duplicate has no live row. Returns the count.
 */
export async function prepareLiveMotionInventoryMerge(
  tx: LiveMotionPrismaTx,
  canonicalId: string,
  duplicateId: string
): Promise<number> {
  // 両方のページの lock を、id の昇順で取る。重複側も取るのは、worker がそのページに保存している
  // 途中（create 済み・commit 前）に統合が走ると、統合が見ない行が commit され、ページの削除で
  // `web_page_id IS NULL` の孤児になるため。順序を固定するのは、向きが逆の 2 つの統合が互いを待つ
  // のを避けるため。lock の鍵は `hashtext` なので、2 つの id の hash が衝突してもどちらも同じ lock
  // を取るだけで害は無い（取り合いの順序が hash と食い違う極端な衝突は、PostgreSQL の deadlock 検出が
  // 片方を中止し、呼び出し側は失敗として扱う）。
  // Lock both pages in ascending id order. The duplicate is locked too because a merge that runs
  // while a worker is saving to that page (`create` done, not yet committed) misses the row, which is
  // committed afterwards and becomes an orphan (`web_page_id IS NULL`) once the page is deleted. The
  // fixed order keeps two merges in opposite directions from waiting on each other. The key is
  // `hashtext`, so an id-hash collision only makes both ids take the same lock (an extreme collision
  // whose hash order disagrees with the id order is resolved by PostgreSQL's deadlock detection,
  // which aborts one transaction and the caller treats it as a failure).
  const ids = canonicalId === duplicateId ? [canonicalId] : [canonicalId, duplicateId].sort();
  for (const id of ids) await lockLiveMotionInventory(tx, id);
  const duplicateLive = await tx.motionAnalysisResult.count({
    where: { webPageId: duplicateId, resultType: RESULT_TYPES.LIVE_MOTION_INVENTORY },
  });
  if (duplicateLive === 0) return 0;
  const removed = await tx.motionAnalysisResult.deleteMany({
    where: { webPageId: canonicalId, resultType: RESULT_TYPES.LIVE_MOTION_INVENTORY },
  });
  return removed.count;
}

/**
 * 記録を 1 ページ 1 行で保存する（既存の行は置き換える）。例外は投げない。
 * Saves the record as the page's single row (replacing an existing one); never throws.
 */
export async function saveLiveMotionInventory(
  prisma: LiveMotionPrismaClient,
  webPageId: string | undefined,
  inventory: LiveMotionInventory | null
): Promise<LiveMotionSaveResult> {
  if (inventory === null) return { saved: false, skipped: "no_live_record" };
  if (webPageId === undefined || !UUID_REGEX.test(webPageId)) {
    return { saved: false, skipped: "no_web_page_id" };
  }

  // JSON に通して undefined の項目を落とし、Prisma の JSON 列に渡せる形にする
  // Round-trip through JSON to drop undefined fields into a Prisma-JSON-safe value
  const resultData: unknown = JSON.parse(JSON.stringify(inventory));

  try {
    await prisma.$transaction(async (tx) => {
      // 同じページの並行する保存を直列にする（最初に取る）/ serialise concurrent saves (taken first)
      await lockLiveMotionInventory(tx, webPageId);
      await tx.motionAnalysisResult.deleteMany({
        where: { webPageId, resultType: RESULT_TYPES.LIVE_MOTION_INVENTORY },
      });
      await tx.motionAnalysisResult.create({
        data: {
          id: uuidv7(),
          webPageId,
          resultType: RESULT_TYPES.LIVE_MOTION_INVENTORY,
          frameIndex: 0,
          fps: DEFAULT_FPS,
          resultData,
          affectedRegions: [],
          metadata: {
            schemaVersion: LIVE_MOTION_INVENTORY_SCHEMA_VERSION,
            source: METADATA_SOURCE,
          },
          usageScope: "inspiration_only",
        },
      });
    });
    return { saved: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[LiveMotion] Failed to persist the live motion inventory; continuing", {
      error: message,
    });
    return { saved: false, error: message };
  }
}
