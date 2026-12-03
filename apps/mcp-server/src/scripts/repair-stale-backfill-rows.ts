#!/usr/bin/env node
// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Repair Stale Backfill Rows — operator CLI
 *
 * #332 / #346 より前の不具合（再解析で retry 回数が戻らない、completed で失敗理由・失敗時刻が
 * 消えない）が `web_pages` に残した行を直す。#332 / #346 は新しい解析から正しく書くが、既に
 * 書かれた行は直さないため、この script で一度だけ直す（internal task 01a20d37）。
 *
 * Repairs `web_pages` rows left behind by the bugs fixed in #332 / #346 (a re-analysis
 * kept the old retry count; `completed` kept the failure reason and time). Those fixes
 * write new runs correctly but do not touch rows already written, so this script repairs
 * them once.
 *
 * 対象 / Categories:
 *   1. completed_stale_failure — `completed` なのに失敗理由か失敗時刻が残っている行。
 *      失敗理由と失敗時刻だけを NULL にする（`buildBackfillCompletedStatusData` と同じ。
 *      開始時刻・skip 時刻・retry 回数は残す、#346 M-1）。
 *      `completed` rows that still carry a failure reason or failure time. Only those two
 *      fields are cleared (same shape as `buildBackfillCompletedStatusData`; start time,
 *      skip time and retry count are kept, #346 M-1).
 *   2. capped_restart_orphan — `failed` + `supervisor_restart_orphan` + retry 回数が上限
 *      (`SKIP_RECOVERY_RETRY_CAP`) 以上の行。`computeRemainingStatusWithPrisma` で残りを数え、
 *      0 件なら `completed`（失敗理由・失敗時刻を NULL）、残りがあれば retry 回数を 0 にして
 *      `failed_with_known_reason` + `supervisor_restart_orphan`（recovery cron が自動で投入し
 *      直す理由）にする。ただし screenshot が無く、残りが screenshot の要るカテゴリだけの行は
 *      recovery でも埋まらず retry を使い切って `failed` に戻るので、書き換えずに数えるだけにする
 *      （ページの再解析が要る）。
 *      `failed` + `supervisor_restart_orphan` rows at or above the retry cap. The remaining
 *      items are counted with `computeRemainingStatusWithPrisma`: none left → `completed`
 *      (failure fields cleared); some left → retry count 0 and `failed_with_known_reason` +
 *      `supervisor_restart_orphan`, which the recovery cron re-enqueues. A row without a
 *      screenshot whose remaining items all need one is only counted and left unchanged: the
 *      recovery cron cannot fill it and would just use up the retries back to `failed` (the
 *      page needs a re-analysis).
 *
 * どの書き込みも、行が今もその対象の条件に当てはまるときだけ行う（CAS）。条件から外れた行
 * （worker などが先に状態を変えた行）は書かずに数える。
 * Every write is a compare-and-set on the category's own condition: a row that no longer
 * matches it (another writer changed it first) is counted and left alone.
 *
 * 使い方 / Usage:
 *   pnpm --filter @reftrixmcp/mcp-server repair:stale-backfill                    # dry-run (default)
 *   pnpm --filter @reftrixmcp/mcp-server repair:stale-backfill --confirm          # write
 *   pnpm --filter @reftrixmcp/mcp-server repair:stale-backfill --confirm --batch 100
 *
 * Safety:
 *   - dry-run が既定。DB に何も書かない（audit も書かない）。`--confirm` のときだけ書く。
 *     Dry-run is the default and writes nothing (no audit either); only `--confirm` writes.
 *   - 未知の引数は拒否する / unknown arguments are rejected.
 *   - `--confirm` で 1 行でも変えた run は audit_logs に 1 行残す（GDPR Art.30）。
 *     A `--confirm` run that changed at least one row writes one audit_logs row.
 *   - 行の id は `truncateAuditTargetId` で切り詰めて出す / ids are printed truncated.
 *
 * @module scripts/repair-stale-backfill-rows
 */

/* eslint-disable no-console */

import "@reftrixmcp/core/assert-node-runtime";
// `@reftrixmcp/database` re-exports `PrismaClient` as a type only (INV-SCRIPT-PRISMA-VALUE-IMPORT-001).
import { PrismaClient, type Prisma } from "@prisma/client";
import { loadEnvLocal } from "@reftrixmcp/core";
import {
  AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED,
  AUDIT_ACTOR_BACKFILL_STALE_ROW_REPAIR,
} from "../audit/audit-actions";
import {
  computeRemainingStatusWithPrisma,
  type CategoryPendingSnapshot,
} from "../services/backfill-status.helper";
import {
  bootstrapAuditLogServiceForScript,
  getAuditLogService,
  truncateAuditTargetId,
  type AuditLogPrismaClient,
} from "../services/audit-log.service";
import {
  SKIP_RECOVERY_RETRY_CAP,
  type EmbeddingBackfillCategory,
  type EmbeddingBackfillFailureReason,
} from "../queues/embedding-backfill-queue";
import { getBackfillProcessor } from "../queues/embedding-backfill-processors";
import { buildBackfillCompletedStatusData } from "../workers/phases/backfill-status-update";
import { sanitizeErrorMessage } from "../utils/sanitize-error";

// ============================================================================
// Constants
// ============================================================================

/** 1 回の SELECT で読む行数の既定 / default rows per SELECT */
export const STALE_REPAIR_DEFAULT_BATCH = 200;
/** `--batch` の上限 / upper bound of `--batch` */
export const STALE_REPAIR_MAX_BATCH = 1000;
/** 対象ごとの batch 数の上限 (既定で 200 x 500 = 10 万行) / per-category batch cap */
export const STALE_REPAIR_MAX_BATCHES = 500;
/** audit の details に載せる切り詰め id の上限 / cap on truncated ids in the audit details */
export const STALE_REPAIR_AUDIT_ID_LIST_MAX = 500;

/** 対象 2 の失敗理由（入口の条件と、recovery cron に渡す理由）/ category-2 failure reason */
export const RESTART_ORPHAN_REASON: EmbeddingBackfillFailureReason = "supervisor_restart_orphan";

/** `completed` なのに失敗理由か失敗時刻が残っている行 / completed rows with stale failure fields */
export function completedStaleFailureWhere(): Prisma.WebPageWhereInput {
  return {
    embeddingBackfillStatus: "completed",
    OR: [
      { embeddingBackfillFailureReason: { not: null } },
      { embeddingBackfillFailedAt: { not: null } },
    ],
  };
}

/** retry 上限に達した `failed` + `supervisor_restart_orphan` の行 / capped restart-orphan failures */
export function cappedRestartOrphanWhere(): Prisma.WebPageWhereInput {
  return {
    embeddingBackfillStatus: "failed",
    embeddingBackfillFailureReason: RESTART_ORPHAN_REASON,
    embeddingBackfillRetryCount: { gte: SKIP_RECOVERY_RETRY_CAP },
  };
}

// ============================================================================
// CLI args
// ============================================================================

export interface StaleRepairArgs {
  confirm: boolean;
  dryRun: boolean;
  batchSize: number;
}

function parseBatchValue(raw: string | undefined): number {
  const n = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > STALE_REPAIR_MAX_BATCH) {
    throw new Error(`--batch must be an integer in 1..${STALE_REPAIR_MAX_BATCH}`);
  }
  return n;
}

