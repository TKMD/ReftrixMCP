// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Chromium launch wrapper (the only Playwright launch site in src)
 * Chromium 起動 wrapper (src で Playwright の launch を呼ぶ唯一の箇所)
 *
 * Chromium 未導入で `chromium.launch()` が reject すると、エラー本文に内部 path
 * (`~/.cache/ms-playwright/...`) と Call log が含まれる。呼び出し元ごとに catch すると
 * 取りこぼすため、起動点で型付きエラー (固定文言のみ) に変換する (CWE-209)。
 * それ以外の起動失敗も固定文言の BrowserLaunchFailedError に変換する（raw は cause と server-side log）。
 * 静的な不変条件: INV-SEC-BROWSER-LAUNCH-WRAPPER-002。
 *
 * 全ブラウザを送信先検査プロキシ (utils/egress-guard-proxy) 経由で起動する。リダイレクト先や
 * サブリソースを含む全リクエストの宛先 IP がプロキシで検査される (SSRF、
 * INV-SEC-SSRF-EGRESS-GUARD-001)。呼び出し元が proxy を指定することは許さない。
 *
 * 全ブラウザを Chromium の sandbox を有効にして起動する（`chromiumSandbox: true`）。呼び出し元は切れない。
 * 起動できない host は固定文言のエラーで失敗し、sandbox なしに落とさない。operator の明示的な opt-out は
 * `REFTRIX_CHROMIUM_SANDBOX=false` だけ（utils/browser-sandbox、INV-SEC-CHROMIUM-SANDBOX-003）。
 *
 * Every browser starts with the Chromium sandbox on (`chromiumSandbox: true`); callers cannot turn it
 * off. A host that cannot start it fails with a fixed-message error and never falls back to no
 * sandbox. The only opt-out is the operator's `REFTRIX_CHROMIUM_SANDBOX=false`
 * (utils/browser-sandbox, INV-SEC-CHROMIUM-SANDBOX-003).
 *
 * A missing Chromium makes `chromium.launch()` reject with an error body that includes
 * internal paths and a call log. Catching per caller misses sites, so the launch point
 * converts it into a typed error carrying only the fixed message (CWE-209). Any other launch
 * failure (including `import("playwright")` and the egress proxy start) becomes a fixed-message
 * BrowserLaunchFailedError, with the raw error kept in `cause` and the server-side log only.
 *
 * Every browser is started behind the egress guard proxy (utils/egress-guard-proxy), so
 * the destination IP of every request, including redirect hops and subresources, is
 * checked (SSRF, INV-SEC-SSRF-EGRESS-GUARD-001). Callers may not set a proxy.
 *
 * @module utils/launch-chromium
 */

import type { Browser, LaunchOptions } from "playwright";
import { BrowserLaunchFailedError } from "./browser-launch-error";
import { BrowserNotInstalledError, isBrowserMissingError } from "./browser-missing";
import {
  BrowserSandboxUnavailableError,
  CHROMIUM_SANDBOX_ENV,
  SANDBOX_DISABLING_ARG,
  isBrowserSandboxUnavailableError,
  isChromiumSandboxOptedOut,
  parseSoftwareWebgl,
} from "./browser-sandbox";
import { NO_WEBGL_SANDBOXED_ARGS } from "./gpu-browser-args";
import { getEgressGuardProxyServer } from "./egress-guard-proxy";
import { logger } from "./logger";

export { BrowserLaunchFailedError, BrowserNotInstalledError, BrowserSandboxUnavailableError };

