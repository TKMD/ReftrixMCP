// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 共有の取り込みブラウザの管理: GPU process の sandbox を条件付きの hardware GL で得る（ADR-0058 Amendment 2）
 *
 * 共有ブラウザ（`PageIngestAdapter.getBrowser()`、`getSharedBrowser()` 経由で全フェーズが使う）は、これまで
 * `--disable-gpu`（SwiftShader）だったので GPU process が sandbox の外（Seccomp 0）だった。SwiftShader を
 * sandbox する引数は無く、WebGL を切ると取り込みの出力が壊れる（ADR-0058 Amendment 1）。実測（RTX 3060）で、
 * hardware GL（`GPU_BROWSER_BASE_ARGS`）なら GPU process は Seccomp 2 になる。そこで次の方針を採る。
 *
 * 1. 起動前に空き VRAM を確認する（`queryVramByGpu`。空きが最小の GPU で判断。guard は GPU ごとの
 *    baseline を持つ、Amendment 5）。`SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB`（既定 2048、範囲
 *    512..65536）未満、または nvidia-smi があるのに判定できないときは、今の引数（`--disable-gpu`）で起動する。閾値が上限（65536）なら VRAM を見ずに今の引数（「GPU に載せない」設定）。
 *    nvidia-smi が無い host（ENOENT）は hardware GL の引数で起動する（GPU が無ければ SwiftShader に落ちる
 *    だけで今と同じ）。
 * 2. hardware GL で起動したら、CDP `SystemInfo.getInfo` の `gpu.featureStatus.webgl` を読む。`enabled`
 *    でなければ共有ブラウザはそのまま保持し（今と同じ挙動）、1 プロセスに 1 回だけ warn する。
 * 3. operator の opt-in `REFTRIX_REQUIRE_GPU_SANDBOX=true`: VRAM の条件を見ず hardware GL +
 *    `--gpu-sandbox-failures-fatal` で起動する（fail-closed）。GPU の無い host・GPU sandbox を起動できない
 *    host では WebGL が消える（取り込みの出力が劣化する）ことを承知の設定。
 * 4. 起動時に webgl が `enabled` だったブラウザは、一定間隔で判定し直し、`enabled` でなくなったら
 *    （GPU process が 3 回 crash すると Chromium が GPU を諦める）共有ブラウザを作り直す。古いブラウザは
 *    開いている context が無くなってから閉じる（実行中のジョブを壊さない）。作り直しは 1 時間に
 *    `RECREATE_MAX_PER_HOUR` 回まで。超えたら error ログを出し、以後は今の引数（software）で起動する。
 * 5. operator が sandbox を切っている（`REFTRIX_CHROMIUM_SANDBOX=false`）ときは、信頼できないページを GPU に
 *    載せない（live motion の GPU mode と同じ）ので今の引数で起動する。
 * 6. context の厳密な貸し出し（lease、ADR-0058 Amendment 3）: 共有ブラウザの context は `acquireContext()`
 *    （呼び出し元からは `newLeasedContext(browser, options)`）だけが作る。hardware GL で WebGL が `enabled` の
 *    ブラウザでは、貸し出し中の数（`browser.contexts().length` ではなく自前の記録）が
 *    `SHARED_BROWSER_GPU_MAX_CONTEXTS`（既定 4）に達していれば最大 `SHARED_BROWSER_LEASE_WAIT_MS`（既定 120 秒）
 *    待ち、超えたら `ContextLeaseTimeoutError`（fail-closed）。software のブラウザは待たない（数は数える）。
 *    貸し出しは release・context の close イベント・ブラウザの切断のどれでも戻る。
 * 7. VRAM の guard（Amendment 3）: hardware GL のブラウザに貸し出しがある間、`SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS`
 *    （既定 5 秒）ごとに nvidia-smi を標本する。空きが `SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB`（既定 1024）未満、
 *    または 1 ページあたりの増加が `SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB`（既定 3072）超なら縮退する: 共有
 *    ブラウザを退役させ（実行中のページは壊さず、貸し出しが無くなってから閉じる）、以後の貸し出しは software の
 *    ブラウザに回す。`SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS`（既定 5 分）後に hardware を試し直す。空きが
 *    `SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB`（既定 256）未満の hard cap では実行中のページも閉じる。
 *    `REFTRIX_REQUIRE_GPU_SANDBOX=true` では soft な縮退をしない（hard cap だけは縮退する）。nvidia-smi が無い・読めない host
 *    では guard は働かない。
 *
 * 全ての起動は `launchChromium()` を通る（egress guard と sandbox の不変条件はそのまま、
 * INV-SEC-SSRF-EGRESS-GUARD-001 / INV-SEC-CHROMIUM-SANDBOX-003）。この module は `--no-sandbox` 系の引数も
 * `chromiumSandbox` も渡さない。共有ブラウザは worker と MCP server の両方のプロセスが起動する。
 *
 * Manager of the shared ingest browser: gets a sandboxed GPU process from conditional hardware GL
 * (ADR-0058 Amendment 2). The shared browser used `--disable-gpu` (SwiftShader), so its GPU process was
 * unsandboxed; SwiftShader cannot be sandboxed and disabling WebGL breaks the ingest output. Hardware GL
 * gives GPU-process Seccomp 2 (measured). Policy: (1) check free VRAM first; below the threshold (or an
 * unjudgeable nvidia-smi) launch with today's args; a threshold at its maximum (65536) skips the query and
 * keeps today's args; no nvidia-smi (ENOENT) launches hardware args (a GPU-less host falls back to
 * SwiftShader, same as today). (2) After a hardware launch read CDP `gpu.featureStatus.webgl`; if not
 * `enabled` keep the browser and warn once per process. (3) Opt-in `REFTRIX_REQUIRE_GPU_SANDBOX=true`
 * launches hardware GL with `--gpu-sandbox-failures-fatal` regardless of VRAM (fail-closed; WebGL is lost
 * on a GPU-less host). (4) A browser whose webgl was `enabled` at launch is re-checked periodically and
 * recreated when it stops being `enabled`; the old browser is closed once it has no open contexts. At
 * most `RECREATE_MAX_PER_HOUR` recreations per hour, then an error log and today's args from then on.
 * (5) With the operator's sandbox opt-out the page is never put on the GPU. (6) A strict context lease (ADR-0058 Amendment 3): contexts on the shared browser are created only by
 * `acquireContext()` (`newLeasedContext(browser, options)` for callers). On a hardware-GL browser with WebGL
 * enabled, when the number of live leases (our own record, not `browser.contexts().length`) reaches
 * `SHARED_BROWSER_GPU_MAX_CONTEXTS` (default 4) the call waits up to `SHARED_BROWSER_LEASE_WAIT_MS` (default
 * 120 s) and then throws `ContextLeaseTimeoutError` (fail-closed); a software browser never waits (leases are
 * still counted). A lease returns on release, on the context's close event, or on browser disconnect.
 * (7) A VRAM guard (Amendment 3): while a hardware-GL browser has leases, nvidia-smi is sampled every
 * `SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS` (default 5 s). Free VRAM under
 * `SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB` (default 1024), or per-page growth over
 * `SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB` (default 3072), degrades: the shared browser is retired (in-flight
 * pages are not killed; it closes once its leases are gone) and later leases go to a software browser;
 * hardware is retried after `SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS` (default 5 min). Free VRAM under
 * `SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB` (default 256), the hard cap, closes in-flight pages too.
 * `REFTRIX_REQUIRE_GPU_SANDBOX=true` skips the soft degrade (the hard cap still degrades). Without a readable nvidia-smi
 * the guard does nothing. Every launch goes through
 * `launchChromium()`. Both the worker and the MCP server process launch the shared browser.
 *
 * @module services/shared-browser-manager
 */

