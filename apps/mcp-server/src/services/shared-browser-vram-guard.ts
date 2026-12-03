// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 共有の取り込みブラウザの VRAM の guard: 環境変数の解釈と判定（ADR-0058 Amendment 3）
 *
 * hardware GL の共有ブラウザは、1 ページで 0.25〜0.7 GB、WebGL の重いページで数 GB の VRAM を使う（実測、
 * RTX 3060）。起動時の空き VRAM の確認（`SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB`）だけでは、起動後に空きが
 * 減っても縮退できない。この module は、貸し出し中に nvidia-smi の標本から「縮退するか」を決める純粋な判定と、
 * その閾値の環境変数を持つ。副作用（ブラウザの退役・作り直し）は `SharedBrowserManager` が担う。
 *
 * VRAM guard for the shared ingest browser: env parsing and the pure judgement (ADR-0058 Amendment 3). A
 * hardware-GL shared browser uses 0.25 to 0.7 GB per page and several GB for a WebGL-heavy page (measured on
 * an RTX 3060); the launch-time free-VRAM check cannot degrade when free VRAM falls afterwards. This module
 * holds the thresholds and the pure judgement from an nvidia-smi sample; the side effects (retiring and
 * recreating the browser) stay in `SharedBrowserManager`.
 *
 * @module services/shared-browser-vram-guard
 */

import { logger } from "../utils/logger";
import type { VramInfo, VramQueryResult } from "./vision/vram-utils";

// =============================================
// 環境変数 / Env vars
// =============================================

/** 貸し出しの待ち時間の上限（ms）。超えたら `ContextLeaseTimeoutError` / Max wait for a lease; beyond it `ContextLeaseTimeoutError` */
export const SHARED_BROWSER_LEASE_WAIT_MS_ENV = "SHARED_BROWSER_LEASE_WAIT_MS";
export const SHARED_BROWSER_LEASE_WAIT_MS_DEFAULT = 120_000;
export const SHARED_BROWSER_LEASE_WAIT_MS_MIN = 1_000;
export const SHARED_BROWSER_LEASE_WAIT_MS_MAX = 600_000;

/** 1 つの貸し出しを持てる最長時間（ms）。超えた貸し出しは回収する（leak の防止）/ Max time (ms) one lease may be held; a longer one is reclaimed (leak defence) */
export const SHARED_BROWSER_LEASE_MAX_HOLD_MS_ENV = "SHARED_BROWSER_LEASE_MAX_HOLD_MS";
export const SHARED_BROWSER_LEASE_MAX_HOLD_MS_DEFAULT = 600_000;
export const SHARED_BROWSER_LEASE_MAX_HOLD_MS_MIN = 60_000;
export const SHARED_BROWSER_LEASE_MAX_HOLD_MS_MAX = 3_600_000;

/** これを下回る空き VRAM（MB）で hardware の貸し出しを止めて縮退する / Free VRAM (MB) below which hardware lending stops and the browser degrades */
export const SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV =
  "SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB";
export const SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_DEFAULT = 1_024;
export const SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_MIN = 256;
export const SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_MAX = 65_536;

/** 1 ページあたりの VRAM の増加の上限（MB）。超えたら縮退 / Per-page VRAM growth limit (MB); beyond it the browser degrades */
export const SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV = "SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB";
export const SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_DEFAULT = 3_072;
export const SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_MIN = 256;
export const SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_MAX = 65_536;

/** これを下回る空き VRAM（MB）では、実行中のページも閉じる（hard cap）/ Free VRAM (MB) below which even in-flight pages are closed (hard cap) */
export const SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV =
  "SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB";
export const SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_DEFAULT = 256;
export const SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_MIN = 64;
export const SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_MAX = 65_536;

/** VRAM を標本する間隔（ms）/ VRAM sampling interval (ms) */
export const SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_ENV =
  "SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS";
export const SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_DEFAULT = 5_000;
export const SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_MIN = 500;
export const SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_MAX = 60_000;

/** 縮退してから hardware を試し直すまでの時間（ms）/ Time (ms) after a degrade before hardware is tried again */
export const SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV = "SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS";
export const SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_DEFAULT = 300_000;
export const SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_MIN = 10_000;
export const SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_MAX = 3_600_000;

/** 警告済みの (名前, 値)。同じ不正値を毎回警告しない / Warned keys; the same invalid value is not warned every call */
const warnedKeys = new Set<string>();

/** テスト用: 警告済みの記録を消す / Test hook: clear the warned record */
export function resetEnvWarningsForTests(): void {
  warnedKeys.clear();
}