/**
 * 起動する Chromium のビルド。`headless-shell` は Playwright の既定（headless shell）。`full` は full Chromium
 * （`channel: "chromium"`）で、NetworkService（utility）を sandbox する（`NetworkServiceSandbox`、Seccomp 2）。
 * `NetworkServiceSandbox` は headless shell では効かない（実測 Seccomp 0）。呼び出し元が `channel` を選ぶことは
 * できず、選べるのはこの引数だけ（今は共有の取り込みブラウザだけが `full`、ADR-0058 Amendment 4）。full が
 * 未導入のときは `BrowserNotInstalledError` で失敗し、headless shell に黙って落とさない。
 * Chromium build to start. `headless-shell` is Playwright's default. `full` is full Chromium
 * (`channel: "chromium"`), whose NetworkService (utility) is sandboxed (`NetworkServiceSandbox`, Seccomp 2),
 * which the headless shell ignores (measured Seccomp 0). Callers cannot pick a `channel`; this parameter is the
 * only way (today only the shared ingest browser uses `full`, ADR-0058 Amendment 4). A missing full build fails
 * with `BrowserNotInstalledError` and never falls back to the shell silently.
 */
export type ChromiumBuild = "headless-shell" | "full";

/**
 * Playwright 1.64.1 が `--disable-features` に渡す既定の一覧（`chromiumSwitches.ts` の `disabledFeatures`）。Chromium は
 * 最後の `--disable-features` だけを読むので、こちらの `--disable-features` はこの一覧を含めて 1 本にする（含めないと
 * Playwright の既定が消え、`OptimizationHints`・`NetworkTimeServiceQuerying`・`AimEnabled` などの起動時の通信が戻る）。
 * Playwright の版を上げたら一覧を合わせる（`INV-SEC-CHROMIUM-SANDBOX-003` が playwright-core の source と実プロセスの
 * cmdline で照合する）。
 * Playwright 1.64.1's own `--disable-features` list (`disabledFeatures` in `chromiumSwitches.ts`). Chromium honours only
 * the last `--disable-features`, so ours carries this list too (otherwise Playwright's defaults vanish and start-up
 * traffic such as `OptimizationHints`, `NetworkTimeServiceQuerying` and `AimEnabled` comes back). Re-sync on a Playwright
 * upgrade; `INV-SEC-CHROMIUM-SANDBOX-003` compares it with playwright-core's source and the real process cmdline.
 */
export const PLAYWRIGHT_DEFAULT_DISABLED_FEATURES: readonly string[] = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "DialMediaRouteProvider",
  "GlobalMediaControls",
  "HttpsUpgrades",
  "LensOverlay",
  "MediaRouter",
  "PaintHolding",
  "ThirdPartyStoragePartitioning",
  "BlockOriginHeaderModificationOnRedirect",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "Translate",
  "AutoDeElevate",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
] as const;

/**
 * full ビルドが追加で無効にする feature（Google への通信）。full Chromium は headless shell と違い、待機中も Google に
 * 通信する（実測: `content-autofill.googleapis.com` に解析したページの form / field の署名 hash、`accounts.google.com`、
 * `update.googleapis.com`、`www.google.com` への preconnect。headless shell は 0）。
 * Features the full build additionally disables (traffic to Google). Unlike the headless shell, full Chromium talks to Google
 * while idle (measured: form / field signature hashes of the analysed page to `content-autofill.googleapis.com`,
 * `accounts.google.com`, `update.googleapis.com`, a `www.google.com` preconnect; the headless shell has none).
 */
export const FULL_BUILD_DISABLED_FEATURES: readonly string[] = [
  "AutofillServerCommunication",
  "PreconnectToSearch",
] as const;

/**
 * full ビルドが Google の endpoint を向け直す先（loopback）。検査プロキシは loopback を通さないので、向け直した通信は
 * fail-closed で落ちる。
 * Where the full build redirects Google endpoints (loopback): the guard proxy never lets loopback through, so a redirected
 * request fails closed.
 */
const DEAD_ENDPOINT = "https://127.0.0.1:9";
export const FULL_BUILD_ENDPOINT_ARGS: readonly string[] = [
  `--gaia-url=${DEAD_ENDPOINT}`,
  `--google-apis-url=${DEAD_ENDPOINT}`,
  `--component-updater=url-source=${DEAD_ENDPOINT}`,
] as const;

