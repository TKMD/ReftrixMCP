// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Unified error message sanitization utility
 * 統一エラーメッセージサニタイズユーティリティ
 *
 * Prevents internal structure leakage (CWE-209) by mapping
 * raw error objects to safe, user-facing messages.
 * 内部構造の漏洩防止（CWE-209）のため、生のエラーオブジェクトを
 * 安全なユーザー向けメッセージにマッピング。
 *
 * @module utils/sanitize-error
 */

import { BROWSER_LAUNCH_FAILED_MESSAGE } from "./browser-launch-error";
import { BROWSER_BUSY_MESSAGE, BROWSER_VRAM_CAP_MESSAGE } from "./browser-lease-error";
import { BROWSER_MISSING_MESSAGE } from "./browser-missing";
import { BROWSER_SANDBOX_UNAVAILABLE_MESSAGE } from "./browser-sandbox";
import {
  EXTERNAL_PRODUCER_LITERALS,
  JobFailureError,
  classifyRawError,
  classifyNavigationMessage,
  decodeJobFailureWire,
  knownRobotsFetchErrorDetail,
  type JobFailure,
  type JobFailureCode,
} from "./job-failure";

/** 内部 canonical の T4 reason の接頭辞 / prefix of the internal canonical T4 reason */
const T4_REASON_PREFIX = "worker_restart_during_inflight_phase_";

// =====================================================
// Prisma Error Code Mapping / Prismaエラーコードマッピング
// =====================================================

const PRISMA_ERROR_MESSAGES: Record<string, string> = {
  // Common Request Errors / 一般的なリクエストエラー
  P2000: "Value too long for the column",
  P2001: "Record not found",
  P2002: "A record with this value already exists",
  P2003: "Foreign key constraint failed",
  P2025: "Record not found",

  // Connection Errors / 接続エラー
  P1001: "Database server is unreachable",
  P1002: "Database server connection timed out",
  P1003: "Database does not exist",
  P1008: "Operation timed out",
  P1017: "Database server closed the connection",
};

// =====================================================
// Generic Error Category Messages / 汎用エラーカテゴリメッセージ
// =====================================================

const CATEGORY_MESSAGES = {
  database: "Database operation failed",
  network: "Network request failed",
  timeout: "Operation timed out",
  validation: "Input validation failed",
  not_found: "Resource not found",
  service: "Service is temporarily unavailable",
  internal: "An internal error occurred",
} as const;

// =====================================================
// sanitizeErrorMessage / エラーサニタイズ関数
// =====================================================

/**
 * Sanitize error for client-facing response.
 * クライアント向けレスポンスのエラーをサニタイズ。
 *
 * - Prisma errors: mapped by error code (P2002, P2025, etc.)
 * - Network/timeout errors: detected by message keywords
 * - All others: generic "An internal error occurred"
 *
 * Server-side logging should use the original error object.
 * サーバーサイドのログには元のエラーオブジェクトを使用すること。
 *
 * @param error - Raw error (unknown type from catch blocks)
 * @returns Safe, user-facing error message
 *
 * @example
 * ```typescript
 * catch (error) {
 *   logger.error("Operation failed", { error });
 *   return createErrorResponse({ message: sanitizeErrorMessage(error) });
 * }
 * ```
 */
export function sanitizeErrorMessage(error: unknown): string {
  try {
    if (error instanceof JobFailureError) return renderJobFailureForClient(error.failure);
    return renderJobFailureForClient(classifyRawError(error));
  } catch {
    return CATEGORY_MESSAGES.internal;
  }
}

/**
 * Sanitize error by MCP error code string.
 * MCPエラーコード文字列からサニタイズ。
 *
 * Used when the caller already has a domain-specific error code
 * (e.g., PREFERENCE_MCP_ERROR_CODES.PROFILE_NOT_FOUND).
 *
 * @param errorCode - Domain-specific error code string
 * @param codeToMessageMap - Mapping of error codes to user-facing messages
 * @returns Safe, user-facing error message
 */
export function sanitizeErrorCode(
  errorCode: string,
  codeToMessageMap: Record<string, string>
): string {
  return codeToMessageMap[errorCode] ?? (CATEGORY_MESSAGES.internal as string);
}

// =====================================================
// extractPrismaCode / Prismaエラーコード抽出
// =====================================================

