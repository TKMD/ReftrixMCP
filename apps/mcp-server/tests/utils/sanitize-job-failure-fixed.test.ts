// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Client text of every known failed-job producer stays byte-identical (ADR-0060). The expected values
 * are literals on purpose: a change of one character is an API change.
 * 既知の全生産者の client 文言は byte 一致のまま（literal で固定、1 文字の変更も API 変更）。
 */
import { describe, expect, it } from "vitest";
import { FAILED_KNOWN_REASONS } from "@reftrixmcp/core";
import {
  clientFailureFromReason,
  renderJobFailureForClient,
  toClientNavigationMessage,
} from "../../src/utils/sanitize-error";
import {
  JobFailureError,
  encodeJobFailure,
  toJobFailureError,
  type JobFailure,
} from "../../src/utils/job-failure";
import { toClientIngestError } from "../../src/services/page-ingest-adapter";
import { McpError, ErrorCode } from "../../src/utils/errors";
import { EMBEDDING_BACKFILL_FAILURE_REASONS } from "../../src/queues/embedding-backfill-queue";
import { BrowserSandboxUnavailableError } from "../../src/utils/browser-sandbox";
import { BrowserLaunchFailedError } from "../../src/utils/browser-launch-error";

const ROBOTS_TEXT =
  "Blocked by robots.txt: https://example.com/a?b=1 (domain: example.com, reason: disallowed). " +
  "Use respect_robots_txt: false to override. " +
  "Note: Overriding robots.txt may have legal implications depending on jurisdiction (e.g., EU DSM Directive Article 4).";
const MISSING_TEXT =
  "Browser for page crawling is not installed. Run: npx playwright@1.64.1 install chromium";
const SANDBOX_TEXT =
  "The Chromium sandbox could not be started on this host. Enable unprivileged user namespaces or run as a non-root user. An operator who accepts the risk can set REFTRIX_CHROMIUM_SANDBOX=false.";
const LAUNCH_TEXT =
  "The Chromium browser could not be started on this host. See the server log for details.";

const ROBOTS_FAILURE: JobFailure = {
  code: "ROBOTS_BLOCKED",
  url: "https://example.com/a?b=1",
  domain: "example.com",
  reason: "disallowed",
};

