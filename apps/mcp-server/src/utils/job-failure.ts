// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Typed job failure codes stored in BullMQ `failedReason` (ADR-0060)
 * BullMQ の `failedReason` に保存する型付きの失敗コード
 *
 * A worker throws `JobFailureError`: `failedReason` becomes `RFX_JOB_FAILURE_V1 {json}` (an enum code plus
 * strictly validated params), and the client text is looked up from the code (`renderJobFailureForClient`
 * in `utils/sanitize-error`). The raw error text never reaches Redis or a client (CWE-209): it stays in the
 * worker log and in `cause`. Adding a failure without client text is a compile error, because the renderer is
 * a `Record` over the same union.
 * worker は `JobFailureError` を投げ、`failedReason` は code + 検証済み params の JSON になる。client 文言は
 * code から引く。生のエラー文は Redis にも client にも出ない（worker ログと `cause` だけ）。
 *
 * Leaf module: zod and the browser error guards only at runtime (type-only imports elsewhere), so
 * `sanitize-error` can import it without a cycle. Every function here is total: it never throws, because a
 * throw inside a catch tail would hide the original failure.
 * leaf module。ここの関数は全て total（catch tail で throw すると元の失敗を潰すため）。
 *
 * @module utils/job-failure
 */

import { z } from "zod";
import { isBrowserLaunchFailedError } from "./browser-launch-error";
import {
  isBrowserVramCapError,
  isContextLeaseTimeoutError,
  isVramCapClosureFailure,
} from "./browser-lease-error";
import { isBrowserMissingError } from "./browser-missing";
import { isBrowserSandboxUnavailableError } from "./browser-sandbox";

// =====================================================
// Schema / スキーマ
// =====================================================

const bare = <C extends string>(c: C): z.ZodObject<{ code: z.ZodLiteral<C> }, z.core.$strict> =>
  z.strictObject({ code: z.literal(c) });
const progress = z.number().int().min(0).max(100);

/**
 * robots.txt の fetch_error の原因。`@reftrixmcp/core` の `ROBOTS_FETCH_ERROR_DETAILS` と同じ集合
 * (leaf module なので runtime import せず複製し、standing テスト INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (d) が一致を確かめる)。
 * Cause of a robots.txt fetch_error; the same set as `ROBOTS_FETCH_ERROR_DETAILS` in `@reftrixmcp/core`
 * (copied because this is a leaf module; the standing test checks they match).
 */
export const ROBOTS_FETCH_ERROR_DETAIL_VALUES = [
  "ssrf_blocked",
  "timeout",
  "transport",
  "server_error",
  "too_large",
] as const;
export type RobotsFetchErrorDetailValue = (typeof ROBOTS_FETCH_ERROR_DETAIL_VALUES)[number];
const robotsFetchErrorDetail = z.enum(ROBOTS_FETCH_ERROR_DETAIL_VALUES);

/**
 * 読む側の detail: 将来の値でも parse を落とさない (旧い読み手の失敗が INTERNAL_ERROR にならない)。
 * 表示・伝播するのは {@link knownRobotsFetchErrorDetail} が返す既知の値だけ。書く側は既知の値だけ (parseWriteFailure)。
 * Read-side detail: a future value does not fail the parse (old readers do not turn the failure into
 * INTERNAL_ERROR). Only known values are shown or propagated; the write side stays strict.
 */
const robotsFetchErrorDetailOnRead = z.string().regex(/^[a-z_]{1,32}$/);

/** 既知の detail ならその値、それ以外は undefined / The detail when known, otherwise undefined */
export function knownRobotsFetchErrorDetail(
  detail: unknown
): RobotsFetchErrorDetailValue | undefined {
  return robotsFetchErrorDetail.safeParse(detail).data;
}

/**
 * v1 failure union (append-only for codes ever written on the wire). Each member is `.strict()`; params are
 * bounded in length and charset. The T4-interrupted, backfill-reason and legacy free-text members
 * were dropped with the legacy reader (ADR-0060 Amendment 1): no producer ever wrote them on the wire.
 * v1 の失敗の共用体（wire に書かれたことのある code は追加のみ）。各 member は strict、params は長さと文字種を縛る。
 * 上の 3 code は legacy の読み取りと一緒に削除した（wire の生産者が無かった）。
 */
