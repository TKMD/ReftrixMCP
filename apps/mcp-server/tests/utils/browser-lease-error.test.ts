// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Typed failures of the shared-browser lease (ADR-0058 Amendment 3, ADR-0060): BROWSER_BUSY / BROWSER_VRAM_CAP
 *
 * @module tests/utils/browser-lease-error.test
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  BROWSER_BUSY_MESSAGE,
  BROWSER_VRAM_CAP_MESSAGE,
  BrowserVramCapError,
  ContextLeaseTimeoutError,
  VRAM_CAP_ATTRIBUTION_WINDOW_MS,
  isBrowserVramCapError,
  isContextLeaseTimeoutError,
  isVramCapClosureFailure,
  markVramCapClosure,
  resetVramCapClosureForTests,
} from "../../src/utils/browser-lease-error";
import { classifyBrowserError } from "../../src/utils/job-failure";
import { renderJobFailureForClient as renderClient } from "../../src/utils/sanitize-error";
import { toIngestFailure, toClientIngestError } from "../../src/services/page-ingest-adapter";
import { shouldRetry } from "../../src/tools/page/handlers/retry-strategy";

describe("browser-lease-error", () => {
  beforeEach(() => resetVramCapClosureForTests());

  it("predicates match the class, and the fixed text (survives a second sanitize)", () => {
    expect(isContextLeaseTimeoutError(new ContextLeaseTimeoutError())).toBe(true);
    expect(isContextLeaseTimeoutError(new Error(BROWSER_BUSY_MESSAGE))).toBe(true);
    expect(isContextLeaseTimeoutError(new Error("other"))).toBe(false);
    expect(isBrowserVramCapError(new BrowserVramCapError())).toBe(true);
    expect(isBrowserVramCapError(new Error(BROWSER_VRAM_CAP_MESSAGE))).toBe(true);
    expect(isBrowserVramCapError("x")).toBe(false);
  });

  it("classifyBrowserError maps them to BROWSER_BUSY / BROWSER_VRAM_CAP", () => {
    expect(classifyBrowserError(new ContextLeaseTimeoutError())).toEqual({ code: "BROWSER_BUSY" });
    expect(classifyBrowserError(new BrowserVramCapError())).toEqual({ code: "BROWSER_VRAM_CAP" });
  });

  it("a lease timeout is not turned into PAGE_LOAD_TIMEOUT even though its text says 'timed out'", () => {
    const failure = toIngestFailure(new ContextLeaseTimeoutError());
    expect(failure).toEqual({ code: "BROWSER_BUSY" });
    expect(toClientIngestError(new ContextLeaseTimeoutError())).toBe(BROWSER_BUSY_MESSAGE);
  });

  it("client text is the fixed text for each code", () => {
    expect(renderClient({ code: "BROWSER_BUSY" })).toBe(BROWSER_BUSY_MESSAGE);
    expect(renderClient({ code: "BROWSER_VRAM_CAP" })).toBe(BROWSER_VRAM_CAP_MESSAGE);
  });

  it("a Playwright 'closed' failure right after a hard-cap closure is attributed to BROWSER_VRAM_CAP, outside the window it is not", () => {
    const closed = new Error("Target page, context or browser has been closed");
    expect(isVramCapClosureFailure(closed, 1_000)).toBe(false);
    markVramCapClosure(1_000);
    expect(isVramCapClosureFailure(closed, 1_000 + 5_000)).toBe(true);
    expect(isVramCapClosureFailure(new Error("net::ERR_FAILED"), 1_000 + 5_000)).toBe(false);
    expect(isVramCapClosureFailure(closed, 1_000 + VRAM_CAP_ATTRIBUTION_WINDOW_MS + 1)).toBe(false);
  });

  it("lease timeouts and VRAM-cap failures are not retried", () => {
    const config = { autoRetry: true, maxRetries: 3, retryOnlyOnNetworkError: false } as never;
    expect(shouldRetry(new ContextLeaseTimeoutError(), 0, config)).toBe(false);
    expect(shouldRetry(new BrowserVramCapError(), 0, config)).toBe(false);
  });
});
