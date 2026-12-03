// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * backfill-reconciliation: 生きた job の年齢上限と batchLimit の飢餓（L-1）、
 * Section B / C の `prioritized` ケース（L-2）。
 *
 * - 生きた状態でも `active` 以外のまま投入から `LIVE_UNSTARTED_JOB_MAX_AGE_MS` を超えた
 *   job は生きているとみなさない（worker が無い・止まっている）。上限内の job は
 *   #333 の不変条件どおり生きているとみなす。
 * - 生きた job でスキップした行は batchLimit に数えず、後ろの行まで読む。
 *
 * backfill-reconciliation: absolute age bound for live jobs and batchLimit
 * starvation (L-1), plus `prioritized` cases for Sections B and C (L-2).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import {
  LIVE_UNSTARTED_JOB_MAX_AGE_MS,
  QUEUE_PROGRESS_WINDOW_MS,
  reconcileStaleBackfillJobs,
} from "../../src/services/backfill-reconciliation.service";
import {
  buildBackfillJobId,
  type EmbeddingBackfillJobData,
  type EmbeddingBackfillJobResult,
} from "../../src/queues/embedding-backfill-queue";

const mockAuditLog = vi.fn(async () => undefined);
vi.mock("../../src/services/audit-log.service", () => ({
  getAuditLogService: vi.fn(() => ({ log: mockAuditLog })),
  truncateAuditTargetId: vi.fn((id: string) => (id.length <= 8 ? id : id.slice(0, 8) + "...")),
  AUDIT_LOG_CONSTANTS: { TARGET_ID_TRUNCATE_LENGTH: 8 },
}));

type MockedQueue = Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;

const HOUR_MS = 60 * 60 * 1000;

interface Row {
  id: string;
  status: "in_progress" | "queued" | "skipped_fork_error";
  /** startedAt (in_progress / queued) or skippedAt (skipped_*) */
  at: Date;
  retryCount?: number;
}

interface StartedAtWhere {
  embeddingBackfillStatus: unknown;
  embeddingBackfillStartedAt?: { lt: Date };
  embeddingBackfillSkippedAt?: { lt: Date };
  OR?: [
    { embeddingBackfillStartedAt: { gt: Date } },
    { embeddingBackfillStartedAt: Date; id: { gt: string } },
  ];
}

function isAfterCursor(row: Row, where: StartedAtWhere): boolean {
  if (!where.OR) return true;
  const [later, sameTime] = where.OR;
  const t = row.at.getTime();
  if (t > later.embeddingBackfillStartedAt.gt.getTime()) return true;
  return t === sameTime.embeddingBackfillStartedAt.getTime() && row.id > sameTime.id.gt;
}

function toFindManyRow(row: Row): Record<string, unknown> {
  return {
    id: row.id,
    url: null,
    embeddingBackfillStatus: row.status,
    embeddingBackfillStartedAt: row.at,
    embeddingBackfillSkippedAt: row.at,
    embeddingBackfillRetryCount: row.retryCount ?? 0,
    screenshotStoragePath: null,
  };
}

/**
 * keyset paging（where.OR + orderBy startedAt,id + take）を実 DB と同じに扱う Prisma mock。
 * Prisma mock that honours keyset paging (where.OR, startedAt/id order, take) like a real DB.
 */
function buildPagingPrisma(rows: Row[]): {
  prisma: PrismaClient;
  updateMany: ReturnType<typeof vi.fn>;
} {
  const findMany = vi.fn(async (args: { where: StartedAtWhere; take: number }) => {
    const { where } = args;
    const status = where.embeddingBackfillStatus;
    const cutoff = (where.embeddingBackfillStartedAt ?? where.embeddingBackfillSkippedAt)?.lt;
    const statuses =
      typeof status === "object" && status !== null && "in" in status
        ? (status as { in: string[] }).in
        : [status];
    return rows
      .filter((r) => statuses.includes(r.status))
      .filter((r) => cutoff === undefined || r.at < cutoff)
      .filter((r) => isAfterCursor(r, where))
      .sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id))
      .slice(0, args.take)
      .map(toFindManyRow);
  });
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const count = vi.fn(async () => 0);
  const prisma = {
    webPage: { findMany, updateMany },
    componentPart: { count },
    motionPattern: { count },
    backgroundDesign: { count },
    jSAnimationPattern: { count },
    responsiveAnalysis: { count },
    $queryRawUnsafe: vi.fn(async () => [{ count: BigInt(0) }]),
  } as unknown as PrismaClient;
  return { prisma, updateMany };
}