/**
 * WebRTC の UDP はプロキシを通らないため、プロキシ外の UDP を禁止する。
 * WebRTC UDP bypasses the proxy, so non-proxied UDP is disabled.
 */
const EGRESS_GUARD_ARGS = ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] as const;

/**
 * ガードを上書きできる Chromium 引数 (呼び出し元の args は Playwright の proxy 引数より後ろに並び、後勝ち)。
 * Chromium switches that could override the guard (caller args come after Playwright's proxy
 * switches and win).
 */
export const GUARD_OVERRIDE_ARG =
  /^-{1,2}(no-proxy-server|proxy-|host-resolver-rules|host-rules|force-webrtc-ip-handling-policy|webrtc-ip-handling-policy|gaia-url|google-apis-url|component-updater|enable-features|disable-features|enable-field-trial-config|force-fieldtrials?|force-fieldtrial-params|variations-|google-base-url|sync-url)/;

/**
 * 子 process の実行ファイルや前置コマンドを差し替える Chromium 引数。`executablePath` と同じ理由で呼び出し元には許さない。
 * Chromium switches that swap a child process's executable or prefix command; refused for the same reason as `executablePath`.
 */
const LAUNCHER_OVERRIDE_ARG =
  /^-{1,2}(browser-subprocess-path|renderer-cmd-prefix|utility-cmd-prefix|gpu-launcher|ppapi-plugin-launcher|zygote-cmd-prefix)/;

/**
 * sandbox の有無を決める。呼び出し元は切れない（`chromiumSandbox: false` と sandbox を切る引数は拒否）。
 * 切れるのは operator の環境変数だけで、そのときは起動のたびに警告する。
 * Decide whether the sandbox is on. Callers cannot turn it off (`chromiumSandbox: false` and
 * sandbox-disabling switches are refused); only the operator's env var can, with a warning on every launch.
 */
function resolveChromiumSandbox(options?: LaunchOptions): boolean {
  if (options?.chromiumSandbox === false) {
    throw new Error("launchChromium: callers may not turn the Chromium sandbox off");
  }
  if ((options?.args ?? []).some((arg) => SANDBOX_DISABLING_ARG.test(arg))) {
    throw new Error("launchChromium: callers may not turn the Chromium sandbox off (args)");
  }
  if (isChromiumSandboxOptedOut()) {
    // 起動のたびに警告する（operator が承知で切った状態を見落とさない）
    // Warn on every launch so the operator's choice is never silent
    logger.warn(
      `[launchChromium] Chromium sandbox is OFF (${CHROMIUM_SANDBOX_ENV}=false): untrusted page JS runs without the renderer sandbox`
    );
    return false;
  }
  return true;
}

/**
 * 起動の失敗を固定文言の型付きエラーにする（該当しなければそのまま返す）。raw (path 入り) は
 * server-side log にだけ残す。sandbox なしの再試行はしない。
 * Turn a launch failure into a typed fixed-message error (or return it unchanged). Raw text (with
 * paths) stays server-side only; there is never a retry without the sandbox.
 */
function toTypedLaunchError(error: unknown, sandbox: boolean): unknown {
  if (sandbox && isBrowserSandboxUnavailableError(error)) {
    logger.warn("[launchChromium] The Chromium sandbox could not be started", {
      error: (error as Error).message,
    });
    return new BrowserSandboxUnavailableError({ cause: error });
  }
  if (isBrowserMissingError(error)) {
    logger.warn("[launchChromium] Browser executable is missing", {
      error: (error as Error).message,
    });
    return new BrowserNotInstalledError({ cause: error });
  }
  return toLaunchFailed(error, "Chromium could not be started");
}

/**
 * 起動に関わる想定外の失敗を固定文言にする（SEC L-2）。raw は server-side log にだけ残し、`cause` に保持する。
 * Turn any other launch-related failure into the fixed message (SEC L-2); raw text goes to the
 * server-side log only and is kept in `cause`.
 */