export const JobFailureSchema = z.discriminatedUnion("code", [
  bare("NO_RESPONSE"),
  bare("PAGE_LOAD_TIMEOUT"),
  z.strictObject({
    code: z.literal("NAVIGATION_FAILED"),
    netErr: z.string().regex(/^ERR_[A-Z0-9_]{1,64}$/),
  }),
  bare("BLOCKED_URL"),
  z
    .strictObject({
      code: z.literal("ROBOTS_BLOCKED"),
      url: z.string().regex(/^[\x21-\x7e]{1,2048}$/),
      domain: z
        .string()
        .regex(/^[\x21-\x7e]{1,255}$/)
        .regex(/^[^,)]+$/),
      reason: z.string().regex(/^[a-z_]{1,64}$/),
      // 任意: 旧い payload (detail 無し) も読める / optional: old payloads without it still parse
      detail: robotsFetchErrorDetailOnRead.optional(),
    })
    .superRefine((value, ctx) => {
      // detail は fetch_error のときだけ / a detail only with reason fetch_error
      if (value.detail !== undefined && value.reason !== "fetch_error") {
        ctx.addIssue({ code: "custom", path: ["detail"], message: "detail without fetch_error" });
      }
    }),
  z.strictObject({
    code: z.literal("INGEST_REJECTED"),
    mcpCode: z.string().regex(/^[A-Z_]{1,64}$/),
  }),
  bare("FETCH_HTML_FAILED"),
  bare("BROWSER_NOT_INSTALLED"),
  bare("BROWSER_SANDBOX_UNAVAILABLE"),
  bare("BROWSER_LAUNCH_FAILED"),
  bare("BROWSER_BUSY"),
  bare("BROWSER_VRAM_CAP"),
  z.strictObject({ code: z.literal("WORKER_RESTART_DURING_PROCESSING"), progress }),
  bare("WORKER_RESTART_BEFORE_PROCESSING"),
  bare("WORKER_STARTUP_RESTART_BEFORE_PROCESSING"),
  z.strictObject({ code: z.literal("WORKER_STARTUP_RESTART_DURING_PROCESSING"), progress }),
  z.strictObject({ code: z.literal("WORKER_RESTART_DURING_BACKFILL"), progress }),
  bare("WORKER_RESTART_BEFORE_BACKFILL"),
  bare("ORPHANED_ACTIVE_JOB_CLEANED_UP"),
  bare("JOB_STALLED"),
  bare("INVALID_JOB_DATA"),
  z.strictObject({
    code: z.literal("DATABASE_ERROR"),
    prismaCode: z
      .string()
      .regex(/^P\d{4}$/)
      .optional(),
  }),
  bare("TIMEOUT"),
  bare("NETWORK_ERROR"),
  bare("NOT_FOUND"),
  bare("INTERNAL_ERROR"),
]);

export type JobFailure = z.infer<typeof JobFailureSchema>;
export type JobFailureCode = JobFailure["code"];

/** All codes, derived from the schema / スキーマから導出した全 code */
export const JOB_FAILURE_CODES: readonly JobFailureCode[] = Array.from(
  JobFailureSchema.options,
  (option) => option.shape.code.value
);

/** zod enum for output schemas / 出力スキーマ用 */
export const JobFailureCodeSchema = z.enum(
  JOB_FAILURE_CODES as unknown as [JobFailureCode, ...JobFailureCode[]]
);

// =====================================================
// Wire format / wire 形式
// =====================================================

export const JOB_FAILURE_WIRE_PREFIX_V1 = "RFX_JOB_FAILURE_V1";
export const JOB_FAILURE_WIRE_MAX_LENGTH = 4096;
const WIRE_FAMILY_PREFIX = "RFX_JOB_FAILURE_";
const INTERNAL: JobFailure = { code: "INTERNAL_ERROR" };