/** 1 つの警告を 1 プロセスに 1 回だけ出す / Log a warning once per process per key */
export function warnOnce(key: string, message: string, details?: Record<string, unknown>): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  logger.warn(message, details);
}

/** 整数で範囲内ならその値、そうでなければ既定（同じ不正値の warn は 1 回）/ The value when it is an integer in range, else the default (warned once per value) */
export function parseIntInRange(
  env: NodeJS.ProcessEnv,
  name: string,
  def: number,
  min: number,
  max: number
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw.trim());
  if (Number.isInteger(n) && n >= min && n <= max) return n;
  warnOnce(
    `${name}=${raw}`,
    `[SharedBrowser] Ignoring invalid ${name} (integer ${min}..${max}); using the default`,
    { default: def }
  );
  return def;
}

/** guard の閾値 / The guard thresholds */
export interface VramGuardThresholds {
  degradeFreeMb: number;
  pageLimitMb: number;
  criticalFreeMb: number;
}

/**
 * guard の閾値を読む。`critical <= degrade <= minFree`（起動の閾値）を守らせる: 破れていれば小さい側に寄せて
 * 1 回 warn する（degrade > minFree だと起動した直後に縮退を繰り返し、critical > degrade だと soft な縮退の前に
 * hard cap が働く）。
 * Read the guard thresholds and enforce `critical <= degrade <= minFree` (the launch threshold): a violation is
 * pulled to the smaller side with one warning (degrade > minFree would degrade right after each launch;
 * critical > degrade would let the hard cap act before the soft degrade).
 */
export function resolveGuardThresholds(
  env: NodeJS.ProcessEnv,
  minFreeMb: number = Number.POSITIVE_INFINITY
): VramGuardThresholds {
  let degradeFreeMb = parseIntInRange(
    env,
    SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV,
    SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_DEFAULT,
    SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_MIN,
    SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_MAX
  );
  let criticalFreeMb = parseIntInRange(
    env,
    SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV,
    SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_DEFAULT,
    SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_MIN,
    SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_MAX
  );
  if (degradeFreeMb > minFreeMb) {
    warnOnce(
      `order:degrade>${minFreeMb}`,
      `[SharedBrowser] ${SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV} is above the launch threshold; using the launch threshold`,
      { degradeFreeMb, minFreeMb }
    );
    degradeFreeMb = minFreeMb;
  }
  if (criticalFreeMb > degradeFreeMb) {
    warnOnce(
      `order:critical>${degradeFreeMb}`,
      `[SharedBrowser] ${SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV} is above the degrade threshold; using the degrade threshold`,
      { criticalFreeMb, degradeFreeMb }
    );
    criticalFreeMb = degradeFreeMb;
  }
  const pageLimitMb = parseIntInRange(
    env,
    SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV,
    SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_DEFAULT,
    SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_MIN,
    SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_MAX
  );
  return { degradeFreeMb, pageLimitMb, criticalFreeMb };
}

export function resolveLeaseWaitMs(env: NodeJS.ProcessEnv): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_LEASE_WAIT_MS_ENV,
    SHARED_BROWSER_LEASE_WAIT_MS_DEFAULT,
    SHARED_BROWSER_LEASE_WAIT_MS_MIN,
    SHARED_BROWSER_LEASE_WAIT_MS_MAX
  );
}

export function resolveLeaseMaxHoldMs(env: NodeJS.ProcessEnv): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_LEASE_MAX_HOLD_MS_ENV,
    SHARED_BROWSER_LEASE_MAX_HOLD_MS_DEFAULT,
    SHARED_BROWSER_LEASE_MAX_HOLD_MS_MIN,
    SHARED_BROWSER_LEASE_MAX_HOLD_MS_MAX
  );
}

export function resolveMonitorIntervalMs(env: NodeJS.ProcessEnv): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_ENV,
    SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_DEFAULT,
    SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_MIN,
    SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_MAX
  );
}

export function resolveDegradeCooldownMs(env: NodeJS.ProcessEnv): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV,
    SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_DEFAULT,
    SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_MIN,
    SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_MAX
  );
}

// =============================================
// 判定 / Judgement
// =============================================

/** 判定の結果 / Verdict of the guard */
export type VramGuardVerdict =
  | { kind: "ok" }
  /** 標本が取れない（nvidia-smi が無い・読めない）。guard は働かない / No usable sample; the guard does nothing */
  | { kind: "unavailable" }
  | { kind: "degrade"; reason: "low_free_vram" | "page_growth"; freeMb: number; growthMb: number }
  /** `attributable`: 増加がこのブラウザの分と見なせる（増加 >= 1 ページの上限）。そうでなければ他の process が VRAM を使っている / `attributable`: growth looks like this browser's (growth >= the per-page limit); otherwise another process uses the VRAM */
  | { kind: "critical"; freeMb: number; growthMb: number; attributable: boolean };

