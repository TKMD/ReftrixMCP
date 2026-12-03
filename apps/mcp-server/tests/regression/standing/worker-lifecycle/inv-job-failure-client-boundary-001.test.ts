// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-JOB-FAILURE-CLIENT-BOUNDARY-001 (ADR-0060)
 *
 * A BullMQ `failedReason` reaches a client only as text looked up from a typed failure code. The real
 * queue boundaries (page-analyze + embedding-backfill) and the real tool boundaries (page.getJobStatus
 * single + batch) are driven with a failed job whose `failedReason` is replaced:
 *  (i) an encoded ROBOTS_BLOCKED -> its text + failedCode
 *  (ii) a raw Prisma sentence -> the DATABASE_ERROR text, no raw fragment
 *  (iii) a tampered encoded reason (newline in url; 6 KiB) -> the internal text
 *  (iv) an old-format (pre-ADR-0060) string -> the internal text; the legacy reader was removed after
 *       the 7-day window (ADR-0060 Amendment 1), so no stored legacy text is echoed
 *  (v) BullMQ's stall literal -> JOB_STALLED
 *  (vi) the T4 enum in a failedReason -> the internal text, no phase number (INV-SEC-H-01 governs the
 *       audit.query / data.export paths, which still map it to analysis_pipeline_interrupted)
 *
 * BullMQ の failedReason は、型付きコードから引いた文言としてだけ client に届く。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/config/redis", () => ({
  isRedisAvailable: vi.fn().mockResolvedValue(true),
  getRedisClient: vi.fn(),
}));

vi.mock("../../../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  isDevelopment: vi.fn().mockReturnValue(false),
}));

const fake = vi.hoisted(() => ({ reason: "" as string | undefined }));

function makeJob(): Record<string, unknown> {
  return {
    id: "01234567-89ab-4def-9123-456789abcdef",
    getState: async () => "failed",
    progress: 0,
    timestamp: 1,
    processedOn: 2,
    finishedOn: 3,
    failedReason: fake.reason,
    data: {},
  };
}

vi.mock("../../../../src/queues/page-analyze-queue", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createPageAnalyzeQueue: vi.fn(() => ({ getJob: async () => makeJob() })),
    closeQueue: vi.fn().mockResolvedValue(undefined),
  };
});

import { getRedisClient } from "../../../../src/config/redis";
import { getJobStatus } from "../../../../src/queues/page-analyze-queue";
import { getEmbeddingBackfillJobStatus } from "../../../../src/queues/embedding-backfill-queue";
import { pageGetJobStatusHandler } from "../../../../src/tools/page/get-job-status.tool";
import { encodeJobFailure } from "../../../../src/utils/job-failure";

const JOB_ID = "01234567-89ab-4def-9123-456789abcdef";
const BATCH_ID = "11234567-89ab-4def-9123-456789abcdef";
const INTERNAL = "An internal error occurred";
const ROBOTS_TEXT =
  "Blocked by robots.txt: https://example.com/a?b=1 (domain: example.com, reason: disallowed). " +
  "Use respect_robots_txt: false to override. " +
  "Note: Overriding robots.txt may have legal implications depending on jurisdiction (e.g., EU DSM Directive Article 4).";

interface Case {
  name: string;
  reason: string;
  text: string;
  code: string;
  absent?: string[];
}

