// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Typed job failure codec (ADR-0060): wire format round trip, strict rejection, total decoder.
 * 型付きジョブ失敗コードの codec: 往復、strict な拒否、throw しない decoder。
 */
import { describe, expect, it } from "vitest";
import {
  JOB_FAILURE_CODES,
  JOB_FAILURE_WIRE_MAX_LENGTH,
  JOB_FAILURE_WIRE_PREFIX_V1,
  JobFailureError,
  attachJobFailure,
  classifyError,
  decodeJobFailureWire,
  encodeJobFailure,
  getAttachedJobFailure,
  classifyRawError,
  robotsBlockedFailure,
  normalizeProgress,
  toJobFailureError,
  type JobFailure,
} from "../../src/utils/job-failure";
import {
  clientFailureFromReason,
  decodeJobFailure,
  renderJobFailureForClient,
  sanitizeErrorMessage,
} from "../../src/utils/sanitize-error";
import { McpError, ErrorCode } from "../../src/utils/errors";
import { BrowserSandboxUnavailableError } from "../../src/utils/browser-sandbox";

const SAMPLES: JobFailure[] = [
  { code: "NO_RESPONSE" },
  { code: "PAGE_LOAD_TIMEOUT" },
  { code: "NAVIGATION_FAILED", netErr: "ERR_NAME_NOT_RESOLVED" },
  { code: "BLOCKED_URL" },
  {
    code: "ROBOTS_BLOCKED",
    url: "https://example.com/a?b=1",
    domain: "example.com",
    reason: "disallowed",
  },
  { code: "INGEST_REJECTED", mcpCode: "FORBIDDEN" },
  { code: "FETCH_HTML_FAILED" },
  { code: "BROWSER_NOT_INSTALLED" },
  { code: "BROWSER_SANDBOX_UNAVAILABLE" },
  { code: "BROWSER_LAUNCH_FAILED" },
  { code: "BROWSER_BUSY" },
  { code: "BROWSER_VRAM_CAP" },
  { code: "WORKER_RESTART_DURING_PROCESSING", progress: 42 },
  { code: "WORKER_RESTART_BEFORE_PROCESSING" },
  { code: "WORKER_STARTUP_RESTART_BEFORE_PROCESSING" },
  { code: "WORKER_STARTUP_RESTART_DURING_PROCESSING", progress: 7 },
  { code: "WORKER_RESTART_DURING_BACKFILL", progress: 95 },
  { code: "WORKER_RESTART_BEFORE_BACKFILL" },
  { code: "ORPHANED_ACTIVE_JOB_CLEANED_UP" },
  { code: "JOB_STALLED" },
  { code: "INVALID_JOB_DATA" },
  { code: "DATABASE_ERROR", prismaCode: "P2002" },
  { code: "DATABASE_ERROR" },
  { code: "TIMEOUT" },
  { code: "NETWORK_ERROR" },
  { code: "NOT_FOUND" },
  { code: "INTERNAL_ERROR" },
];

const INTERNAL_TEXT = "An internal error occurred";
const P = JOB_FAILURE_WIRE_PREFIX_V1;

describe("job failure codec: round trip", () => {
  it("every code has at least one sample (the list is exhaustive)", () => {
    const covered = new Set<string>(SAMPLES.map((s) => s.code));
    for (const code of JOB_FAILURE_CODES) {
      expect(covered.has(code)).toBe(true);
    }
  });

  it.each(SAMPLES.map((s) => [s.code, s] as const))("encode then decode keeps %s", (_c, sample) => {
    const wire = encodeJobFailure(sample);
    expect(wire.startsWith(`${P} {`)).toBe(true);
    expect(wire).not.toContain("\n");
    expect(decodeJobFailureWire(wire)).toEqual(sample);
    expect(decodeJobFailure(wire)).toEqual(sample);
  });

  it("JobFailureError.message is the wire string and keeps the cause", () => {
    const cause = new Error("raw /home/x");
    const err = new JobFailureError({ code: "TIMEOUT" }, { cause });
    expect(err.message).toBe(encodeJobFailure({ code: "TIMEOUT" }));
    expect(err.cause).toBe(cause);
    expect(err.failure).toEqual({ code: "TIMEOUT" });
    expect(err.stack ?? "").not.toContain("raw /home/x");
  });
});

