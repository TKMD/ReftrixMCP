// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 Cleanup Service — Stale failed web_pages row removal
 *
 * PR-B (v0.4.0 PR7e P4/LCC-M3-03): Phase 0 層で失敗した `web_pages` 行
 * (robots.txt fail / SSRF block / DNS fail 等) を TTL ベースで削除するサービス。
 *
 * Phase 0 Early INSERT (`PHASE0_EARLY_INSERT=true`) を有効化すると、Phase 0
 * でフェッチ前に `web_pages` 行が先行 INSERT される。その後 robots.txt や SSRF
 * 検証で早期失敗した場合、`analysisStatus='failed'` で中身の無い行（骨だけの行）
 * が DB に蓄積し続ける。これを定期的に掃除するのが本サービス。
 *
 * PR-B (v0.4.0 PR7e P4/LCC-M3-03): Service that deletes `web_pages` rows which
 * failed during Phase 0 (robots.txt block / SSRF / DNS failure, etc.) based on
 * a TTL policy.
 *
 * With Phase 0 Early INSERT (`PHASE0_EARLY_INSERT=true`), a row is inserted
 * before fetch. If robots.txt or SSRF validation then rejects the URL, the row
 * remains in DB with `analysisStatus='failed'` and no content (a bare skeleton).
 * This service performs periodic cleanup of such rows.
 *
 * ## 削除条件 / Deletion criteria
 *
 * 「失敗して 7 日経った、**中身の無い**行」だけを消す。中身の有無は行の実体で判定する
 * （`phase0StaleSkeletonPredicate`、SQL 1 本）:
 *
 *   1. `analysisStatus = 'failed'`
 *   2. `analysisCompletedAt < NOW() - olderThanMs` (default 7d)
 *   3. `lastAnalyzedPhase IS NULL`（旧経路が書く印。worker は書かない。値があれば守る側にだけ働く）
 *   4. Phase 0.5 の成果物が無い: `htmlContent` / `htmlHash` / `screenshotStoragePath` がすべて NULL
 *   5. 解析結果の子行が 1 つも無い（`PHASE0_CLEANUP_CONTENT_CHILD_TABLES`、`quality_evaluations` を含む）
 *
 * `lastAnalyzedPhase` だけでは判定できない理由: worker は `lastAnalyzedPhase` を一度も設定せず
 * （`PhasedDbHandler.commitPhaseResult` の呼び出し元は無く、early INSERT の update が毎回 null に戻す）、
 * しかもこの列は「今回の解析」の印であって履歴ではない。そのため旧条件では、どのフェーズまで進んだ
 * ページも、以前に完了していて再解析が失敗したページも、7 日後にページごと消えた（データ損失）。
 * 完了済みページの再解析が Phase 0 で失敗しても、html と解析結果が残っているので対象外になる。
 *
 * Only a failed row, 7 days old, **with no content** is deleted; content is judged from the row's
 * actual state. `lastAnalyzedPhase` alone cannot decide this: the worker never sets it (nothing calls
 * `PhasedDbHandler.commitPhaseResult`, and the early-INSERT update resets it every run), and it marks
 * the current run, not history. The old condition therefore deleted any failed page after 7 days,
 * including a previously completed page whose re-analysis failed. Such a page keeps its html and
 * results, so it is out of scope.
 *
 * ## 子表 / Child tables
 *
 * 上の条件を満たす行は子行を持たない。それでも `web_pages` への FK が `ON DELETE SET NULL` の子表
 * （`PHASE0_CLEANUP_SET_NULL_CHILD_TABLES`、`live_motion_inventory` を含む `motion_analysis_results`
 * など）と `quality_evaluations` の行は、ページと同じ transaction で先に消す（孤児を残さない、
 * `INV-DATA-DELETE-002`）。transaction の中で、対象を `FOR UPDATE` で取り直して条件を再確認する。
 * これが守るのは、選んだ後に再解析が**始まった**行である（下の「FOR UPDATE が守るもの」）。
 * A row that meets the criteria has no child rows. The SET NULL children and `quality_evaluations`
 * are still deleted first, in the same transaction, so no orphan can stay. Inside the transaction the
 * targets are re-read `FOR UPDATE` and the criteria re-checked; this protects a row whose
 * re-analysis **started** after selection (see "What FOR UPDATE protects" below).
 *
 * ## FOR UPDATE が守るもの / What FOR UPDATE protects
 *
 * 子行の INSERT 自体は `web_pages` の行ロックを待たない。子行の INSERT が commit 前の間に cron が
 * `SELECT ... FOR UPDATE` を取ると、子行が commit された後に条件は評価し直されず、子行ごと消える
 * （使い捨ての pg で再現済み）。実際に守っているのは次の順序である: 再解析は子行を書く**前**に必ず
 * `web_pages` を更新する（W0 の early INSERT の upsert / `markAnalysisStarted` / W1 の Phase 0.5 の
 * upsert）。cron の `FOR UPDATE` がその更新を待つと、待った後に行が再評価され
 * （`analysis_status` が `pending` / `processing` に変わるので）対象から外れる。
 * **注意**: `web_pages` を更新せずに子行を書く経路を足すと、この守りは外れる。そのような経路を
 * 足すときは、子行の INSERT より前に `web_pages` を更新するか、この条件を見直すこと。
 * 並行時の振る舞いは、実 DB の 2 接続で確かめる常設テストが固定している
 * （`inv-data-delete-002-phase0-cleanup-concurrent.test.ts`、tracked-issues testing.md §58 L-1）。
 * A child INSERT itself does not wait on the `web_pages` row lock: when the cron takes
 * `SELECT ... FOR UPDATE` while a child INSERT is uncommitted, the condition is not re-evaluated after
 * that child commits, so the row is deleted with it (reproduced on a throwaway pg). What really
 * protects is the ordering: a re-analysis always **updates `web_pages` before writing child rows**
 * (W0 early-INSERT upsert / `markAnalysisStarted` / W1 Phase 0.5 upsert). When the cron's
 * `FOR UPDATE` waits on that update, the row is re-evaluated after the wait (`analysis_status` is now
 * `pending` / `processing`) and drops out. **Caution**: a path that writes child rows without first
 * updating `web_pages` defeats this protection; add one only together with an earlier `web_pages`
 * update, or revisit this condition. The concurrent behaviour is pinned by a real-DB, two-connection
 * standing test (`inv-data-delete-002-phase0-cleanup-concurrent.test.ts`, tracked-issues testing.md §58 L-1).
 *
 * ## 監査ログ / Audit log
 *
 * `deletedCount > 0` のとき、`audit_logs` に `action=phase0_stale_cleanup` を
 * 記録する (GDPR Art.30 処理活動記録)。0件削除はノイズ抑制のため記録しない。
 *
 * Records an `audit_logs` entry (`action=phase0_stale_cleanup`) when at least
 * one row is deleted (GDPR Art.30). Zero-delete runs are skipped to avoid
 * log flooding.
 *
 * @module services/phase0-cleanup.service
 */