const CASES: Case[] = [
  {
    name: "(i) encoded ROBOTS_BLOCKED",
    reason: encodeJobFailure({
      code: "ROBOTS_BLOCKED",
      url: "https://example.com/a?b=1",
      domain: "example.com",
      reason: "disallowed",
    }),
    text: ROBOTS_TEXT,
    code: "ROBOTS_BLOCKED",
  },
  {
    name: "(ii) raw Prisma sentence",
    reason: "Unique constraint failed on the fields: (`url`)",
    text: INTERNAL,
    code: "INTERNAL_ERROR",
    absent: ["`url`", "constraint"],
  },
  {
    name: "(ii-b) raw Prisma error carrying a P-code is only reachable through the typed path",
    reason: encodeJobFailure({ code: "DATABASE_ERROR", prismaCode: "P2002" }),
    text: "A record with this value already exists",
    code: "DATABASE_ERROR",
    absent: ["Unique", "constraint"],
  },
  {
    name: "(iii-a) tampered: newline in url",
    reason:
      'RFX_JOB_FAILURE_V1 {"code":"ROBOTS_BLOCKED","url":"https://x\\ny","domain":"x","reason":"r"}',
    text: INTERNAL,
    code: "INTERNAL_ERROR",
  },
  {
    name: "(iii-b) tampered: 6 KiB",
    reason: `RFX_JOB_FAILURE_V1 {"code":"ROBOTS_BLOCKED","url":"${"a".repeat(6144)}"}`,
    text: INTERNAL,
    code: "INTERNAL_ERROR",
  },
  {
    name: "(iv) old-format fixed text",
    reason: "Failed to fetch HTML content",
    text: INTERNAL,
    code: "INTERNAL_ERROR",
    absent: ["Failed to fetch"],
  },
  {
    name: "(iv-b) old-format text that had no code of its own",
    reason: "Input validation failed",
    text: INTERNAL,
    code: "INTERNAL_ERROR",
    absent: ["validation"],
  },
  {
    name: "(iv-c) old-format robots text",
    reason: ROBOTS_TEXT,
    text: INTERNAL,
    code: "INTERNAL_ERROR",
    // the batch payload legitimately carries the job URL, so check fragments only the robots text has
    absent: ["robots", "disallowed", "/a?b=1"],
  },
  {
    name: "(v) BullMQ stall literal",
    reason: "job stalled more than allowable limit",
    text: "Job stalled and was not recovered",
    code: "JOB_STALLED",
  },
  {
    name: "(vi) T4 enum",
    reason: "worker_restart_during_inflight_phase_3",
    text: INTERNAL,
    code: "INTERNAL_ERROR",
    absent: ["phase_3"],
  },
];

function expectNoLeak(text: string, absent: string[] | undefined): void {
  for (const fragment of ["/home/", "localhost", "26432", ...(absent ?? [])]) {
    expect(text).not.toContain(fragment);
  }
}

describe("INV-JOB-FAILURE-CLIENT-BOUNDARY-001", () => {
  beforeEach(() => {
    (getRedisClient as ReturnType<typeof vi.fn>).mockReturnValue({
      get: vi.fn().mockResolvedValue(
        JSON.stringify({
          jobIds: [JOB_ID],
          urls: ["https://example.com"],
          skippedUrls: [],
          concurrency: 1,
          timeout: 1000,
          onError: "skip",
          startedAt: new Date().toISOString(),
          state: "failed",
          webPageIds: [JOB_ID],
        })
      ),
      setex: vi.fn().mockResolvedValue("OK"),
    });
  });

  describe.each(CASES)("$name", (c) => {
    beforeEach(() => {
      fake.reason = c.reason;
    });

    it("page-analyze queue boundary", async () => {
      const status = await getJobStatus({ getJob: async () => makeJob() } as never, JOB_ID);
      expect(status?.error).toBe(c.text);
      expect(status?.errorCode).toBe(c.code);
      expectNoLeak(status?.error ?? "", c.absent);
    });

    it("embedding-backfill queue boundary", async () => {
      const status = await getEmbeddingBackfillJobStatus(
        { getJob: async () => makeJob() } as never,
        JOB_ID
      );
      expect(status?.error).toBe(c.text);
      expect(status?.errorCode).toBe(c.code);
      expectNoLeak(status?.error ?? "", c.absent);
    });

    it("page.getJobStatus (single)", async () => {
      const out = await pageGetJobStatusHandler({ job_id: JOB_ID });
      expect(out.success).toBe(true);
      const data = (out as { data: { failedReason?: string; failedCode?: string } }).data;
      expect(data.failedReason).toBe(c.text);
      expect(data.failedCode).toBe(c.code);
      expectNoLeak(JSON.stringify(out), c.absent);
    });

    it("page.getJobStatus (batch)", async () => {
      const out = await pageGetJobStatusHandler({ batch_id: BATCH_ID });
      expect(out.success).toBe(true);
      const jobs = (out as { data: { jobs: Array<{ error?: string; errorCode?: string }> } }).data
        .jobs;
      expect(jobs[0]?.error).toBe(c.text);
      expect(jobs[0]?.errorCode).toBe(c.code);
      expectNoLeak(JSON.stringify(out), c.absent);
    });
  });

  it("a failed job without a reason keeps the existing behaviour (no error, no code)", async () => {
    fake.reason = undefined;
    const status = await getJobStatus({ getJob: async () => makeJob() } as never, JOB_ID);
    expect(status?.error).toBeUndefined();
    expect(status?.errorCode).toBeUndefined();
  });
});
