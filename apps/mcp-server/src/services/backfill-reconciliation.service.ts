// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Backfill Reconciliation Service — Stale `in_progress` Detection & Remediation
 *
 * v0.4.0 PR5: `web_pages.embeddingBackfillStatus = 'in_progress'` のページで、
 * 対応する `embedding-backfill` ジョブが BullMQ に存在しない（completed / failed /
 * retention 期限切れ）場合、DB 完全性から真の状態を再判定して status を補正する。
 *
 * v0.4.0 PR5: For pages with `web_pages.embeddingBackfillStatus = 'in_progress'`
 * whose corresponding `embedding-backfill` jobs are no longer in BullMQ
 * (completed / failed / retention expired), re-derive the actual state from DB
 * completeness and correct the status.
 *
 * 判定ロジック / Decision logic:
 *   - Queue に該当 job が生きている状態（`isQueueStateActive`）で存在 → 変更なし
 *     (still being processed / retried — leave `in_progress`)
 *   - Queue に該当 job が存在しない:
 *     - DB 上 embedding が全件完全 → `completed`
 *     - 未完全のものが残っている → `failed`
 *       （次回 `embedding-backfill` 投入時に Worker がピックアップするため）
 *
 * Stale 判定しきい値は `staleThresholdMs`（デフォルト 1 時間）で制御し、
 * `embeddingBackfillStartedAt` (v0.4.0 PR6 で追加) から一定時間経過したページのみを
 * 対象にする（競合回避 + updatedAt 揺らぎからの分離）。
 *
 * A `staleThresholdMs` gate (default 1 hour) restricts remediation to pages
 * whose `embeddingBackfillStartedAt` (added in v0.4.0 PR6) is old enough,
 * preventing races with in-flight workers and decoupling from unrelated
 * `updatedAt` changes.
 *
 * v0.4.0 PR6 更新点 / PR6 updates:
 *   - TPA #1: `update` → `updateMany` CAS パターンで Worker 側 status 遷移と競合回避
 *   - TPA #1: Switched from `update` to `updateMany` CAS to avoid races with worker
 *   - TPA #2: `embeddingBackfillStartedAt` ベースの stale 判定に移行
 *   - TPA #2: Migrated stale detection to `embeddingBackfillStartedAt`
 *
 * @module services/backfill-reconciliation.service
 */

import type { PrismaClient } from "@prisma/client";
import type { JobState, Queue } from "bullmq";
import { z } from "zod";
import {
  EMBEDDING_BACKFILL_CATEGORIES,
  EMBEDDING_BACKFILL_LOCK_DURATION_MS,
  EMBEDDING_BACKFILL_QUEUE_WAITING_CAP,
  SKIP_RECOVERY_RETRY_CAP,
  buildBackfillJobId,
  checkBackfillQueueBackPressure,
  resolveMemoryPressureDelayMs,
  type EmbeddingBackfillJobData,
  type EmbeddingBackfillJobResult,
} from "../queues/embedding-backfill-queue";
import { enqueueAllCategoriesForSkipRecovery } from "../queues/embedding-backfill-processors";
import { computeRemainingStatusWithPrisma } from "./backfill-status.helper";
import { getAuditLogService, truncateAuditTargetId } from "./audit-log.service";
import {
  AUDIT_ACTION_BACKFILL_RECONCILE_IN_PROGRESS_FAILED,
  AUDIT_ACTION_BACKFILL_RESCUE_QUEUED,
  AUDIT_ACTION_BACKFILL_RESCUE_QUEUED_GAVE_UP,
  AUDIT_ACTION_BACKFILL_RETRY_EXHAUSTED,
  AUDIT_ACTION_BACKFILL_SCREENSHOT_TRUNCATED_EXPIRED,
  AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON,
  AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON_LEGACY,
} from "../audit/audit-actions";
// Plan v3 §V2.4 threshold-ordering rule: Section C (queued rescue) aligns its
// dedicated `rescueStaleThresholdMs` (default + clamp ceiling) to the give-up
// scan's 10min time-anchor so the 50min先食い window cannot re-open.
import { VISION_UNLOAD_FINAL_TIMEOUT_MS } from "./vision/vision-unload-handshake";
import {
  SECTION_VISUAL_RECAPTURE_TRANSIENT_REASON,
  sectionVisualPendingExclusionPredicate,
} from "../workers/phases/types";
import { logger } from "../utils/logger";
import { sanitizeErrorMessage } from "../utils/sanitize-error";

/**
 * Reconciliation 結果 / Reconciliation result
 *
 * v0.4.0 PR7b (ADR-0008 #6): `staleDetected` / `remediated` は `in_progress` 起源と
 * `skipped_*` 起源の合算。recovery / TTL expiration / retry cap exhausted は内訳
 * フィールドで分離して観測する。
 *
 * v0.4.0 PR7b (ADR-0008 #6): `staleDetected` / `remediated` aggregate across
 * `in_progress` and `skipped_*` origins. Recovery / TTL expiration / retry cap
 * exhaustion are surfaced via dedicated breakdown fields.
 */
export interface BackfillReconciliationResult {
  /** Total rows examined (in_progress + skipped_*) / 検査した行数の合計 */
  totalChecked: number;
  /** Detected as stale (no active queue job) / Queue に生きている job が無かった件数 */
  staleDetected: number;
  /** DB 判定で status を書き換えた件数（合計） / Rows whose status was updated (total) */
  remediated: number;
  /**
   * CAS 条件を満たせず Worker 側が先に status を更新した件数（PR6 TPA #1）
   * Rows whose status was changed by the worker between check and update (PR6 TPA #1)
   *
   * `updateMany` の WHERE に `embeddingBackfillStatus = 'in_progress'` を含めることで
   * Worker による先行 completed 遷移との race を検出する。この数は実害ではなく、
   * 本サービスが非破壊的に動作している健全性シグナルとして扱う。
   *
   * Counts cases where the worker already transitioned the row (e.g. to 'completed')
   * between our SELECT and UPDATE, detected via the WHERE guard on
   * `embeddingBackfillStatus = 'in_progress'`. This is not a failure but a healthy
   * non-destructive operation signal.
   */
  concurrentUpdatesSkipped: number;
  /** DB 判定または queue 照会で例外が起きた件数 / Rows that errored out */
  errors: number;
  /**
   * v0.4.0 PR7b (ADR-0008 #6): skipped_* 起源で再 enqueue した件数。
   * skip recovery 補完経路（Worker 即時 enqueue が IPC race / crash 等で失敗した
   * 場合の最終防衛線）の発火回数を観測する。
   *
   * v0.4.0 PR7b (ADR-0008 #6): Number of skipped_* rows re-enqueued by the
   * cron. Observes how often the recovery fallback fires (last line of defense
   * when the immediate Worker enqueue fails via IPC race / crash).
   */
  skipRecoveryEnqueued: number;
  /**
   * v0.4.0 PR7b (ADR-0008 #6 / LCC M-3): 7d TTL を超過し `failed` に固定した件数。
   * `embeddingBackfillSkippedAt` から 7 日経過した skipped_* 行を `failed` に
   * 遷移させる。古いインシデントの無限 recovery を防止。
   *
   * v0.4.0 PR7b (ADR-0008 #6 / LCC M-3): Rows pinned to `failed` after
   * exceeding the 7-day TTL on `embeddingBackfillSkippedAt`. Prevents
   * indefinite recovery of stale incidents.
   */
  ttlExpired: number;
  /**
   * v0.4.0 PR7b (ADR-0008 #8 / SEC HIGH-1): retry cap (5) を超過し `failed` に
   * 固定した件数。本 cron でも recovery enqueue 前に `embeddingBackfillRetryCount`
   * を確認し、超過行はここでカウントする。
   *
   * v0.4.0 PR7b (ADR-0008 #8 / SEC HIGH-1): Rows pinned to `failed` after
   * exceeding retry cap (5). The cron also checks `embeddingBackfillRetryCount`
   * before enqueueing recovery; rows exceeding the cap are counted here.
   */
  retryCapExhausted: number;
  /**
   * ADR-0018 Amendment 13 §5.5 (truncated-screenshot data-loss fix): number of
   * pages whose truncation-origin `screenshot_truncated` per-row markers were
   * converged fail-loud to `screenshot_truncated_expired` (terminal) over the
   * retry cap, with the page pinned to `not_required` (NOT `failed`). Since §8.12 a page
   * whose truncated rows expired but that still has transient re-capture rows is counted
   * here too (its rows expired) and ALSO in `retryCapExhausted` (the page ends `failed`).
   */
  screenshotTruncatedExpired: number;
  /**
   * Plan v3 Section C: `queued`-stuck rescue で re-enqueue した件数（P2）。
   * BullMQ job を失った `queued` 固着ページを worker-present で救済し全 7 カテゴリ
   * を再投入した回数（job-loss recovery → completed への駆動）。
   *
   * Plan v3 Section C: Number of `queued`-stuck rows rescued (P2) by re-arming +
   * re-enqueueing all 7 categories. Observes how often the worker-present rescue
   * recovers a page whose BullMQ job was lost (driving job-loss → completed).
   */
  queuedRescueEnqueued: number;
  /**
   * Plan v3 Section C: `queued`-stuck rescue で give-up した件数（P3）。
   * 共有 retry budget (`SKIP_RECOVERY_RETRY_CAP` = 5) を使い切った `queued` 固着
   * ページを `failed_with_known_reason` + `supervisor_restart_orphan` に遷移させ、
   * recovery cron が最終 terminal `failed` に到達させる（poison-page guard）。
   *
   * Plan v3 Section C: Number of `queued`-stuck rows given up (P3) after
   * exhausting the shared retry budget (cap 5). Transitioned to
   * `failed_with_known_reason` + `supervisor_restart_orphan`; the recovery cron
   * drives the final terminal `failed` (poison-page guard).
   */
  queuedGaveUp: number;
  /**
   * Dry-run モード中は実 update を行わず、対象ページの一覧のみを返す（PR6 SEC LOW-2）
   * In dry-run mode, no real updates are performed; only a preview of target pages is
   * returned (PR6 SEC LOW-2).
   */
  dryRun: boolean;
}

