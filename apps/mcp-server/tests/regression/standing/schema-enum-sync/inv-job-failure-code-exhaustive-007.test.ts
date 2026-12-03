// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (ADR-0060)
 *
 * (a) The job failure code set is one set: `JobFailureSchema` == the client renderer table == the code
 *     list in `
 * (b) No free-text code exists: the legacy reader and `LEGACY_CLIENT_SAFE_TEXT` were removed after the
 *     ADR-0060 window (Amendment 1), and a non-wire `failedReason` decodes to INTERNAL_ERROR.
 * (c) Every producer writes a typed failure: nothing passes `new Error(...)` to `moveToFailed`, and the
 *     processors' catch tails throw `toJobFailureError(...)`.
 * (d) The `ROBOTS_BLOCKED` detail set (the cause of a robots.txt fetch_error) is one set: the job-failure
 *     schema == `ROBOTS_FETCH_ERROR_DETAILS` in `@reftrixmcp/core` == the list in `mcp-tools-reference.md`.
 *
 * 失敗コードの集合は 1 つ / 自由文を運ぶ code は無い（legacy の読み取りは削除済み）/
 * 全生産者が型付き失敗を書く。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ROBOTS_FETCH_ERROR_DETAILS } from "@reftrixmcp/core";
import {
  JOB_FAILURE_CODES,
  JobFailureSchema,
  ROBOTS_FETCH_ERROR_DETAIL_VALUES,
  encodeJobFailure,
  knownRobotsFetchErrorDetail,
} from "../../../../src/utils/job-failure";
import { JOB_FAILURE_RENDERER_CODES, decodeJobFailure } from "../../../../src/utils/sanitize-error";

const MCP_ROOT = join(__dirname, "..", "..", "..", "..");
const SRC = join(MCP_ROOT, "src");
const REPO_ROOT = join(MCP_ROOT, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const SRC_FILES = walk(SRC);
const read = (p: string): string => readFileSync(p, "utf8");

describe("INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (a): one code set", () => {
  it("schema codes == renderer table keys", () => {
    expect([...JOB_FAILURE_CODES].sort()).toEqual([...JOB_FAILURE_RENDERER_CODES].sort());
  });

  it("schema codes == the list in mcp-tools-reference.md", () => {
    const doc = read(join(REPO_ROOT, ".claude", "specs", "mcp-tools-reference.md"));
    const block = /<!-- job-failure-codes:start -->([\s\S]*?)<!-- job-failure-codes:end -->/.exec(
      doc
    );
    expect(block, "job-failure-codes markers missing").not.toBeNull();
    const documented = [...(block?.[1] ?? "").matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]);
    expect([...new Set(documented)].sort()).toEqual([...JOB_FAILURE_CODES].sort());
  });

  it("the schema source lists each code once", () => {
    const text = read(join(SRC, "utils", "job-failure.ts"));
    const declared = [
      ...text.matchAll(/\bbare\("([A-Z_]+)"\)|code: z\.literal\("([A-Z_]+)"\)/g),
    ].map((m) => m[1] ?? m[2]);
    expect([...declared].sort()).toEqual([...JOB_FAILURE_CODES].sort());
  });
});

describe("INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (b): no free-text code, no legacy reader", () => {
  const REMOVED = [
    "LEGACY_CLIENT_SAFE_TEXT",
    "decodeLegacyJobFailure",
    "FIXED_TEXT_FAILURES",
    "LEGACY_ONLY_TEXTS",
    "RECOVERY_LEGACY",
    "ROBOTS_LEGACY",
    "NAVIGATION_LEGACY",
    "ANALYSIS_PIPELINE_INTERRUPTED",
    "BACKFILL_FAILURE",
  ];

  it("no src file mentions a removed identifier", () => {
    const hits = SRC_FILES.flatMap((f) => {
      const text = read(f);
      return REMOVED.filter((id) => new RegExp(`\\b${id}\\b`).test(text)).map(
        (id) => `${relative(SRC, f)}: ${id}`
      );
    });
    expect(hits).toEqual([]);
  });

  it("every string param of the schema is regex-bounded (the free-text member is gone)", () => {
    const text = read(join(SRC, "utils", "job-failure.ts"));
    expect(text).not.toMatch(/z\.string\(\)\.max\(/);
  });

  it("a non-wire failedReason (old format, T4 enum, raw text) is INTERNAL_ERROR", () => {
    for (const reason of [
      "Failed to fetch HTML content",
      "Input validation failed",
      "worker_restart_during_inflight_phase_3",
      "vision_unload_timeout",
      "Unique constraint failed on the fields: (`url`)",
    ]) {
      expect(decodeJobFailure(reason)).toEqual({ code: "INTERNAL_ERROR" });
    }
  });

  it("the T4 prefix in sanitize-error.ts serves only sanitizeAnalysisErrorForClient", () => {
    const text = read(join(SRC, "utils", "sanitize-error.ts"));
    // declaration + the one use inside sanitizeAnalysisErrorForClient
    expect((text.match(/T4_REASON_PREFIX/g) ?? []).length).toBe(2);
    const fn = /export function sanitizeAnalysisErrorForClient[\s\S]*?\n}\n/.exec(text)?.[0] ?? "";
    expect(fn).toMatch(/T4_REASON_PREFIX/);
  });
});

describe("INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (c): producers write typed failures", () => {
  it("no moveToFailed( call receives new Error(", () => {
    const offenders = SRC_FILES.filter((f) => /\.moveToFailed\(\s*new Error\(/.test(read(f))).map(
      (f) => relative(SRC, f)
    );
    expect(offenders).toEqual([]);
  });

  it("the DI moveToFailed of the page worker builds a JobFailureError", () => {
    const text = read(join(SRC, "workers", "page-analyze-worker.ts"));
    expect(text).toMatch(/moveToFailed\(new JobFailureError\(/);
  });

  it("the processors' catch tails throw toJobFailureError", () => {
    const page = read(join(SRC, "workers", "page-analyze-worker.ts"));
    const backfill = read(join(SRC, "workers", "embedding-backfill-worker.ts"));
    expect(page).toMatch(/throw toJobFailureError\(error\)/);
    // the Worker is registered with a wrapper, so nothing escapes the processor untyped
    expect(page).toMatch(
      /PAGE_ANALYZE_QUEUE_NAME,[\s\S]{0,300}async \(job, token\) => \{\s*try \{\s*return await processPageAnalyzeJob\(job, token\);\s*\} catch \(error\) \{\s*throw toJobFailureError\(error\);/
    );
    expect(backfill).toMatch(
      /EMBEDDING_BACKFILL_QUEUE_NAME,[\s\S]{0,300}async \(job\) => \{\s*try \{\s*return await processBackfillJob\(job\);\s*\} catch \(error\) \{\s*throw toJobFailureError\(error\);/
    );
    expect(backfill).toMatch(/throw toJobFailureError\(caughtError\)/);
    expect(page).not.toMatch(
      /Re-throw to let BullMQ record the failure[\s\S]{0,400}\bthrow error;/
    );
    expect(backfill).not.toMatch(/\bthrow caughtError;/);
  });

  it("phase 0 throws a typed failure, not a message string", () => {
    const text = read(join(SRC, "workers", "phases", "phase-0-ingest.ts"));
    expect(text).toMatch(/throw new JobFailureError\(/);
    expect(text).not.toMatch(/throw new Error\(ingestResult\.error/);
  });

  it("the deleted message module is gone", () => {
    expect(SRC_FILES.some((f) => f.endsWith("utils/job-failure-messages.ts"))).toBe(false);
  });
});

describe("INV-JOB-FAILURE-CODE-EXHAUSTIVE-007 (d): one robots fetch_error detail set", () => {
  it("job-failure detail values == core ROBOTS_FETCH_ERROR_DETAILS", () => {
    expect([...ROBOTS_FETCH_ERROR_DETAIL_VALUES].sort()).toEqual(
      [...ROBOTS_FETCH_ERROR_DETAILS].sort()
    );
  });

  it("read is tolerant, write is strict, and only known details are shown", () => {
    const base = {
      code: "ROBOTS_BLOCKED" as const,
      url: "https://x/",
      domain: "x",
      reason: "fetch_error",
    };
    for (const detail of ROBOTS_FETCH_ERROR_DETAILS) {
      expect(JobFailureSchema.safeParse({ ...base, detail }).success).toBe(true);
      expect(decodeJobFailure(encodeJobFailure({ ...base, detail }))).toEqual({ ...base, detail });
      expect(knownRobotsFetchErrorDetail(detail)).toBe(detail);
    }
    // 将来の値は読めるが (旧い読み手で INTERNAL_ERROR にしない)、表示も書き込みもしない
    // A future value reads (no INTERNAL_ERROR in old readers) but is neither shown nor written
    expect(JobFailureSchema.safeParse({ ...base, detail: "unsupported" }).success).toBe(true);
    expect(knownRobotsFetchErrorDetail("unsupported")).toBeUndefined();
    expect(decodeJobFailure(encodeJobFailure({ ...base, detail: "unsupported" }))).toEqual({
      code: "INTERNAL_ERROR",
    });
    // 読む側も文字種と長さは縛る、detail は fetch_error のときだけ / bounded charset; fetch_error only
    expect(JobFailureSchema.safeParse({ ...base, detail: "Bad Value" }).success).toBe(false);
    expect(JobFailureSchema.safeParse({ ...base, detail: "a".repeat(33) }).success).toBe(false);
    expect(
      JobFailureSchema.safeParse({ ...base, reason: "disallowed", detail: "timeout" }).success
    ).toBe(false);
    // 旧い payload (detail 無し) も読める / an old payload without a detail still parses
    expect(JobFailureSchema.safeParse(base).success).toBe(true);
  });

  it("the details == the list in mcp-tools-reference.md", () => {
    const doc = read(join(REPO_ROOT, ".claude", "specs", "mcp-tools-reference.md"));
    const block =
      /<!-- robots-fetch-error-details:start -->([\s\S]*?)<!-- robots-fetch-error-details:end -->/.exec(
        doc
      );
    expect(block, "robots-fetch-error-details markers missing").not.toBeNull();
    const documented = [...(block?.[1] ?? "").matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
    expect([...new Set(documented)].sort()).toEqual([...ROBOTS_FETCH_ERROR_DETAILS].sort());
  });
});