/** Wire-valid failure or null / wire で有効な失敗、でなければ null */
function parseWireFailure(value: unknown): JobFailure | null {
  try {
    const parsed = JobFailureSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * 書く側の検証: wire で有効、かつ ROBOTS_BLOCKED の detail は既知の値だけ。
 * Write-side check: wire-valid, and a ROBOTS_BLOCKED detail must be a known value.
 */
function parseWriteFailure(value: unknown): JobFailure | null {
  const parsed = parseWireFailure(value);
  if (parsed?.code === "ROBOTS_BLOCKED" && parsed.detail !== undefined) {
    return knownRobotsFetchErrorDetail(parsed.detail) === undefined ? null : parsed;
  }
  return parsed;
}

/** A failure that is valid on the wire (params bounded), or null / wire で有効な失敗（params が範囲内）、でなければ null */
export function validateJobFailure(value: unknown): JobFailure | null {
  return parseWireFailure(value);
}

/**
 * `failedReason` string for a failure. Total: an invalid or oversize failure is encoded as
 * INTERNAL_ERROR.
 */
export function encodeJobFailure(failure: JobFailure): string {
  const safe = parseWriteFailure(failure) ?? INTERNAL;
  const wire = `${JOB_FAILURE_WIRE_PREFIX_V1} ${JSON.stringify(safe)}`;
  if (wire.length <= JOB_FAILURE_WIRE_MAX_LENGTH) return wire;
  return `${JOB_FAILURE_WIRE_PREFIX_V1} ${JSON.stringify(INTERNAL)}`;
}

function parseWireJson(json: string): JobFailure {
  try {
    return parseWireFailure(JSON.parse(json)) ?? INTERNAL;
  } catch {
    return INTERNAL;
  }
}

/**
 * Decode a wire `failedReason`. Returns null when the string is not in the wire family at all (the caller
 * maps it to a third-party literal or INTERNAL_ERROR); any malformed, oversize, unknown-version or unknown-code wire string is INTERNAL_ERROR.
 * wire の `failedReason` を decode。wire ではなければ null、壊れた・未知の版・未知の code は INTERNAL_ERROR。
 */
export function decodeJobFailureWire(reason: string): JobFailure | null {
  if (!reason.startsWith(WIRE_FAMILY_PREFIX)) return null;
  const head = `${JOB_FAILURE_WIRE_PREFIX_V1} `;
  if (!reason.startsWith(head) || reason.length > JOB_FAILURE_WIRE_MAX_LENGTH) return INTERNAL;
  return parseWireJson(reason.slice(head.length));
}

/**
 * Literals produced by third parties (BullMQ itself), matched exactly.
 * 第三者（BullMQ 本体）が作る文字列。厳密一致で写像する。
 */
export const EXTERNAL_PRODUCER_LITERALS: Readonly<Record<string, JobFailure>> = {
  "job stalled more than allowable limit": { code: "JOB_STALLED" },
};

// =====================================================
// Error class and attachment / エラーと付与
// =====================================================

/** Thrown by workers and recovery paths; `message` is the wire string BullMQ stores / BullMQ が保存する wire 文字列 */
export class JobFailureError extends Error {
  readonly failure: JobFailure;
  constructor(failure: JobFailure, options?: { cause?: unknown }) {
    super(encodeJobFailure(failure), options);
    this.name = "JobFailureError";
    this.failure = parseWriteFailure(failure) ?? INTERNAL;
  }
}

const ATTACHED_FAILURE = Symbol.for("reftrix.jobFailure");

/** Attach a typed failure to an error (non-enumerable symbol key) / 型付き失敗をエラーに付ける */
export function attachJobFailure<E extends object>(error: E, failure: JobFailure): E {
  Object.defineProperty(error, ATTACHED_FAILURE, {
    value: failure,
    enumerable: false,
    configurable: true,
  });
  return error;
}

/** The failure attached by {@link attachJobFailure}, if valid / 付けられた失敗（有効なら） */
export function getAttachedJobFailure(error: unknown): JobFailure | null {
  if (typeof error !== "object" || error === null) return null;
  try {
    return parseWireFailure((error as Record<symbol, unknown>)[ATTACHED_FAILURE]);
  } catch {
    return null;
  }
}

/**
 * The typed failure of a robots.txt block. Params that do not fit the schema (a long URL, a non-ASCII
 * domain, an unexpected reason) fall back to the params-less `INGEST_REJECTED` (`ROBOTS_TXT_BLOCKED`), so the
 * text is always bounded and sync and async paths agree.
 * `detail` (the cause of a fetch_error) is kept only for `reason === "fetch_error"` and a known value; an
 * unknown detail is dropped without losing the failure.
 * robots.txt 遮断の型付き失敗。params が schema に合わなければ params 無しの `INGEST_REJECTED` に落とす。
 * `detail` は fetch_error かつ既知の値のときだけ残す。
 */
export function robotsBlockedFailure(
  url: string,
  domain: string,
  reason: string,
  detail?: string
): JobFailure {
  // detail は fetch_error の既知の値だけ載せる (他は落とし、失敗全体は落とさない)
  // Keep the detail only for fetch_error and a known value; drop it otherwise (not the failure)
  const knownDetail = reason === "fetch_error" ? knownRobotsFetchErrorDetail(detail) : undefined;
  return (
    parseWriteFailure({
      code: "ROBOTS_BLOCKED",
      url,
      domain,
      reason,
      ...(knownDetail !== undefined ? { detail: knownDetail } : {}),
    }) ?? {
      code: "INGEST_REJECTED",
      mcpCode: "ROBOTS_TXT_BLOCKED",
    }
  );
}

/** Integer 0..100 for a progress param; NaN / non-numbers are 0 / progress param 用の 0..100 の整数 */
export function normalizeProgress(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

// =====================================================
// Classification of raw errors / 生のエラーの分類
// =====================================================

const NET_ERR_CODE = /\bnet::(ERR_[A-Z0-9_]{1,64})\b/;

/**
 * Playwright navigation text -> failure (only timeout and `net::ERR_*`); null otherwise.
 * Shared by ingest and `responsive.capture`.
 */
export function classifyNavigationMessage(raw: string): JobFailure | null {
  if (/timeout|timed out/i.test(raw)) return { code: "PAGE_LOAD_TIMEOUT" };
  const netErr = NET_ERR_CODE.exec(raw)?.[1];
  return netErr ? { code: "NAVIGATION_FAILED", netErr } : null;
}

export function classifyBrowserError(error: unknown): JobFailure | null {
  if (isBrowserMissingError(error)) return { code: "BROWSER_NOT_INSTALLED" };
  if (isBrowserSandboxUnavailableError(error)) return { code: "BROWSER_SANDBOX_UNAVAILABLE" };
  if (isBrowserLaunchFailedError(error)) return { code: "BROWSER_LAUNCH_FAILED" };
  if (isContextLeaseTimeoutError(error)) return { code: "BROWSER_BUSY" };
  if (isBrowserVramCapError(error) || isVramCapClosureFailure(error)) {
    return { code: "BROWSER_VRAM_CAP" };
  }
  return null;
}

function classifyByKeyword(message: string): JobFailure {
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("timed out")) return { code: "TIMEOUT" };
  if (/econnrefused|etimedout|enotfound|fetch failed/.test(lower)) return { code: "NETWORK_ERROR" };
  if (lower.includes("not found") || lower.includes("does not exist")) return { code: "NOT_FOUND" };
  return INTERNAL;
}

function classifyPlainError(error: Error): JobFailure {
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^P\d{4}$/.test(code)) {
    return { code: "DATABASE_ERROR", prismaCode: code };
  }
  return classifyBrowserError(error) ?? classifyByKeyword(error.message);
}

/**
 * Category of a raw thrown value, ignoring any attached or carried failure (the same categories the client
 * sanitiser uses: Prisma code, browser launch, timeout / network / not found, else INTERNAL_ERROR). Total.
 */
export function classifyRawError(error: unknown): JobFailure {
  try {
    if (error instanceof Error) return classifyPlainError(error);
    return classifyBrowserError(error) ?? INTERNAL;
  } catch {
    return INTERNAL;
  }
}

/**
 * Typed failure for any thrown value: an attached or carried failure first, then {@link classifyRawError}.
 * Total.
 */
export function classifyError(error: unknown): JobFailure {
  try {
    const attached = getAttachedJobFailure(error);
    if (attached !== null) return attached;
    if (error instanceof JobFailureError) return error.failure;
    return classifyRawError(error);
  } catch {
    return INTERNAL;
  }
}

/**
 * Wrap any thrown value for BullMQ: the raw error is kept as `cause` only. Total.
 * 任意の throw 値を BullMQ 用に包む。生のエラーは `cause` にだけ残る。total。
 */
export function toJobFailureError(error: unknown): JobFailureError {
  try {
    if (error instanceof JobFailureError) return error;
    return new JobFailureError(classifyError(error), { cause: error });
  } catch {
    return new JobFailureError(INTERNAL);
  }
}