// [producer, typed failure, expected client text (literal)]
const PRODUCERS: Array<[string, JobFailure, string]> = [
  ["phase 0 no response", { code: "NO_RESPONSE" }, "No response received from page"],
  ["phase 0 timeout", { code: "PAGE_LOAD_TIMEOUT" }, "Page load timeout"],
  [
    "phase 0 net::ERR",
    { code: "NAVIGATION_FAILED", netErr: "ERR_CONNECTION_REFUSED" },
    "Navigation failed (net::ERR_CONNECTION_REFUSED)",
  ],
  ["phase 0 blocked url", { code: "BLOCKED_URL" }, "Navigation ended at a blocked URL"],
  ["phase 0 robots", ROBOTS_FAILURE, ROBOTS_TEXT],
  ["phase 0 fallback", { code: "FETCH_HTML_FAILED" }, "Failed to fetch HTML content"],
  ["browser missing", { code: "BROWSER_NOT_INSTALLED" }, MISSING_TEXT],
  ["browser sandbox", { code: "BROWSER_SANDBOX_UNAVAILABLE" }, SANDBOX_TEXT],
  ["browser launch", { code: "BROWSER_LAUNCH_FAILED" }, LAUNCH_TEXT],
  ["browser busy", { code: "BROWSER_BUSY" }, "Timed out waiting for a browser context lease"],
  [
    "browser vram cap",
    { code: "BROWSER_VRAM_CAP" },
    "The shared browser page was closed because GPU memory ran out. Retry later.",
  ],
  [
    "stall recovery (processing)",
    { code: "WORKER_RESTART_DURING_PROCESSING", progress: 42 },
    "Worker restarted during processing (progress: 42%). Job was orphaned and recovered by stall recovery.",
  ],
  [
    "stall recovery (never started)",
    { code: "WORKER_RESTART_BEFORE_PROCESSING" },
    "Worker restarted before processing started. Job was orphaned and recovered by stall recovery.",
  ],
  [
    "startup recovery (never started)",
    { code: "WORKER_STARTUP_RESTART_BEFORE_PROCESSING" },
    "Worker restarted before processing started. Job will be retried automatically.",
  ],
  [
    "startup recovery (processing)",
    { code: "WORKER_STARTUP_RESTART_DURING_PROCESSING", progress: 42 },
    "Worker restarted during processing (progress: 42%). Job orphaned at startup recovery.",
  ],
  [
    "startup recovery (backfill)",
    { code: "WORKER_RESTART_DURING_BACKFILL", progress: 95 },
    "Worker restarted during backfill (progress: 95%). Job orphaned at startup recovery.",
  ],
  [
    "startup recovery (backfill not completed)",
    { code: "WORKER_RESTART_BEFORE_BACKFILL" },
    "Worker restarted before backfill completed. Retrying automatically.",
  ],
  // These two degraded to the generic message before ADR-0060 and now have their own text.
  [
    "queue cleanup (was generic)",
    { code: "ORPHANED_ACTIVE_JOB_CLEANED_UP" },
    "Orphaned active job cleaned up",
  ],
  [
    "stall handler (was generic)",
    { code: "WORKER_RESTART_DURING_PROCESSING", progress: 10 },
    "Worker restarted during processing (progress: 10%). Job was orphaned and recovered by stall recovery.",
  ],
  ["BullMQ stall limit", { code: "JOB_STALLED" }, "Job stalled and was not recovered"],
  ["invalid job data", { code: "INVALID_JOB_DATA" }, "Job data failed validation"],
  [
    "ingest rejected",
    { code: "INGEST_REJECTED", mcpCode: "FORBIDDEN" },
    "Ingest rejected (FORBIDDEN)",
  ],
  [
    "prisma unique",
    { code: "DATABASE_ERROR", prismaCode: "P2002" },
    "A record with this value already exists",
  ],
  ["prisma other", { code: "DATABASE_ERROR" }, "Database operation failed"],
  ["timeout", { code: "TIMEOUT" }, "Operation timed out"],
  ["network", { code: "NETWORK_ERROR" }, "Network request failed"],
  ["not found", { code: "NOT_FOUND" }, "Resource not found"],
  ["internal", { code: "INTERNAL_ERROR" }, "An internal error occurred"],
];

describe("every producer's typed failure renders the pinned client text", () => {
  it.each(PRODUCERS)("%s", (_name, failure, expected) => {
    expect(renderJobFailureForClient(failure)).toBe(expected);
    // and survives the BullMQ wire (failedReason) unchanged
    expect(clientFailureFromReason(encodeJobFailure(failure))).toEqual({
      text: expected,
      code: failure.code,
    });
    expect(clientFailureFromReason(new JobFailureError(failure).message)?.text).toBe(expected);
  });
});

describe("toClientIngestError output is unchanged (literal pins)", () => {
  const inputs: Array<[string, unknown, string]> = [
    ["no response", new Error("No response received from page"), "No response received from page"],
    [
      "timeout",
      new Error("page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating"),
      "Page load timeout",
    ],
    [
      "net::ERR",
      new Error("page.goto: net::ERR_CONNECTION_REFUSED at https://internal.example/x\nCall log:"),
      "Navigation failed (net::ERR_CONNECTION_REFUSED)",
    ],
    [
      "untyped McpError",
      new McpError(ErrorCode.FORBIDDEN, "Navigation ended at a blocked URL"),
      "Ingest rejected (FORBIDDEN)",
    ],
    [
      "browser missing",
      new Error("Executable doesn't exist at /home/u/.cache/ms-playwright/x"),
      MISSING_TEXT,
    ],
    ["sandbox", new BrowserSandboxUnavailableError(), SANDBOX_TEXT],
    [
      "launch failed",
      new BrowserLaunchFailedError({ cause: new Error("raw /home/x") }),
      LAUNCH_TEXT,
    ],
    [
      "generic internal",
      new Error("Unique constraint failed on the fields: (`url`)"),
      "An internal error occurred",
    ],
    ["string", "something odd", "An internal error occurred"],
  ];
  it.each(inputs)("%s", (_name, error, expected) => {
    expect(toClientIngestError(error)).toBe(expected);
  });

  it("the shared navigation mapper keeps timeout / net::ERR and nothing else", () => {
    expect(toClientNavigationMessage("Timeout 5000ms exceeded")).toBe("Page load timeout");
    expect(toClientNavigationMessage("x net::ERR_ABORTED y")).toBe(
      "Navigation failed (net::ERR_ABORTED)"
    );
    expect(toClientNavigationMessage("Prisma exploded")).toBeNull();
  });
});