interface FakeJob {
  state: string;
  /** BullMQ `job.timestamp` (enqueue time, ms) */
  timestamp: number;
}

/**
 * queue 全体の進み具合（`probeQueueProgress` が読む値）。
 * Queue-wide progress signal read by `probeQueueProgress`.
 */
interface QueueProgress {
  workers: number;
  active: number;
  /** 最後に job が終わってからの経過 (ms)。undefined なら終わった job が無い / undefined = none */
  lastFinishedAgoMs?: number;
  /** 照会が失敗する / the lookup throws */
  throws?: boolean;
}

/** worker も履歴も無い、止まった queue / a stuck queue: no worker, no history */
const STUCK: QueueProgress = { workers: 0, active: 0 };

/** jobs: jobId → job。back-pressure 照会と add も持つ / also answers back-pressure and add */
function buildQueue(
  jobs: Record<string, FakeJob>,
  progress: QueueProgress = STUCK
): {
  queue: MockedQueue;
  add: ReturnType<typeof vi.fn>;
} {
  const getJob = vi.fn(async (jobId: string) => {
    const job = jobs[jobId];
    if (!job) return null;
    return { id: jobId, timestamp: job.timestamp, getState: vi.fn(async () => job.state) };
  });
  const add = vi.fn(async () => ({ id: "added" }));
  const getJobCountByTypes = vi.fn(async () => 0);
  const fail = (): never => {
    throw new Error("Redis down");
  };
  const getWorkersCount = vi.fn(async () => (progress.throws ? fail() : progress.workers));
  const getActiveCount = vi.fn(async () => progress.active);
  const getJobs = vi.fn(async (types: string[]) =>
    types[0] === "completed" && progress.lastFinishedAgoMs !== undefined
      ? [{ finishedOn: Date.now() - progress.lastFinishedAgoMs }]
      : []
  );
  const queue = { getJob, add, getJobCountByTypes, getWorkersCount, getActiveCount, getJobs };
  return { queue: queue as unknown as MockedQueue, add };
}