import type { Browser, BrowserContext, BrowserContextOptions, LaunchOptions } from "playwright";
import {
  isChromiumSandboxOptedOut,
  CHROMIUM_SANDBOX_ENV,
  SOFTWARE_WEBGL_ENV,
  parseSoftwareWebgl,
} from "../utils/browser-sandbox";
import { GPU_BROWSER_BASE_ARGS, NO_WEBGL_SANDBOXED_ARGS } from "../utils/gpu-browser-args";
import { ContextLeaseTimeoutError, markVramCapClosure } from "../utils/browser-lease-error";
import { launchChromium, type ChromiumBuild } from "../utils/launch-chromium";
import { logger } from "../utils/logger";
import {
  judgeVramHeadroom,
  queryVramByGpu,
  queryVramSafely,
  type VramQueryResult,
} from "./vision/vram-utils";
import {
  baselineForSample,
  baselineFromSample,
  judgeVramGuard,
  parseIntInRange,
  resolveDegradeCooldownMs,
  resolveGuardThresholds,
  resolveLeaseMaxHoldMs,
  resolveLeaseWaitMs,
  resolveMonitorIntervalMs,
  warnOnce,
  type GpuBaseline,
  type VramGuardVerdict,
} from "./shared-browser-vram-guard";

export { ContextLeaseTimeoutError };

// =============================================
// 定数 / Constants
// =============================================

/** 閾値の環境変数 / Threshold env var */
export const SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV = "SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB";
/** 既定の空き VRAM（MB）/ Default free VRAM (MB) */
export const SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB = 2_048;
/** 範囲の下限 / Range lower bound */
export const SHARED_BROWSER_GPU_MIN_FREE_VRAM_MIN_MB = 512;
/** 範囲の上限（この値なら「共有ブラウザを GPU に載せない」）/ Range upper bound (this value means "never use the GPU") */
export const SHARED_BROWSER_GPU_MIN_FREE_VRAM_MAX_MB = 65_536;

/** 同時に貸し出す context の上限の環境変数（hardware GL のとき）/ Concurrent-lease cap env var (hardware GL only) */
export const SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV = "SHARED_BROWSER_GPU_MAX_CONTEXTS";
export const SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT = 4;
export const SHARED_BROWSER_GPU_MAX_CONTEXTS_MIN = 1;
export const SHARED_BROWSER_GPU_MAX_CONTEXTS_MAX = 32;
/** 上限に達しているとき貸し出しが再確認する間隔（ms）/ Poll interval while the cap is reached */
export const LEASE_POLL_MS = 250;
/** guard の縮退・hard cap でブラウザが入れ替わって貸し出しをやり直す回数の上限（超えたら timeout 扱い）/ Max restarts of one lease request when the browser was swapped by the guard (beyond it: timeout) */
export const LEASE_MAX_RETRIES = 5;
/** 縮退がこの回数 / 時間を超えたら error ログ（page が意図して縮退を起こす可能性の監視）/ Degrades per hour above which an error is logged (monitoring a page deliberately triggering the degrade) */
export const DEGRADE_ALERT_PER_HOUR = 3;
/** 読めない標本がこの回数続いたら縮退する（guard が見えない）/ Consecutive unreadable samples after which the browser degrades (the guard is blind) */
export const UNREADABLE_SAMPLES_DEGRADE_AFTER = 3;

/** fail-closed の opt-in 環境変数（`true` のときだけ有効）/ Fail-closed opt-in env var (only `true`) */
export const REQUIRE_GPU_SANDBOX_ENV = "REFTRIX_REQUIRE_GPU_SANDBOX";

/** software の WebGL を使わない opt-in の環境変数（ADR-0058 Amendment 7）/ Opt-in env var refusing software WebGL */
export { SOFTWARE_WEBGL_ENV };

/** 今の共有ブラウザの引数（software GL）/ Today's shared-browser args (software GL) */
export const SHARED_BROWSER_SOFTWARE_ARGS: readonly string[] = [
  "--disable-gpu",
  "--disable-dev-shm-usage",
] as const;

/** hardware GL の引数（共有の GPU 引数そのもの）/ Hardware-GL args (the shared GPU args themselves) */
export const SHARED_BROWSER_HARDWARE_ARGS: readonly string[] = [...GPU_BROWSER_BASE_ARGS];

/** fail-closed の追加引数 / Extra arg for fail-closed */
export const GPU_SANDBOX_FATAL_ARG = "--gpu-sandbox-failures-fatal";

/** webgl の判定し直しの最小間隔（ms）/ Minimum interval between webgl re-checks (ms) */
export const WEBGL_RECHECK_INTERVAL_MS = 5_000;
/** CDP の判定の上限時間（ms）/ CDP status read timeout (ms) */
export const WEBGL_STATUS_TIMEOUT_MS = 3_000;
/** 退役したブラウザの context を待つ間隔と上限（ms）/ Poll interval and cap while waiting for a retired browser's contexts */
export const RETIRE_POLL_MS = 5_000;
export const RETIRE_MAX_WAIT_MS = 300_000;
/** 同時に保持する退役済みブラウザの上限（超えたら最も古いものを閉じる）/ Cap on retired browsers held at once (the oldest is closed first) */
export const RETIRED_MAX = 4;
/** 1 時間あたりの作り直しの上限。超えたら以後は software / Recreations allowed per hour; beyond it, software from then on */
export const RECREATE_MAX_PER_HOUR = 3;
const HOUR_MS = 3_600_000;

// =============================================
// 環境変数の解釈 / Env parsing
// =============================================

/** 閾値を環境変数から読む。範囲外・非整数は既定に戻して warn / Read the threshold; invalid falls back with a warning */
export function resolveMinFreeVramMb(env: NodeJS.ProcessEnv = process.env): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV,
    SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB,
    SHARED_BROWSER_GPU_MIN_FREE_VRAM_MIN_MB,
    SHARED_BROWSER_GPU_MIN_FREE_VRAM_MAX_MB
  );
}

/** 同時に貸し出す context の上限を読む / Read the concurrent-lease cap */
export function resolveMaxContexts(env: NodeJS.ProcessEnv = process.env): number {
  return parseIntInRange(
    env,
    SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV,
    SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT,
    SHARED_BROWSER_GPU_MAX_CONTEXTS_MIN,
    SHARED_BROWSER_GPU_MAX_CONTEXTS_MAX
  );
}

/** 共有の取り込みブラウザの build を選ぶ環境変数（operator の opt-out、ADR-0058 Amendment 4）/ Env var choosing the shared ingest browser build (operator opt-out) */
export const SHARED_BROWSER_BUILD_ENV = "REFTRIX_SHARED_BROWSER_BUILD";

/**
 * headless shell を選んだときの警告（起動のたびに出す固定文言）/ Fixed warning on every launch under the headless-shell opt-out
 */
export const SHARED_BROWSER_SHELL_WARNING = `[SharedBrowser] ${SHARED_BROWSER_BUILD_ENV}=headless-shell: the shared ingest browser runs the headless shell, so its NetworkService (network stack) is NOT sandboxed (Seccomp 0); unset it to use Google Chrome for Testing with the sandboxed NetworkService`;

/**
 * 共有の取り込みブラウザの build。既定は full（Google Chrome for Testing、NetworkService を sandbox）。operator が
 * `headless-shell`（大文字小文字・前後の空白は無視）を選んだときだけ headless shell で、起動のたびに警告する。それ以外の
 * 値は warn して full のまま（タイプミスで黙って sandbox が弱まらない）。full が無いときの黙った fallback はしない。
 * Build of the shared ingest browser. Default full (Google Chrome for Testing, sandboxed NetworkService). Only the
 * operator's `headless-shell` (case and surrounding spaces ignored) selects the headless shell, with a warning on every
 * launch. Any other value warns and keeps full, so a typo never weakens the sandbox silently. A missing full build
 * never falls back silently.
 */
export function resolveSharedBrowserBuild(env: NodeJS.ProcessEnv = process.env): ChromiumBuild {
  const raw = env[SHARED_BROWSER_BUILD_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "full") return "full";
  if (raw === "headless-shell") {
    logger.warn(SHARED_BROWSER_SHELL_WARNING);
    return "headless-shell";
  }
  logger.warn(
    `[SharedBrowser] Ignoring ${SHARED_BROWSER_BUILD_ENV}: only "full" or "headless-shell" are accepted (got an unrecognised value); the full build is kept`
  );
  return "full";
}