describe("job failure codec: fail closed to INTERNAL_ERROR", () => {
  const bad: Array<[string, string]> = [
    ["unknown code", `${P} {"code":"NOPE"}`],
    ["unknown key", `${P} {"code":"TIMEOUT","extra":1}`],
    ["__proto__ key", `${P} {"code":"TIMEOUT","__proto__":{"x":1}}`],
    ["unknown version", `RFX_JOB_FAILURE_V2 {"code":"TIMEOUT"}`],
    ["prefix only", P],
    ["prefix and space only", `${P} `],
    ["not json", `${P} {nope`],
    ["json array", `${P} []`],
    [
      "oversize",
      `${P} {"code":"ROBOTS_BLOCKED","url":"${"a".repeat(JOB_FAILURE_WIRE_MAX_LENGTH)}"}`,
    ],
    [
      "newline in url",
      `${P} {"code":"ROBOTS_BLOCKED","url":"https://x\\ny","domain":"x","reason":"r"}`,
    ],
    [
      "space in url",
      `${P} {"code":"ROBOTS_BLOCKED","url":"https://x y","domain":"x","reason":"r"}`,
    ],
    ["bad progress", `${P} {"code":"WORKER_RESTART_DURING_PROCESSING","progress":101}`],
    ["fractional progress", `${P} {"code":"WORKER_RESTART_DURING_PROCESSING","progress":1.5}`],
    ["bad netErr", `${P} {"code":"NAVIGATION_FAILED","netErr":"ERR_x y"}`],
    ["bad prisma code", `${P} {"code":"DATABASE_ERROR","prismaCode":"P22"}`],
    [
      "removed legacy code over the wire",
      `${P} {"code":"LEGACY_CLIENT_SAFE_TEXT","text":"secret /home/x"}`,
    ],
    ["removed T4 code over the wire", `${P} {"code":"ANALYSIS_PIPELINE_INTERRUPTED"}`],
    [
      "removed backfill code over the wire",
      `${P} {"code":"BACKFILL_FAILURE","reason":"vision_unload_timeout"}`,
    ],
  ];
  it.each(bad)("%s", (_n, wire) => {
    expect(decodeJobFailure(wire)).toEqual({ code: "INTERNAL_ERROR" });
    expect(clientFailureFromReason(wire)).toEqual({ text: INTERNAL_TEXT, code: "INTERNAL_ERROR" });
  });

  it("encode never emits a removed / invalid / oversize failure", () => {
    const legacy = { code: "LEGACY_CLIENT_SAFE_TEXT", text: "x" } as unknown as JobFailure;
    expect(decodeJobFailureWire(encodeJobFailure(legacy))).toEqual({ code: "INTERNAL_ERROR" });
    const invalid = { code: "WORKER_RESTART_DURING_PROCESSING", progress: 1.5 } as JobFailure;
    expect(decodeJobFailureWire(encodeJobFailure(invalid))).toEqual({ code: "INTERNAL_ERROR" });
    const huge = {
      code: "ROBOTS_BLOCKED",
      url: `https://x/${'"'.repeat(2000)}`,
      domain: "x",
      reason: "r",
    } as JobFailure;
    expect(encodeJobFailure(huge).length).toBeLessThanOrEqual(JOB_FAILURE_WIRE_MAX_LENGTH);
  });

  it("the decoder never throws for 1000 pseudo-random strings and known raw errors", () => {
    let seed = 12345;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const alphabet = `RFX_JOB_FAILURE_V1 {}[]":,\\\n\u0000abcXYZ09_ /(`;
    const inputs: string[] = [
      "Unique constraint failed on the fields: (`url`)",
      "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5432/\nCall log:",
      "Executable doesn't exist at /home/u/.cache/ms-playwright/chromium",
      "__proto__",
      "constructor",
    ];
    for (let i = 0; i < 1000; i++) {
      let s = rnd() % 3 === 0 ? `${P} ` : "";
      const len = rnd() % 60;
      for (let j = 0; j < len; j++) s += alphabet[rnd() % alphabet.length];
      inputs.push(s);
    }
    for (const input of inputs) {
      expect(() => decodeJobFailure(input)).not.toThrow();
      const text = clientFailureFromReason(input)?.text ?? "";
      expect(text).not.toContain("/home/");
      expect(text).not.toContain("localhost");
      expect(text).not.toContain("`url`");
    }
  });

  it("empty / nullish reasons have no client failure", () => {
    expect(clientFailureFromReason("")).toBeNull();
    expect(clientFailureFromReason(null)).toBeNull();
    expect(clientFailureFromReason(undefined)).toBeNull();
  });
});