function toLaunchFailed(error: unknown, what: string): BrowserLaunchFailedError {
  logger.warn(`[launchChromium] ${what}`, {
    error: error instanceof Error ? error.message : String(error),
  });
  return new BrowserLaunchFailedError({ cause: error });
}

/**
 * 起動する実行ファイルと環境を呼び出し元が変えることを拒否する。別の実行ファイルは Playwright が付ける引数
 * （proxy・sandbox）を前提にできず、`env` は Chromium の挙動（`HTTP_PROXY` など）を変えられる。使われていない
 * 経路を閉じておく。
 * Refuse a caller-chosen executable or environment: another executable cannot be assumed to honour the
 * proxy and sandbox switches, and `env` changes Chromium's behaviour (`HTTP_PROXY`, ...). Neither is used
 * anywhere, so the paths stay closed.
 */
function assertNoLauncherOverrides(options?: LaunchOptions): void {
  if (options?.channel !== undefined) {
    throw new Error("launchChromium: callers may not set channel (use the build parameter)");
  }
  if (options?.executablePath !== undefined) {
    throw new Error("launchChromium: callers may not set executablePath");
  }
  if (options?.env !== undefined) {
    throw new Error("launchChromium: callers may not set env");
  }
  if ((options?.args ?? []).some((arg) => LAUNCHER_OVERRIDE_ARG.test(arg))) {
    throw new Error("launchChromium: callers may not replace a child process executable (args)");
  }
}

/**
 * 検査プロキシを起動する。失敗の文言（path・socket 名を含みうる）は固定文言にする（SEC L-2）。
 * Start the egress guard proxy; a failure (its text can carry paths or socket names) becomes the fixed message (SEC L-2).
 */
async function startEgressGuardProxy(): Promise<string> {
  try {
    return await getEgressGuardProxyServer();
  } catch (error) {
    throw toLaunchFailed(error, "The egress guard proxy could not be started");
  }
}

/**
 * full ビルドだけの引数。feature の一覧は launchChromium だけが作る（呼び出し元の `--enable-features` /
 * `--disable-features` は両ビルドで拒否する）。`CDPScreenshotNewSurface` は Playwright が付ける既定で、
 * `PLAYWRIGHT_LEGACY_SCREENSHOT` が設定されているときは Playwright に合わせて付けない。
 * Arguments of the full build only. Only launchChromium builds the feature lists (a caller's `--enable-features` /
 * `--disable-features` is refused for both builds). `CDPScreenshotNewSurface` is Playwright's default, left out when
 * `PLAYWRIGHT_LEGACY_SCREENSHOT` is set, as Playwright does.
 */
function fullBuildArgs(): string[] {
  const enabled = ["NetworkServiceSandbox"];
  if (!process.env.PLAYWRIGHT_LEGACY_SCREENSHOT) enabled.push("CDPScreenshotNewSurface");
  const disabled = [...PLAYWRIGHT_DEFAULT_DISABLED_FEATURES, ...FULL_BUILD_DISABLED_FEATURES];
  return [
    `--enable-features=${enabled.join(",")}`,
    `--disable-features=${disabled.join(",")}`,
    ...FULL_BUILD_ENDPOINT_ARGS,
  ];
}

/**
 * 検査プロキシ・起動する実行ファイルを呼び出し元が変えることを拒否する / Refuse caller options that would change the
 * proxy or the launched executable.
 */
function assertGuardNotOverridden(options?: LaunchOptions): void {
  assertNoLauncherOverrides(options);
  if (options?.proxy !== undefined) {
    throw new Error("launchChromium: callers must not set a proxy (the egress guard owns it)");
  }
  if (options?.ignoreDefaultArgs !== undefined && options.ignoreDefaultArgs !== false) {
    // true / 配列はプロキシ引数を消せる / true or a list can drop the proxy switches
    throw new Error(
      "launchChromium: ignoreDefaultArgs is not allowed (the egress guard needs them)"
    );
  }
  const overriding = (options?.args ?? []).find((arg) => GUARD_OVERRIDE_ARG.test(arg));
  if (overriding !== undefined) {
    throw new Error(
      "launchChromium: args may not override the proxy, host resolver or WebRTC policy"
    );
  }
}