/**
 * fail-closed が有効か（`true` のときだけ、大文字小文字・前後の空白は無視）。`true`/`false`/空以外の値は
 * 無効のまま警告する（タイプミスで黙って無効にならない）。
 * Whether fail-closed is on (only `true`, case and surrounding spaces ignored). A value other than
 * `true` / `false` / empty stays off but warns, so a typo is not silent.
 */
export function isRequireGpuSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[REQUIRE_GPU_SANDBOX_ENV]?.trim().toLowerCase();
  if (raw === "true") return true;
  if (raw !== undefined && raw !== "" && raw !== "false") {
    logger.warn(
      `[SharedBrowser] Ignoring ${REQUIRE_GPU_SANDBOX_ENV}: only "true" turns it on (got an unrecognised value); fail-closed stays OFF`
    );
  }
  return false;
}

/**
 * software の WebGL を拒むか（`off` のときだけ、大文字小文字・前後の空白は無視）。`allow` / 空 / 未設定は既定。
 * それ以外の値は既定のまま警告する（タイプミスで黙って変わらない）。
 * Whether software WebGL is refused (only `off`, case and surrounding spaces ignored). `allow`, empty or unset is
 * the default; any other value keeps the default with a warning, so a typo is not silent.
 */
let softwareWebglValueWarned = false;
export function isSoftwareWebglOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = parseSoftwareWebgl(env);
  if (value === "off") return true;
  if (value === "unknown" && !softwareWebglValueWarned) {
    softwareWebglValueWarned = true;
    logger.warn(
      `[SharedBrowser] Ignoring ${SOFTWARE_WEBGL_ENV}: only "off" or "allow" are recognised (got an unrecognised value); software WebGL stays allowed`
    );
  }
  return false;
}

let requireOverridesLogged = false;
/** REQUIRE と `off` の併用は REQUIRE の挙動になる（1 プロセスに 1 回の info）/ REQUIRE + `off` behaves as REQUIRE (info once) */
function logRequireOverridesSoftwareWebglOnce(): void {
  if (requireOverridesLogged) return;
  requireOverridesLogged = true;
  logger.info(
    `[SharedBrowser] ${REQUIRE_GPU_SANDBOX_ENV}=true takes precedence; ${SOFTWARE_WEBGL_ENV}=off has no further effect`
  );
}

// =============================================
// 起動の計画 / Launch plan
// =============================================

/** 計画の理由（ログ・テスト用）/ Reason of a plan (logs and tests) */
export type LaunchPlanReason =
  | "require_gpu_sandbox"
  | "vram_headroom"
  | "no_nvidia_smi"
  | "threshold_max"
  | "vram_low"
  | "vram_unjudgeable"
  | "sandbox_opt_out"
  | "recreation_cap"
  | "vram_guard_degraded"
  | "recreation_cap_require"
  | "vram_guard_degraded_require"
  | "software_webgl_off";

/** 起動の計画 / The launch plan */
export interface SharedBrowserLaunchPlan {
  args: string[];
  /** hardware GL で起動するか（起動後に webgl を判定する）/ Whether hardware GL is used (webgl is read after launch) */
  hardware: boolean;
  reason: LaunchPlanReason;
  /**
   * `REFTRIX_SOFTWARE_WEBGL=off` の hardware 計画: 起動後に WebGL が hardware でなければ作り直す（ADR-0058 Amendment 7）
   * A hardware plan under `REFTRIX_SOFTWARE_WEBGL=off`: relaunch when WebGL is not hardware after launch
   */
  refuseSoftware?: boolean;
}

/**
 * `REFTRIX_REQUIRE_GPU_SANDBOX=true` の縮退・作り直しの上限後の引数: WebGL を切り、software GL の道を閉じて GPU process も
 * sandbox する（`--disable-gpu` の SwiftShader の GPU process は sandbox の外で、REQUIRE が禁じるもの）。
 * Arguments after a degrade or the recreation cap under `REFTRIX_REQUIRE_GPU_SANDBOX=true`: WebGL off, the software-GL
 * path closed and the GPU process sandboxed (a `--disable-gpu` SwiftShader GPU process is unsandboxed, which
 * REQUIRE forbids).
 */
export const SHARED_BROWSER_REQUIRE_FALLBACK_ARGS: readonly string[] = [
  "--disable-gpu",
  "--disable-dev-shm-usage",
  "--disable-webgl",
  "--disable-webgl2",
  "--disable-3d-apis",
  ...NO_WEBGL_SANDBOXED_ARGS,
] as const;

function requireFallbackPlan(reason: LaunchPlanReason): SharedBrowserLaunchPlan {
  return { args: [...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS], hardware: false, reason };
}

function softwarePlan(reason: LaunchPlanReason): SharedBrowserLaunchPlan {
  return { args: [...SHARED_BROWSER_SOFTWARE_ARGS], hardware: false, reason };
}

/** sandbox を切っているときは GPU に載せない / Never put the page on the GPU while the sandbox is off */
function blockedBySandboxOptOut(env: NodeJS.ProcessEnv, requireGpuSandbox: boolean): boolean {
  if (!isChromiumSandboxOptedOut(env)) return false;
  const ignored = [
    ...(requireGpuSandbox ? [REQUIRE_GPU_SANDBOX_ENV] : []),
    ...(isSoftwareWebglOff(env) ? [`${SOFTWARE_WEBGL_ENV}=off`] : []),
  ];
  logger.warn(
    `[SharedBrowser] ${CHROMIUM_SANDBOX_ENV}=false turns the Chromium sandbox off, so the shared browser is launched without the GPU${ignored.length > 0 ? ` and ${ignored.join(" / ")} is ignored` : ""}`
  );
  return true;
}

/**
 * `REFTRIX_SOFTWARE_WEBGL=off` のとき、software GL（`--disable-gpu` = SwiftShader、sandbox の外の GPU process）の
 * 計画を、WebGL を切り GPU process を sandbox する引数に写す（ADR-0058 Amendment 7）。hardware の計画はそのまま
 * （起動後に WebGL が hardware でなければ manager が作り直す）。
 * Under `REFTRIX_SOFTWARE_WEBGL=off`, map a software-GL plan (`--disable-gpu` = SwiftShader, unsandboxed GPU
 * process) to the WebGL-off, GPU-sandboxed args (ADR-0058 Amendment 7). Hardware plans are kept (the manager
 * recreates the browser when WebGL is not hardware after launch).
 */
function refuseSoftwareWebgl(plan: SharedBrowserLaunchPlan): SharedBrowserLaunchPlan {
  if (!plan.hardware) return requireFallbackPlan("software_webgl_off");
  // hardware の計画にも SwiftShader を禁じる引数を足す: 起動後に GPU process が落ちても、同じブラウザの中で
  // SwiftShader（sandbox の外）に切り替わらず WebGL を失うだけになる（SEC M-1 on #372）
  // Forbid SwiftShader in the hardware plan too: if the GPU process later crashes, the same browser loses WebGL
  // instead of switching to SwiftShader (unsandboxed) (SEC M-1 on #372)
  return { ...plan, args: [...plan.args, SOFTWARE_RASTERIZER_OFF_ARG], refuseSoftware: true };
}

/** SwiftShader を使わせない引数 / The arg that forbids SwiftShader */
export const SOFTWARE_RASTERIZER_OFF_ARG = "--disable-software-rasterizer";

/**
 * このプロセスで、`REFTRIX_SOFTWARE_WEBGL=off` の共有ブラウザが hardware の WebGL を得られないと確定したか（単調:
 * 一度 true になれば戻らない）。live motion の GPU mode はこれを見て、何も得られない 2 つ目のブラウザを起動しない。
 * Whether this process has established, through the shared browser under `REFTRIX_SOFTWARE_WEBGL=off`, that
 * hardware WebGL is unavailable (monotonic: once true it stays). The live-motion GPU mode reads it to skip a second
 * browser that would obtain nothing.
 */
