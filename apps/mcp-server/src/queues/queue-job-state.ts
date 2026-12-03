// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * BullMQ の job 状態の読み方をそろえる小さな helper。
 *
 * BullMQ 5 では priority を付けて投入した job は `waiting` ではなく `prioritized` で
 * 待つ。page-analyze と embedding-backfill の job はどちらも必ず priority を付ける
 * （既定 10）ので、待っている job の数は `getWaitingCount()`（wait と paused だけ）
 * では数えられず、`getState()` の値も公開している状態の一覧に無い `prioritized` に
 * なる。
 *
 * Helpers that read BullMQ job states consistently. In BullMQ 5 a job added with
 * a priority waits in `prioritized`, not `waiting`. Page-analyze and
 * embedding-backfill jobs always carry one (default 10), so `getWaitingCount()`
 * (wait and paused only) misses them and `getState()` returns `prioritized`,
 * which is not in the published state list.
 */

/** Minimal queue surface for {@link countWaitingJobs} (eases test doubles). */
export interface WaitingCountSource {
  getJobCountByTypes(...types: Array<"waiting" | "prioritized">): Promise<number>;
}

/** Jobs waiting to be taken by a worker, with or without a priority. */
export async function countWaitingJobs(queue: WaitingCountSource): Promise<number> {
  return queue.getJobCountByTypes("waiting", "prioritized");
}

/**
 * Maps a BullMQ state to the published job state: a job that waits with a
 * priority (`prioritized`) or for child jobs (`waiting-children`) is `waiting`;
 * a value outside the published list is `unknown`.
 */
export function toPublishedJobState(
  state: string
): "waiting" | "active" | "completed" | "failed" | "delayed" | "unknown" {
  switch (state) {
    case "waiting":
    case "prioritized":
    case "waiting-children":
      return "waiting";
    case "active":
    case "completed":
    case "failed":
    case "delayed":
      return state;
    default:
      return "unknown";
  }
}