/** 判定の入力 / Judgement input */
export interface VramGuardContext {
  /** このブラウザの最初の貸し出しの前の使用量（MB）。未取得なら null / Used VRAM (MB) before the browser's first lease; null if unknown */
  baselineUsedMb: number | null;
  /** 今の貸し出し数 / Current lease count */
  leaseCount: number;
  thresholds: VramGuardThresholds;
}

/**
 * nvidia-smi の標本から縮退するかを決める。`critical`（hard cap）は実行中のページも閉じる合図、`degrade` は
 * 新しい貸し出しだけを software に回す合図。ページごとの増加は「使用量の増加 ÷ 貸し出し数」で近似する
 * （nvidia-smi は graphics context の process 別の量を CSV で出さないので、他の process の増減が混ざる）。
 * Decide from an nvidia-smi sample whether to degrade. `critical` (the hard cap) means in-flight pages are
 * closed too; `degrade` only sends new leases to software. Per-page growth is approximated as "used growth
 * divided by lease count" (nvidia-smi does not report per-process graphics memory in CSV, so other
 * processes' changes are mixed in).
 */
export function judgeVramGuard(sample: VramQueryResult, ctx: VramGuardContext): VramGuardVerdict {
  if (sample.status !== "ok") return { kind: "unavailable" };
  const { freeMb, usedMb } = sample.info;
  if (!Number.isFinite(freeMb) || !Number.isFinite(usedMb)) return { kind: "unavailable" };
  const growthMb = ctx.baselineUsedMb === null ? 0 : Math.max(0, usedMb - ctx.baselineUsedMb);
  if (freeMb < ctx.thresholds.criticalFreeMb) {
    return {
      kind: "critical",
      freeMb,
      growthMb,
      attributable: growthMb >= ctx.thresholds.pageLimitMb,
    };
  }
  if (freeMb < ctx.thresholds.degradeFreeMb) {
    return { kind: "degrade", reason: "low_free_vram", freeMb, growthMb };
  }
  const perPageMb = growthMb / Math.max(1, ctx.leaseCount);
  if (ctx.leaseCount > 0 && perPageMb > ctx.thresholds.pageLimitMb) {
    return { kind: "degrade", reason: "page_growth", freeMb, growthMb };
  }
  return { kind: "ok" };
}

// =============================================
// GPU ごとの baseline / Per-GPU baseline (ADR-0058 Amendment 5)
// =============================================

/** index の無い標本（index を問い合わせていない）の鍵 / Key of a sample without an index (not the indexed query) */
export const GPU_INDEX_UNKNOWN = -1;

/** GPU ごとの使用量（MB）。鍵は nvidia-smi の index / Used VRAM (MB) per GPU, keyed by nvidia-smi index */
export type GpuBaseline = ReadonlyMap<number, number>;

function gpuKey(info: VramInfo): number {
  return info.index ?? GPU_INDEX_UNKNOWN;
}

/**
 * 標本の全 GPU の使用量を index ごとに記録する（baseline）。標本が無ければ null。
 * Record every GPU's used VRAM by index (the baseline); null without a usable sample.
 */
export function baselineFromSample(sample: VramQueryResult): GpuBaseline | null {
  if (sample.status !== "ok") return null;
  const baseline = new Map<number, number>();
  for (const gpu of sample.gpus ?? [sample.info]) {
    if (Number.isFinite(gpu.usedMb)) baseline.set(gpuKey(gpu), gpu.usedMb);
  }
  return baseline.size > 0 ? baseline : null;
}

/**
 * この標本の判定に使う baseline: 標本が選んだ GPU（空きが最小）と同じ GPU の baseline。複数 GPU の host で
 * 空きが最小の GPU が入れ替わっても、増加は常に同じ GPU の使用量どうしの差になる。その GPU の baseline が
 * 無ければ null（増加 0 として扱う）。
 * The baseline for judging this sample: the baseline of the same GPU the sample picked (least free). On a
 * multi-GPU host the growth stays a difference of the same GPU's usage even when the most constrained GPU
 * changes; null (growth 0) when that GPU has no baseline.
 */
export function baselineForSample(
  baseline: GpuBaseline | undefined,
  sample: VramQueryResult
): number | null {
  if (baseline === undefined || sample.status !== "ok") return null;
  return baseline.get(gpuKey(sample.info)) ?? null;
}