let processHardwareWebglUnavailable = false;
export function isHardwareWebglKnownUnavailable(): boolean {
  return processHardwareWebglUnavailable;
}
/** テスト用 / Test hook */
export function markHardwareWebglUnavailableForTests(value: boolean): void {
  processHardwareWebglUnavailable = value;
}

/** VRAM の判定から計画を決める / Decide the plan from the VRAM judgement */
async function planFromVram(
  minFreeMb: number,
  queryVram: () => Promise<VramQueryResult>
): Promise<SharedBrowserLaunchPlan> {
  const headroom = judgeVramHeadroom(await queryVramSafely(queryVram), minFreeMb);
  if (headroom.kind === "enough") {
    return { args: [...SHARED_BROWSER_HARDWARE_ARGS], hardware: true, reason: "vram_headroom" };
  }
  if (headroom.kind === "no_nvidia_smi") {
    return { args: [...SHARED_BROWSER_HARDWARE_ARGS], hardware: true, reason: "no_nvidia_smi" };
  }
  if (headroom.kind === "unjudgeable") {
    logger.warn("[SharedBrowser] Free VRAM could not be judged; launching without the GPU", {
      reason: headroom.reason,
    });
    return softwarePlan("vram_unjudgeable");
  }
  logger.warn("[SharedBrowser] Not enough free VRAM; launching without the GPU", {
    freeMb: headroom.freeMb,
    requiredMb: minFreeMb,
  });
  return softwarePlan("vram_low");
}

/** 起動の計画を決める / Decide the launch plan */
export async function planSharedBrowserLaunch(
  env: NodeJS.ProcessEnv,
  queryVram: () => Promise<VramQueryResult>,
  options: { forceSoftware?: boolean; degraded?: boolean; noSoftwareWebgl?: boolean } = {}
): Promise<SharedBrowserLaunchPlan> {
  const requireGpu = isRequireGpuSandbox(env);
  if (blockedBySandboxOptOut(env, requireGpu)) return softwarePlan("sandbox_opt_out");
  if (requireGpu && isSoftwareWebglOff(env)) logRequireOverridesSoftwareWebglOnce();
  // REQUIRE が優先（VRAM を見ず hardware + fatal）。それ以外で `off` なら software の計画を写す
  // REQUIRE wins (hardware + fatal regardless of VRAM); otherwise `off` maps the software plans
  if (!requireGpu && isSoftwareWebglOff(env)) {
    // このプロセスで hardware の WebGL が得られないと分かっていれば、hardware を試さない（作り直しのたびの捨て起動を避ける）
    // Once this process knows hardware WebGL is unavailable, do not try hardware again (no throwaway launch per recreation)
    if (options.noSoftwareWebgl) return requireFallbackPlan("software_webgl_off");
    return refuseSoftwareWebgl(await planWithoutOptIn(env, queryVram, options, false));
  }
  return planWithoutOptIn(env, queryVram, options, requireGpu);
}

/** opt-in を除いた計画（今までの決定）/ The plan without the opt-in (the existing decision) */
async function planWithoutOptIn(
  env: NodeJS.ProcessEnv,
  queryVram: () => Promise<VramQueryResult>,
  options: { forceSoftware?: boolean; degraded?: boolean },
  requireGpu: boolean
): Promise<SharedBrowserLaunchPlan> {
  if (options.forceSoftware) {
    return requireGpu
      ? requireFallbackPlan("recreation_cap_require")
      : softwarePlan("recreation_cap");
  }
  if (options.degraded) {
    return requireGpu
      ? requireFallbackPlan("vram_guard_degraded_require")
      : softwarePlan("vram_guard_degraded");
  }
  if (requireGpu) {
    return {
      args: [...SHARED_BROWSER_HARDWARE_ARGS, GPU_SANDBOX_FATAL_ARG],
      hardware: true,
      reason: "require_gpu_sandbox",
    };
  }
  const minFreeMb = resolveMinFreeVramMb(env);
  // 閾値が上限なら VRAM を見ずに GPU に載せない（nvidia-smi の無い host でも効く）
  // A threshold at its maximum never uses the GPU, without querying VRAM (works without nvidia-smi too)
  if (minFreeMb >= SHARED_BROWSER_GPU_MIN_FREE_VRAM_MAX_MB) return softwarePlan("threshold_max");
  return planFromVram(minFreeMb, queryVram);
}

// =============================================
// CDP: WebGL の状態 / WebGL status via CDP
// =============================================

interface CdpSessionLike {
  send(method: string): Promise<unknown>;
  detach(): Promise<void>;
}

function extractWebglStatus(info: unknown): string | null {
  const status = (info as { gpu?: { featureStatus?: { webgl?: unknown } } } | null)?.gpu
    ?.featureStatus?.webgl;
  return typeof status === "string" ? status : null;
}

/** セッションを開いて読み、必ず detach する（時間切れの後に遅れて開いたセッションも）/ Read and always detach (a session opened late after a timeout too) */
async function readThenDetach(browser: Browser): Promise<string | null> {
  let session: CdpSessionLike | null = null;
  try {
    session = (await browser.newBrowserCDPSession()) as unknown as CdpSessionLike;
    return extractWebglStatus(await session.send("SystemInfo.getInfo"));
  } finally {
    if (session) await session.detach().catch(() => undefined);
  }
}

/**
 * CDP `SystemInfo.getInfo` の `gpu.featureStatus.webgl` を読む。`enabled` が hardware の WebGL。読めなければ
 * null（時間切れ・CDP の失敗。呼び出し側は未確定として扱う）。時間切れの後に遅れて開いたセッションも detach する。
 * Read `gpu.featureStatus.webgl` via CDP `SystemInfo.getInfo`; `enabled` means hardware WebGL, null when it
 * cannot be read (callers treat that as unknown). A session that opens late after a timeout is detached too.
 */
