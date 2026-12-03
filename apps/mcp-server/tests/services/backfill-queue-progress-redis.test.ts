// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * probeQueueProgress against a real BullMQ queue (TDA M-1).
 *
 * 実際の BullMQ で、worker 数・active 数・最後に終わった job の時刻の読み方を確かめる。
 * Redis が無ければ skip する（unit config は REDIS_URL を到達できないポートに向けるので、
 * 開発用 Redis にはつながない）。
 *
 * Checks on a real BullMQ queue how the worker count, active count and newest finished
 * job are read. Skipped without Redis (the unit config points REDIS_URL at an
 * unreachable port, so the dev Redis is never reached).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import { getRedisConfig, isRedisAvailable } from "../../src/config/redis";
import {
  QUEUE_PROGRESS_WINDOW_MS,
  probeQueueProgress,
} from "../../src/services/backfill-reconciliation.service";
import type {
  EmbeddingBackfillJobData,
  EmbeddingBackfillJobResult,
} from "../../src/queues/embedding-backfill-queue";

const redisAvailable = await isRedisAvailable();

type BackfillQueue = Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;

function connection(): { host: string; port: number; maxRetriesPerRequest: null } {
  const config = getRedisConfig();
  return { host: config.host, port: config.port, maxRetriesPerRequest: null };
}

describe.skipIf(!redisAvailable)("probeQueueProgress on a real BullMQ queue (M-1)", () => {
  let queue: BackfillQueue;
  let worker: Worker | null = null;

  beforeEach(() => {
    queue = new Queue(`queue-progress-test-${randomUUID()}`, {
      connection: connection(),
    }) as unknown as BackfillQueue;
  });

  afterEach(async () => {
    if (worker) await worker.close();
    worker = null;
    await queue.obliterate({ force: true });
    await queue.close();
  });

  function addJob(): Promise<unknown> {
    return (queue as unknown as Queue).add("t", { n: 1 }, { priority: 10 });
  }

  it("a queue with no worker and no finished job is not progressing", async () => {
    await addJob();
    expect(await probeQueueProgress(queue, Date.now())).toBe(false);
  });

  it("an active job with a worker attached is progressing; without a recent finish it stops once the worker leaves", async () => {
    await addJob();
    worker = new Worker(queue.name, null, { autorun: false, connection: connection() });
    const job = await worker.getNextJob("token-1", { block: false });
    expect(job).toBeDefined();
    expect(await queue.getWorkersCount()).toBeGreaterThan(0);
    expect(await probeQueueProgress(queue, Date.now())).toBe(true);

    await worker.close();
    worker = null;
    // The job stays active (orphaned) but nothing finished and no worker is attached.
    expect(await probeQueueProgress(queue, Date.now())).toBe(false);
  });

  it("a recently finished job keeps the queue progressing until the window passes", async () => {
    await addJob();
    worker = new Worker(queue.name, null, { autorun: false, connection: connection() });
    const job = await worker.getNextJob("token-2", { block: false });
    await job?.moveToCompleted({ ok: true }, "token-2", false);
    await worker.close();
    worker = null;

    const nowMs = Date.now();
    expect(await probeQueueProgress(queue, nowMs)).toBe(true);
    expect(await probeQueueProgress(queue, nowMs + QUEUE_PROGRESS_WINDOW_MS + 60_000)).toBe(false);
  });
});