import { logger, isDevelopment } from "../utils/logger";
import { sanitizeErrorMessage } from "../utils/sanitize-error";
import { getAuditLogService } from "./audit-log.service";

// =====================================================
// Constants / 定数
// =====================================================

/** デフォルト TTL: 7日 (screenshot TTL と整合) / Default TTL: 7 days (matches screenshot TTL) */
export const DEFAULT_PHASE0_OLDER_THAN_MS = 7 * 24 * 60 * 60 * 1000;

/** 1実行あたりのデフォルト削除件数上限 / Default batch size cap per invocation */
export const DEFAULT_PHASE0_BATCH_SIZE = 1000;

/** 絶対上限 (DoS 対策) / Absolute cap (DoS defense) */
export const ABSOLUTE_PHASE0_BATCH_SIZE = 100_000;

// =====================================================
// Types / 型
// =====================================================

/**
 * Minimal Prisma client interface used by the Phase 0 cleanup service.
 * DI-friendly: only the methods we actually call are typed.
 *
 * Phase 0 cleanup サービスが使用する最小 Prisma client インターフェース。
 * 使用メソッドのみ型定義する DI friendly 設計。
 */
export interface IPhase0CleanupPrismaClient {
  /** 対象の選択（SQL 1 本）/ Candidate selection (one SQL statement) */
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
  /** 子表の行とページを同じ transaction で消す / Deletes child rows and pages in one transaction */
  $transaction: <T>(fn: (tx: IPhase0CleanupTx) => Promise<T>) => Promise<T>;
}

/** transaction 内で使う最小の形 / The minimal shape used inside the transaction */
export interface IPhase0CleanupTx {
  webPage: {
    deleteMany: (args: { where: { id: { in: string[] } } }) => Promise<{ count: number }>;
  };
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
  $executeRawUnsafe: (query: string, ...values: unknown[]) => Promise<number>;
}

