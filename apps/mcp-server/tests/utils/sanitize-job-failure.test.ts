// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * clientFailureFromReason (text) — the client-facing failure reason of an async job
 * (page.getJobStatus, single and batch). BullMQ's `failedReason` is the raw worker error
 * (launch, Prisma, Playwright ...); only fixed messages / identifiers may reach the client (CWE-209).
 */
import { describe, expect, it } from "vitest";
import { clientFailureFromReason } from "../../src/utils/sanitize-error";

const failureText = (reason: string | null | undefined): string | null =>
  clientFailureFromReason(reason)?.text ?? null;
import { BROWSER_MISSING_MESSAGE } from "../../src/utils/browser-missing";
import { BROWSER_SANDBOX_UNAVAILABLE_MESSAGE } from "../../src/utils/browser-sandbox";
import { BROWSER_LAUNCH_FAILED_MESSAGE } from "../../src/utils/browser-launch-error";

const RAW_PRISMA =
  "\nInvalid `prisma.webPage.update()` invocation in\napps/mcp-server/src/workers/page-analyze-worker.ts:812:31\n\n" +
  "Unique constraint failed on the fields: (`url`, `usage_scope`) in table web_pages";
const RAW_PLAYWRIGHT =
  "page.goto: net::ERR_CONNECTION_REFUSED at https://internal.corp.example/admin\n" +
  'Call log:\n  - navigating to "https://internal.corp.example/admin"\n  at node_modules/playwright-core/lib/client/page.js:55';
const RAW_LAUNCH =
  "browserType.launch: Target closed\nBrowser logs:\n<launching> /home/u/.cache/ms-playwright/chromium/chrome --proxy-server=http://127.0.0.1:40607";
const RAW_DB_DOWN = "Can't reach database server at `localhost:26432`";

const LEAK = [
  /\/home\//,
  /prisma\./i,
  /web_pages/,
  /usage_scope/,
  /ms-playwright/,
  /Call log/,
  /internal\.corp/,
  /127\.0\.0\.1/,
  /26432/,
  /Browser logs/,
];

describe("failureText", () => {
  it.each([
    ["a raw Prisma message with paths and column names", RAW_PRISMA],
    ["a raw Playwright navigation message with a URL and paths", RAW_PLAYWRIGHT],
    ["a raw launch failure with the command line", RAW_LAUNCH],
    ["a raw database connection failure with the port", RAW_DB_DOWN],
  ])("never lets %s through", (_name, raw) => {
    const out = failureText(raw);
    expect(out).not.toBeNull();
    for (const re of LEAK) expect(out as string).not.toMatch(re);
    expect((out as string).length).toBeLessThan(80);
  });

  it("returns null for null / undefined / empty", () => {
    expect(failureText(null)).toBeNull();
    expect(failureText(undefined)).toBeNull();
  });

  it("no longer reads the T4 enum (legacy reader removed, ADR-0060 Amendment 1): generic text, no phase", () => {
    expect(failureText("worker_restart_during_inflight_phase_3")).toBe(
      "An internal error occurred"
    );
  });

  it.each([
    BROWSER_MISSING_MESSAGE,
    BROWSER_SANDBOX_UNAVAILABLE_MESSAGE,
    BROWSER_LAUNCH_FAILED_MESSAGE,
    "Timed out waiting for a browser context lease",
    "The shared browser page was closed because GPU memory ran out. Retry later.",
    "analysis_pipeline_interrupted",
    "vision_unload_timeout",
    "Operation timed out",
    "Navigation failed (net::ERR_NAME_NOT_RESOLVED)",
    "Network timeout during layout analysis",
  ])("an old-format (non-wire) string %j is the generic text, never echoed", (stored) => {
    expect(failureText(stored)).toBe("An internal error occurred");
  });
});
