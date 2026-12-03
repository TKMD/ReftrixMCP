// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * robots.txt の fetch_error の原因 (detail) が型付き失敗・McpError の data・client 文言へ渡ること
 * (task 01a22540 / TPA M-01)。旧い payload (detail 無し) は今まで通り読める。
 *
 * The cause (detail) of a robots.txt fetch_error reaches the typed failure, the McpError data and the
 * client text; an old payload without a detail still reads as before.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as CoreModule from "@reftrixmcp/core";

const { robotsCheck } = vi.hoisted(() => ({ robotsCheck: vi.fn() }));

vi.mock("@reftrixmcp/core", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreModule>()),
  isUrlAllowedByRobotsTxt: robotsCheck,
}));

import { ROBOTS_FETCH_ERROR_DETAILS } from "@reftrixmcp/core";
import {
  JOB_FAILURE_WIRE_PREFIX_V1,
  JobFailureError,
  type JobFailure,
  ROBOTS_FETCH_ERROR_DETAIL_VALUES,
  decodeJobFailureWire,
  encodeJobFailure,
  robotsBlockedFailure,
} from "../../src/utils/job-failure";
import { renderJobFailureForClient } from "../../src/utils/sanitize-error";
import { pageIngestAdapter } from "../../src/services/page-ingest-adapter";
import { McpError } from "../../src/utils/errors";

const URL_ = "https://webflow.example/";
const DOMAIN = "https://webflow.example";

describe("robots fetch_error detail: typed failure and client text", () => {
  it("the job-failure detail set equals the core set", () => {
    expect([...ROBOTS_FETCH_ERROR_DETAIL_VALUES]).toEqual([...ROBOTS_FETCH_ERROR_DETAILS]);
  });

  it.each([...ROBOTS_FETCH_ERROR_DETAILS])(
    "fetch_error + %s survives the wire and is shown in the client text",
    (detail) => {
      const failure = robotsBlockedFailure(URL_, DOMAIN, "fetch_error", detail);
      expect(failure).toEqual({
        code: "ROBOTS_BLOCKED",
        url: URL_,
        domain: DOMAIN,
        reason: "fetch_error",
        detail,
      });
      const decoded = decodeJobFailureWire(encodeJobFailure(failure));
      expect(decoded).toEqual(failure);
      expect(renderJobFailureForClient(failure)).toContain(
        `(domain: ${DOMAIN}, reason: fetch_error (${detail})).`
      );
    }
  );

  it("a detail is dropped when the reason is not fetch_error, or when it is not a known value", () => {
    expect(robotsBlockedFailure(URL_, DOMAIN, "disallowed", "timeout")).toEqual({
      code: "ROBOTS_BLOCKED",
      url: URL_,
      domain: DOMAIN,
      reason: "disallowed",
    });
    expect(robotsBlockedFailure(URL_, DOMAIN, "fetch_error", "boom: ECONNRESET")).toEqual({
      code: "ROBOTS_BLOCKED",
      url: URL_,
      domain: DOMAIN,
      reason: "fetch_error",
    });
  });

  it("an old payload without a detail decodes and renders the unchanged text", () => {
    const wire = `${JOB_FAILURE_WIRE_PREFIX_V1} {"code":"ROBOTS_BLOCKED","url":"${URL_}","domain":"${DOMAIN}","reason":"fetch_error"}`;
    const decoded = decodeJobFailureWire(wire);
    expect(decoded).toEqual({
      code: "ROBOTS_BLOCKED",
      url: URL_,
      domain: DOMAIN,
      reason: "fetch_error",
    });
    expect(renderJobFailureForClient(decoded ?? { code: "INTERNAL_ERROR" })).toBe(
      `Blocked by robots.txt: ${URL_} (domain: ${DOMAIN}, reason: fetch_error). ` +
        `Use respect_robots_txt: false to override. ` +
        `Note: Overriding robots.txt may have legal implications depending on jurisdiction (e.g., EU DSM Directive Article 4).`
    );
  });

  it("an unknown future detail on read does not fail the parse and is not shown to the client", () => {
    const wire = `${JOB_FAILURE_WIRE_PREFIX_V1} {"code":"ROBOTS_BLOCKED","url":"${URL_}","domain":"${DOMAIN}","reason":"fetch_error","detail":"future_cause"}`;
    const decoded = decodeJobFailureWire(wire);
    expect(decoded).toMatchObject({ code: "ROBOTS_BLOCKED", reason: "fetch_error" });
    const text = renderJobFailureForClient(decoded ?? { code: "INTERNAL_ERROR" });
    expect(text).toContain(`(domain: ${DOMAIN}, reason: fetch_error).`);
    expect(text).not.toContain("future_cause");
  });

  it("the write side stays strict: an unknown detail is not encoded", () => {
    const failure: JobFailure = {
      code: "ROBOTS_BLOCKED",
      url: URL_,
      domain: DOMAIN,
      reason: "fetch_error",
      detail: "future_cause",
    };
    expect(decodeJobFailureWire(encodeJobFailure(failure))).toEqual({ code: "INTERNAL_ERROR" });
    expect(new JobFailureError(failure).failure).toEqual({ code: "INTERNAL_ERROR" });
  });

  it("a wire detail outside the read charset, or with a reason other than fetch_error, is rejected", () => {
    const bad = `${JOB_FAILURE_WIRE_PREFIX_V1} {"code":"ROBOTS_BLOCKED","url":"${URL_}","domain":"${DOMAIN}","reason":"fetch_error","detail":"fetch failed: ECONNRESET"}`;
    expect(decodeJobFailureWire(bad)).toEqual({ code: "INTERNAL_ERROR" });
    const wrongReason = `${JOB_FAILURE_WIRE_PREFIX_V1} {"code":"ROBOTS_BLOCKED","url":"${URL_}","domain":"${DOMAIN}","reason":"disallowed","detail":"timeout"}`;
    expect(decodeJobFailureWire(wrongReason)).toEqual({ code: "INTERNAL_ERROR" });
  });
});

describe("robots fetch_error detail: the ingest McpError", () => {
  beforeEach(() => robotsCheck.mockReset());

  it("carries the detail in data and in the message", async () => {
    robotsCheck.mockResolvedValue({
      allowed: false,
      domain: DOMAIN,
      cached: false,
      reason: "fetch_error",
      detail: "transport",
    });
    const error = await pageIngestAdapter.ingest({ url: URL_ }).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(McpError);
    const mcp = error as McpError;
    expect(mcp.details).toEqual({ domain: DOMAIN, reason: "fetch_error", detail: "transport" });
    expect(mcp.message).toContain("reason: fetch_error (transport)");
  });

  it("has no detail key for a disallowed block", async () => {
    robotsCheck.mockResolvedValue({
      allowed: false,
      domain: DOMAIN,
      cached: false,
      reason: "disallowed",
    });
    const error = (await pageIngestAdapter.ingest({ url: URL_ }).then(
      () => null,
      (e: unknown) => e
    )) as McpError;
    expect(error.details).toEqual({ domain: DOMAIN, reason: "disallowed" });
    expect(error.message).toContain("reason: disallowed).");
  });
});