/**
 * Options for {@link reconcileStaleBackfillJobs}.
 */
export interface ReconcileOptions {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  /**
   * `in_progress` 状態で書き換え対象とする経過時間（ms）。
   * デフォルト 60 分（3,600,000ms）。
   * How long a row must have been `in_progress` before it becomes eligible
   * for remediation. Default: 60 minutes (3,600,000ms).
   */
  staleThresholdMs?: number;
  /**
   * Plan v3 Section C: `queued` 固着 row を rescue 対象とする経過時間（ms）。
   * Section A/B の `staleThresholdMs` (60min) とは **独立** にし、give-up scan の
   * time-anchor (`VISION_UNLOAD_FINAL_TIMEOUT_MS` = 10min) と整合させる
   * (§V2.4 threshold-ordering rule)。デフォルト 10 分。
   *
   * **NEW-TPA-L-01 hazard 構造的封じ込め (CO-PLAN-04)**: Zod で
   * `min(0).max(VISION_UNLOAD_FINAL_TIMEOUT_MS)` に clamp し、operator が env
   * override で give-up time-anchor を超える値を設定して 50min先食い window を
   * 再出現させることを schema-level で防止する。
   *
   * Plan v3 Section C: Staleness threshold (ms) for `queued`-stuck rescue.
   * Independent of Section A/B's `staleThresholdMs` (60min) and aligned to (≤)
   * the give-up scan's 10min time-anchor (§V2.4). Default 10 minutes. Zod-clamped
   * to `max(VISION_UNLOAD_FINAL_TIMEOUT_MS)` (CO-PLAN-04) so an env override
   * cannot re-open the 50-min先食い window structurally.
   */
  rescueStaleThresholdMs?: number;
  /**
   * 1 回で処理する最大行数（誤発火時のブラスト半径を限定）。
   * Maximum rows per invocation (caps blast radius on misfire). Default 500.
   */
  batchLimit?: number;
  /**
   * Dry-run モード：実際の update はスキップし、対象ページ一覧のみをログ出力する。
   * PR6 SEC LOW-2: production での誤発火を防ぐため CLI `--dry-run` で利用。
   *
   * Dry-run mode: skip actual updates and only log the target page list.
   * PR6 SEC LOW-2: used by CLI `--dry-run` to prevent accidental production runs.
   */
  dryRun?: boolean;
}

/**
 * Zod schema for the option values that can be overridden via env / CLI.
 */
const OptionsSchema = z.object({
  staleThresholdMs: z
    .number()
    .int()
    .positive()
    .max(7 * 24 * 60 * 60 * 1000)
    .optional(),
  // Plan v3 §V2.4 / CO-PLAN-04: clamp to ≤ give-up time-anchor (10min). min(0)
  // allows a 0ms threshold in tests (rescue everything immediately), max() is
  // the structural封じ込め that prevents the 50min先食い window from re-opening.
  rescueStaleThresholdMs: z.number().int().min(0).max(VISION_UNLOAD_FINAL_TIMEOUT_MS).optional(),
  batchLimit: z.number().int().positive().max(10000).optional(),
  dryRun: z.boolean().optional(),
});

const DEFAULT_STALE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_BATCH_LIMIT = 500;

/**
 * Plan v3 Section C default: `queued` 固着 rescue は give-up scan の 10min
 * time-anchor (`VISION_UNLOAD_FINAL_TIMEOUT_MS`) と整合させる (§V2.4)。
 *
 * Plan v3 Section C default: aligns the `queued` rescue threshold to the give-up
 * scan's 10min time-anchor (§V2.4 threshold-ordering rule).
 */
const DEFAULT_RESCUE_STALE_THRESHOLD_MS = VISION_UNLOAD_FINAL_TIMEOUT_MS;

/**
 * v0.4.0 PR7b (ADR-0008 #6 / LCC M-3): skipped_* 状態の TTL（ms）。
 * `embeddingBackfillSkippedAt` から本値を超過した skipped_* 行は `failed` に
 * 固定し、recovery 対象から外す。デフォルト 7 日。
 *
 * v0.4.0 PR7b (ADR-0008 #6 / LCC M-3): TTL (ms) for skipped_* rows. Rows whose
 * `embeddingBackfillSkippedAt` exceeds this value are pinned to `failed` and
 * removed from the recovery pool. Default 7 days.
 */
const DEFAULT_SKIP_RECOVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * PR7b-convergence (TDA M-1): `SKIP_RECOVERY_RETRY_CAP` は
 * `queues/embedding-backfill-queue.ts` の SSOT から import する。
 * 以前は page-analyze-worker.ts と 2 重定義されており drift リスクがあった。
 *
 * PR7b-convergence (TDA M-1): `SKIP_RECOVERY_RETRY_CAP` now imported from the
 * SSOT in `queues/embedding-backfill-queue.ts`. Previously duplicated with
 * `page-analyze-worker.ts`, creating drift risk.
 */

/**
 * ADR-0018 Amendment 13 §5.10a (truncated-screenshot data-loss fix, M-02):
 * bounded retry budget for `screenshot_truncated` rows. SSOT-derived from
 * `SKIP_RECOVERY_RETRY_CAP` (=5) — no magic number. When a page's retry count
 * exceeds this cap and the page carries truncation-origin `screenshot_truncated`
 * per-row markers, those rows are converged fail-loud to
 * `screenshot_truncated_expired` (terminal) and the page is pinned to
 * `not_required` (NOT `failed`), avoiding the false-failed pin (Plan §5.5).
 */
const SCREENSHOT_TRUNCATED_RETRY_CAP = SKIP_RECOVERY_RETRY_CAP;

/**
 * Queue 状態が「まだ処理中とみなす」かを返す。
 * Returns whether the queue state should still be treated as in-progress.
 *
 * `active` / `waiting` / `prioritized` / `delayed` / `waiting-children` は Worker が
 * 処理する可能性があるので据え置き、`completed` / `failed` / `unknown`（ジョブが
 * retention 切れ） は再判定対象。BullMQ 5 では priority を付けて投入した job は
 * `waiting` ではなく `prioritized` で待つ。backfill の job は必ず priority を付ける
 * （既定 10）ので、`prioritized` を外すとキューで待っているだけのページを
 * 「job を失った」と判定してしまう（2026-11-24 の再解析で 54 ページが
 * `supervisor_restart_orphan` になった）。
 *
 * `active` / `waiting` / `prioritized` / `delayed` / `waiting-children` may still be
 * processed by a worker and are left alone; `completed` / `failed` / `unknown`
 * (job past retention) are re-judged. In BullMQ 5 a job added with a priority waits
 * in `prioritized`, not `waiting`; backfill jobs always carry one (default 10), so
 * leaving `prioritized` out judged pages that were only waiting in the queue as
 * having lost their job (54 pages became `supervisor_restart_orphan` in the
 * 2026-11-24 re-analysis).
 */
export const QUEUE_STATE_IS_LIVE = {
  active: true,
  waiting: true,
  prioritized: true,
  delayed: true,
  "waiting-children": true,
  completed: false,
  failed: false,
  unknown: false,
} as const satisfies Record<JobState | "unknown", boolean>;

export function isQueueStateActive(state: string): boolean {
  return Object.hasOwn(QUEUE_STATE_IS_LIVE, state)
    ? QUEUE_STATE_IS_LIVE[state as keyof typeof QUEUE_STATE_IS_LIVE]
    : false;
}

/**
 * 生きた状態でもまだ実行されていない（`active` 以外の）job を、生きていないとみなしうる
 * 最小の年齢（投入 = BullMQ の `job.timestamp` から）。env var は無い。値は skipped_* の
 * TTL（{@link DEFAULT_SKIP_RECOVERY_TTL_MS}、7 日）と同じ。
 *
 * 年齢だけでは判定しない（TDA M-1）。backfill の 1 件平均 5 秒（`BACKFILL_AVG_MS_PER_ITEM`）
 * は job ではなく item（パーツ・セクション）あたりの値で、大きなページの job は数百 item を
 * 処理する。backfill worker は concurrency 1、3 job ごとに再起動（待ち 8 秒）なので、
 * 1 ページに約 1,000 秒かかると 600 ページの一括再解析は 7 日を超え、末尾のページは
 * 順番を待っているだけで 7 日を過ぎる。そのため、job を生きていないとみなすのは
 * 「年齢がこの値を超え、かつ queue が進んでいない」（{@link probeQueueProgress} が false）
 * ときだけにする。`active` の job は常に生きているとみなす（処理中、stall は BullMQ が扱う）。
 *
 * Minimum age (from enqueue, BullMQ `job.timestamp`) before a live but not yet started
 * (non-`active`) job may be treated as not live; no env var; equal to the skipped_* TTL
 * ({@link DEFAULT_SKIP_RECOVERY_TTL_MS}, 7 days). Age alone does not decide (TDA M-1):
 * `BACKFILL_AVG_MS_PER_ITEM` (5 s) is per item, not per job, and a large page's jobs
 * process hundreds of items. With the backfill worker at concurrency 1 and a restart
 * every 3 jobs (8 s delay), ~1,000 s per page puts a 600-page bulk re-analysis past
 * 7 days, so tail pages pass the bound while merely waiting their turn. A job is
 * therefore treated as not live only when it is older than this AND the queue is not
 * making progress ({@link probeQueueProgress} is false). `active` jobs always count as
 * live (being processed; BullMQ handles stalls).
 */
export const LIVE_UNSTARTED_JOB_MAX_AGE_MS = DEFAULT_SKIP_RECOVERY_TTL_MS;

/**
 * queue が進んでいるとみなす窓。この時間内に queue のどれかの job が終わって（completed /
 * failed）いれば進んでいる。値は backfill worker の lockDuration
 * （{@link EMBEDDING_BACKFILL_LOCK_DURATION_MS}、10 分）で、env var は無い。job と job の
 * 間は worker の再起動の待ち（既定 8 秒）と起動の時間だけなので、動いている queue は
 * この窓の中で必ず job を終える。1 本の job が窓より長く動くときは、worker がいて active の
 * job があることで進んでいるとみなす。
 *
 * Window within which the queue counts as progressing: some job of the queue finished
 * (completed / failed) inside it. Equal to the backfill worker's lockDuration
 * ({@link EMBEDDING_BACKFILL_LOCK_DURATION_MS}, 10 min); no env var. Between two jobs
 * there is only the worker restart delay (default 8 s) and its boot, so a running queue
 * always finishes a job inside the window; a single job running longer counts through
 * "a worker is attached and a job is active".
 */
