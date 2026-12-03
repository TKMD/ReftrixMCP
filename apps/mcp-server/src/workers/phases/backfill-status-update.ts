// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Data written to `web_pages` when a page.analyze run records its Phase 5
 * embedding backfill outcome.
 *
 * 新しい解析が backfill の状態を書くときは、前回までの retry 回数・失敗理由・
 * 失敗時刻を戻す。retry の上限（`BACKFILL_RECOVERY_MAX_AUTO_RETRIES`）は
 * 解析 1 回あたりの予算であり、戻さないと再解析したページは前回までの回数で
 * 上限に達したままになり、recovery cron が一度も入れ直さずに `failed` で確定する。
 *
 * A new analysis run resets the retry count, failure reason and failure time
 * left by earlier runs. The retry cap (`BACKFILL_RECOVERY_MAX_AUTO_RETRIES`) is
 * a per-run budget: without the reset a re-analysed page stays at the cap from
 * earlier runs, and the recovery cron settles it as `failed` without a retry.
 */
export interface BackfillStatusUpdateData<S extends string> {
  embeddingBackfillStatus: S;
  embeddingBackfillStartedAt: Date | null;
  embeddingBackfillSkippedAt: Date | null;
  embeddingBackfillRetryCount: 0;
  embeddingBackfillFailureReason: null;
  embeddingBackfillFailedAt: null;
}

export function buildNewRunBackfillStatusData<S extends string>(
  status: S,
  now: Date
): BackfillStatusUpdateData<S> {
  const isActive = status === "queued" || status === "in_progress";
  const isSkipped = status === "skipped_fork_error" || status === "skipped_memory_pressure";
  return {
    embeddingBackfillStatus: status,
    embeddingBackfillStartedAt: isActive ? now : null,
    embeddingBackfillSkippedAt: isSkipped ? now : null,
    embeddingBackfillRetryCount: 0,
    embeddingBackfillFailureReason: null,
    embeddingBackfillFailedAt: null,
  };
}

/**
 * Prisma の `webPage.updateMany` だけを持つ最小の型（テストで mock を渡せるようにするため）。
 * Minimal Prisma surface (`webPage.updateMany` only) so tests can pass a mock.
 */
export interface BackfillRetryResetPrisma {
  webPage: {
    updateMany: (args: {
      where: { id: string };
      data: { embeddingBackfillRetryCount: 0 };
    }) => Promise<{ count: number }>;
  };
}

/**
 * 新しい解析の開始時に retry 回数を 0 に戻す。
 *
 * Phase 5 の状態の書き込み（{@link buildNewRunBackfillStatusData}）でも 0 に戻るが、
 * その書き込みが無い解析（Phase 5 の skip 理由が無く、backfill の投入がすべて失敗した等）
 * では前回までの回数が残っていた。解析の開始時に戻すと、どの解析も新しい予算で始まる。
 * 状態・失敗理由・失敗時刻は前回の backfill の結果を表すので、ここでは変えない
 * （この解析が Phase 5 の状態を書くときに {@link buildNewRunBackfillStatusData} が戻す）。
 * 行が無いとき（early INSERT が無効で、行の保存前）は 0 件の更新で、例外にならない。
 *
 * Resets the retry count to 0 when a new analysis starts. The Phase 5 status
 * write ({@link buildNewRunBackfillStatusData}) also resets it, but an analysis
 * that wrote no Phase 5 status (no skip reason and every backfill enqueue failed)
 * kept the count of earlier runs. Resetting at the start gives every analysis a
 * fresh budget. Status, failure reason and failure time describe the latest
 * backfill outcome and are left alone; this analysis's Phase 5 status write
 * resets them. A missing row updates 0 rows instead of throwing.
 *
 * @returns updated row count (0 or 1)
 */
export async function resetBackfillRetryBudgetForNewRun(
  prisma: BackfillRetryResetPrisma,
  webPageId: string
): Promise<number> {
  const result = await prisma.webPage.updateMany({
    where: { id: webPageId },
    data: { embeddingBackfillRetryCount: 0 },
  });
  return result.count;
}

/**
 * embedding backfill worker が残りを 0 件と判定したとき（`completed`）に書くデータ。
 *
 * 完了したページに、前の失敗の失敗理由・失敗時刻を残さない（reconciliation の completed
 * 遷移と同じ）。開始時刻と skip 時刻は残す。完了はページ全体の判定なので、`completed` の
 * 後に同じページの別カテゴリの job が動き、状態だけの `in_progress`（または
 * `skipped_fork_error`）を書くことがよくある。その job が OOM などで死ぬと、開始時刻
 * （skip 時刻）が NULL の行は stale 判定（`embeddingBackfillStartedAt: { lt, not: null }`、
 * `embeddingBackfillSkippedAt` の 7 日 TTL）に拾われず、終端に着かない。retry 回数は
 * この解析で何回入れ直したかを表すので残す（次の解析の開始時に戻る）。
 *
 * Data written by the embedding backfill worker when no pending item is left
 * (`completed`). A completed page keeps no failure reason or failure time from an
 * earlier failure (as in the reconciliation's completed transition). Start and
 * skip times are kept: completion is page-wide, so a later category job of the
 * same page often runs afterwards and writes a status-only `in_progress` (or
 * `skipped_fork_error`). If that job dies (OOM / SIGKILL), a row with a NULL start
 * (skip) time is never picked up by the stale checks
 * (`embeddingBackfillStartedAt: { lt, not: null }`, the 7-day TTL on
 * `embeddingBackfillSkippedAt`) and never reaches a terminal state. The retry count
 * is kept: it records how many re-enqueues this analysis needed and is reset when
 * the next analysis starts.
 */
export interface BackfillCompletedStatusData {
  embeddingBackfillStatus: "completed";
  embeddingBackfillFailureReason: null;
  embeddingBackfillFailedAt: null;
}

export function buildBackfillCompletedStatusData(): BackfillCompletedStatusData {
  return {
    embeddingBackfillStatus: "completed",
    embeddingBackfillFailureReason: null,
    embeddingBackfillFailedAt: null,
  };
}