// =====================================================
// sanitizeAnalysisErrorForClient / 解析エラーのクライアント向けサニタイズ
// =====================================================

/**
 * Plan v3 Track T4 (PR-V3-T4) SEC H-01 client-facing sanitiser for the
 * `FailedKnownReason` internal canonical enum.
 *
 * Maps the verbatim internal `worker_restart_during_inflight_phase_<N>` enum
 * values (which leak phase taxonomy via `data.export` GDPR Art.20 paths and
 * `audit.query` raw output — CWE-209 information exposure) to the 1:1
 * generic `analysis_pipeline_interrupted` literal per OQ-T4-SEC-01 IO ruling.
 *
 * Two-tier surface contract:
 *   - **Internal canonical**: `worker_restart_during_inflight_phase_<N>` enum
 *     value as-stored in `web_pages.failed_with_known_reason` and
 *     `audit_logs.metadata.failed_known_reason`. Used for operator dashboards
 *     and supervisor backfill `findOrphanWebPageIds` matching only.
 *   - **Client-facing generic**: `analysis_pipeline_interrupted` literal
 *     surfaced through `data.export` and `audit.query` (raw). Phase number is
 *     redacted. (`page.getJobStatus` decodes BullMQ's `failedReason` with
 *     {@link decodeJobFailure}; a T4 string there is INTERNAL_ERROR since the
 *     ADR-0060 legacy reader was removed.)
 *
 * Plan v3 Track T4 (PR-V3-T4) SEC H-01 client-facing sanitiser. Maps
 * `worker_restart_during_inflight_phase_<N>` → `analysis_pipeline_interrupted`
 * (1:1 generic mapping per OQ-T4-SEC-01 IO ruling) to prevent CWE-209
 * information exposure of internal phase taxonomy.
 *
 * **Consumers / 使用箇所**: `audit.query`（`details.failed_known_reason`）と GDPR export（DB の
 * `failed_with_known_reason` の enum 値）だけ。これらは enum 値を扱うので T4 以外を通す契約（INV-SEC-H-01）。
 * 非同期ジョブの `failedReason`（BullMQ の生のエラー）には使わない: {@link clientFailureFromReason}。
 * Used only by `audit.query` (`details.failed_known_reason`) and the GDPR export (the DB enum column),
 * which carry enum values, hence the pass-through contract for non-T4 reasons (INV-SEC-H-01). Never use
 * it for an async job's `failedReason` (BullMQ's raw error): use {@link clientFailureFromReason}.
 *
 * @param internalReason - Internal canonical reason (FailedKnownReason enum
 *   value or arbitrary string) or null
 * @returns Client-safe literal or pass-through for non-T4 reasons
 *
 * @see PR-V3-T4 design.md §6.3 (SEC H-01 sanitisation contract)
 */
export function sanitizeAnalysisErrorForClient(
  internalReason: string | null | undefined
): string | null {
  if (internalReason === null || internalReason === undefined) {
    return null;
  }
  if (typeof internalReason !== "string") {
    return null;
  }
  if (internalReason.startsWith(T4_REASON_PREFIX)) {
    // 1:1 generic mapping per OQ-T4-SEC-01 IO ruling — CWE-209 defense.
    return "analysis_pipeline_interrupted";
  }
  // Other values of the DB column pass through unchanged. BullMQ `failedReason`
  // never comes here: it is decoded by `decodeJobFailure` (ADR-0060).
  return internalReason;
}

// =====================================================
// Typed job failure: renderer and decoder (ADR-0060) / 型付きジョブ失敗の文言と decoder
// =====================================================

function robotsBlockedText(
  url: string,
  domain: string,
  reason: string,
  detail: string | undefined
): string {
  // detail は検証済みの enum 値だけ (生のエラー文は入らない) / detail is a validated enum value only
  const shownReason = detail === undefined ? reason : `${reason} (${detail})`;
  return (
    `Blocked by robots.txt: ${url} (domain: ${domain}, reason: ${shownReason}). ` +
    `Use respect_robots_txt: false to override. ` +
    `Note: Overriding robots.txt may have legal implications depending on jurisdiction (e.g., EU DSM Directive Article 4).`
  );
}

function databaseErrorText(prismaCode: string | undefined): string {
  if (prismaCode !== undefined && Object.hasOwn(PRISMA_ERROR_MESSAGES, prismaCode)) {
    return PRISMA_ERROR_MESSAGES[prismaCode] ?? CATEGORY_MESSAGES.database;
  }
  return CATEGORY_MESSAGES.database;
}