/**
 * `process.argv` を解析する。未知の引数・`--confirm` と `--dry-run` の併用は拒否する。
 * Parses `process.argv`; unknown arguments and `--confirm` with `--dry-run` are rejected.
 */
export function parseArgs(argv: readonly string[]): StaleRepairArgs {
  const args = argv.slice(2);
  let confirm = false;
  let dryRunFlag = false;
  let batchSize = STALE_REPAIR_DEFAULT_BATCH;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--confirm") confirm = true;
    else if (arg === "--dry-run") dryRunFlag = true;
    else if (arg === "--batch") batchSize = parseBatchValue(args[++i]);
    else throw new Error(`Unknown argument: ${String(arg).slice(0, 32)}`);
  }
  if (confirm && dryRunFlag) {
    throw new Error("--confirm and --dry-run are mutually exclusive");
  }
  return { confirm, dryRun: !confirm, batchSize };
}

// ============================================================================
// Result
// ============================================================================

export interface StaleRepairResult {
  dryRun: boolean;
  /** 対象 1 / category 1 (dry-run の cleared は「直す予定」の件数 / would-count on dry-run) */
  completedStale: { found: number; cleared: number };
  /** 対象 2 / category 2 (dry-run の件数は予定 / would-counts on dry-run) */
  cappedRestartOrphan: {
    found: number;
    toCompleted: number;
    toRecovery: number;
    /**
     * 書き換えずに残した行。screenshot が無く、残りが screenshot の要るカテゴリだけなので、recovery cron
     * に渡しても埋まらず、retry を使い切ってまた `failed` に戻る。ページを再解析するまでそのままにする。
     * Rows left unchanged: no screenshot, and every remaining item needs one. The recovery cron
     * cannot fill them and would only use up the retries back to `failed`, so they stay as they
     * are until the page is re-analysed.
     */
    leftForReanalysis: number;
  };
  /** CAS で外れた行（他の書き手が先に変えた）/ rows another writer changed first */
  concurrentUpdatesSkipped: number;
  /** 行ごとの失敗（id は切り詰め、detail は sanitize 済み）/ per-row failures */
  errors: Array<{ webPageIdTruncated: string; detail: string }>;
  /** batch の上限で打ち切った / stopped at the batch cap (run again) */
  capped: boolean;
  /** 実際に変えた（dry-run では変える予定の）行の切り詰め id / truncated ids changed */
  changedIdsTruncated: string[];
  auditEmitted: boolean;
}