export const QUEUE_PROGRESS_WINDOW_MS = EMBEDDING_BACKFILL_LOCK_DURATION_MS;

/**
 * 1 回の reconciliation で全行に共通の、job が生きているかの判定材料。
 * Per-run context shared by every row's liveness check.
 */
export interface QueueLiveness {
  /** 判定の時刻 (ms) / evaluation time (ms) */
  nowMs: number;
  /** {@link probeQueueProgress} の結果 / result of {@link probeQueueProgress} */
  queueProgressing: boolean;
}

/**
 * queue が進んでいるかを 1 回の実行につき 1 度だけ調べる（Redis 4 回）。
 * worker がいて active の job がある、または {@link QUEUE_PROGRESS_WINDOW_MS} 内に job が
 * 終わっていれば true。worker の再起動の合間（worker 0 人）でも直前に終わった job があれば
 * true になる。照会に失敗したら true（年齢でページを失敗にしない側に倒す）。
 *
 * Checks once per run (4 Redis calls) whether the queue is making progress: true when
 * a worker is attached and a job is active, or a job finished within
 * {@link QUEUE_PROGRESS_WINDOW_MS}. During a worker restart gap (no worker) a job that
 * just finished keeps it true. A failed lookup returns true (never fail pages on age).
 */
export async function probeQueueProgress(
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>,
  nowMs: number
): Promise<boolean> {
  try {
    const [workers, active, completed, failed] = await Promise.all([
      queue.getWorkersCount(),
      queue.getActiveCount(),
      queue.getJobs(["completed"], 0, 0, false),
      queue.getJobs(["failed"], 0, 0, false),
    ]);
    if (workers > 0 && active > 0) return true;
    const finishedAt = [...completed, ...failed]
      .map((job) => job.finishedOn)
      .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    const lastFinishedMs = finishedAt.length > 0 ? Math.max(...finishedAt) : 0;
    return nowMs - lastFinishedMs <= QUEUE_PROGRESS_WINDOW_MS;
  } catch (error) {
    logger.warn(
      "[BackfillReconciliation] Queue progress probe failed; treating it as progressing",
      {
        error: sanitizeErrorMessage(error),
      }
    );
    return true;
  }
}

/**
 * 生きた状態の job が {@link LIVE_UNSTARTED_JOB_MAX_AGE_MS} を超えて未実行のまま残って
 * いるか。`active`、または投入時刻が読めない job は false（生きているとみなす）。
 * Whether a live-state job has stayed unstarted past {@link LIVE_UNSTARTED_JOB_MAX_AGE_MS}.
 * False for `active` jobs and for jobs whose enqueue time cannot be read (kept live).
 */
export function isUnstartedPastMaxAge(
  state: string,
  enqueuedAtMs: number | undefined,
  nowMs: number
): boolean {
  if (state === "active" || typeof enqueuedAtMs !== "number" || !Number.isFinite(enqueuedAtMs)) {
    return false;
  }
  return nowMs - enqueuedAtMs > LIVE_UNSTARTED_JOB_MAX_AGE_MS;
}

/**
 * 1 回の実行で、生きた job を理由にスキップした行を batchLimit とは別に読んでよい行数。
 * スキップされる行はそれぞれ生きた job を 1 本以上持ち、back-pressure が queue の job 数を
 * {@link EMBEDDING_BACKFILL_QUEUE_WAITING_CAP} 付近に抑えるので、スキップされる行もほぼ
 * この数までに収まる。Redis の照会を 1 回あたり有限に保つ上限（CWE-770）。
 *
 * Rows a run may read beyond `batchLimit` because they were skipped for a live job.
 * Each skipped row owns at least one live job and back-pressure keeps the queue near
 * {@link EMBEDDING_BACKFILL_QUEUE_WAITING_CAP}, so the skipped rows stay around that
 * count; the cap keeps the Redis lookups per run bounded (CWE-770).
 */
const LIVE_SKIP_SCAN_ALLOWANCE = EMBEDDING_BACKFILL_QUEUE_WAITING_CAP;

/** keyset paging の位置 / Keyset-paging position (startedAt asc, id asc) */
interface StartedAtCursor {
  id: string;
  startedAt: Date;
}

/** 1 行の処理結果: 生きた job でスキップしたか、それ以外か / Per-row outcome */
type RowOutcome = "live" | "handled";

/**
 * `(embeddingBackfillStartedAt, id)` が `after` より後ろの行を選ぶ where 条件。
 * Where clause selecting rows after `after` in `(embeddingBackfillStartedAt, id)` order.
 */
function startedAtAfter(after: StartedAtCursor | undefined): {
  OR?: [
    { embeddingBackfillStartedAt: { gt: Date } },
    { embeddingBackfillStartedAt: Date; id: { gt: string } },
  ];
} {
  if (!after) return {};
  return {
    OR: [
      { embeddingBackfillStartedAt: { gt: after.startedAt } },
      { embeddingBackfillStartedAt: after.startedAt, id: { gt: after.id } },
    ],
  };
}

/**
 * 候補行を page ごとに読み、生きた job でスキップした行（`live`）は `batchLimit` に数えない。
 * `handled` の行が `batchLimit` に達するか、読んだ行が `batchLimit` +
 * {@link LIVE_SKIP_SCAN_ALLOWANCE} に達するか、行が尽きたら止まる。
 * 同じ行を 2 回処理しない（page をまたいで id で重複を除く）。L-1。
 *
 * Reads candidate rows page by page; rows skipped for a live job (`live`) do not
 * count toward `batchLimit`. Stops once `handled` rows reach `batchLimit`, the rows
 * read reach `batchLimit` + {@link LIVE_SKIP_SCAN_ALLOWANCE}, or rows run out. A row is
 * never handled twice (deduplicated by id across pages). L-1.
 */