describe("job failure codec: classification is total", () => {
  it("maps raw errors to categories without carrying the raw text", () => {
    const prisma = Object.assign(new Error("Unique constraint failed on `url`"), { code: "P2002" });
    expect(toJobFailureError(prisma).failure).toEqual({
      code: "DATABASE_ERROR",
      prismaCode: "P2002",
    });
    expect(toJobFailureError(new Error("Network timeout during layout")).failure.code).toBe(
      "TIMEOUT"
    );
    expect(toJobFailureError(new Error("connect ECONNREFUSED 127.0.0.1:27379")).failure.code).toBe(
      "NETWORK_ERROR"
    );
    expect(toJobFailureError(new Error("record not found")).failure.code).toBe("NOT_FOUND");
    expect(toJobFailureError(new Error("boom /home/x")).failure.code).toBe("INTERNAL_ERROR");
    expect(toJobFailureError("string").failure.code).toBe("INTERNAL_ERROR");
    expect(toJobFailureError(null).failure.code).toBe("INTERNAL_ERROR");
    expect(toJobFailureError(new BrowserSandboxUnavailableError()).failure.code).toBe(
      "BROWSER_SANDBOX_UNAVAILABLE"
    );
  });

  it("keeps the raw error as cause and never leaks it into message", () => {
    const raw = new Error("Invalid `prisma.x()` in /home/x/y.ts localhost:26432");
    const wrapped = toJobFailureError(raw);
    expect(wrapped.cause).toBe(raw);
    expect(wrapped.message).not.toContain("/home/");
    expect(wrapped.message).not.toContain("26432");
  });

  it("returns an existing JobFailureError unchanged and honours an attached failure", () => {
    const err = new JobFailureError({ code: "FETCH_HTML_FAILED" });
    expect(toJobFailureError(err)).toBe(err);
    const mcp = attachJobFailure(new McpError(ErrorCode.FORBIDDEN, "x"), { code: "BLOCKED_URL" });
    expect(getAttachedJobFailure(mcp)).toEqual({ code: "BLOCKED_URL" });
    expect(classifyError(mcp)).toEqual({ code: "BLOCKED_URL" });
    expect(Object.keys(mcp)).not.toContain("failure");
  });

  it("does not throw on hostile inputs", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
      }
    );
    expect(toJobFailureError(hostile).failure.code).toBe("INTERNAL_ERROR");
  });

  it("is total even when instanceof itself throws (getPrototypeOf trap)", () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap");
        },
      }
    );
    expect(toJobFailureError(hostile).failure.code).toBe("INTERNAL_ERROR");
    expect(classifyError(hostile)).toEqual({ code: "INTERNAL_ERROR" });
    expect(classifyRawError(hostile)).toEqual({ code: "INTERNAL_ERROR" });
    expect(sanitizeErrorMessage(hostile)).toBe("An internal error occurred");
  });

  it("classifyRawError ignores an attached failure; sanitizeErrorMessage renders a JobFailureError's failure", () => {
    const mcp = attachJobFailure(new McpError(ErrorCode.FORBIDDEN, "x"), { code: "BLOCKED_URL" });
    expect(classifyRawError(mcp).code).toBe("INTERNAL_ERROR");
    expect(sanitizeErrorMessage(new JobFailureError({ code: "FETCH_HTML_FAILED" }))).toBe(
      "Failed to fetch HTML content"
    );
  });

  it("robots params outside the schema fall back to a params-less fixed failure", () => {
    expect(robotsBlockedFailure("https://example.com/a", "example.com", "disallowed")).toEqual({
      code: "ROBOTS_BLOCKED",
      url: "https://example.com/a",
      domain: "example.com",
      reason: "disallowed",
    });
    const fallback: JobFailure = { code: "INGEST_REJECTED", mcpCode: "ROBOTS_TXT_BLOCKED" };
    expect(robotsBlockedFailure("https://example.com/ü", "example.com", "disallowed")).toEqual(
      fallback
    );
    expect(robotsBlockedFailure("https://x/a", "ex,ample", "disallowed")).toEqual(fallback);
    expect(robotsBlockedFailure("https://x/a", "example.com", "any reason (x)")).toEqual(fallback);
    expect(robotsBlockedFailure(`https://x/${"a".repeat(2100)}`, "x", "disallowed")).toEqual(
      fallback
    );
    expect(renderJobFailureForClient(fallback)).toBe("Ingest rejected (ROBOTS_TXT_BLOCKED)");
  });

  it("normalizeProgress clamps to an integer 0..100", () => {
    expect(normalizeProgress(42.6)).toBe(43);
    expect(normalizeProgress(-3)).toBe(0);
    expect(normalizeProgress(1e9)).toBe(100);
    expect(normalizeProgress(Number.NaN)).toBe(0);
    expect(normalizeProgress(undefined)).toBe(0);
  });
});

describe("renderer", () => {
  it("renders a removed code (malformed input) generically", () => {
    const removed = { code: "BACKFILL_FAILURE", reason: "localhost" } as unknown as JobFailure;
    expect(renderJobFailureForClient(removed)).toBe(INTERNAL_TEXT);
  });
  it("renders a prisma code through the table and unknown codes generically", () => {
    expect(renderJobFailureForClient({ code: "DATABASE_ERROR", prismaCode: "P2002" })).toBe(
      "A record with this value already exists"
    );
    expect(renderJobFailureForClient({ code: "DATABASE_ERROR", prismaCode: "P9999" })).toBe(
      "Database operation failed"
    );
  });
  it("renders a malformed failure as the internal message", () => {
    expect(renderJobFailureForClient({ code: "__proto__" } as unknown as JobFailure)).toBe(
      INTERNAL_TEXT
    );
  });
});