type FailureRenderers = {
  [C in JobFailureCode]: (failure: Extract<JobFailure, { code: C }>) => string;
};

/**
 * Client text per failure code. A `Record` over the failure union: a new code without text does not compile.
 * code ごとの client 文言。新しい code に文言が無いとコンパイルエラー。
 */
const RENDERERS: FailureRenderers = {
  NO_RESPONSE: () => "No response received from page",
  PAGE_LOAD_TIMEOUT: () => "Page load timeout",
  NAVIGATION_FAILED: (f) => `Navigation failed (net::${f.netErr})`,
  BLOCKED_URL: () => "Navigation ended at a blocked URL",
  // 既知の detail だけ表示する (将来の値は出さない) / show only a known detail
  ROBOTS_BLOCKED: (f) =>
    robotsBlockedText(f.url, f.domain, f.reason, knownRobotsFetchErrorDetail(f.detail)),
  INGEST_REJECTED: (f) => `Ingest rejected (${f.mcpCode})`,
  FETCH_HTML_FAILED: () => "Failed to fetch HTML content",
  BROWSER_NOT_INSTALLED: () => BROWSER_MISSING_MESSAGE,
  BROWSER_SANDBOX_UNAVAILABLE: () => BROWSER_SANDBOX_UNAVAILABLE_MESSAGE,
  BROWSER_LAUNCH_FAILED: () => BROWSER_LAUNCH_FAILED_MESSAGE,
  BROWSER_BUSY: () => BROWSER_BUSY_MESSAGE,
  BROWSER_VRAM_CAP: () => BROWSER_VRAM_CAP_MESSAGE,
  WORKER_RESTART_DURING_PROCESSING: (f) =>
    `Worker restarted during processing (progress: ${f.progress}%). Job was orphaned and recovered by stall recovery.`,
  WORKER_RESTART_BEFORE_PROCESSING: () =>
    "Worker restarted before processing started. Job was orphaned and recovered by stall recovery.",
  WORKER_STARTUP_RESTART_BEFORE_PROCESSING: () =>
    "Worker restarted before processing started. Job will be retried automatically.",
  WORKER_STARTUP_RESTART_DURING_PROCESSING: (f) =>
    `Worker restarted during processing (progress: ${f.progress}%). Job orphaned at startup recovery.`,
  WORKER_RESTART_DURING_BACKFILL: (f) =>
    `Worker restarted during backfill (progress: ${f.progress}%). Job orphaned at startup recovery.`,
  WORKER_RESTART_BEFORE_BACKFILL: () =>
    "Worker restarted before backfill completed. Retrying automatically.",
  ORPHANED_ACTIVE_JOB_CLEANED_UP: () => "Orphaned active job cleaned up",
  JOB_STALLED: () => "Job stalled and was not recovered",
  INVALID_JOB_DATA: () => "Job data failed validation",
  DATABASE_ERROR: (f) => databaseErrorText(f.prismaCode),
  TIMEOUT: () => CATEGORY_MESSAGES.timeout,
  NETWORK_ERROR: () => CATEGORY_MESSAGES.network,
  NOT_FOUND: () => CATEGORY_MESSAGES.not_found,
  INTERNAL_ERROR: () => CATEGORY_MESSAGES.internal,
};

/** Codes the renderer covers (for the exhaustiveness invariant) / renderer が持つ code */
export const JOB_FAILURE_RENDERER_CODES: readonly JobFailureCode[] = Object.keys(
  RENDERERS
) as JobFailureCode[];

/**
 * The client text of a failure. A failure that is not in the table (malformed input) is the generic text.
 * 失敗の client 文言。表に無い（壊れた）失敗は汎用文言。
 */
export function renderJobFailureForClient(failure: JobFailure): string {
  if (!Object.hasOwn(RENDERERS, failure.code)) return CATEGORY_MESSAGES.internal;
  return (RENDERERS[failure.code] as (f: JobFailure) => string)(failure);
}

/** Client text for Playwright navigation text (timeout / `net::ERR_*` only); null otherwise */
export function toClientNavigationMessage(raw: string): string | null {
  const failure = classifyNavigationMessage(raw);
  return failure === null ? null : renderJobFailureForClient(failure);
}

