// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-BACKFILL-FINAL-ATTEMPT-018 (large-page)
 *
 * A category job that throws on its last attempt must move the page out of
 * `in_progress`. `finalizeBackfillJob` decides "last attempt" with
 * `isFinalBackfillAttempt(job.attemptsMade, job.opts.attempts)`. The previous
 * check `attemptsMade >= attempts` was never true inside the processor, because
 * BullMQ's `attemptsMade` counts only the attempts that already failed (0 on the
 * first run) and grows after the processor throws. With `attempts: 1` (the
 * backfill default) a failed part_visual / section_visual job left the page
 * `in_progress` with an empty queue until the 1 h reconciliation (2026-11-09
 * analysis-performance test, internal task 01a1c038-…-8b923c242f84).
 *
 * This test pins both sides: the helper, and the real BullMQ value of
 * `attemptsMade` seen by a processor on a testcontainer Redis.
 *
 * 最後の attempt で失敗した category job は、ページを `in_progress` から出す。
 * 旧判定は processor の中で一度も真にならなかった。helper と、実 BullMQ が
 * processor に渡す `attemptsMade` の値の両方を固定する。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as crypto from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Queue, QueueEvents, Worker } from "bullmq";
import { assertInvName } from "../_setup/inv-assert";
import {
  isFinalBackfillAttempt,
  updateEmbeddingBackfillStatus,
} from "../../../../src/workers/embedding-backfill-worker";

const INV_NAME = "INV-BACKFILL-FINAL-ATTEMPT-018";

function parseRedisUrl(redisUrl: string): { host: string; port: number } {
  const match = /^redis:\/\/([^:/]+):(\d+)/.exec(redisUrl);
  if (!match) throw new Error(`[${INV_NAME}] Unable to parse REDIS_URL: ${redisUrl}`);
  return { host: match[1]!, port: Number.parseInt(match[2]!, 10) };
}

describe(`${INV_NAME}: a failed last attempt is recognised inside the processor`, () => {
  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV_NAME));

  it(`${INV_NAME}: helper — attemptsMade counts prior failures`, () => {
    // attempts: 1 → the first (and only) run is final.
    expect(isFinalBackfillAttempt(0, 1)).toBe(true);
    // attempts undefined → BullMQ default 1.
    expect(isFinalBackfillAttempt(0, undefined)).toBe(true);
    // attempts: 3 → runs see 0, 1, 2; only the third is final.
    expect(isFinalBackfillAttempt(0, 3)).toBe(false);
    expect(isFinalBackfillAttempt(1, 3)).toBe(false);
    expect(isFinalBackfillAttempt(2, 3)).toBe(true);
  });

  describe("real BullMQ (testcontainer Redis)", () => {
    let connection: { host: string; port: number };
    let queueName: string;
    let queue: Queue;
    let events: QueueEvents;

    beforeAll(async () => {
      if (!process.env.REDIS_URL) {
        throw new Error(`[${INV_NAME}] REDIS_URL is required (standing globalSetup provides it)`);
      }
      connection = parseRedisUrl(process.env.REDIS_URL);
      queueName = `inv-final-attempt-${crypto.randomUUID()}`;
      queue = new Queue(queueName, { connection });
      events = new QueueEvents(queueName, { connection });
      await events.waitUntilReady();
    });

    afterAll(async () => {
      await events?.close();
      await queue?.obliterate({ force: true }).catch(() => undefined);
      await queue?.close();
    });

    it(`${INV_NAME}: attempts 1 and 2 — the processor sees attemptsMade 0 then 1, and the helper marks only the last run final`, async () => {
      const seen: Array<{ id: string; attemptsMade: number; final: boolean }> = [];
      const worker = new Worker(
        queueName,
        async (job) => {
          seen.push({
            id: String(job.id),
            attemptsMade: job.attemptsMade,
            final: isFinalBackfillAttempt(job.attemptsMade, job.opts.attempts),
          });
          throw new Error("category processing failed");
        },
        { connection, concurrency: 1 }
      );
      try {
        const one = await queue.add("j", {}, { jobId: "one", attempts: 1 });
        const two = await queue.add("j", {}, { jobId: "two", attempts: 2, backoff: 0 });
        await Promise.all([
          one.waitUntilFinished(events).catch(() => undefined),
          two.waitUntilFinished(events).catch(() => undefined),
        ]);
      } finally {
        await worker.close();
      }

      expect(seen.filter((s) => s.id === "one")).toEqual([
        { id: "one", attemptsMade: 0, final: true },
      ]);
      expect(seen.filter((s) => s.id === "two")).toEqual([
        { id: "two", attemptsMade: 0, final: false },
        { id: "two", attemptsMade: 1, final: true },
      ]);
    });
  });

  describe("real DB (testcontainer Postgres): a later category job does not hide a failure", () => {
    let prisma: PrismaClient;

    beforeAll(async () => {
      if (!process.env.DATABASE_URL) {
        throw new Error(
          `[${INV_NAME}] DATABASE_URL is required (standing globalSetup provides it)`
        );
      }
      const { PrismaClient: Client } = await import("@prisma/client");
      prisma = new Client({ datasources: { db: { url: process.env.DATABASE_URL } } });
      await prisma.$connect();
    }, 60_000);

    afterAll(async () => {
      await prisma?.$disconnect().catch(() => undefined);
    });

    async function seedPage(status: string): Promise<string> {
      const id = crypto.randomUUID();
      await prisma.$executeRawUnsafe(
        `INSERT INTO web_pages (id, url, source_type, usage_scope, embedding_backfill_status, updated_at)
         VALUES ($1::uuid, $2, 'user_provided', 'inspiration_only', $3::"EmbeddingBackfillStatus", NOW())`,
        id,
        `https://inv-final-attempt-018.invalid/${id}`,
        status
      );
      return id;
    }

    async function readStatus(id: string): Promise<string | null> {
      const row = await prisma.webPage.findUnique({
        where: { id },
        select: { embeddingBackfillStatus: true },
      });
      return row?.embeddingBackfillStatus ?? null;
    }

    it(`${INV_NAME}: in_progress does not overwrite failed_with_known_reason; completed does`, async () => {
      const failed = await seedPage("failed_with_known_reason");
      const queued = await seedPage("queued");
      try {
        // A later category job starts / finishes with items still pending.
        await updateEmbeddingBackfillStatus(failed, "in_progress");
        expect(await readStatus(failed)).toBe("failed_with_known_reason");

        // The normal path is unchanged.
        await updateEmbeddingBackfillStatus(queued, "in_progress");
        expect(await readStatus(queued)).toBe("in_progress");

        // When nothing is pending any more, completed is the true state.
        await updateEmbeddingBackfillStatus(failed, "completed");
        expect(await readStatus(failed)).toBe("completed");
      } finally {
        await prisma.webPage.deleteMany({ where: { id: { in: [failed, queued] } } });
      }
    });
  });
});
