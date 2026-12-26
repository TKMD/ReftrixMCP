// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Chromium sandbox policy / Chromium の sandbox 方針
 *
 * Playwright は `chromiumSandbox` が true でない限り `--no-sandbox` を付ける。何も指定しない起動は、
 * 信頼できないページの JS を sandbox なしの renderer で動かす（実測: 全プロセスの Seccomp が 0）。
 * `launchChromium()` は全ブラウザを `chromiumSandbox: true` で起動する。呼び出し元は sandbox を
 * 切れない（`chromiumSandbox: false` と sandbox を切る引数は拒否）。sandbox を起動できない host
 * （user namespace の制限、root での実行など）では、sandbox なしに落とさず、パスを含まない固定文言の
 * 型付きエラーで失敗する（CWE-209）。operator が host を承知のうえで切る場合だけ、環境変数
 * `REFTRIX_CHROMIUM_SANDBOX=false`（`false`（大文字小文字・前後の空白は無視） のときだけ）で全ブラウザを sandbox なしにでき、
 * 起動のたびに警告を出す。
 * 静的・実行時の不変条件: INV-SEC-CHROMIUM-SANDBOX-003。
 *
 * Playwright adds `--no-sandbox` unless `chromiumSandbox` is true, so a launch that says nothing
 * runs an untrusted page's JS in an unsandboxed renderer (measured: Seccomp 0 in every process).
 * `launchChromium()` starts every browser with `chromiumSandbox: true`. Callers cannot turn it off
 * (`chromiumSandbox: false` and sandbox-disabling switches are refused). A host that cannot start the
 * sandbox (user-namespace limits, running as root, ...) fails with a typed error carrying a fixed,
 * path-free message (CWE-209) instead of falling back to no sandbox. Only an operator who knows the
 * host can switch every browser to no sandbox, with the environment variable
 * `REFTRIX_CHROMIUM_SANDBOX=false` (`false` (case and surrounding spaces ignored)), which warns on every launch.
 * Static and runtime invariant: INV-SEC-CHROMIUM-SANDBOX-003.
 *
 * @module utils/browser-sandbox
 */

/** operator opt-out の環境変数（`false`（大文字小文字・前後の空白は無視） のときだけ sandbox を切る）/ Operator opt-out env var (only `false` (case and surrounding spaces ignored) turns it off) */
export const CHROMIUM_SANDBOX_ENV = "REFTRIX_CHROMIUM_SANDBOX";

/**
 * sandbox を切る Chromium 引数。呼び出し元の args は Playwright の引数より後ろに並び、後勝ちなので、
 * `chromiumSandbox: true` でも `--no-sandbox` を足されると sandbox が切れる（実測）。
 * `--disable-setuid-sandbox` は含めない（user namespace の sandbox は残り、renderer の seccomp は効く、実測）。
 * Chromium switches that turn the sandbox off. Caller args come after Playwright's and win, so a
 * caller `--no-sandbox` switches it off even with `chromiumSandbox: true` (measured).
 * `--disable-setuid-sandbox` is not listed (the user-namespace sandbox stays and the renderer seccomp
 * filter stays, measured).
 */
export const SANDBOX_DISABLING_ARG =
  /^-{1,2}(no-sandbox|disable-gpu-sandbox|disable-seccomp-filter-sandbox|disable-namespace-sandbox|single-process|in-process-gpu)(=|$)/;

/**
 * software の WebGL を拒む opt-in の環境変数（ADR-0058 Amendment 7）。`off` で全ブラウザが SwiftShader を使わない
 * Opt-in env var that refuses software WebGL (ADR-0058 Amendment 7): with `off` no browser uses SwiftShader
 */
export const SOFTWARE_WEBGL_ENV = "REFTRIX_SOFTWARE_WEBGL";

/**
 * `REFTRIX_SOFTWARE_WEBGL` の値（前後の空白・大文字小文字は無視）。`off` / `allow`（空・未設定を含む）/ それ以外
 * The value of `REFTRIX_SOFTWARE_WEBGL` (case and surrounding spaces ignored): `off`, `allow` (incl. empty / unset)
 * or anything else
 */
export function parseSoftwareWebgl(
  env: NodeJS.ProcessEnv = process.env
): "off" | "allow" | "unknown" {
  const raw = env[SOFTWARE_WEBGL_ENV]?.trim().toLowerCase();
  if (raw === "off") return "off";
  if (raw === undefined || raw === "" || raw === "allow") return "allow";
  return "unknown";
}

/** operator が sandbox を切っているか / Whether the operator turned the sandbox off */
export function isChromiumSandboxOptedOut(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CHROMIUM_SANDBOX_ENV]?.trim().toLowerCase() === "false";
}

/** client 向けの固定文言。path・stack・call log を含まない / Fixed client message: no path, stack or call log */
export const BROWSER_SANDBOX_UNAVAILABLE_MESSAGE = `The Chromium sandbox could not be started on this host. Enable unprivileged user namespaces or run as a non-root user. An operator who accepts the risk can set ${CHROMIUM_SANDBOX_ENV}=false.`;

/** sandbox を起動できないときに launchChromium() が投げる / Thrown by launchChromium() when the sandbox cannot start */
export class BrowserSandboxUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE, options);
    this.name = "BrowserSandboxUnavailableError";
  }
}

/**
 * sandbox 起動失敗のログ。`Chromium sandboxing failed!` は Playwright が Chromium の
 * `No usable sandbox!` / crbug.com/357670 / crbug.com/638180 を書き換えた文言（playwright-core 1.64.1、
 * root で実行した実測でも出る）。固定文言そのものにも一致する（二重の sanitize で保つ）。
 * Patterns for a sandbox start failure. `Chromium sandboxing failed!` is Playwright's rewrite of
 * Chromium's `No usable sandbox!` / crbug.com/357670 / crbug.com/638180 (playwright-core 1.64.1;
 * also seen when measured as root). The fixed message matches too (idempotent).
 */
const SANDBOX_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /chromium sandboxing failed/,
  /no usable sandbox/,
  /failed to move to new namespace/,
  /the chromium sandbox could not be started on this host/,
];

/** sandbox を起動できなかった失敗か / Whether the error is a sandbox start failure */
export function isBrowserSandboxUnavailableError(error: unknown): boolean {
  if (error instanceof BrowserSandboxUnavailableError) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return SANDBOX_UNAVAILABLE_PATTERNS.some((re) => re.test(message));
}
