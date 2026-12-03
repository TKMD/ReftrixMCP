// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Generic browser launch failure and its fixed client message
 * ブラウザ起動失敗（欠如・sandbox 以外）と client 向け固定文言
 *
 * `chromium.launch()` の失敗（共有ライブラリ不足など）のエラー本文には、Playwright の `Browser logs`、
 * 起動コマンドライン全文、内部 path、proxy の port が含まれる（実 Docker で 4.8KB の実測）。`import("playwright")` や
 * 検査プロキシの起動の失敗にも path が入りうる。client には固定文言だけを返し（CWE-209）、raw は `cause` に
 * 保持して server-side log にだけ出す。
 *
 * A `chromium.launch()` failure (for example missing shared libraries) carries Playwright's `Browser
 * logs`, the full command line, internal paths and the proxy port (measured: 4.8KB in a real Docker
 * run); an `import("playwright")` or egress-proxy start failure can carry paths too. Clients get only
 * the fixed message (CWE-209); the raw error stays in `cause` and the server-side log.
 *
 * @module utils/browser-launch-error
 */

/**
 * client 向けの固定文言。path・コマンドライン・call log を含まない。"browser" を含めるのは、
 * 文言で分類する呼び出し元（page.analyze・responsive.capture・layout.ingest）がブラウザのエラーとして扱えるようにするため。
 * Fixed client message: no path, command line or call log. It contains "browser" so callers that
 * classify by message text (page.analyze, responsive.capture, layout.ingest) keep it a browser error.
 */
export const BROWSER_LAUNCH_FAILED_MESSAGE =
  "The Chromium browser could not be started on this host. See the server log for details.";

/** 上記以外の起動失敗で launchChromium() が投げる / Thrown by launchChromium() for any other launch failure */
export class BrowserLaunchFailedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(BROWSER_LAUNCH_FAILED_MESSAGE, options);
    this.name = "BrowserLaunchFailedError";
  }
}

/** 固定文言そのものも認識する（二重の sanitize で保つ）/ Also matches the fixed text (idempotent) */
export function isBrowserLaunchFailedError(error: unknown): boolean {
  if (error instanceof BrowserLaunchFailedError) return true;
  return error instanceof Error && error.message === BROWSER_LAUNCH_FAILED_MESSAGE;
}