/** full のときだけ channel chromium / `channel: "chromium"` only for the full build */
function buildChannelOption(build: ChromiumBuild): Pick<LaunchOptions, "channel"> {
  return build === "full" ? { channel: "chromium" } : {};
}

/** full のときだけ feature と endpoint の引数を足す / Add the feature and endpoint switches only for the full build */
function buildArgs(callerArgs: readonly string[], build: ChromiumBuild): string[] {
  return build === "full" ? [...callerArgs, ...fullBuildArgs()] : [...callerArgs];
}

/**
 * `REFTRIX_SOFTWARE_WEBGL=off` のとき、全ブラウザに SwiftShader を禁じ GPU sandbox の失敗を fatal にする引数を足す
 * （ADR-0058 Amendment 7）。GPU のある host で hardware の WebGL を使うブラウザはそのまま WebGL を使え、それ以外
 * （GPU 引数なしの起動、使える GPU の無い host）は WebGL なしで GPU process も sandbox の中になる。sandbox を
 * 切っている間は足さない。呼び出し元が既に付けていれば重ねない。
 * Under `REFTRIX_SOFTWARE_WEBGL=off`, add to every browser the args that forbid SwiftShader and make a GPU-sandbox
 * failure fatal (ADR-0058 Amendment 7): browsers using hardware WebGL on a GPU host keep it; others (launches
 * without GPU args, hosts without a usable GPU) get no WebGL with a sandboxed GPU process. Not added while the
 * sandbox is off; not repeated when the caller already passed them.
 */
export function softwareWebglPolicyArgs(
  callerArgs: readonly string[],
  sandbox: boolean,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (!sandbox || parseSoftwareWebgl(env) !== "off") return [];
  return NO_WEBGL_SANDBOXED_ARGS.filter((a) => !callerArgs.includes(a));
}

/**
 * 検査プロキシを強制した起動オプションを作る / Build launch options that force the guard proxy.
 * `bypass: "<-loopback>"` で loopback も必ずプロキシを通す (Playwright の env による無効化も効かない)。
 * `bypass: "<-loopback>"` sends loopback through the proxy too, regardless of Playwright's env opt-out.
 */
export async function buildGuardedLaunchOptions(
  options?: LaunchOptions,
  build: ChromiumBuild = "headless-shell"
): Promise<LaunchOptions> {
  assertGuardNotOverridden(options);
  const sandbox = resolveChromiumSandbox(options);
  const server = await startEgressGuardProxy();
  return {
    ...options,
    ...buildChannelOption(build),
    args: [
      ...buildArgs(options?.args ?? [], build),
      ...softwareWebglPolicyArgs(options?.args ?? [], sandbox),
      ...EGRESS_GUARD_ARGS,
    ],
    chromiumSandbox: sandbox,
    proxy: { server, bypass: "<-loopback>" },
  };
}

/**
 * Launch Chromium. On a browser-missing failure, throws BrowserNotInstalledError
 * (fixed message, no raw Playwright text); any other launch failure throws BrowserLaunchFailedError.
 */
export async function launchChromium(
  options?: LaunchOptions,
  build: ChromiumBuild = "headless-shell"
): Promise<Browser> {
  const guarded = await buildGuardedLaunchOptions(options, build);
  try {
    // import() の失敗（path を含みうる）も起動の失敗として固定文言にする / an import() failure is a launch failure too
    const { chromium } = await import("playwright");
    return await chromium.launch(guarded);
  } catch (error) {
    throw toTypedLaunchError(error, guarded.chromiumSandbox === true);
  }
}