const INTERNAL = { text: "An internal error occurred", code: "INTERNAL_ERROR" };

describe("old-format strings stored before ADR-0060 decode to INTERNAL_ERROR (legacy reader removed)", () => {
  const legacy: Array<[string, string]> = [
    ["fixed ingest text", "Failed to fetch HTML content"],
    ["browser missing", MISSING_TEXT],
    ["net::ERR", "Navigation failed (net::ERR_NAME_NOT_RESOLVED)"],
    ["robots", ROBOTS_TEXT],
    [
      "stall recovery",
      "Worker restarted during processing (progress: 42%). Job was orphaned and recovered by stall recovery.",
    ],
    ["startup recovery", "Worker restarted before backfill completed. Retrying automatically."],
    ["category text", "Operation timed out"],
    ["prisma text", "A record with this value already exists"],
    ["legacy-only text", "Input validation failed"],
    ["raw keyword", "Network timeout during layout analysis"],
    ["raw internals", "Invalid `prisma.webPage.create()` in <redacted-path> at localhost:26432"],
    ["T4", "worker_restart_during_inflight_phase_3"],
  ];
  it.each(legacy)("%s", (_n, stored) => {
    const failure = clientFailureFromReason(stored);
    expect(failure).toEqual(INTERNAL);
    // no raw legacy text leaks (CWE-209)
    expect(failure?.text).not.toContain(stored);
  });

  it("the BullMQ stall literal is still mapped exactly", () => {
    expect(clientFailureFromReason("job stalled more than allowable limit")).toEqual({
      text: "Job stalled and was not recovered",
      code: "JOB_STALLED",
    });
  });

  it("a robots.txt message cannot smuggle extra text", () => {
    const smuggled = `${ROBOTS_TEXT}\nat <redacted-path>:1`;
    expect(clientFailureFromReason(smuggled)?.text).not.toContain("/home/");
  });
});

describe("enum identifiers are not passed through any more", () => {
  it.each([...EMBEDDING_BACKFILL_FAILURE_REASONS, "analysis_pipeline_interrupted"])(
    "turns the enum value %s into the generic message",
    (v) => {
      expect(clientFailureFromReason(v)).toEqual(INTERNAL);
    }
  );

  it("maps the FailedKnownReason values to INTERNAL_ERROR (no phase number leaks)", () => {
    for (const v of FAILED_KNOWN_REASONS) {
      expect(clientFailureFromReason(v)).toEqual(INTERNAL);
    }
  });

  it.each(["localhost", "deadbeefcafe", "a1b2c3d4e5f6a7b8", "internal_host", "some_secret_token"])(
    "turns the lowercase token %s into a generic message",
    (v) => {
      expect(clientFailureFromReason(v)?.text).toBe("An internal error occurred");
    }
  );
});

describe("raw errors never reach the wire message", () => {
  it("toJobFailureError output carries only the code", () => {
    const err = toJobFailureError(new Error("Invalid `prisma.x()` in <redacted-path> at db:26432"));
    expect(err.message).not.toMatch(/home|26432|prisma/);
    expect(clientFailureFromReason(err.message)?.text).toBe("An internal error occurred");
  });
});