async function forEachCandidateRow<T extends StartedAtCursor>(args: {
  fetchPage: (after: T | undefined) => Promise<T[]>;
  batchLimit: number;
  handle: (row: T) => Promise<RowOutcome>;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { fetchPage, batchLimit, handle, result } = args;
  const scanCap = batchLimit + LIVE_SKIP_SCAN_ALLOWANCE;
  const seen = new Set<string>();
  let handled = 0;
  let after: T | undefined;
  while (handled < batchLimit && seen.size < scanCap) {
    const page = await fetchPage(after);
    const fresh = page.filter((row) => !seen.has(row.id));
    for (const row of fresh) {
      if (handled >= batchLimit || seen.size >= scanCap) return;
      seen.add(row.id);
      result.totalChecked += 1;
      if ((await handle(row)) === "handled") handled += 1;
    }
    if (page.length < batchLimit || fresh.length === 0) return;
    after = page[page.length - 1];
  }
}

interface WebPageStalenessRow {
  id: string;
  url: string | null;
  startedAt: Date;
}

/**
 * v0.4.0 PR7b (ADR-0008 #6): skipped_* 行の判定用
 * v0.4.0 PR7b (ADR-0008 #6): skipped_* row metadata
 */
interface WebPageSkippedRow {
  id: string;
  url: string | null;
  status: "skipped_fork_error" | "skipped_memory_pressure";
  skippedAt: Date;
  retryCount: number;
  screenshotStoragePath: string | null;
}

/**
 * `in_progress` が `staleThresholdMs` を超えた web_pages 行を取得する。
 * Fetches `in_progress` web_pages rows older than the threshold.
 *
 * PR6 TPA #2: `updatedAt` ではなく専用列 `embeddingBackfillStartedAt` を参照する。
 * NULL の行（PR6 以前に `in_progress` 遷移したレガシー行）は自動的に除外される。
 *
 * PR6 TPA #2: Uses the dedicated `embeddingBackfillStartedAt` column instead of
 * `updatedAt`. Rows with NULL values (legacy rows that transitioned before PR6)
 * are naturally excluded.
 */
async function fetchStaleInProgressPages(
  prisma: PrismaClient,
  cutoff: Date,
  limit: number,
  after?: StartedAtCursor
): Promise<WebPageStalenessRow[]> {
  const rows = await prisma.webPage.findMany({
    where: {
      embeddingBackfillStatus: "in_progress",
      embeddingBackfillStartedAt: { lt: cutoff, not: null },
      ...startedAtAfter(after),
    },
    select: { id: true, url: true, embeddingBackfillStartedAt: true },
    take: limit,
    orderBy: [{ embeddingBackfillStartedAt: "asc" }, { id: "asc" }],
  });
  return rows
    .filter(
      (row): row is typeof row & { embeddingBackfillStartedAt: Date } =>
        row.embeddingBackfillStartedAt !== null
    )
    .map((row) => ({
      id: row.id,
      url: row.url,
      startedAt: row.embeddingBackfillStartedAt,
    }));
}

/**
 * v0.4.0 PR7b (ADR-0008 #6): skipped_* 状態で stale な行を取得する。
 * `embeddingBackfillSkippedAt` が `staleThresholdMs` を超過した行のみ対象。
 * `embeddingBackfillRetryCount` は呼び出し側で 5 回超過チェックする。
 *
 * v0.4.0 PR7b (ADR-0008 #6): Fetches stale skipped_* rows. Only rows whose
 * `embeddingBackfillSkippedAt` exceeds `staleThresholdMs`. The caller checks
 * `embeddingBackfillRetryCount` against the cap.
 */
async function fetchStaleSkippedPages(
  prisma: PrismaClient,
  thresholdMs: number,
  limit: number
): Promise<WebPageSkippedRow[]> {
  const cutoff = new Date(Date.now() - thresholdMs);
  const rows = await prisma.webPage.findMany({
    where: {
      embeddingBackfillStatus: { in: ["skipped_fork_error", "skipped_memory_pressure"] },
      embeddingBackfillSkippedAt: { lt: cutoff, not: null },
    },
    select: {
      id: true,
      url: true,
      embeddingBackfillStatus: true,
      embeddingBackfillSkippedAt: true,
      embeddingBackfillRetryCount: true,
      screenshotStoragePath: true,
    },
    take: limit,
    orderBy: { embeddingBackfillSkippedAt: "asc" },
  });
  return rows
    .filter(
      (row): row is typeof row & { embeddingBackfillSkippedAt: Date } =>
        row.embeddingBackfillSkippedAt !== null
    )
    .map((row) => ({
      id: row.id,
      url: row.url,
      status: row.embeddingBackfillStatus as "skipped_fork_error" | "skipped_memory_pressure",
      skippedAt: row.embeddingBackfillSkippedAt,
      retryCount: row.embeddingBackfillRetryCount ?? 0,
      screenshotStoragePath: row.screenshotStoragePath,
    }));
}

/**
 * Queue 側に `<webPageId>__<category>` のどれかが生きている状態（`isQueueStateActive`）で
 * 残っているかを確認する。
 * Checks whether any `<webPageId>__<category>` job is still in a live state (`isQueueStateActive`)
 * on the queue.
 */
export async function hasActiveQueueJob(
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>,
  webPageId: string,
  liveness: QueueLiveness = { nowMs: Date.now(), queueProgressing: true }
): Promise<boolean> {
  for (const category of EMBEDDING_BACKFILL_CATEGORIES) {
    const jobId = buildBackfillJobId(webPageId, category);
    const job = await queue.getJob(jobId);
    if (!job) continue;
    const state = await job.getState();
    if (!isQueueStateActive(state)) continue;
    // L-1 / M-1: an old unstarted job counts as not live only while the queue is stuck.
    if (!liveness.queueProgressing && isUnstartedPastMaxAge(state, job.timestamp, liveness.nowMs)) {
      logger.warn("[BackfillReconciliation] Unstarted job past the age bound on a stuck queue", {
        webPageId: truncateAuditTargetId(webPageId),
        category,
        state,
        maxAgeMs: LIVE_UNSTARTED_JOB_MAX_AGE_MS,
      });
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Stale な `in_progress` ページを検出し、DB 完全性で status を補正する。
 *
 * この関数は純粋な service として振る舞い、呼び出し側（CLI / cron / tests）は
 * 任意の `PrismaClient` と `Queue` を注入できる。副作用は
 * {@link PrismaClient} 経由の `web_pages.embeddingBackfillStatus` 更新のみ。
 *
 * Detects stale `in_progress` pages and reconciles status against DB completeness.
 *
 * Pure service-style function — callers (CLI / cron / tests) inject any
 * {@link PrismaClient} and {@link Queue}. The only side effect is updating
 * `web_pages.embeddingBackfillStatus` via {@link PrismaClient}.
 *
 * PR6 TPA #1 (CAS): `updateMany` with `embeddingBackfillStatus = 'in_progress'`
 * guard to prevent races with worker-side transitions. Count of skipped updates
 * is surfaced via `concurrentUpdatesSkipped`.
 *
 * PR6 SEC LOW-2 (dry-run): When `dryRun: true`, no DB updates are performed;
 * the result lists targets only for operator preview.
 */
export async function reconcileStaleBackfillJobs(
  options: ReconcileOptions
): Promise<BackfillReconciliationResult> {
  // Zod 検証（外部入力経路の CLI/cron で不正値が渡るケースを弾く）
  // Zod validation — rejects invalid values from CLI/cron call sites.
  const parsed = OptionsSchema.parse({
    staleThresholdMs: options.staleThresholdMs,
    rescueStaleThresholdMs: options.rescueStaleThresholdMs,
    batchLimit: options.batchLimit,
    dryRun: options.dryRun,
  });

  const thresholdMs = parsed.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  // Plan v3 Section C: `?? default` covers an undefined option but NOT a
  // legitimately-passed 0 (which `??` preserves), so a 0ms test override is honoured.
  const rescueThresholdMs = parsed.rescueStaleThresholdMs ?? DEFAULT_RESCUE_STALE_THRESHOLD_MS;
  const batchLimit = parsed.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const dryRun = parsed.dryRun ?? false;
  const { prisma, queue } = options;
  // Probed once per run, shared by every row (TDA M-1).
  const nowMs = Date.now();
  const liveness: QueueLiveness = {
    nowMs,
    queueProgressing: await probeQueueProgress(queue, nowMs),
  };

  const result: BackfillReconciliationResult = {
    totalChecked: 0,
    staleDetected: 0,
    remediated: 0,
    concurrentUpdatesSkipped: 0,
    errors: 0,
    skipRecoveryEnqueued: 0,
    ttlExpired: 0,
    retryCapExhausted: 0,
    screenshotTruncatedExpired: 0,
    queuedRescueEnqueued: 0,
    queuedGaveUp: 0,
    dryRun,
  };

  // -- Section A: in_progress stale recovery (PR5/PR6 既存パス) ---------------
  // Section A: in_progress stale recovery (existing PR5/PR6 path)
  await reconcileInProgressRows({
    prisma,
    queue,
    liveness,
    thresholdMs,
    batchLimit,
    dryRun,
    result,
  });

  // -- Section B: skipped_* recovery (v0.4.0 PR7b / ADR-0008 #6) -------------
  // Section B: skipped_* recovery (v0.4.0 PR7b / ADR-0008 #6)
  await reconcileSkippedRows({
    prisma,
    queue,
    liveness,
    thresholdMs,
    batchLimit,
    dryRun,
    result,
  });

  // -- Section C: queued-stuck rescue (Plan v3, job-loss → completed) --------
  // Section C: queued-stuck rescue (Plan v3, job-loss recovery → completed)
  await reconcileQueuedRows({
    prisma,
    queue,
    liveness,
    rescueThresholdMs,
    batchLimit,
    dryRun,
    result,
  });

  logger.info("[BackfillReconciliation] Batch complete", {
    totalChecked: result.totalChecked,
    staleDetected: result.staleDetected,
    remediated: result.remediated,
    concurrentUpdatesSkipped: result.concurrentUpdatesSkipped,
    skipRecoveryEnqueued: result.skipRecoveryEnqueued,
    ttlExpired: result.ttlExpired,
    retryCapExhausted: result.retryCapExhausted,
    screenshotTruncatedExpired: result.screenshotTruncatedExpired,
    queuedRescueEnqueued: result.queuedRescueEnqueued,
    queuedGaveUp: result.queuedGaveUp,
    errors: result.errors,
    dryRun: result.dryRun,
  });

  return result;
}

/**
 * Section A: in_progress 起源の stale 行を reconcile する（PR5/PR6 既存ロジック）。
 * Section A: Reconcile in_progress-origin stale rows (existing PR5/PR6 logic).
 */
async function reconcileInProgressRows(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  liveness: QueueLiveness;
  thresholdMs: number;
  batchLimit: number;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, queue, liveness, thresholdMs, batchLimit, dryRun, result } = args;
  const cutoff = new Date(Date.now() - thresholdMs);
  await forEachCandidateRow<WebPageStalenessRow>({
    fetchPage: (after) => fetchStaleInProgressPages(prisma, cutoff, batchLimit, after),
    batchLimit,
    handle: (row) => reconcileInProgressRow({ prisma, queue, liveness, row, dryRun, result }),
    result,
  });
}

/**
 * Section A の 1 行分。生きた job が残っていれば `live`（batchLimit に数えない）。
 * One Section A row; `live` (not counted toward batchLimit) when a live job remains.
 */
async function reconcileInProgressRow(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  liveness: QueueLiveness;
  row: WebPageStalenessRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<RowOutcome> {
  const { prisma, queue, liveness, row, dryRun, result } = args;
  try {
    // Queue 側に 生きている job が残っていればスキップ（処理中）
    // Skip if queue still has a live job (`isQueueStateActive`) (in-flight).
    const queueActive = await hasActiveQueueJob(queue, row.id, liveness);
    if (queueActive) {
      return "live";
    }
    result.staleDetected += 1;

    // v0.4.0 PR7e-β2 carryover (SSOT unification): Worker SSOT の
    // `computeRemainingStatus` を再利用し、7 カテゴリ全ての backfill-eligible 件数で
    // 真の残余を判定する。旧 `countRemainingGaps` は part_text / part_visual の 2
    // カテゴリのみかつ backfill-eligible 絞り込みなし (blank image skip / section
    // カバー外 parts を pending にカウント) だったため、backfill 成功後も
    // reconciliation が誤って `failed` に遷移させる誤判定を引き起こしていた。
    // `computeRemainingStatus` は backfill worker 側と同じロジックで判定するため、
    // Worker と Reconciliation の判定結果が SSOT で同期する。
    //
    // v0.4.0 PR7e-β2 carryover (SSOT unification): Reuses the worker's SSOT
    // `computeRemainingStatus` so all 7 backfill-eligible categories are considered.
    // The former `countRemainingGaps` covered only part_text / part_visual without
    // any backfill-eligible narrowing (blank image skips and out-of-section parts
    // counted as pending), which caused reconciliation to mis-transition rows to
    // `failed` even after a successful backfill. Using `computeRemainingStatus`
    // keeps the worker and reconciliation in lockstep.
    //
    // TODO: Stripe で観測された motion_embeddings 0 件の別件調査は別 PR で扱う
    //       (Phase 5 motion embedding が生成されなかった真因の調査、scope 外)。
    // TODO: Stripe-observed motion_embeddings 0-count issue is out of scope —
    //       follow-up PR to investigate why Phase 5 did not generate motion embeddings.
    // v0.4.0 PR-D-4: `computeRemainingStatusWithPrisma` は `{finalStatus, pendingSnapshot}`
    // を返す single-query refactor 後の API。reconciliation は finalStatus のみ
    // 参照する (pendingSnapshot は parity-check 用で reconciliation とは別契約)。
    // v0.4.0 PR-D-4: `computeRemainingStatusWithPrisma` now returns
    // `{finalStatus, pendingSnapshot}` after the single-query refactor.
    // Reconciliation only consumes `finalStatus` (pendingSnapshot belongs to
    // the parity-check contract and is not used here).
    const { finalStatus: remainingStatus } = await computeRemainingStatusWithPrisma(row.id, prisma);
    // reconciliation の責務は stale 行の status pin。
    // `completed` はそのまま。`in_progress` 相当 (残余あり) は **plain `failed`
    // ではなく** `failed_with_known_reason` + `failure_reason` + `failed_at` に
    // 遷移させる (defect B fix)。
    //
    // **defect B root cause (10-site CPU 検証で発見)**: 旧実装は残余ありの stale
    // 行を `embeddingBackfillStatus: 'failed'` のみで pin し、`failure_reason` /
    // `failed_at` を埋めていなかった。その結果:
    //   (1) `failure_reason=null` / `failed_at=null` の不整合 (observability 欠落、
    //       「失敗したが理由不明」)。
    //   (2) `failed` は recovery service (`runRecoveryCycle`) の scan 対象外
    //       (`fetchFailedWithKnownReasonRows` は `failed_with_known_reason` のみ
    //       scan) のため、後から別カテゴリ (e.g. motion) の backfill が完走し DB が
    //       完全になっても **自動復帰しない** (terminal `failed` に貼り付く)。
    // `failed_with_known_reason` + `supervisor_restart_orphan` reason に遷移させる
    // ことで、recovery service が auto_recoverable policy で scan → `re_enqueued`
    // → 全 7 カテゴリ再投入 → DB 完全なら最終的に `completed` 到達、という既存
    // Plan v3 T3-Backfill recovery 経路に正しく乗せる。
    //
    // `supervisor_restart_orphan` を reason に選ぶ根拠: stale `in_progress` 行は
    // 「worker がジョブを開始したが queue に 生きている job が無く、
    // status 遷移を完了しないまま放置された孤児」であり、まさに supervisor 再起動
    // 等での orphan の状況に該当する (`classifyFailureReasonPolicy` で
    // `auto_recoverable` バケット)。
    //
    // The reconciliation pins stale rows. `completed` maps through; any
    // remaining (`in_progress`) is transitioned to `failed_with_known_reason`
    // with `failure_reason='supervisor_restart_orphan'` + `failed_at` set (defect
    // B fix). Previously it pinned plain `failed` WITHOUT failure metadata, which
    // (1) left `failure_reason`/`failed_at` NULL (observability gap) and (2) kept
    // the row outside the recovery service's scan window (`failed_with_known_reason`
    // only), so a row never auto-recovered even after the DB became complete. The
    // `failed_with_known_reason` + `supervisor_restart_orphan` transition routes
    // the row into the existing auto-recovery path (re_enqueue → all 7 categories
    // → terminal `completed` once the DB is complete).
    const isRemaining = remainingStatus !== "completed";
    const newStatus: "completed" | "failed_with_known_reason" = isRemaining
      ? "failed_with_known_reason"
      : "completed";

    if (dryRun) {
      // PR6 SEC LOW-2: dry-run は DB 書き込みをスキップし target 一覧を logger.info 出力
      // PR6 SEC LOW-2: dry-run skips DB writes and logs the target list
      logger.info("[BackfillReconciliation] [dry-run] Would reconcile in_progress page", {
        webPageId: truncateAuditTargetId(row.id),
        remainingStatus,
        wouldTransitionTo: newStatus,
        stalenessMs: Date.now() - row.startedAt.getTime(),
      });
      return "handled";
    }

    // PR6 TPA #1 (CAS): WHERE 句に embeddingBackfillStatus = 'in_progress' を含めて、
    // Worker が先に遷移させていた場合 updated.count === 0 になり書き込みを抑止する。
    // defect B fix: 残余ありの場合は failure metadata (reason + failed_at) も同時に
    // 書き込む。completed 遷移時は failure metadata を null にクリアする
    // (再 backfill 成功で completed に到達したケースで stale metadata を残さない)。
    // PR6 TPA #1 (CAS): WHERE-clause guards `embeddingBackfillStatus = 'in_progress'`.
    // defect B fix: on the remaining path, write failure metadata atomically; on
    // the completed path, clear any stale failure metadata.
    const updateData = isRemaining
      ? {
          embeddingBackfillStatus: newStatus,
          embeddingBackfillFailureReason: "supervisor_restart_orphan",
          embeddingBackfillFailedAt: new Date(),
        }
      : {
          embeddingBackfillStatus: newStatus,
          embeddingBackfillFailureReason: null,
          embeddingBackfillFailedAt: null,
        };
    const updated = await prisma.webPage.updateMany({
      where: {
        id: row.id,
        embeddingBackfillStatus: "in_progress",
      },
      data: updateData,
    });

    if (updated.count === 0) {
      result.concurrentUpdatesSkipped += 1;
      logger.info("[BackfillReconciliation] Status changed by worker during check — skipping", {
        webPageId: truncateAuditTargetId(row.id),
        attemptedTransition: newStatus,
      });
      return "handled";
    }

    result.remediated += 1;
    const stalenessMs = Date.now() - row.startedAt.getTime();
    logger.info("[BackfillReconciliation] Reconciled stale in_progress page", {
      webPageId: truncateAuditTargetId(row.id),
      remainingStatus,
      newStatus,
      stalenessMs,
    });

    // ADR-0018 Amendment 7 §7.8: emit GDPR Art.30 audit_logs entry for the
    // terminal in_progress → failed_with_known_reason reconciliation transition
    // (SSOT actor, PII-free numeric/enum details only — NO raw error message).
    // Audit emit failure is non-fatal (logged, not thrown).
    // defect B fix: details に failureReason を含めて GDPR Art.30 trail を完全化。
    if (isRemaining) {
      try {
        await getAuditLogService().log({
          action: AUDIT_ACTION_BACKFILL_RECONCILE_IN_PROGRESS_FAILED,
          actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON,
          targetType: "web_page",
          targetId: row.id,
          details: {
            remainingStatus,
            failureReason: "supervisor_restart_orphan",
            newStatus,
            stalenessMs,
          },
          result: "failure",
        });
      } catch (auditError) {
        logger.warn("[BackfillReconciliation] audit_logs emit failed (non-fatal)", {
          webPageId: truncateAuditTargetId(row.id),
          error: sanitizeErrorMessage(auditError),
        });
      }
    }
  } catch (error) {
    result.errors += 1;
    logger.warn("[BackfillReconciliation] Failed to reconcile in_progress page (non-fatal)", {
      webPageId: truncateAuditTargetId(row.id),
      error: sanitizeErrorMessage(error),
    });
  }
  return "handled";
}

/**
 * PR7b-convergence (TDA H-2): TTL 超過の skipped_* 行を `failed` に固定する。
 * `reconcileSkippedRows` から抽出して complexity を ≤10 に収束させる。
 *
 * 副作用 / Side effects:
 *   - dryRun=true: ログ出力のみ
 *   - dryRun=false: `embeddingBackfillStatus = 'failed'` に CAS で遷移し、audit log を記録
 *   - `result.ttlExpired` または `result.concurrentUpdatesSkipped` をインクリメント
 *
 * PR7b-convergence (TDA H-2): Pin TTL-exceeded skipped_* rows to `failed`.
 * Extracted from `reconcileSkippedRows` to bring its complexity down to ≤10.
 */
async function expireSkippedRowOverTTL(args: {
  prisma: PrismaClient;
  row: WebPageSkippedRow;
  skippedAgeMs: number;
  ttlMs: number;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, row, skippedAgeMs, ttlMs, dryRun, result } = args;

  if (dryRun) {
    logger.info("[BackfillReconciliation] [dry-run] Would expire skipped_* page (TTL)", {
      webPageId: truncateAuditTargetId(row.id),
      status: row.status,
      skippedAgeMs,
      ttlMs,
    });
    return;
  }

  const expired = await prisma.webPage.updateMany({
    where: {
      id: row.id,
      embeddingBackfillStatus: { in: ["skipped_fork_error", "skipped_memory_pressure"] },
    },
    data: { embeddingBackfillStatus: "failed", embeddingBackfillStartedAt: null },
  });

  if (expired.count === 0) {
    result.concurrentUpdatesSkipped += 1;
    return;
  }

  result.ttlExpired += 1;
  try {
    await getAuditLogService().log({
      action: "skip_recovery_expired",
      actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON_LEGACY,
      targetType: "web_page",
      targetId: row.id,
      details: {
        status: row.status,
        skippedAgeMs,
        ttlMs,
      },
      result: "denied",
    });
  } catch {
    /* audit log 失敗は致命的でない / non-fatal */
  }
  logger.info("[BackfillReconciliation] Expired skipped_* page via 7d TTL", {
    webPageId: truncateAuditTargetId(row.id),
    status: row.status,
    skippedAgeMs,
    ttlMs,
  });
}

/**
 * PR7b-convergence (TDA H-2): retry cap 超過の skipped_* 行を `failed` に固定する。
 * `reconcileSkippedRows` から抽出して complexity を ≤10 に収束させる。
 *
 * PR7b-convergence (TDA H-2): Pin retry-cap-exceeded skipped_* rows to `failed`.
 * Extracted from `reconcileSkippedRows` to bring its complexity down to ≤10.
 */
/**
 * Pending sections of the page still carrying the NON-terminal
 * `section_visual_recapture_transient` marker (ADR-0018 Amendment 13 §8.12). Counted with the
 * SSOT pending predicate (so a high-PII / terminally marked row is never counted). Throws on a DB
 * error; the caller decides (fail-closed). The literal is the typed SSOT constant.
 */
async function countTransientPendingSections(
  prisma: PrismaClient,
  webPageId: string
): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT COUNT(*)::bigint AS n FROM section_embeddings se
      WHERE se.section_pattern_id IN (
        SELECT id FROM section_patterns WHERE web_page_id = $1::uuid
      )
        AND ${sectionVisualPendingExclusionPredicate("se")}
        AND se.vision_skip_reason = '${SECTION_VISUAL_RECAPTURE_TRANSIENT_REASON}'`,
    webPageId
  );
  return rows.length > 0 ? Number(rows[0]!.n) : 0;
}

/** `screenshot_truncated` per-row markers of the page (part + section). Throws on a DB error. */
async function countTruncatedRows(prisma: PrismaClient, webPageId: string): Promise<number> {
  const counts = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT (
       (SELECT COUNT(*) FROM component_part_embeddings cpe
          JOIN component_parts cp ON cp.id = cpe.component_part_id
         WHERE cp.web_page_id = $1::uuid AND cpe.visual_skip_reason = 'screenshot_truncated')
       +
       (SELECT COUNT(*) FROM section_embeddings se
         WHERE se.section_pattern_id IN (
           SELECT id FROM section_patterns WHERE web_page_id = $1::uuid
         ) AND se.vision_skip_reason = 'screenshot_truncated')
     ) AS n`,
    webPageId
  );
  return counts.length > 0 ? Number(counts[0]!.n) : 0;
}

/**
 * Run one count, logging its own failure message (server-side log: the raw message, the
 * `sanitizeErrorMessage` helper is for client responses only). Returns `null` on a DB error.
 */
async function readCountOrNull(
  label: string,
  webPageId: string,
  read: () => Promise<number>
): Promise<number | null> {
  try {
    return await read();
  } catch (queryError) {
    logger.warn(`[BackfillReconciliation] ${label} count query failed (non-fatal)`, {
      webPageId: truncateAuditTargetId(webPageId),
      error: queryError instanceof Error ? queryError.message : String(queryError),
    });
    return null;
  }
}

/**
 * Per-row marker counts of a page for the retry-cap convergence: `screenshot_truncated` rows
 * (part + section) and pending `section_visual_recapture_transient` rows. Enum-bound literals
 * only (no user input, no SQL-injection surface). Returns `null` if either count cannot be read
 * (each logged with its own message); the caller then falls through to the legacy `failed` pin
 * (fail-closed, never a fake `not_required`).
 */
async function readConvergenceCounts(
  prisma: PrismaClient,
  webPageId: string
): Promise<{ truncatedCount: number; transientRemaining: number } | null> {
  const truncatedCount = await readCountOrNull("screenshot_truncated", webPageId, () =>
    countTruncatedRows(prisma, webPageId)
  );
  if (truncatedCount === null) return null;
  const transientRemaining = await readCountOrNull(
    "section_visual_recapture_transient",
    webPageId,
    () => countTransientPendingSections(prisma, webPageId)
  );
  if (transientRemaining === null) return null;
  return { truncatedCount, transientRemaining };
}

/**
 * The single CAS `failed` pin of a skipped_* page at the retry cap with the
 * `backfill_retry_exhausted` audit, shared by the plain pin ({@link pinSkippedRowOverRetryCap})
 * and the pin after the truncated rows expired but transient re-capture rows remain
 * ({@link convergeTruncatedRowsOverRetryCap}). `extraDetails` are added to the audit details only
 * for the latter (the plain pin emits exactly the earlier details). The emitted action and actor
 * values are unchanged (SSOT constants; the actor is the legacy bare form). Dry-run reports the
 * same counter a real run would. Returns whether this call pinned the page.
 */
async function pinPageFailedOverRetryCap(args: {
  prisma: PrismaClient;
  row: WebPageSkippedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
  extraDetails?: Record<string, number>;
  logMessage: string;
}): Promise<boolean> {
  const { prisma, row, dryRun, result, extraDetails, logMessage } = args;
  const logContext = {
    webPageId: truncateAuditTargetId(row.id),
    retryCount: row.retryCount,
    cap: SKIP_RECOVERY_RETRY_CAP,
    ...extraDetails,
  };
  if (dryRun) {
    logger.info(
      "[BackfillReconciliation] [dry-run] Would pin skipped_* page (retry cap)",
      logContext
    );
    result.retryCapExhausted += 1;
    return true;
  }

  const pinned = await prisma.webPage.updateMany({
    where: {
      id: row.id,
      embeddingBackfillStatus: { in: ["skipped_fork_error", "skipped_memory_pressure"] },
    },
    data: { embeddingBackfillStatus: "failed", embeddingBackfillStartedAt: null },
  });
  if (pinned.count === 0) {
    result.concurrentUpdatesSkipped += 1;
    return false;
  }

  result.retryCapExhausted += 1;
  try {
    await getAuditLogService().log({
      action: AUDIT_ACTION_BACKFILL_RETRY_EXHAUSTED,
      actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON_LEGACY,
      targetType: "web_page",
      targetId: row.id,
      details: {
        retryCount: row.retryCount,
        retryCap: SKIP_RECOVERY_RETRY_CAP,
        status: row.status,
        ...extraDetails,
      },
      result: "denied",
    });
  } catch {
    /* audit log 失敗は致命的でない / non-fatal */
  }
  logger.warn(`[BackfillReconciliation] ${logMessage}`, logContext);
  return true;
}

/** Art.30 processing-record of the row-level `screenshot_truncated` → expired transition. */
async function logTruncatedExpiredAudit(
  row: WebPageSkippedRow,
  truncatedCount: number
): Promise<void> {
  try {
    await getAuditLogService().log({
      action: AUDIT_ACTION_BACKFILL_SCREENSHOT_TRUNCATED_EXPIRED,
      actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON,
      targetType: "web_page",
      targetId: row.id,
      details: {
        truncatedCount,
        retryCount: row.retryCount,
        retryCap: SCREENSHOT_TRUNCATED_RETRY_CAP,
      },
      result: "success",
    });
  } catch {
    /* audit log 失敗は致命的でない / non-fatal */
  }
}

/**
 * ADR-0018 Amendment 13 §5.5 (FIND-RE-SEC-M-01) — per-row reason branch for the
 * retry-cap convergence.
 *
 * Detects whether a retry-cap-exhausted page carries truncation-origin
 * `screenshot_truncated` per-row markers (part `component_part_embeddings` and/or
 * section `section_embeddings`). If so:
 *   1. CAS-transition those rows to the `screenshot_truncated_expired` terminal
 *      (fail-loud bound, only rows still marked `screenshot_truncated`).
 *   2. Pin the page-level status to `not_required` (NOT `failed`) so the page can
 *      reach `completed` without the false-failed pin (no-fake-success).
 *   3. Emit `backfill_screenshot_truncated_expired` (Art.30 processing-record).
 *
 * transient-recapture-convergence (ADR-0018 Amendment 13 addendum): a section whose backfill
 * re-capture failed transiently carries the NON-terminal `section_visual_recapture_transient`
 * marker. Only the `screenshot_truncated` rows are expired; the transient rows keep their
 * marker (no vector was ever generated, so there is no `_expired` value). If any such pending
 * row remains after the expiry the page goes terminal `failed` (with the existing
 * `backfill_retry_exhausted` audit), NOT `not_required`.
 *
 * Returns `true` if the page was a truncation-origin page (handled here), `false`
 * if no `screenshot_truncated` rows exist (caller falls through to the legacy
 * `bbox_unresolvable`-origin / transient-only → `failed` convergence).
 *
 * Per-row reason source is the live `visual_skip_reason` / `vision_skip_reason`
 * column (NOT the page-level status, which cannot distinguish truncation-origin
 * from genuinely-off-screen — both map to `skipped_fork_error`).
 */
async function convergeTruncatedRowsOverRetryCap(args: {
  prisma: PrismaClient;
  row: WebPageSkippedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<boolean> {
  const { prisma, row, dryRun, result } = args;

  // Count the per-row markers of this page. On a count query error (null) fall through to the
  // legacy `failed` pin (the safety net, fail-closed), never silently absorb the row. Transient
  // rows are not touched by the expiry below, so the count read here decides the page state.
  const counts = await readConvergenceCounts(prisma, row.id);
  if (counts === null || counts.truncatedCount === 0) return false;
  const { truncatedCount, transientRemaining } = counts;

  if (dryRun) {
    logger.info(
      "[BackfillReconciliation] [dry-run] Would converge screenshot_truncated rows to expired",
      {
        webPageId: truncateAuditTargetId(row.id),
        truncatedCount,
        transientRemaining,
        retryCount: row.retryCount,
        cap: SCREENSHOT_TRUNCATED_RETRY_CAP,
      }
    );
    // The same counters a real run reports: pages whose truncated rows expire, and (transient
    // rows remaining) pages that then end `failed`.
    result.screenshotTruncatedExpired += 1;
    if (transientRemaining > 0) result.retryCapExhausted += 1;
    return true;
  }

  // 1. CAS-transition only rows still marked `screenshot_truncated` (idempotent).
  try {
    await prisma.$executeRawUnsafe(
      `UPDATE component_part_embeddings cpe
          SET visual_skip_reason = 'screenshot_truncated_expired'
         FROM component_parts cp
        WHERE cp.id = cpe.component_part_id
          AND cp.web_page_id = $1::uuid
          AND cpe.visual_skip_reason = 'screenshot_truncated'`,
      row.id
    );
    await prisma.$executeRawUnsafe(
      `UPDATE section_embeddings se
          SET vision_skip_reason = 'screenshot_truncated_expired'
        WHERE se.section_pattern_id IN (
          SELECT id FROM section_patterns WHERE web_page_id = $1::uuid
        )
          AND se.vision_skip_reason = 'screenshot_truncated'`,
      row.id
    );
  } catch (updateError) {
    logger.warn(
      "[BackfillReconciliation] screenshot_truncated→expired transition failed (non-fatal)",
      {
        webPageId: truncateAuditTargetId(row.id),
        error: sanitizeErrorMessage(updateError),
      }
    );
    return false;
  }
  // The rows are expired from here on, whichever page state follows.
  result.screenshotTruncatedExpired += 1;

  // 1b. transient-recapture-convergence: pending rows still carrying the non-terminal
  // `section_visual_recapture_transient` marker keep it (no `_expired` value), so the page ends
  // `failed`, not `not_required` (no fake success).
  if (transientRemaining > 0) {
    const pinnedFailed = await pinPageFailedOverRetryCap({
      prisma,
      row,
      dryRun: false,
      result,
      extraDetails: { truncatedExpired: truncatedCount, transientRemaining },
      logMessage:
        "Expired screenshot_truncated rows but transient re-capture rows remain; pinned page to failed",
    });
    if (pinnedFailed) await logTruncatedExpiredAudit(row, truncatedCount);
    return true;
  }

  // 2. Pin page-level to `not_required` (NOT `failed`), CAS-guarded.
  const pinned = await prisma.webPage.updateMany({
    where: {
      id: row.id,
      embeddingBackfillStatus: { in: ["skipped_fork_error", "skipped_memory_pressure"] },
    },
    data: { embeddingBackfillStatus: "not_required", embeddingBackfillStartedAt: null },
  });
  if (pinned.count === 0) {
    result.concurrentUpdatesSkipped += 1;
    return true;
  }

  result.remediated += 1;

  // 3. Art.30 processing-record (PII-free numeric/enum details, targetId truncated).
  await logTruncatedExpiredAudit(row, truncatedCount);

  logger.warn("[BackfillReconciliation] Converged screenshot_truncated rows to expired terminal", {
    webPageId: truncateAuditTargetId(row.id),
    truncatedCount,
    retryCount: row.retryCount,
    cap: SCREENSHOT_TRUNCATED_RETRY_CAP,
  });
  return true;
}

async function pinSkippedRowOverRetryCap(args: {
  prisma: PrismaClient;
  row: WebPageSkippedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, row, dryRun, result } = args;

  // ADR-0018 Amendment 13 §5.5 (FIND-RE-SEC-M-01) per-row reason branch:
  // before pinning to `failed`, detect truncation-origin `screenshot_truncated`
  // rows for this page. If present, converge them fail-loud to
  // `screenshot_truncated_expired` (terminal) and pin the page to `not_required`
  // (NOT `failed`) so the page reaches `completed` without the false-failed pin.
  // A page with only genuinely-off-screen (`bbox_unresolvable`-origin) rows keeps
  // the legacy `failed` convergence.
  const converged = await convergeTruncatedRowsOverRetryCap({ prisma, row, dryRun, result });
  if (converged) return;

  await pinPageFailedOverRetryCap({
    prisma,
    row,
    dryRun,
    result,
    logMessage: "Pinned skipped_* page (retry cap exceeded)",
  });
}

/**
 * Section B: skipped_* 起源の行を reconcile する（v0.4.0 PR7b / ADR-0008 #6）。
 *
 * 各行に対し:
 *   - 7 日 TTL 超過 → `failed` 固定 (LCC M-3)
 *   - retry cap 超過 → `failed` 固定 + audit log (SEC HIGH-1)
 *   - active queue job 残存 → スキップ
 *   - back-pressure 超過 → スキップ（次 tick で再評価）
 *   - 上記以外 → CAS で `queued` 遷移 + retry count +1 + 全 7 カテゴリ enqueue
 *
 * Section B: Reconcile skipped_*-origin rows (v0.4.0 PR7b / ADR-0008 #6).
 *
 * For each row:
 *   - 7-day TTL exceeded → pin to `failed` (LCC M-3)
 *   - Retry cap exceeded → pin to `failed` + audit log (SEC HIGH-1)
 *   - Active queue job remains → skip
 *   - Back-pressure exceeded → skip (re-evaluate next tick)
 *   - Otherwise → CAS to `queued` + retry count +1 + enqueue all 7 categories
 */
async function reconcileSkippedRows(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  liveness: QueueLiveness;
  thresholdMs: number;
  batchLimit: number;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, queue, liveness, thresholdMs, batchLimit, dryRun, result } = args;
  const candidates = await fetchStaleSkippedPages(prisma, thresholdMs, batchLimit);
  result.totalChecked += candidates.length;
  const ttlMs = DEFAULT_SKIP_RECOVERY_TTL_MS;

  for (const row of candidates) {
    try {
      const skippedAgeMs = Date.now() - row.skippedAt.getTime();

      // -- Step 1: 7-day TTL check (LCC M-3) --------------------------------
      // PR7b-convergence (TDA H-2): TTL pin ロジックは expireSkippedRowOverTTL
      // ヘルパーに抽出して `reconcileSkippedRows` の cyclomatic complexity を
      // 14 → ≤10 に収束させる。
      // PR7b-convergence (TDA H-2): TTL pin logic extracted into the
      // `expireSkippedRowOverTTL` helper to drive the host's cyclomatic
      // complexity down from 14 to ≤10.
      if (skippedAgeMs > ttlMs) {
        await expireSkippedRowOverTTL({
          prisma,
          row,
          skippedAgeMs,
          ttlMs,
          dryRun,
          result,
        });
        continue;
      }

      // -- Step 2: retry cap check (SEC HIGH-1) -----------------------------
      // PR7b-convergence (TDA H-2): 同上、retry cap pin ロジックを
      // `pinSkippedRowOverRetryCap` ヘルパーに抽出。
      if (row.retryCount >= SKIP_RECOVERY_RETRY_CAP) {
        await pinSkippedRowOverRetryCap({
          prisma,
          row,
          dryRun,
          result,
        });
        continue;
      }

      // -- Step 3: active queue job check -----------------------------------
      const queueActive = await hasActiveQueueJob(queue, row.id, liveness);
      if (queueActive) {
        continue;
      }
      result.staleDetected += 1;

      // -- Step 4: back-pressure check (SEC HIGH-2) -------------------------
      const backPressure = await checkBackfillQueueBackPressure(queue);
      if (!backPressure.allowEnqueue) {
        logger.warn(
          "[BackfillReconciliation] Back-pressure exceeded; skipping skip recovery this tick",
          {
            webPageId: truncateAuditTargetId(row.id),
            waitingCount: backPressure.waitingCount,
          }
        );
        continue;
      }

      // -- Step 5: dry-run preview ------------------------------------------
      if (dryRun) {
        logger.info("[BackfillReconciliation] [dry-run] Would re-enqueue skipped_* page", {
          webPageId: truncateAuditTargetId(row.id),
          status: row.status,
          retryCount: row.retryCount,
          screenshotPresent: row.screenshotStoragePath !== null,
        });
        continue;
      }

      // -- Step 6: CAS guard — skipped_* → queued + retry count +1 ---------
      const reEnqueued = await prisma.webPage.updateMany({
        where: {
          id: row.id,
          embeddingBackfillStatus: { in: ["skipped_fork_error", "skipped_memory_pressure"] },
        },
        data: {
          embeddingBackfillStatus: "queued",
          embeddingBackfillStartedAt: new Date(),
          embeddingBackfillRetryCount: { increment: 1 },
        },
      });
      if (reEnqueued.count === 0) {
        result.concurrentUpdatesSkipped += 1;
        logger.info(
          "[BackfillReconciliation] skipped_* status changed concurrently — skipping recovery",
          {
            webPageId: truncateAuditTargetId(row.id),
          }
        );
        continue;
      }

      // -- Step 7: enqueue all 7 categories ---------------------------------
      // PR7b-convergence (TDA H-1 / H-2 / M-2): ヘルパーに集約。
      // Worker (page-analyze-worker.ts) と共通ロジック化し `reconcileSkippedRows` の
      // 複雑度を 14 → ≤10 に収束。
      //
      // PR7b-convergence (TDA H-1 / H-2 / M-2): Consolidated into the shared helper.
      // Shared with Worker (page-analyze-worker.ts) and drives
      // `reconcileSkippedRows` complexity from 14 to ≤10.
      const initialDelayMs =
        row.status === "skipped_memory_pressure" ? resolveMemoryPressureDelayMs() : 0;
      const { enqueued: enqueuedCategories, failed: failedCategories } =
        await enqueueAllCategoriesForSkipRecovery(queue, {
          webPageId: row.id,
          screenshotStoragePath: row.screenshotStoragePath ?? undefined,
          initialDelayMs,
          source: "cron",
        });

      result.skipRecoveryEnqueued += 1;
      result.remediated += 1;
      logger.info("[BackfillReconciliation] Re-enqueued skipped_* page for recovery", {
        webPageId: truncateAuditTargetId(row.id),
        status: row.status,
        retryCountAfter: row.retryCount + 1,
        enqueuedCategories,
        failedCategories,
        initialDelayMs,
      });
    } catch (error) {
      result.errors += 1;
      logger.warn("[BackfillReconciliation] Failed to reconcile skipped_* page (non-fatal)", {
        webPageId: truncateAuditTargetId(row.id),
        error: sanitizeErrorMessage(error),
      });
    }
  }
}

// ============================================================================
// Section C — `queued`-stuck rescue (Plan v3, job-loss recovery → completed)
// ============================================================================

/**
 * Plan v3 Section C: stale `queued` 行の判定用メタデータ。
 * Plan v3 Section C: stale `queued` row metadata.
 */
interface WebPageQueuedRow {
  id: string;
  startedAt: Date;
  retryCount: number;
  screenshotStoragePath: string | null;
}

/**
 * Plan v3 Section C: `queued` 状態で `rescueThresholdMs` を超過した web_pages 行を
 * 取得する。BullMQ job を失った（worker 中断 / Redis flush / retention 切れ）疑い
 * のある固着 row が対象。`LIMIT batchLimit` が 1 tick あたりの aggregate hard bound
 * （`batchLimit × 7` enqueue 上限、FIND-PLAN-M-06 / 判断6' の CWE-770 縮退）。
 *
 * NOTE (M-05): candidate レベルで high-PII filter は **不要**。PII symmetry は
 * downstream の worker pending predicate (`computeRemainingStatusWithPrisma`) で
 * 構造的に保証される（§5.PII real-code 確証）。
 *
 * Plan v3 Section C: Fetches `queued` rows older than `rescueThresholdMs`
 * (suspected lost BullMQ job). `LIMIT batchLimit` is the per-tick aggregate hard
 * bound (≤ `batchLimit × 7` enqueues, CWE-770 reduction). No candidate-level
 * high-PII filter is needed — PII symmetry is enforced downstream by the worker's
 * pending predicate.
 */
async function fetchStaleQueuedPages(
  prisma: PrismaClient,
  cutoff: Date,
  limit: number,
  after?: StartedAtCursor
): Promise<WebPageQueuedRow[]> {
  const rows = await prisma.webPage.findMany({
    where: {
      embeddingBackfillStatus: "queued",
      embeddingBackfillStartedAt: { lt: cutoff, not: null },
      ...startedAtAfter(after),
    },
    select: {
      id: true,
      embeddingBackfillStartedAt: true,
      embeddingBackfillRetryCount: true,
      screenshotStoragePath: true,
    },
    take: limit,
    orderBy: [{ embeddingBackfillStartedAt: "asc" }, { id: "asc" }],
  });
  return rows
    .filter(
      (row): row is typeof row & { embeddingBackfillStartedAt: Date } =>
        row.embeddingBackfillStartedAt !== null
    )
    .map((row) => ({
      id: row.id,
      startedAt: row.embeddingBackfillStartedAt,
      retryCount: row.embeddingBackfillRetryCount ?? 0,
      screenshotStoragePath: row.screenshotStoragePath,
    }));
}

/**
 * Plan v3 Section C P2 (rescue): `queued`→`queued` re-arm + 全 7 カテゴリ
 * re-enqueue。CAS `where status='queued'` で先勝ち（give-up が先に terminal 化
 * すれば count=0 no-op、M-A from-status 排他）。re-arm `startedAt=now()` により
 * give-up scan の 10min time-anchor から外れる（M-B time-anchor 排他）。
 *
 * Plan v3 Section C P2 (rescue): CAS re-arm (`queued`→`queued`, `startedAt=now`,
 * `retryCount`+1) then enqueue all 7 categories. CAS-success-before-enqueue
 * (M-A) makes a lost give-up race a no-op (count=0). The re-arm excludes the row
 * from the give-up time-anchor window (M-B). Cyclomatic complexity ≤ 10.
 */
async function rescueQueuedRow(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  row: WebPageQueuedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, queue, row, dryRun, result } = args;
  const stalenessMs = Date.now() - row.startedAt.getTime();

  if (dryRun) {
    logger.info("[BackfillReconciliation] [dry-run] Would rescue queued page", {
      webPageId: truncateAuditTargetId(row.id),
      retryCount: row.retryCount,
      stalenessMs,
    });
    return;
  }

  // CAS-success-before-enqueue: only enqueue when the re-arm actually claimed
  // the row (count>0). A concurrent give-up (queued→failed_with_known_reason)
  // makes this count=0 (no-op), so we never inject 7 jobs onto a non-queued row.
  const reArmed = await prisma.webPage.updateMany({
    where: { id: row.id, embeddingBackfillStatus: "queued" },
    data: {
      embeddingBackfillStatus: "queued",
      embeddingBackfillStartedAt: new Date(),
      embeddingBackfillRetryCount: { increment: 1 },
    },
  });
  if (reArmed.count === 0) {
    result.concurrentUpdatesSkipped += 1;
    return;
  }

  const { enqueued } = await enqueueAllCategoriesForSkipRecovery(queue, {
    webPageId: row.id,
    screenshotStoragePath: row.screenshotStoragePath ?? undefined,
    initialDelayMs: 0,
    source: "cron",
  });

  result.queuedRescueEnqueued += 1;
  result.remediated += 1;
  // GDPR Art.30 audit (PII-free numeric/enum details, SSOT action + actor).
  try {
    await getAuditLogService().log({
      action: AUDIT_ACTION_BACKFILL_RESCUE_QUEUED,
      actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON,
      targetType: "web_page",
      targetId: row.id,
      details: {
        retryCountAfter: row.retryCount + 1,
        stalenessMs,
        enqueuedCategories: enqueued.length,
      },
      result: "failure",
    });
  } catch (auditError) {
    logger.warn("[BackfillReconciliation] queued rescue audit emit failed (non-fatal)", {
      webPageId: truncateAuditTargetId(row.id),
      error: sanitizeErrorMessage(auditError),
    });
  }
  logger.info("[BackfillReconciliation] Rescued queued page (re-enqueued)", {
    webPageId: truncateAuditTargetId(row.id),
    retryCountAfter: row.retryCount + 1,
    enqueuedCategories: enqueued.length,
    stalenessMs,
  });
}

/**
 * Plan v3 Section C P3 (give-up): 共有 retry budget 枯渇時に
 * `queued`→`failed_with_known_reason` (reason `supervisor_restart_orphan`) へ
 * CAS 遷移。recovery cron が最終 terminal `failed` を駆動（poison-page guard）。
 *
 * Plan v3 Section C P3 (give-up): on shared-budget exhaustion, CAS-transition
 * `queued`→`failed_with_known_reason` (`supervisor_restart_orphan`); the recovery
 * cron drives the final terminal `failed`. Cyclomatic complexity ≤ 10.
 */
async function giveUpQueuedRow(args: {
  prisma: PrismaClient;
  row: WebPageQueuedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, row, dryRun, result } = args;

  if (dryRun) {
    logger.info("[BackfillReconciliation] [dry-run] Would give up queued page (retry cap)", {
      webPageId: truncateAuditTargetId(row.id),
      retryCount: row.retryCount,
      cap: SKIP_RECOVERY_RETRY_CAP,
    });
    return;
  }

  const gaveUp = await prisma.webPage.updateMany({
    where: { id: row.id, embeddingBackfillStatus: "queued" },
    data: {
      embeddingBackfillStatus: "failed_with_known_reason",
      embeddingBackfillFailureReason: "supervisor_restart_orphan",
      embeddingBackfillFailedAt: new Date(),
    },
  });
  if (gaveUp.count === 0) {
    result.concurrentUpdatesSkipped += 1;
    return;
  }

  result.queuedGaveUp += 1;
  result.remediated += 1;
  // GDPR Art.30 audit — remedy (a): the action name fixes the `queued` origin
  // (distinct RoPA entry from the `in_progress`-origin reconcile action).
  try {
    await getAuditLogService().log({
      action: AUDIT_ACTION_BACKFILL_RESCUE_QUEUED_GAVE_UP,
      actor: AUDIT_ACTOR_BACKFILL_RECONCILIATION_CRON,
      targetType: "web_page",
      targetId: row.id,
      details: {
        failureReason: "supervisor_restart_orphan",
        originStatus: "queued",
        retryCountAtCap: row.retryCount,
      },
      result: "failure",
    });
  } catch (auditError) {
    logger.warn("[BackfillReconciliation] queued give-up audit emit failed (non-fatal)", {
      webPageId: truncateAuditTargetId(row.id),
      error: sanitizeErrorMessage(auditError),
    });
  }
  logger.warn("[BackfillReconciliation] Gave up queued page (retry cap exceeded)", {
    webPageId: truncateAuditTargetId(row.id),
    retryCount: row.retryCount,
    cap: SKIP_RECOVERY_RETRY_CAP,
  });
}

/**
 * Section C: `queued` 起源の固着行を reconcile する（Plan v3、job-loss → completed）。
 *
 * 各行に対し（評価順序 P3 → P1 → P2、判断1）:
 *   - (P3) retry cap (5) 到達 → give-up（`failed_with_known_reason` +
 *     `supervisor_restart_orphan`）。live job の有無に関わらず terminal 化
 *     （poison page は再投入しない）。
 *   - (P1) active queue job 残存 → skip（in-flight、`staleDetected` 非計上）。
 *   - (P2) live job 無 + retryCount<5 + back-pressure OK → rescue（re-arm +
 *     全 7 カテゴリ re-enqueue）。back-pressure NG なら次 tick で再評価。
 *
 * Section C: Reconcile `queued`-origin stuck rows (Plan v3, job-loss →
 * completed). Per row, evaluation order P3 (cap give-up) → P1 (in-flight skip) →
 * P2 (rescue). Cyclomatic complexity ≤ 10. Rows skipped for a live job do not
 * count toward `batchLimit` ({@link forEachCandidateRow}, L-1).
 */
async function reconcileQueuedRows(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  liveness: QueueLiveness;
  rescueThresholdMs: number;
  batchLimit: number;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<void> {
  const { prisma, queue, liveness, rescueThresholdMs, batchLimit, dryRun, result } = args;
  const cutoff = new Date(Date.now() - rescueThresholdMs);
  await forEachCandidateRow<WebPageQueuedRow>({
    fetchPage: (after) => fetchStaleQueuedPages(prisma, cutoff, batchLimit, after),
    batchLimit,
    handle: (row) => reconcileQueuedRow({ prisma, queue, liveness, row, dryRun, result }),
    result,
  });
}

/**
 * Section C の 1 行分（評価順序 P3 → P1 → P2）。生きた job が残っていれば `live`
 * （batchLimit に数えない）。
 * One Section C row (order P3 → P1 → P2); `live` (not counted toward batchLimit)
 * when a live job remains.
 */
async function reconcileQueuedRow(args: {
  prisma: PrismaClient;
  queue: Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
  liveness: QueueLiveness;
  row: WebPageQueuedRow;
  dryRun: boolean;
  result: BackfillReconciliationResult;
}): Promise<RowOutcome> {
  const { prisma, queue, liveness, row, dryRun, result } = args;
  try {
    // (P3) cap give-up — evaluated first so poison pages terminalize
    // regardless of live-job presence (判断1 evaluation order).
    if (row.retryCount >= SKIP_RECOVERY_RETRY_CAP) {
      await giveUpQueuedRow({ prisma, row, dryRun, result });
      return "handled";
    }

    // (P1) in-flight skip — a live BullMQ job is still processing this page.
    if (await hasActiveQueueJob(queue, row.id, liveness)) {
      return "live";
    }
    result.staleDetected += 1;

    // (P2) back-pressure gate then rescue. fail-open back-pressure is bounded
    // structurally by the candidate `LIMIT batchLimit` (≤ batchLimit × 7).
    const backPressure = await checkBackfillQueueBackPressure(queue);
    if (!backPressure.allowEnqueue) {
      logger.warn(
        "[BackfillReconciliation] Back-pressure exceeded; skipping queued rescue this tick",
        {
          webPageId: truncateAuditTargetId(row.id),
          waitingCount: backPressure.waitingCount,
        }
      );
      return "handled";
    }
    await rescueQueuedRow({ prisma, queue, row, dryRun, result });
  } catch (error) {
    result.errors += 1;
    logger.warn("[BackfillReconciliation] Failed to reconcile queued page (non-fatal)", {
      webPageId: truncateAuditTargetId(row.id),
      error: sanitizeErrorMessage(error),
    });
  }
  return "handled";
}
