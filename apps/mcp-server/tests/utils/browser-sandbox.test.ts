// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-SEC-CHROMIUM-SANDBOX-003 — sandbox policy helpers and the client-facing message routes.
 */
import { describe, expect, it } from "vitest";
import {
  BROWSER_SANDBOX_UNAVAILABLE_MESSAGE,
  BrowserSandboxUnavailableError,
  CHROMIUM_SANDBOX_ENV,
  SANDBOX_DISABLING_ARG,
  isBrowserSandboxUnavailableError,
  isChromiumSandboxOptedOut,
} from "../../src/utils/browser-sandbox";
import {
  BROWSER_LAUNCH_FAILED_MESSAGE,
  BrowserLaunchFailedError,
} from "../../src/utils/browser-launch-error";
import { sanitizeErrorMessage } from "../../src/utils/sanitize-error";
import { toClientIngestError } from "../../src/services/page-ingest-adapter";

// Playwright 1.64.1 の実測 (root で実行) の抜粋 / excerpt measured with playwright-core 1.64.1 as root
const MEASURED =
  "browserType.launch: Target page, context or browser has been closed\n" +
  "Browser logs:\nChromium sandboxing failed!\n================================\n" +
  "To avoid the sandboxing issue, do either of the following:\n" +
  "  - (preferred): Configure your environment to support sandboxing\n" +
  "  - (alternative): Launch Chromium without sandbox using 'chromiumSandbox: false' option\n" +
  "Call log:\n  - <launching> /home/u/.cache/ms-playwright/chromium_headless_shell-1248/chrome";

describe("isChromiumSandboxOptedOut", () => {
  it("is true only for false (case and surrounding spaces ignored)", () => {
    expect(isChromiumSandboxOptedOut({ [CHROMIUM_SANDBOX_ENV]: "false" })).toBe(true);
    expect(isChromiumSandboxOptedOut({ [CHROMIUM_SANDBOX_ENV]: " FALSE " })).toBe(true);
  });
  it.each([undefined, "", "0", "no", "off", "true", "falsee"])(
    "is false for %j (fail closed)",
    (value) => {
      expect(isChromiumSandboxOptedOut({ [CHROMIUM_SANDBOX_ENV]: value })).toBe(false);
    }
  );
});

describe("SANDBOX_DISABLING_ARG", () => {
  it.each([
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--single-process",
    "--in-process-gpu",
    "-no-sandbox",
    "-single-process",
    "-in-process-gpu=1",
  ])("matches %s", (arg) => expect(SANDBOX_DISABLING_ARG.test(arg)).toBe(true));
  it.each(["--disable-setuid-sandbox", "--disable-gpu", "--use-angle=gl", "--no-first-run"])(
    "does not match %s",
    (arg) => expect(SANDBOX_DISABLING_ARG.test(arg)).toBe(false)
  );
});

describe("isBrowserSandboxUnavailableError", () => {
  it("recognises the measured Playwright text, Chromium's own text and the fixed message", () => {
    expect(isBrowserSandboxUnavailableError(new Error(MEASURED))).toBe(true);
    expect(isBrowserSandboxUnavailableError(new Error("No usable sandbox!"))).toBe(true);
    expect(
      isBrowserSandboxUnavailableError(
        new Error(
          "Failed to move to new namespace: PID namespaces supported, errno = Operation not permitted"
        )
      )
    ).toBe(true);
    expect(isBrowserSandboxUnavailableError(new BrowserSandboxUnavailableError())).toBe(true);
    expect(isBrowserSandboxUnavailableError(new Error(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE))).toBe(
      true
    );
  });
  it("does not match other launch failures", () => {
    expect(isBrowserSandboxUnavailableError(new Error("Target closed"))).toBe(false);
    expect(isBrowserSandboxUnavailableError(new Error("EPERM: Operation not permitted"))).toBe(
      false
    );
    expect(isBrowserSandboxUnavailableError("Chromium sandboxing failed")).toBe(false);
  });
});

describe("client routes", () => {
  it("sanitizeErrorMessage returns the fixed message, never the raw text", () => {
    const out = sanitizeErrorMessage(new Error(MEASURED));
    expect(out).toBe(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE);
    expect(out).not.toMatch(/\/home\/|ms-playwright|Call log/);
  });
  it("toClientIngestError returns the fixed message, never the raw text", () => {
    const out = toClientIngestError(
      new BrowserSandboxUnavailableError({ cause: new Error(MEASURED) })
    );
    expect(out).toBe(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE);
    expect(toClientIngestError(new Error(MEASURED))).toBe(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE);
  });
});

describe("client routes: a generic launch failure (SEC L-2)", () => {
  const RAW =
    "browserType.launch: Target closed\nBrowser logs:\n<launching> /home/u/.cache/ms-playwright/chromium/chrome --proxy-server=http://127.0.0.1:40607\nlibnspr4.so: cannot open shared object file";
  it("sanitizeErrorMessage and toClientIngestError return the fixed launch-failure message", () => {
    const err = new BrowserLaunchFailedError({ cause: new Error(RAW) });
    expect(sanitizeErrorMessage(err)).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    expect(toClientIngestError(err)).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    // the message is stable under a second sanitize pass
    expect(sanitizeErrorMessage(new Error(BROWSER_LAUNCH_FAILED_MESSAGE))).toBe(
      BROWSER_LAUNCH_FAILED_MESSAGE
    );
    expect(BROWSER_LAUNCH_FAILED_MESSAGE).not.toMatch(/\/home\/|ms-playwright|Call log|proxy/);
  });
});