function emptyResult(dryRun: boolean): StaleRepairResult {
  return {
    dryRun,
    completedStale: { found: 0, cleared: 0 },
    cappedRestartOrphan: {
      found: 0,
      toCompleted: 0,
      toRecovery: 0,
      leftForReanalysis: 0,
    },
    concurrentUpdatesSkipped: 0,
    errors: [],
    capped: false,
    changedIdsTruncated: [],
    auditEmitted: false,
  };
}

function changedCount(result: StaleRepairResult): number {
  return (
    result.completedStale.cleared +
    result.cappedRestartOrphan.toCompleted +
    result.cappedRestartOrphan.toRecovery
  );
}

// ============================================================================
// Scan
// ============================================================================

/** id の昇順で `afterId` より後の id を `take` 件読む / keyset page of ids */
async function fetchIdBatch(
  prisma: PrismaClient,
  where: Prisma.WebPageWhereInput,
  afterId: string | null,
  take: number
): Promise<string[]> {
  const rows = await prisma.webPage.findMany({
    where: afterId === null ? where : { AND: [where, { id: { gt: afterId } }] },
    select: { id: true },
    orderBy: { id: "asc" },
    take,
  });
  return rows.map((row) => row.id);
}

/**
 * 条件に当てはまる行を id の昇順に 1 行ずつ `visit` に渡す。batch の上限で打ち切ったら true。
 * Visits matching rows in id order; returns true when it stopped at the batch cap.
 */
async function forEachCandidate(
  prisma: PrismaClient,
  where: Prisma.WebPageWhereInput,
  batchSize: number,
  visit: (webPageId: string) => Promise<void>
): Promise<boolean> {
  let afterId: string | null = null;
  for (let batch = 0; batch < STALE_REPAIR_MAX_BATCHES; batch++) {
    const ids = await fetchIdBatch(prisma, where, afterId, batchSize);
    for (const id of ids) {
      await visit(id);
    }
    if (ids.length < batchSize) return false;
    afterId = ids[ids.length - 1] ?? null;
  }
  return true;
}

function recordChanged(result: StaleRepairResult, webPageId: string): void {
  result.changedIdsTruncated.push(truncateAuditTargetId(webPageId));
}

function recordRowError(result: StaleRepairResult, webPageId: string, error: unknown): void {
  const webPageIdTruncated = truncateAuditTargetId(webPageId);
  // server-side log: raw error (rules/security.md — sanitizeErrorMessage is for client output)
  console.error("[repair-stale-backfill-rows] row failed", { webPageIdTruncated, error });
  result.errors.push({ webPageIdTruncated, detail: sanitizeErrorMessage(error) });
}

// ============================================================================
// Per-row repair
// ============================================================================

/** 対象 1: 失敗理由・失敗時刻だけを NULL にする / category 1: clear the two failure fields */
async function repairCompletedStaleRow(
  prisma: PrismaClient,
  webPageId: string,
  result: StaleRepairResult
): Promise<void> {
  result.completedStale.found += 1;
  if (!result.dryRun) {
    // status は CAS で `completed` のまま。書くのは失敗理由・失敗時刻の NULL だけ
    // (status stays `completed` under the CAS; only the two failure fields change)
    const updated = await prisma.webPage.updateMany({
      where: { id: webPageId, ...completedStaleFailureWhere() },
      data: buildBackfillCompletedStatusData(),
    });
    if (updated.count === 0) {
      result.concurrentUpdatesSkipped += 1;
      return;
    }
  }
  result.completedStale.cleared += 1;
  recordChanged(result, webPageId);
}