/**
 * Decode any `failedReason` into a typed failure. Total: malformed, unknown-version, unknown-code and
 * unrecognised input (including a string written before ADR-0060) is INTERNAL_ERROR, never an exception
 * and never raw text.
 * 任意の `failedReason` を型付き失敗にする。total（壊れた入力・ADR-0060 より前の文字列は INTERNAL_ERROR、生の文は出ない）。
 *
 * Order: typed wire string -> exact third-party literals (BullMQ) -> INTERNAL_ERROR. The legacy reader
 * for pre-ADR-0060 strings was removed after its 7-day window (ADR-0060 Amendment 1).
 */
export function decodeJobFailure(reason: string): JobFailure {
  try {
    const wire = decodeJobFailureWire(reason);
    if (wire !== null) return wire;
    if (Object.hasOwn(EXTERNAL_PRODUCER_LITERALS, reason)) {
      return EXTERNAL_PRODUCER_LITERALS[reason] ?? { code: "INTERNAL_ERROR" };
    }
    return { code: "INTERNAL_ERROR" };
  } catch {
    return { code: "INTERNAL_ERROR" };
  }
}

/**
 * Tool-boundary form of {@link clientFailureFromReason}: a status that the queue boundary already decoded
 * (it carries `errorCode`) is passed through as is; anything else is decoded here (defense in depth, so a
 * raw `error` from any other source still cannot reach the client).
 * tool 境界用: queue 境界が decode 済み（`errorCode` あり）ならそのまま、そうでなければここで decode する。
 */
export function clientFailureFromStatus(status: {
  error?: string | undefined;
  errorCode?: JobFailureCode | undefined;
}): { text: string; code: JobFailureCode } | null {
  if (typeof status.error === "string" && status.errorCode !== undefined) {
    return { text: status.error, code: status.errorCode };
  }
  return clientFailureFromReason(status.error);
}

/**
 * The client-facing failure of an async job (page.getJobStatus, single and batch): text looked up from a
 * typed code, plus the code. Null when there is no reason. The raw text stays in the worker log.
 * 非同期ジョブの client 向け失敗: 型付き code から引いた文言と code。理由が無ければ null。
 */
export function clientFailureFromReason(
  reason: string | null | undefined
): { text: string; code: JobFailureCode } | null {
  if (typeof reason !== "string" || reason.length === 0) return null;
  const failure = decodeJobFailure(reason);
  return { text: renderJobFailureForClient(failure), code: failure.code };
}

/**
 * Extract a Prisma-shaped error code (`P\d{4}` such as `P2002`, `P2025`) from
 * an unknown error-like value.
 *
 * 未知のエラー値から Prisma 形式のエラーコード (`P\d{4}` 例: `P2002`, `P2025`)
 * を抽出する。
 *
 * PR-D-7 Wave 3 / FIND-PLAN-TPA-01 H binding (see Plan v1.2 §3.5.2 Step 5):
 *   When a caller shapes `result.errors[]` as an object form that carries a
 *   `code` field, it MUST be populated via this helper so the code matches the
 *   strict `/^P\d{4}$/` regex (no freeform strings). Callers are still
 *   responsible for CWE-200 defense: the raw Prisma code must only be paired
 *   with a sanitized `message` from `sanitizeErrorMessage` before any
 *   client-facing exposure.
 *
 * PR-D-7 Wave 3 / FIND-PLAN-TPA-01 H 対応 (Plan v1.2 §3.5.2 Step 5 参照):
 *   caller が `result.errors[]` の object form に `code` フィールドを含める場合、
 *   必ず本 helper を経由して `/^P\d{4}$/` に一致するコードのみを採用する
 *   (freeform 文字列は不可)。CWE-200 対策は caller 責務: raw Prisma code は
 *   client 露出前に `sanitizeErrorMessage` 由来の message と組み合わせること。
 *
 * @param error - Raw error (unknown type from catch blocks)
 * @returns Prisma error code if the error exposes a strict `P\d{4}` code,
 *          otherwise `undefined`.
 */
export function extractPrismaCode(error: unknown): string | undefined {
  if (error === null || error === undefined) {
    return undefined;
  }
  if (typeof error !== "object") {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") {
    return undefined;
  }
  return /^P\d{4}$/.test(code) ? code : undefined;
}