/**
 * `web_pages` への FK が `ON DELETE SET NULL` の子表。ページだけを消すと行が `web_page_id IS NULL` の
 * 孤児として残り、`data.delete`（`web_page_id` をキーに消す）でも消せなくなる（GDPR Art.17、
 * `INV-DATA-DELETE-002`、ADR-0057 Amendment 1 §2）。そのため、ページと同じ transaction で先に消す。
 * 一覧が実際の定義と一致することは、`pg_constraint` を引く常設テストが確かめる。embedding は親の
 * CASCADE で消える。
 *
 * Child tables whose FK to `web_pages` is `ON DELETE SET NULL`. Deleting only the page would leave
 * their rows as orphans (`web_page_id IS NULL`) that `data.delete` (keyed on `web_page_id`) can no
 * longer reach, so they are deleted first in the same transaction. A standing test reading
 * `pg_constraint` pins that this list matches the real definition. Embeddings go with their parent
 * (CASCADE).
 */
export const PHASE0_CLEANUP_SET_NULL_CHILD_TABLES = [
  "motion_patterns",
  "js_animation_patterns",
  "webgl_animation_patterns",
  "motion_analysis_results",
  "background_designs",
  "quality_benchmarks",
] as const;

/**
 * 解析結果として数える子表（行が 1 つでもあれば、そのページは掃除の対象外）。`quality_evaluations` は
 * FK が無く `target_id` で紐づく。`worker_job_lifecycle` は含めない（Phase 0 で失敗した行にも書かれる
 * 実行記録で、解析結果ではない）。一覧が `web_pages` を指す FK の子表をすべて覆うことは、
 * `pg_constraint` を引く常設テストが確かめる。
 *
 * Child tables whose rows count as analysis results (one row is enough to exclude the page from the
 * cleanup). `quality_evaluations` has no FK and links by `target_id`. `worker_job_lifecycle` is left
 * out (a run record that Phase 0 failures also write, not an analysis result). A standing test reading
 * `pg_constraint` pins that the two lists together cover every FK child of `web_pages`.
 */
export const PHASE0_CLEANUP_CONTENT_CHILD_TABLES = [
  "section_patterns",
  "component_parts",
  "design_narratives",
  "responsive_analyses",
  "design_snapshots",
  "motion_patterns",
  "js_animation_patterns",
  "webgl_animation_patterns",
  "motion_analysis_results",
  "background_designs",
  "quality_benchmarks",
  "quality_evaluations",
] as const;

/** 解析結果として数えない子表 / FK children that do not count as analysis results */
export const PHASE0_CLEANUP_NON_CONTENT_CHILD_TABLES = ["worker_job_lifecycle"] as const;

/**
 * FK が無く `target_type` / `target_id` で行を指す表のうち、解析結果として数えないもの。
 * `quality_evaluations` は {@link PHASE0_CLEANUP_CONTENT_CHILD_TABLES} に入っている。
 * - `preference_signals`: 利用者のフィードバック（profile 経路、`deleteProfile` で消える）。ページの解析結果ではない。
 * - `audit_logs`: 処理記録（GDPR Art.30）。ページより長く残す前提で、`target_id` は切り詰めた文字列。
 * `target_type` と `target_id` を両方持つ表がこの一覧と content 一覧のどちらにも無ければ、常設テストが
 * 赤になる（tracked-issues testing.md §58 L-4）。
 *
 * Tables that point at a row through `target_type` / `target_id` without an FK and do not count as
 * analysis results. `quality_evaluations` is in the content list. `preference_signals` is user feedback
 * (profile path, removed by `deleteProfile`); `audit_logs` is the processing record (GDPR Art.30), kept
 * longer than the page, with a truncated `target_id`. A standing test turns red when a table with both
 * columns is in neither list (tracked-issues testing.md §58 L-4).
 */
export const PHASE0_CLEANUP_NON_CONTENT_TARGET_TABLES = [
  "preference_signals",
  "audit_logs",
] as const;

/**
 * 「失敗して古く、中身の無い `web_pages` 行」の条件（別名 `wp`、パラメータ `$1` = cutoff）。テーブル名と
 * 列名は定数のみで、値はすべてパラメータにする。選択と、transaction 内の再確認で同じものを使う。
 * The "failed, old, empty `web_pages` row" condition (alias `wp`, `$1` = cutoff). Names are constants;
 * values are parameters. Used for both the selection and the re-check inside the transaction.
 */