/** 対象 2 の書き込みデータ / category-2 write data */
function cappedRestartOrphanData(
  finalStatus: "completed" | "in_progress",
  now: Date
): Prisma.WebPageUpdateManyMutationInput {
  if (finalStatus === "completed") return buildBackfillCompletedStatusData();
  return {
    embeddingBackfillStatus: "failed_with_known_reason",
    embeddingBackfillFailureReason: RESTART_ORPHAN_REASON,
    embeddingBackfillFailedAt: now,
    embeddingBackfillRetryCount: 0,
  };
}

/** 残りがすべて screenshot の要るカテゴリか / whether every remaining item needs a screenshot */
function onlyScreenshotItemsRemain(pendingSnapshot: CategoryPendingSnapshot): boolean {
  return (Object.entries(pendingSnapshot) as Array<[EmbeddingBackfillCategory, number]>)
    .filter(([, count]) => count > 0)
    .every(([category]) => getBackfillProcessor(category).requiresScreenshot());
}

/** screenshot が無く、残りを recovery cron では埋められない行か / unfillable without re-analysis */
async function isScreenshotMissingForRemaining(
  prisma: PrismaClient,
  webPageId: string,
  pendingSnapshot: CategoryPendingSnapshot
): Promise<boolean> {
  if (!onlyScreenshotItemsRemain(pendingSnapshot)) return false;
  const row = await prisma.webPage.findUnique({
    where: { id: webPageId },
    select: { screenshotStoragePath: true },
  });
  return row !== null && row.screenshotStoragePath === null;
}

/** 対象 2: 残りが 0 件なら completed、残りがあれば recovery cron へ / category 2 */
async function repairCappedRestartOrphanRow(
  prisma: PrismaClient,
  webPageId: string,
  result: StaleRepairResult,
  now: () => Date
): Promise<void> {
  result.cappedRestartOrphan.found += 1;
  const { finalStatus, pendingSnapshot } = await computeRemainingStatusWithPrisma(
    webPageId,
    prisma
  );
  if (
    finalStatus !== "completed" &&
    (await isScreenshotMissingForRemaining(prisma, webPageId, pendingSnapshot))
  ) {
    result.cappedRestartOrphan.leftForReanalysis += 1;
    return;
  }
  if (!result.dryRun) {
    const updated = await prisma.webPage.updateMany({
      where: { id: webPageId, ...cappedRestartOrphanWhere() },
      data: cappedRestartOrphanData(finalStatus, now()),
    });
    if (updated.count === 0) {
      result.concurrentUpdatesSkipped += 1;
      return;
    }
  }
  recordChanged(result, webPageId);
  if (finalStatus === "completed") {
    result.cappedRestartOrphan.toCompleted += 1;
    return;
  }
  result.cappedRestartOrphan.toRecovery += 1;
}

// ============================================================================
// Audit
// ============================================================================

/**
 * `--confirm` で 1 行でも変えた run に audit_logs を 1 行書く (GDPR Art.30)。
 * details は件数・enum と切り詰め id のみ。
 * One audit_logs row per `--confirm` run that changed a row; counts, enums and truncated ids only.
 */
async function emitRunAudit(result: StaleRepairResult): Promise<void> {
  if (result.dryRun || changedCount(result) === 0) return;
  const ids = result.changedIdsTruncated;
  await getAuditLogService().log({
    action: AUDIT_ACTION_BACKFILL_STALE_ROWS_REPAIRED,
    actor: AUDIT_ACTOR_BACKFILL_STALE_ROW_REPAIR,
    targetType: "web_page",
    targetId: "all",
    details: {
      completedStaleFound: result.completedStale.found,
      completedStaleCleared: result.completedStale.cleared,
      cappedRestartOrphanFound: result.cappedRestartOrphan.found,
      cappedRestartOrphanToCompleted: result.cappedRestartOrphan.toCompleted,
      cappedRestartOrphanToRecovery: result.cappedRestartOrphan.toRecovery,
      cappedRestartOrphanLeftForReanalysis: result.cappedRestartOrphan.leftForReanalysis,
      concurrentUpdatesSkipped: result.concurrentUpdatesSkipped,
      errorCount: result.errors.length,
      capped: result.capped,
      retryCountCap: SKIP_RECOVERY_RETRY_CAP,
      recoveryFailureReason: RESTART_ORPHAN_REASON,
      webPageIdsTruncated: ids.slice(0, STALE_REPAIR_AUDIT_ID_LIST_MAX),
      webPageIdsOmitted: Math.max(0, ids.length - STALE_REPAIR_AUDIT_ID_LIST_MAX),
    },
    result: "success",
  });
  result.auditEmitted = true;
}