function pageId(n: number): string {
  return `019bc000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

/** 投入からの経過で表した job / a job aged `ageMs` since enqueue */
function jobAged(state: string, ageMs: number): FakeJob {
  return { state, timestamp: Date.now() - ageMs };
}

const PAST_BOUND_MS = LIVE_UNSTARTED_JOB_MAX_AGE_MS + 60_000;
const WITHIN_BOUND_MS = LIVE_UNSTARTED_JOB_MAX_AGE_MS - HOUR_MS;

describe("backfill reconciliation — live job age bound on a stuck queue (L-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("the bound equals the 7-day skipped_* TTL", () => {
    expect(LIVE_UNSTARTED_JOB_MAX_AGE_MS).toBe(7 * 24 * HOUR_MS);
  });

  describe.each(["in_progress", "queued"] as const)("Section %s", (status) => {
    const id = pageId(1);
    const rows: Row[] = [{ id, status, at: new Date(Date.now() - 3 * HOUR_MS) }];

    it.each(["prioritized", "waiting", "delayed"])(
      "a %s job unstarted past the bound on a stuck queue is not live (page judged stale)",
      async (state) => {
        const { prisma } = buildPagingPrisma(rows);
        const { queue } = buildQueue({
          [buildBackfillJobId(id, "section_visual")]: jobAged(state, PAST_BOUND_MS),
        });
        const result = await reconcileStaleBackfillJobs({ prisma, queue, dryRun: true });
        expect(result.staleDetected).toBe(1);
      }
    );

    it.each(["prioritized", "waiting", "delayed", "waiting-children"])(
      "a %s job within the bound stays live (#333 invariant)",
      async (state) => {
        const { prisma, updateMany } = buildPagingPrisma(rows);
        const { queue, add } = buildQueue({
          [buildBackfillJobId(id, "section_visual")]: jobAged(state, WITHIN_BOUND_MS),
        });
        const result = await reconcileStaleBackfillJobs({ prisma, queue });
        expect(result.staleDetected).toBe(0);
        expect(result.remediated).toBe(0);
        expect(updateMany).not.toHaveBeenCalled();
        expect(add).not.toHaveBeenCalled();
      }
    );

    it("an active job stays live however old it is", async () => {
      const { prisma } = buildPagingPrisma(rows);
      const { queue } = buildQueue({
        [buildBackfillJobId(id, "part_text")]: jobAged("active", PAST_BOUND_MS),
      });
      const result = await reconcileStaleBackfillJobs({ prisma, queue, dryRun: true });
      expect(result.staleDetected).toBe(0);
    });

    it("a job without a readable enqueue time stays live", async () => {
      const { prisma } = buildPagingPrisma(rows);
      const { queue } = buildQueue({
        [buildBackfillJobId(id, "part_text")]: { state: "prioritized", timestamp: Number.NaN },
      });
      const result = await reconcileStaleBackfillJobs({ prisma, queue, dryRun: true });
      expect(result.staleDetected).toBe(0);
    });
  });
});

describe("backfill reconciliation — an old unstarted job is stale only on a stuck queue (M-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const THIRTY_DAYS_MS = 30 * 24 * HOUR_MS;
  const MINUTE_MS = 60_000;

  it("the progress window equals the backfill worker lockDuration (10 min)", () => {
    expect(QUEUE_PROGRESS_WINDOW_MS).toBe(10 * MINUTE_MS);
  });

  const progressing: Array<[string, QueueProgress]> = [
    ["a job finished a minute ago", { workers: 1, active: 0, lastFinishedAgoMs: MINUTE_MS }],
    [
      "a worker restart gap right after a job finished",
      { workers: 0, active: 0, lastFinishedAgoMs: 30_000 },
    ],
    [
      "a long job is active with a worker attached",
      { workers: 1, active: 1, lastFinishedAgoMs: 2 * HOUR_MS },
    ],
    ["the progress lookup failed", { workers: 0, active: 0, throws: true }],
  ];
  const stuck: Array<[string, QueueProgress]> = [
    ["no worker and no history", STUCK],
    [
      "a worker but nothing finished within the window",
      { workers: 1, active: 0, lastFinishedAgoMs: 2 * HOUR_MS },
    ],
    [
      "an orphaned active job and no worker",
      { workers: 0, active: 1, lastFinishedAgoMs: 2 * HOUR_MS },
    ],
  ];

  describe.each(["in_progress", "queued"] as const)("Section %s", (status) => {
    const id = pageId(5);
    const rows: Row[] = [{ id, status, at: new Date(Date.now() - 3 * HOUR_MS) }];

    it.each(progressing)(
      "a 30-day-old prioritized job stays live while the queue progresses: %s",
      async (_label, progress) => {
        const { prisma, updateMany } = buildPagingPrisma(rows);
        const { queue, add } = buildQueue(
          { [buildBackfillJobId(id, "part_visual")]: jobAged("prioritized", THIRTY_DAYS_MS) },
          progress
        );
        const result = await reconcileStaleBackfillJobs({ prisma, queue });
        expect(result.staleDetected).toBe(0);
        expect(updateMany).not.toHaveBeenCalled();
        expect(add).not.toHaveBeenCalled();
      }
    );

    it.each(stuck)(
      "a 30-day-old waiting job is stale on a stuck queue: %s",
      async (_label, progress) => {
        const { prisma } = buildPagingPrisma(rows);
        const { queue } = buildQueue(
          { [buildBackfillJobId(id, "part_visual")]: jobAged("waiting", THIRTY_DAYS_MS) },
          progress
        );
        const result = await reconcileStaleBackfillJobs({ prisma, queue, dryRun: true });
        expect(result.staleDetected).toBe(1);
      }
    );
  });

  it("probes the queue once per run, not once per row", async () => {
    const rows: Row[] = [1, 2, 3].map((n) => ({
      id: pageId(n),
      status: "in_progress" as const,
      at: new Date(Date.now() - (6 - n) * HOUR_MS),
    }));
    const { prisma } = buildPagingPrisma(rows);
    const { queue } = buildQueue({}, { workers: 1, active: 0, lastFinishedAgoMs: MINUTE_MS });
    await reconcileStaleBackfillJobs({ prisma, queue, dryRun: true });
    expect(queue.getWorkersCount).toHaveBeenCalledTimes(1);
  });
});

describe("backfill reconciliation — live-skipped rows do not use up batchLimit (L-1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each(["in_progress", "queued"] as const)("Section %s", (status) => {
    it("reads past rows skipped for a live job and reaches the lost-job row behind them", async () => {
      // Two oldest rows wait in the queue (live); the newest lost its job.
      const rows: Row[] = [
        { id: pageId(1), status, at: new Date(Date.now() - 5 * HOUR_MS) },
        { id: pageId(2), status, at: new Date(Date.now() - 4 * HOUR_MS) },
        { id: pageId(3), status, at: new Date(Date.now() - 3 * HOUR_MS) },
      ];
      const { prisma } = buildPagingPrisma(rows);
      const { queue } = buildQueue({
        [buildBackfillJobId(pageId(1), "part_text")]: jobAged("prioritized", HOUR_MS),
        [buildBackfillJobId(pageId(2), "part_text")]: jobAged("prioritized", HOUR_MS),
      });
      const result = await reconcileStaleBackfillJobs({
        prisma,
        queue,
        batchLimit: 2,
        dryRun: true,
      });
      expect(result.totalChecked).toBe(3);
      expect(result.staleDetected).toBe(1);
    });

    it("still handles at most batchLimit rows that are not live", async () => {
      const rows: Row[] = [1, 2, 3].map((n) => ({
        id: pageId(n),
        status,
        at: new Date(Date.now() - (6 - n) * HOUR_MS),
      }));
      const { prisma } = buildPagingPrisma(rows);
      const { queue } = buildQueue({});
      const result = await reconcileStaleBackfillJobs({
        prisma,
        queue,
        batchLimit: 2,
        dryRun: true,
      });
      expect(result.staleDetected).toBe(2);
      expect(result.totalChecked).toBe(2);
    });

    it("pages through rows sharing one startedAt without repeating or skipping any", async () => {
      const at = new Date(Date.now() - 3 * HOUR_MS);
      const rows: Row[] = [1, 2, 3, 4, 5].map((n) => ({ id: pageId(n), status, at }));
      const { prisma } = buildPagingPrisma(rows);
      const live = jobAged("prioritized", HOUR_MS);
      const { queue } = buildQueue({
        [buildBackfillJobId(pageId(1), "part_text")]: live,
        [buildBackfillJobId(pageId(2), "part_text")]: live,
        [buildBackfillJobId(pageId(3), "part_text")]: live,
        [buildBackfillJobId(pageId(4), "part_text")]: live,
      });
      const result = await reconcileStaleBackfillJobs({
        prisma,
        queue,
        batchLimit: 2,
        dryRun: true,
      });
      expect(result.totalChecked).toBe(5);
      expect(result.staleDetected).toBe(1);
    });
  });
});

describe("backfill reconciliation — prioritized jobs in Sections B and C (L-2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("Section B: a skipped_* page with a prioritized job is left alone", async () => {
    const id = pageId(7);
    const { prisma, updateMany } = buildPagingPrisma([
      { id, status: "skipped_fork_error", at: new Date(Date.now() - 2 * HOUR_MS) },
    ]);
    const { queue, add } = buildQueue({
      [buildBackfillJobId(id, "part_visual")]: jobAged("prioritized", HOUR_MS),
    });
    const result = await reconcileStaleBackfillJobs({ prisma, queue });
    expect(result.totalChecked).toBe(1);
    expect(result.staleDetected).toBe(0);
    expect(result.skipRecoveryEnqueued).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("Section C: a queued page with a prioritized job is not rescued", async () => {
    const id = pageId(8);
    const { prisma, updateMany } = buildPagingPrisma([
      { id, status: "queued", at: new Date(Date.now() - 2 * HOUR_MS) },
    ]);
    const { queue, add } = buildQueue({
      [buildBackfillJobId(id, "section_visual")]: jobAged("prioritized", HOUR_MS),
    });
    const result = await reconcileStaleBackfillJobs({ prisma, queue });
    expect(result.totalChecked).toBe(1);
    expect(result.staleDetected).toBe(0);
    expect(result.queuedRescueEnqueued).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("Section C: a queued page whose job is not prioritized any more (completed) is rescued", async () => {
    const id = pageId(9);
    const { prisma, updateMany } = buildPagingPrisma([
      { id, status: "queued", at: new Date(Date.now() - 2 * HOUR_MS) },
    ]);
    const { queue } = buildQueue({
      [buildBackfillJobId(id, "section_visual")]: jobAged("completed", HOUR_MS),
    });
    const result = await reconcileStaleBackfillJobs({ prisma, queue });
    expect(result.staleDetected).toBe(1);
    expect(result.queuedRescueEnqueued).toBe(1);
    expect(updateMany).toHaveBeenCalled();
  });
});