export function phase0StaleSkeletonPredicate(): string {
  const noChild = PHASE0_CLEANUP_CONTENT_CHILD_TABLES.map((table) =>
    table === "quality_evaluations"
      ? `NOT EXISTS (SELECT 1 FROM quality_evaluations c WHERE c.target_type = 'web_page' AND c.target_id = wp.id)`
      : `NOT EXISTS (SELECT 1 FROM ${table} c WHERE c.web_page_id = wp.id)`
  );
  return [
    `wp.analysis_status = 'failed'`,
    `wp.analysis_completed_at < $1::timestamptz`,
    `wp.last_analyzed_phase IS NULL`,
    `wp.html_content IS NULL`,
    `wp.html_hash IS NULL`,
    `wp.screenshot_storage_path IS NULL`,
    ...noChild,
  ].join("\n  AND ");
}

/** 対象ページの id（パラメータ `$1`）で子表の行を消す SQL。テーブル名は定数のみ。 */
function childDeleteStatements(): string[] {
  const direct = PHASE0_CLEANUP_SET_NULL_CHILD_TABLES.map((table) =>
    table === "quality_benchmarks"
      ? // セクション経由（web_page_id が NULL の行）も消す / also the rows reached through sections
        `DELETE FROM ${table} WHERE web_page_id = ANY($1::uuid[]) OR section_pattern_id IN (SELECT id FROM section_patterns WHERE web_page_id = ANY($1::uuid[]))`
      : `DELETE FROM ${table} WHERE web_page_id = ANY($1::uuid[])`
  );
  // FK が無く target_id で紐づく / no FK, linked by target_id
  direct.push(
    "DELETE FROM quality_evaluations WHERE target_type = 'web_page' AND target_id = ANY($1::uuid[])"
  );
  return direct;
}

/**
 * Options for {@link IPhase0CleanupService.cleanupStaleFailedRows}.
 */
export interface CleanupStaleFailedRowsOptions {
  /** 1実行で削除する最大件数 (DoS対策) / Max rows deleted per call (DoS defense) */
  maxBatchSize?: number;
}

/**
 * Public API of the Phase 0 Cleanup Service.
 */
export interface IPhase0CleanupService {
  /**
   * TTL 超過した Phase 0 失敗 `web_pages` 行を削除する。
   * Delete stale Phase 0-failed `web_pages` rows (exceeded TTL).
   *
   * @param olderThanMs - Cutoff age in milliseconds (rows older than this are deleted).
   *   **負値/NaN/Infinity 挙動 / Negative/NaN/Infinity behavior (FIND-PR-B-010)**:
   *   Service layer は契約違反として **throw** する (fail-fast セマンティクス)。
   *   これは意図的に cron layer (`phase0-cleanup-cron.ts`) の
   *   `validatePositive` silent-fallback セマンティクスと異なる:
   *     - Service layer: programmatic caller 前提、不正値は bug なので throw
   *     - Cron layer: env var 由来の設定ミスを許容し warn+fallback (operational resilience)
   *   Cron 経由の呼び出しでは `validatePositive` が既に正規化済みの値を渡すため、
   *   本 service に負値が到達することは通常ない。
   *   Service layer throws on contract violation (fail-fast). This intentionally
   *   differs from the cron layer's silent-fallback semantics because:
   *     - Service layer assumes programmatic callers; invalid values indicate bugs.
   *     - Cron layer tolerates env-var misconfiguration via warn+fallback for
   *       operational resilience.
   *   In practice, values reaching this service via cron are pre-normalized by
   *   `validatePositive`.
   * @param options - Options (batch size cap etc.)
   * @returns Number of rows deleted
   * @throws {Error} If `olderThanMs` is NaN, Infinity, or negative.
   */
  cleanupStaleFailedRows(
    olderThanMs: number,
    options?: CleanupStaleFailedRowsOptions
  ): Promise<number>;
}

// =====================================================
// Implementation / 実装
// =====================================================

class Phase0CleanupService implements IPhase0CleanupService {
  constructor(private readonly prisma: IPhase0CleanupPrismaClient) {}

  async cleanupStaleFailedRows(
    olderThanMs: number,
    options?: CleanupStaleFailedRowsOptions
  ): Promise<number> {
    // Defensive guard: service layer throws on NaN/Infinity/negative (fail-fast).
    // Cron layer (phase0-cleanup-cron.ts::validatePositive) is silent-fallback.
    // See IPhase0CleanupService.cleanupStaleFailedRows JSDoc (FIND-PR-B-010).
    // Service 層は契約違反として throw (fail-fast)。Cron 層は validatePositive で
    // silent-fallback するため、通常本 service に負値は到達しない。
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error("[Phase0CleanupService] olderThanMs must be a non-negative finite number");
    }