export async function readWebglStatus(
  browser: Browser,
  timeoutMs: number = WEBGL_STATUS_TIMEOUT_MS
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = readThenDetach(browser).catch(() => null);
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// =============================================
// 1 プロセスに 1 回のログ / Once-per-process logs
// =============================================

let webglNotEnabledWarned = false;
let effectiveModeLogged = false;

/** テスト用: 1 回きりのログをリセットする / Test hook: reset the once-per-process logs */
export function resetSharedBrowserGpuWarningsForTests(): void {
  webglNotEnabledWarned = false;
  effectiveModeLogged = false;
  softwareWebglValueWarned = false;
  requireOverridesLogged = false;
}

function warnWebglNotEnabledOnce(status: string | null, requireGpuSandbox: boolean): void {
  if (webglNotEnabledWarned) return;
  webglNotEnabledWarned = true;
  if (status === null) {
    logger.warn(
      "[SharedBrowser] The WebGL status of the shared browser could not be read; it is treated as hardware (lease cap and VRAM guard apply)",
      { webglStatus: status }
    );
    return;
  }
  logger.warn(
    requireGpuSandbox
      ? `[SharedBrowser] WebGL is not hardware-enabled in the shared browser (${REQUIRE_GPU_SANDBOX_ENV}=true): WebGL sites are captured without WebGL`
      : "[SharedBrowser] WebGL is not hardware-enabled in the shared browser; it keeps running as before (software GL, GPU process unsandboxed)",
    { webglStatus: status }
  );
}

function logEffectiveModeOnce(plan: SharedBrowserLaunchPlan): void {
  if (effectiveModeLogged) return;
  effectiveModeLogged = true;
  const mode =
    plan.reason === "require_gpu_sandbox"
      ? "require"
      : plan.reason === "software_webgl_off"
        ? "no-webgl-sandboxed"
        : plan.hardware
          ? "hardware"
          : "software";
  logger.info(`[SharedBrowser] Effective mode at first launch: ${mode}`, { reason: plan.reason });
}

// =============================================
// 貸し出し（lease）/ Lease
// =============================================

/** 貸し出した context と返却の手段 / A lent context and how to return it */
export interface ContextLease {
  readonly context: BrowserContext;
  /** context を閉じて貸し出しを戻す。二重に呼んでも無害 / Close the context and return the lease; idempotent */
  release(): Promise<void>;
}

/** 貸し出しの状況（leak の検出用）/ Lease state (leak detection) */
export interface LeaseSnapshot {
  active: number;
  /** 最も古い貸し出しの経過時間（ms）。無ければ null / Age of the oldest lease (ms); null when none */
  oldestHeldMs: number | null;
}

interface LeaseRecord {
  readonly browser: Browser;
  readonly acquiredAt: number;
  /** 作った context（回収のとき強制的に閉じる）/ The created context (force-closed on reclaim) */
  context?: BrowserContext;
}

/** 共有ブラウザ → その manager。`newLeasedContext` が、渡されたブラウザが共有のものかを引く / Shared browser to its manager, looked up by `newLeasedContext` */
const managerByBrowser = new WeakMap<Browser, SharedBrowserManager>();

/**
 * context を作る唯一の入口（呼び出し元用）。共有ブラウザなら貸し出し（上限・VRAM の guard）を通り、呼び出し元が
 * `context.close()` すれば（close イベントで）貸し出しが戻る。専用に起動したブラウザは貸し出しの対象外で、
 * そのまま `browser.newContext()`。
 * The single entry for creating contexts (for callers). On the shared browser it goes through the lease (cap and
 * VRAM guard) and the caller's `context.close()` returns it via the close event; a dedicated browser is outside
 * the lease and gets a plain `browser.newContext()`. The context may be created on the manager's CURRENT shared
 * browser rather than on the `browser` passed in (after a degrade or recreation the passed browser may be retired).
 */
export async function newLeasedContext(
  browser: Browser,
  options?: BrowserContextOptions
): Promise<BrowserContext> {
  const manager = managerByBrowser.get(browser);
  if (manager === undefined) return browser.newContext(options);
  return (await manager.acquireContext(options)).context;
}

// =============================================
// Manager
// =============================================

/** 依存の差し替え（テスト用）/ Injectable dependencies (tests) */
export interface SharedBrowserDeps {
  launch?: (options: LaunchOptions, build: ChromiumBuild) => Promise<Browser>;
  queryVram?: () => Promise<VramQueryResult>;
  readWebglStatus?: (browser: Browser) => Promise<string | null>;
  env?: () => NodeJS.ProcessEnv;
  now?: () => number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** 呼び出しが再試行の上限に達したときの最後の手段の回数 / Safety bound on get() restarts */
const GET_MAX_ATTEMPTS = 5;

/**
 * 共有の取り込みブラウザ。`get()` は接続中なら同じものを返し、切断・webgl の喪失で作り直す。
 * The shared ingest browser: `get()` returns the same connected browser and recreates it on disconnect
 * or on losing hardware WebGL.
 */
export class SharedBrowserManager {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  /** close() のたびに増える。起動中に close() されたら、起動したブラウザを閉じて捨てる / Bumped by close(); a browser launched across a close() is closed and dropped */
  private generation = 0;
  /** 現在のブラウザが hardware GL で起動したか / Whether the current browser was launched on hardware GL */
  private hardware = false;
  /** 現在のブラウザが起動時に webgl enabled だったか / Whether webgl was enabled at the current browser's launch */
  private webglWasEnabled = false;
  /** 貸し出しの上限と VRAM の guard を受けるか（webgl が enabled、または読めなかった hardware のブラウザ）/ Whether the cap and VRAM guard apply (hardware with webgl enabled or unreadable) */
  private guarded = false;
  private unreadableSamples = 0;
  private readonly degradeTimes: number[] = [];
  private lastCheckAt = 0;
  private recheck: { target: Browser; promise: Promise<boolean> } | null = null;
  private readonly retired = new Set<Browser>();
  private readonly recreations: number[] = [];
  private forceSoftware = false;
  /**
   * `REFTRIX_SOFTWARE_WEBGL=off` で hardware の WebGL が得られなかった（状態を読めた上で `enabled` でなかった）。
   * プロセス内で固定し、以後の起動は hardware を試さない / Under `REFTRIX_SOFTWARE_WEBGL=off`, hardware WebGL was not
   * available (status read and not `enabled`); sticky for the process, later launches skip the hardware attempt
   */
  private hardwareWebglUnavailable = false;
  /** VRAM の guard が縮退させたときの cooldown の終わり（0 = 縮退していない）/ End of the cooldown after a VRAM-guard degrade (0 = not degraded) */
  private degradedUntil = 0;
  private readonly leases = new Map<Browser, Set<LeaseRecord>>();
  /** hardware GL で webgl が enabled だったブラウザ（現在のものと退役済み）/ Browsers launched on hardware GL with webgl enabled (current and retired) */
  private readonly hardwareBrowsers = new Set<Browser>();
  /** ブラウザごとの、最初の貸し出し前の GPU ごとの VRAM 使用量（MB）/ Per-GPU used VRAM (MB) before each browser's first lease */
  private readonly baselines = new Map<Browser, GpuBaseline>();
  private lastSample: { at: number; result: VramQueryResult } | null = null;
  private sampling: Promise<VramQueryResult> | null = null;
  private monitorTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly deps: Required<SharedBrowserDeps>;

  constructor(deps: SharedBrowserDeps = {}) {
    this.deps = {
      launch: deps.launch ?? ((o, b): Promise<Browser> => launchChromium(o, b)),
      queryVram: deps.queryVram ?? queryVramByGpu,
      readWebglStatus: deps.readWebglStatus ?? ((b): Promise<string | null> => readWebglStatus(b)),
      env: deps.env ?? ((): NodeJS.ProcessEnv => process.env),
      now: deps.now ?? ((): number => Date.now()),
    };
  }

  /**
   * 共有ブラウザを返す（必要なら起動・作り直し）。`this.browser` は await をまたいで変わりうるので、
   * 判定した対象（`current`）が今も現在のブラウザかを await のたびに確かめ、変わっていたらやり直す。
   * Return the shared browser (launching or recreating as needed). `this.browser` can change across an
   * await, so after each await we check that the browser we judged (`current`) is still current and
   * restart if not.
   */
  async get(): Promise<Browser> {
    for (let attempt = 0; attempt < GET_MAX_ATTEMPTS; attempt++) {
      const current = this.browser;
      if (current === null || !current.isConnected()) return this.relaunch(current);
      const recycled = await this.recycleAfterCooldown(current);
      if (recycled === "changed") continue;
      if (recycled !== null) return recycled;
      const lost = await this.checkLost(current);
      if (this.browser !== current) continue;
      if (lost) {
        this.recordRecreation();
        this.retire(current);
        return this.relaunch(current);
      }
      return current;
    }
    const latest = this.browser;
    return latest !== null && latest.isConnected() ? latest : this.relaunch(latest);
  }

  /**
   * cooldown の終わり: 新しい計画が hardware なら software のブラウザを退役させて作り直す。新しい計画も software なら
   * 動いている software のブラウザを作り直さない（null）。判定の間に対象が変わったら "changed"。
   * At the end of the cooldown: relaunch when the new plan is hardware; keep the running software browser when the
   * new plan is software anyway (null); "changed" when the current browser was replaced meanwhile.
   */
  private async recycleAfterCooldown(current: Browser): Promise<Browser | "changed" | null> {
    if (!this.degradeCooldownOver()) return null;
    this.degradedUntil = 0;
    const plan = await planSharedBrowserLaunch(this.deps.env(), this.deps.queryVram, {
      forceSoftware: this.forceSoftware,
      noSoftwareWebgl: this.hardwareWebglUnavailable,
    });
    if (this.browser !== current) return "changed";
    if (!plan.hardware) return null;
    this.retire(current);
    return this.relaunch(current);
  }

  /** VRAM guard の縮退の cooldown が終わったか（software のブラウザを hardware の試し直しに回す合図）/ Whether the degrade cooldown ended */
  private degradeCooldownOver(): boolean {
    return this.degradedUntil !== 0 && this.deps.now() >= this.degradedUntil;
  }

  /** 共有ブラウザと退役済みのブラウザを閉じる / Close the shared and any retired browsers */
  async close(): Promise<void> {
    this.generation += 1;
    const pending = this.launching;
    const all = [...this.retired];
    if (this.browser) all.push(this.browser);
    this.browser = null;
    this.retired.clear();
    this.hardware = false;
    this.webglWasEnabled = false;
    this.guarded = false;
    this.degradedUntil = 0;
    this.leases.clear();
    this.hardwareBrowsers.clear();
    this.stopMonitor();
    // 閉じたブラウザは共有のものとして扱わない（閉じた後の newLeasedContext が新しいブラウザを起動しない）
    // A closed browser is no longer treated as shared (a later newLeasedContext must not launch a new one)
    for (const b of all) managerByBrowser.delete(b);
    await Promise.all(all.map((b) => b.close().catch(() => undefined)));
    // 起動中のブラウザは、起動が終わったところで世代の違いを見て閉じる / an in-flight launch closes its own browser on a generation mismatch
    if (pending) await pending.catch(() => undefined);
  }

  /** 古い（切断済みか退役した）ブラウザを手放して新しく起動する / Drop the old browser and launch a new one */
  private async relaunch(old: Browser | null): Promise<Browser> {
    if (old !== null && this.browser === old) this.browser = null;
    if (!this.launching) {
      const generation = this.generation;
      const launching: Promise<Browser> = this.launchNew(generation).finally(() => {
        if (this.launching === launching) this.launching = null;
      });
      this.launching = launching;
    }
    return this.launching;
  }

  private async launchNew(generation: number): Promise<Browser> {
    const env = this.deps.env();
    let plan = await planSharedBrowserLaunch(env, this.deps.queryVram, {
      forceSoftware: this.forceSoftware,
      degraded: this.degradedUntil !== 0 && this.deps.now() < this.degradedUntil,
      noSoftwareWebgl: this.hardwareWebglUnavailable,
    });
    const refuseSoftware = plan.refuseSoftware === true;
    const startedAt = this.deps.now();
    let browser = await this.launchChecked(generation, plan, env);
    let webgl = await this.readInitialWebgl(browser, plan, refuseSoftware);
    await this.closeIfStale(generation, browser);
    if (refuseSoftware && !webgl.enabled) {
      // ADR-0058 Amendment 7: hardware の WebGL が無い。WebGL を切り GPU process を sandbox して作り直す
      // ADR-0058 Amendment 7: no hardware WebGL; relaunch with WebGL off and the GPU process sandboxed
      if (webgl.status !== null) {
        this.hardwareWebglUnavailable = true;
        processHardwareWebglUnavailable = true;
      }
      await browser.close().catch(() => undefined);
      logger.warn(
        `[SharedBrowser] ${SOFTWARE_WEBGL_ENV}=off and the shared browser did not get hardware WebGL; relaunching it with WebGL off and the GPU process sandboxed`,
        {
          webglStatus: webgl.status,
          sticky: this.hardwareWebglUnavailable,
          throwawayLaunchMs: this.deps.now() - startedAt,
        }
      );
      plan = requireFallbackPlan("software_webgl_off");
      browser = await this.launchChecked(generation, plan, env);
      // 計画が hardware でないので読まずに { enabled: false, guarded: false } を返す（上限と guard の外）
      // The plan is not hardware, so this returns not-enabled / not-guarded without reading (outside the cap and guard)
      webgl = await this.readInitialWebgl(browser, plan);
    }
    logEffectiveModeOnce(plan);
    this.browser = browser;
    this.hardware = plan.hardware;
    this.webglWasEnabled = webgl.enabled;
    this.guarded = webgl.guarded;
    this.lastCheckAt = this.deps.now();
    this.lastSample = null;
    this.unreadableSamples = 0;
    this.trackBrowser(browser, webgl.guarded);
    return browser;
  }

  /** 計画どおりに起動し、起動中に close されていたら閉じて失敗にする / Launch per plan; close and fail if closed meanwhile */
  private async launchChecked(
    generation: number,
    plan: SharedBrowserLaunchPlan,
    env: NodeJS.ProcessEnv
  ): Promise<Browser> {
    const browser = await this.deps.launch(
      { headless: true, args: plan.args },
      resolveSharedBrowserBuild(env)
    );
    await this.closeIfStale(generation, browser);
    return browser;
  }

  private async closeIfStale(generation: number, browser: Browser): Promise<void> {
    if (generation === this.generation) return;
    await browser.close().catch(() => undefined);
    throw new Error("SharedBrowserManager was closed while the browser was launching");
  }

  /** 共有ブラウザとして登録し、切断で貸し出しを戻す / Register as the shared browser; a disconnect returns its leases */
  private trackBrowser(browser: Browser, hardwareGl: boolean): void {
    managerByBrowser.set(browser, this);
    if (hardwareGl) this.hardwareBrowsers.add(browser);
    if (typeof browser.on === "function") {
      browser.on("disconnected", () => this.forgetBrowser(browser));
    }
  }

  private forgetBrowser(browser: Browser): void {
    this.leases.delete(browser);
    this.hardwareBrowsers.delete(browser);
    this.baselines.delete(browser);
    if (!this.hasHardwareLeases()) this.stopMonitor();
  }

  /**
   * 起動直後の webgl。`enabled` は失った判定（`checkLost`）の対象。`guarded` は上限と guard の対象で、読めなかった
   * （null）hardware のブラウザも含める（CDP の時間切れで guard の外に出ない）。
   * Initial webgl: `enabled` feeds the lost check; `guarded` feeds the cap and guard and also covers an
   * unreadable (null) hardware browser, so a CDP timeout does not leave it outside the guard.
   */
  private async readInitialWebgl(
    browser: Browser,
    plan: SharedBrowserLaunchPlan,
    refuseSoftware = false
  ): Promise<{ enabled: boolean; guarded: boolean; status: string | null }> {
    if (!plan.hardware) return { enabled: false, guarded: false, status: null };
    let status = await this.deps.readWebglStatus(browser);
    // opt-in では null（未確定）を 1 回だけ読み直す（読めなければ作り直すが固定しない）
    // Under the opt-in, null (unknown) is read once more (still null: relaunch, not sticky)
    if (status === null && refuseSoftware) status = await this.deps.readWebglStatus(browser);
    if (status === "enabled") return { enabled: true, guarded: true, status };
    if (!refuseSoftware) warnWebglNotEnabledOnce(status, plan.reason === "require_gpu_sandbox");
    return { enabled: false, guarded: status === null, status };
  }

  /**
   * 起動時に enabled だった webgl が enabled でなくなったか。間隔を空けて判定し、同時の呼び出しは同じ判定を
   * 待つ（読み取りは 1 回）。null（未確定）は 1 回だけ読み直し、それでも null なら失っていないとみなす。
   * Whether the webgl that was `enabled` at launch stopped being `enabled`. Re-checked at an interval; concurrent
   * callers share one read. null (unknown) is read once more, and if still null it counts as not lost.
   */
  private checkLost(current: Browser): Promise<boolean> {
    if (!this.webglWasEnabled) return Promise.resolve(false);
    if (this.recheck !== null && this.recheck.target === current) return this.recheck.promise;
    const now = this.deps.now();
    if (now - this.lastCheckAt < WEBGL_RECHECK_INTERVAL_MS) return Promise.resolve(false);
    this.lastCheckAt = now;
    const promise = this.readLost(current).finally(() => {
      if (this.recheck?.promise === promise) this.recheck = null;
    });
    this.recheck = { target: current, promise };
    return promise;
  }

  private async readLost(current: Browser): Promise<boolean> {
    let status = await this.deps.readWebglStatus(current);
    if (status === null) status = await this.deps.readWebglStatus(current);
    if (status === null || status === "enabled") return false;
    logger.warn(
      "[SharedBrowser] The shared browser lost hardware WebGL (the GPU process gave up); recreating it",
      { webglStatus: status }
    );
    return true;
  }

  /** 作り直しを記録する。1 時間の上限を超えたら error ログを出し、以後は software で起動する / Record a recreation; past the hourly cap log an error and use software from then on */
  private recordRecreation(): void {
    const now = this.deps.now();
    while (this.recreations.length > 0 && now - this.recreations[0]! > HOUR_MS) {
      this.recreations.shift();
    }
    this.recreations.push(now);
    if (this.recreations.length > RECREATE_MAX_PER_HOUR && !this.forceSoftware) {
      this.forceSoftware = true;
      logger.error(
        `[SharedBrowser] The shared browser lost hardware WebGL more than ${RECREATE_MAX_PER_HOUR} times in an hour; it is recreated without the GPU from now on (restart the process after fixing the GPU or driver)`
      );
    }
  }

  // =============================================
  // 貸し出し / Lease
  // =============================================

  /**
   * 共有ブラウザに context を作って貸し出す（共有ブラウザの context を作る唯一の入口）。hardware GL で WebGL が
   * enabled のブラウザでは、貸し出し中の数が `SHARED_BROWSER_GPU_MAX_CONTEXTS` に達していれば
   * `SHARED_BROWSER_LEASE_WAIT_MS` まで待ち、超えたら `ContextLeaseTimeoutError`。貸し出しは `release()`・
   * context の close・ブラウザの切断のどれでも戻る。
   * Create and lend a context on the shared browser (the single entry for contexts on it). On a hardware-GL
   * browser with WebGL enabled, wait up to `SHARED_BROWSER_LEASE_WAIT_MS` while the lease cap is reached, then
   * throw `ContextLeaseTimeoutError`. A lease returns on `release()`, on the context's close, or on disconnect.
   */
  async acquireContext(options?: BrowserContextOptions): Promise<ContextLease> {
    // 呼び出し元が context ごとの proxy で egress guard を迂回させない（INV-SEC-SSRF-EGRESS-GUARD-001）
    // Callers must not route a context around the egress guard with a per-context proxy
    if (options?.proxy !== undefined) {
      throw new TypeError("A per-context proxy is not allowed on the shared browser");
    }
    const deadline = this.deps.now() + resolveLeaseWaitMs(this.deps.env());
    let retries = 0;
    for (;;) {
      const browser = await this.get();
      const reserved = await this.tryReserve(browser);
      if (typeof reserved === "object") return this.openContext(reserved, options);
      if (reserved === "retry") retries += 1;
      if (reserved === "full") this.reclaimStaleLeases();
      if (retries > LEASE_MAX_RETRIES || this.deps.now() >= deadline) throw this.leaseTimeout();
      if (reserved === "full") await sleep(LEASE_POLL_MS);
    }
  }

  /** 貸し出しの状況。leak の検出に使う / Lease state, for leak detection */
  leaseSnapshot(): LeaseSnapshot {
    let active = 0;
    let oldest: number | null = null;
    for (const set of this.leases.values()) {
      for (const record of set) {
        active += 1;
        if (oldest === null || record.acquiredAt < oldest) oldest = record.acquiredAt;
      }
    }
    return { active, oldestHeldMs: oldest === null ? null : this.deps.now() - oldest };
  }

  /**
   * 最大保持時間（`SHARED_BROWSER_LEASE_MAX_HOLD_MS`、既定 10 分）を超えた貸し出しを回収する: warn し、context を強制的に
   * 閉じて枠を返す（閉じ忘れの leak が上限を占有し続けない）。待ちの途中と監視の tick で呼ぶ。
   * Reclaim leases held past `SHARED_BROWSER_LEASE_MAX_HOLD_MS` (default 10 min): warn, force-close the context and
   * return the slot (a forgotten close cannot hold the cap forever). Called while waiting and on the monitor tick.
   */
  private reclaimStaleLeases(): void {
    const maxHold = resolveLeaseMaxHoldMs(this.deps.env());
    const now = this.deps.now();
    for (const set of [...this.leases.values()]) {
      for (const record of [...set]) {
        if (record.context === undefined || now - record.acquiredAt <= maxHold) continue;
        logger.warn("[SharedBrowser] Reclaiming a context lease held past the maximum hold time", {
          heldMs: now - record.acquiredAt,
          maxHoldMs: maxHold,
        });
        this.dropLease(record);
        void record.context.close().catch(() => undefined);
      }
    }
  }

  private leaseTimeout(): ContextLeaseTimeoutError {
    const snap = this.leaseSnapshot();
    logger.warn("[SharedBrowser] Timed out waiting for a browser context lease", {
      active: snap.active,
      oldestHeldMs: snap.oldestHeldMs,
      maxContexts: resolveMaxContexts(this.deps.env()),
    });
    return new ContextLeaseTimeoutError();
  }

  /** 上限と VRAM の guard を受ける対象か（hardware GL で webgl が enabled・読めなかった現在のブラウザ）/ Whether the browser is subject to the cap and guard */
  private isCapped(browser: Browser): boolean {
    return this.browser === browser && this.hardware && this.guarded;
  }

  /**
   * 貸し出しの枠を取る。`full` は上限に達している、`retry` は guard が縮退させたので `get()` からやり直す。
   * 枠の確認と記録の間に await を挟まない（同時の呼び出しが上限を超えて貸し出さない）。
   * Take a lease slot. `full` = the cap is reached; `retry` = the guard degraded, so start again from `get()`.
   * No await sits between the cap check and the record (concurrent callers cannot exceed the cap).
   */
  private async tryReserve(browser: Browser): Promise<LeaseRecord | "full" | "retry"> {
    if (this.isCapped(browser)) {
      await this.refreshGuard(false);
      if (this.browser !== browser || !browser.isConnected()) return "retry";
      const held = this.leases.get(browser)?.size ?? 0;
      if (held >= resolveMaxContexts(this.deps.env())) return "full";
    }
    const record: LeaseRecord = { browser, acquiredAt: this.deps.now() };
    const set = this.leases.get(browser) ?? new Set<LeaseRecord>();
    set.add(record);
    this.leases.set(browser, set);
    if (this.hardwareBrowsers.has(browser)) this.scheduleMonitor();
    return record;
  }

  private async openContext(
    record: LeaseRecord,
    options?: BrowserContextOptions
  ): Promise<ContextLease> {
    let context: BrowserContext;
    try {
      context = await record.browser.newContext(options);
    } catch (error) {
      this.dropLease(record);
      throw error;
    }
    record.context = context;
    context.on("close", () => this.dropLease(record));
    let released = false;
    return {
      context,
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        this.dropLease(record);
        await context.close().catch(() => undefined);
      },
    };
  }

  private dropLease(record: LeaseRecord): void {
    const set = this.leases.get(record.browser);
    if (set === undefined) return;
    set.delete(record);
    if (set.size === 0) this.leases.delete(record.browser);
    if (!this.hasHardwareLeases()) this.stopMonitor();
  }

  private hardwareLeaseCount(): number {
    let n = 0;
    for (const b of this.hardwareBrowsers) n += this.leases.get(b)?.size ?? 0;
    return n;
  }

  private hasHardwareLeases(): boolean {
    return this.hardwareLeaseCount() > 0;
  }

  // =============================================
  // VRAM の guard / VRAM guard
  // =============================================

  /** nvidia-smi の標本。間隔内なら使い回し、同時の呼び出しは 1 回の問い合わせを待つ / A sample: reused within the interval, one query shared by concurrent callers */
  private sampleVram(force: boolean): Promise<VramQueryResult> {
    const interval = resolveMonitorIntervalMs(this.deps.env());
    const cached = this.lastSample;
    if (!force && cached !== null && this.deps.now() - cached.at < interval) {
      return Promise.resolve(cached.result);
    }
    if (this.sampling !== null) return this.sampling;
    const sampling: Promise<VramQueryResult> = queryVramSafely(this.deps.queryVram)
      .then((result) => {
        this.lastSample = { at: this.deps.now(), result };
        return result;
      })
      .finally(() => {
        if (this.sampling === sampling) this.sampling = null;
      });
    this.sampling = sampling;
    return sampling;
  }

  /** 標本して判定し、結果を適用する / Sample, judge and apply the verdict */
  private async refreshGuard(force: boolean): Promise<void> {
    const sample = await this.sampleVram(force);
    const env = this.deps.env();
    const current = this.browser;
    const leaseCount = this.hardwareLeaseCount();
    if (current !== null && this.hardwareBrowsers.has(current)) {
      this.recordBaseline(current, sample);
    }
    const verdict = judgeVramGuard(sample, {
      baselineUsedMb:
        current === null ? null : baselineForSample(this.baselines.get(current), sample),
      leaseCount,
      thresholds: resolveGuardThresholds(env, resolveMinFreeVramMb(env)),
    });
    this.applyVerdict(verdict);
    this.trackUnreadable(sample);
  }

  /**
   * 読めない標本（error。nvidia-smi が無い host は数えない）が続いたら、guard が見えないまま hardware を貸し続けない:
   * 1 回 warn して縮退する（REQUIRE では縮退しない）。
   * Consecutive unreadable samples (error; a missing nvidia-smi is not counted): do not keep lending hardware
   * while the guard is blind: warn once and degrade (not under REQUIRE).
   */
  private trackUnreadable(sample: VramQueryResult): void {
    if (sample.status !== "error") {
      this.unreadableSamples = 0;
      return;
    }
    this.unreadableSamples += 1;
    if (this.unreadableSamples !== UNREADABLE_SAMPLES_DEGRADE_AFTER) return;
    warnOnce(
      "unreadable-samples",
      "[SharedBrowser] nvidia-smi could not be read several times in a row; the VRAM guard is blind"
    );
    if (!isRequireGpuSandbox(this.deps.env())) this.degrade("vram_unreadable", {});
  }

  /**
   * 最初の貸し出しの前（このブラウザの貸し出しが無いとき）の使用量を、ブラウザごとに 1 回だけ GPU ごとに記録する
   * （ADR-0058 Amendment 5）/ Record per-GPU used VRAM once per browser, before its own first lease
   */
  private recordBaseline(browser: Browser, sample: VramQueryResult): void {
    if (this.baselines.has(browser)) return;
    if ((this.leases.get(browser)?.size ?? 0) > 0) return;
    const baseline = baselineFromSample(sample);
    if (baseline !== null) this.baselines.set(browser, baseline);
  }

  private applyVerdict(verdict: VramGuardVerdict): void {
    if (verdict.kind === "degrade") {
      if (isRequireGpuSandbox(this.deps.env())) return; // soft な縮退はしない（GPU sandbox を優先する operator の設定）
      this.degrade(verdict.reason, { freeMb: verdict.freeMb, growthMb: verdict.growthMb });
    } else if (verdict.kind === "critical") {
      // hard cap は REQUIRE でも縮退する（VRAM が尽きた GPU に hardware を作り直しても閉じるだけ）。実行中のページを
      // 閉じるのは、増加がこのブラウザの分と見なせるときだけ（他の process が使っているなら soft と同じ）
      // The hard cap degrades even under REQUIRE (relaunching onto a GPU with no VRAM left would only be closed
      // again). In-flight pages are closed only when the growth is attributable to this browser; otherwise it
      // behaves like the soft degrade.
      this.degrade("critical_free_vram", { freeMb: verdict.freeMb, growthMb: verdict.growthMb });
      if (verdict.attributable) this.closeHardwareNow(verdict.freeMb);
    }
  }

  /**
   * 縮退: 今の hardware のブラウザを退役させ（実行中のページは壊さない）、cooldown の間は software で起動する。
   * Degrade: retire the current hardware browser (in-flight pages are not killed) and launch software during the cooldown.
   */
  private degrade(reason: string, details: Record<string, number>): void {
    const current = this.browser;
    if (current === null || !this.hardware) return;
    this.degradedUntil = this.deps.now() + resolveDegradeCooldownMs(this.deps.env());
    logger.warn(
      "[SharedBrowser] Degrading the shared browser to software GL: new contexts will not use the GPU until the cooldown ends",
      { reason, ...details }
    );
    this.retire(current);
    this.browser = null;
    this.hardware = false;
    this.webglWasEnabled = false;
    this.guarded = false;
    this.recordDegrade();
  }

  /**
   * 縮退の回数を数える。ページが意図して VRAM を使い、共有ブラウザを 5 分間 software（GPU process が sandbox の外）に
   * 落とせる（ADR-0058 Amendment 3 の残るリスク）ので、1 時間に `DEGRADE_ALERT_PER_HOUR` 回を超えたら error ログを出す。
   * Count degrades. A page can deliberately use VRAM to push the shared browser to software (an unsandboxed GPU
   * process) for 5 minutes (a residual risk in ADR-0058 Amendment 3), so log an error above `DEGRADE_ALERT_PER_HOUR`
   * per hour.
   */
  private recordDegrade(): void {
    const now = this.deps.now();
    while (this.degradeTimes.length > 0 && now - this.degradeTimes[0]! > HOUR_MS) {
      this.degradeTimes.shift();
    }
    this.degradeTimes.push(now);
    if (this.degradeTimes.length > DEGRADE_ALERT_PER_HOUR) {
      logger.error(
        `[SharedBrowser] The shared browser degraded more than ${DEGRADE_ALERT_PER_HOUR} times in an hour; check for a page or process that exhausts GPU memory`,
        { degradesLastHour: this.degradeTimes.length }
      );
    }
  }

  /** hard cap: 実行中のページも含めて hardware のブラウザを閉じる / Hard cap: close the hardware browsers, in-flight pages included */
  private closeHardwareNow(freeMb: number): void {
    logger.error(
      "[SharedBrowser] Free VRAM fell under the hard cap; closing the hardware-GL shared browsers, including in-flight pages",
      { freeMb }
    );
    markVramCapClosure();
    for (const b of [...this.hardwareBrowsers]) {
      this.hardwareBrowsers.delete(b);
      this.retired.delete(b);
      void b.close().catch(() => undefined);
    }
    this.stopMonitor();
  }

  private scheduleMonitor(): void {
    if (this.monitorTimer !== null) return;
    const timer = setTimeout(() => {
      this.monitorTimer = null;
      this.monitorTick().catch((error: unknown) => {
        logger.warn("[SharedBrowser] VRAM monitor tick failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, resolveMonitorIntervalMs(this.deps.env()));
    timer.unref?.();
    this.monitorTimer = timer;
  }

  private stopMonitor(): void {
    if (this.monitorTimer === null) return;
    clearTimeout(this.monitorTimer);
    this.monitorTimer = null;
  }

  private async monitorTick(): Promise<void> {
    if (!this.hasHardwareLeases()) return;
    this.reclaimStaleLeases();
    await this.refreshGuard(true);
    if (this.hasHardwareLeases()) this.scheduleMonitor();
  }

  /**
   * 退役したブラウザを、開いた context が無くなってから閉じる（最初の確認は RETIRE_POLL_MS 後。上限を過ぎたら
   * 閉じる）。同時に保持する数は RETIRED_MAX まで（超えたら最も古いものを閉じる）。
   * Close a retired browser once it has no open contexts (first check after RETIRE_POLL_MS; closed anyway past
   * the cap). At most RETIRED_MAX are held (the oldest is closed first).
   */
  private retire(old: Browser): void {
    if (this.retired.has(old)) return;
    if (this.retired.size >= RETIRED_MAX) {
      const oldest = this.retired.values().next().value as Browser | undefined;
      if (oldest) {
        this.retired.delete(oldest);
        void oldest.close().catch(() => undefined);
      }
    }
    this.retired.add(old);
    void this.waitUntilIdleThenClose(old);
  }

  /** 開いた context も貸し出しも無いか / No open contexts and no leases */
  private isIdle(browser: Browser): boolean {
    return browser.contexts().length === 0 && (this.leases.get(browser)?.size ?? 0) === 0;
  }

  private async waitUntilIdleThenClose(old: Browser): Promise<void> {
    const polls = Math.ceil(RETIRE_MAX_WAIT_MS / RETIRE_POLL_MS);
    for (let i = 0; i < polls; i++) {
      await sleep(RETIRE_POLL_MS);
      if (!this.retired.has(old)) return; // close() が閉じた / already closed by close()
      if (!old.isConnected() || this.isIdle(old)) break;
    }
    if (this.retired.delete(old)) await old.close().catch(() => undefined);
  }
}