// ============================================================================
// Runner
// ============================================================================

export interface StaleRepairDeps {
  /** 失敗時刻に使う時計 (テスト用) / clock for the failure time (tests) */
  now?: () => Date;
}

type RowRepair = (webPageId: string) => Promise<void>;

async function runCategory(
  prisma: PrismaClient,
  where: Prisma.WebPageWhereInput,
  batchSize: number,
  result: StaleRepairResult,
  repair: RowRepair
): Promise<void> {
  const capped = await forEachCandidate(prisma, where, batchSize, async (webPageId) => {
    try {
      await repair(webPageId);
    } catch (error) {
      recordRowError(result, webPageId, error);
    }
  });
  result.capped = result.capped || capped;
}

/**
 * 2 つの対象を順に直す。dry-run では DB に何も書かない。
 * Repairs both categories in turn; a dry-run writes nothing.
 */
export async function runStaleBackfillRepair(
  prisma: PrismaClient,
  args: StaleRepairArgs,
  deps: StaleRepairDeps = {}
): Promise<StaleRepairResult> {
  const now = deps.now ?? ((): Date => new Date());
  const result = emptyResult(args.dryRun);
  await runCategory(prisma, completedStaleFailureWhere(), args.batchSize, result, (id) =>
    repairCompletedStaleRow(prisma, id, result)
  );
  await runCategory(prisma, cappedRestartOrphanWhere(), args.batchSize, result, (id) =>
    repairCappedRestartOrphanRow(prisma, id, result, now)
  );
  await emitRunAudit(result);
  return result;
}

/** 結果を人が読む形にする (id は切り詰め、エラーは sanitize 済み) / human-readable report */
export function formatReport(result: StaleRepairResult): string {
  const would = result.dryRun ? "would " : "";
  const c = result.cappedRestartOrphan;
  const lines = [
    `mode=${result.dryRun ? "dry-run (nothing is written)" : "CONFIRMED"}`,
    `completed with stale failure fields: ${result.completedStale.found}`,
    `  ${would}clear failure reason / failure time: ${result.completedStale.cleared}`,
    `failed + ${RESTART_ORPHAN_REASON} + retry >= ${SKIP_RECOVERY_RETRY_CAP}: ${c.found}`,
    `  nothing remains, ${would}set completed: ${c.toCompleted}`,
    `  items remain, ${would}reset retry to 0 and hand to the recovery cron: ${c.toRecovery}`,
    `  left unchanged, no screenshot and only screenshot-requiring items remain (need re-analysis): ${c.leftForReanalysis}`,
    `skipped (changed by another writer meanwhile): ${result.concurrentUpdatesSkipped}`,
    `errors: ${result.errors.length}`,
    ...result.errors.map((e) => `  - ${e.webPageIdTruncated}: ${e.detail}`),
  ];
  if (result.capped) lines.push("MORE REMAIN beyond this run's batch limit; run again.");
  if (result.dryRun) lines.push("Re-run with --confirm to write.");
  return lines.join("\n");
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  loadEnvLocal({ verbose: false });
  const args = parseArgs(process.argv);
  const prisma = new PrismaClient();
  // the generated client is structurally wider than the audit sink surface
  bootstrapAuditLogServiceForScript(prisma as unknown as AuditLogPrismaClient);
  try {
    const result = await runStaleBackfillRepair(prisma, args);
    console.log(formatReport(result));
    process.exitCode = result.errors.length > 0 ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

const isDirectRun =
  typeof require !== "undefined" && require.main === module
    ? true
    : process.argv[1] !== undefined && /repair-stale-backfill-rows/.test(process.argv[1]);

if (isDirectRun) {
  main().catch((err: unknown) => {
    // server-side log: raw error (rules/security.md — sanitizeErrorMessage is for client output)
    console.error("[repair-stale-backfill-rows] fatal:", err);
    process.exit(1);
  });
}