    // バッチサイズ上限の解決
    // Resolve batch size cap
    const rawBatch = options?.maxBatchSize;
    let maxBatchSize = DEFAULT_PHASE0_BATCH_SIZE;
    if (typeof rawBatch === "number" && Number.isFinite(rawBatch) && rawBatch > 0) {
      maxBatchSize = Math.min(Math.floor(rawBatch), ABSOLUTE_PHASE0_BATCH_SIZE);
    }

    const startedAtMs = Date.now();
    const cutoff = new Date(Date.now() - olderThanMs);

    // 削除対象を ID ベースで絞り込む (2段階: 選択 → transaction 内で再確認して削除)
    // 上限は LIMIT で掛ける / Narrow by ID in two stages (select → re-check and delete in a transaction)
    let rows: Array<{ id: string }>;
    try {
      rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT wp.id FROM web_pages wp WHERE ${phase0StaleSkeletonPredicate()}
         ORDER BY wp.analysis_completed_at ASC LIMIT $2::int`,
        cutoff,
        maxBatchSize
      );
    } catch (findError) {
      logger.warn("[Phase0CleanupService] Failed to query stale rows (non-fatal)", {
        error: sanitizeErrorMessage(findError),
      });
      return 0;
    }

    if (rows.length === 0) {
      return 0;
    }

    const ids = rows.map((r) => r.id);
    let deletedCount = 0;
    try {
      // 取り直して条件を再確認 → 子表の行 → ページの順に、同じ transaction で消す
      // （途中で失敗したら全部戻る）。FOR UPDATE が守るのは、選択後に再解析が始まった行
      // （再解析は子行を書く前に web_pages を更新するので、待った後の再評価で対象から外れる）。
      // 子行の INSERT 自体は待たない。web_pages を更新せずに子行を書く経路を足すとこの守りは外れる
      // （ファイル先頭の「FOR UPDATE が守るもの」）。
      // Re-read and re-check, then child rows, then pages, in one transaction (a failure rolls
      // everything back). FOR UPDATE protects a row whose re-analysis started after selection (the
      // re-analysis updates web_pages before writing children, so the row drops out when re-evaluated
      // after the wait). It does not wait on a child INSERT; a path that writes children without
      // first updating web_pages defeats it (see "What FOR UPDATE protects" at the top of the file).
      deletedCount = await this.prisma.$transaction(async (tx) => {
        const confirmed = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT wp.id FROM web_pages wp
            WHERE wp.id = ANY($2::uuid[]) AND ${phase0StaleSkeletonPredicate()}
            FOR UPDATE OF wp`,
          cutoff,
          ids
        );
        if (confirmed.length === 0) {
          return 0;
        }
        const confirmedIds = confirmed.map((r) => r.id);
        for (const statement of childDeleteStatements()) {
          await tx.$executeRawUnsafe(statement, confirmedIds);
        }
        const result = await tx.webPage.deleteMany({ where: { id: { in: confirmedIds } } });
        return result.count;
      });
    } catch (deleteError) {
      logger.warn("[Phase0CleanupService] Failed to delete stale rows (non-fatal)", {
        error: sanitizeErrorMessage(deleteError),
        targetCount: rows.length,
      });
      return 0;
    }

    if (isDevelopment() && deletedCount > 0) {
      logger.debug("[Phase0CleanupService] Cleanup completed", {
        deletedCount,
        olderThanMs,
        maxBatchSize,
      });
    }

    // audit_logs 記録 (GDPR Art.30): deletedCount > 0 のときのみ
    // Record audit_logs entry (GDPR Art.30): only when deletedCount > 0
    if (deletedCount > 0) {
      try {
        await getAuditLogService().log({
          action: "phase0_stale_cleanup",
          actor: "system:phase0-cleanup-cron",
          // バッチ処理 (単一 targetId なし) / Batch operation (no single targetId)
          targetType: "web_page",
          details: {
            deletedCount,
            batchSize: maxBatchSize,
            olderThanMs,
            durationMs: Date.now() - startedAtMs,
          },
          result: "success",
        });
      } catch {
        // Audit log 失敗は cleanup 結果返却を妨げない
        // Audit log failure must never block the cleanup result
      }
    }

    return deletedCount;
  }
}

// =====================================================
// Factory / ファクトリ
// =====================================================

/**
 * Factory function for {@link IPhase0CleanupService}.
 *
 * DI: Prisma client は外部から注入可能にする (テスト時モック差し替え用)。
 * DI: Prisma client is injectable for test-time mocking.
 */
export function createPhase0CleanupService(deps: {
  prisma: IPhase0CleanupPrismaClient;
}): IPhase0CleanupService {
  return new Phase0CleanupService(deps.prisma);
}
