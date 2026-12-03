// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * handleStalledJob against a real BullMQ queue (TDA L-4).
 *
 * BullMQ の moveToFinished は active リストに無いジョブに -3 (JobNotInState) を返す。
 * stalled ハンドラーが waiting / prioritized のジョブに move を呼ばないことを、
 * 実際の BullMQ で確かめる。Redis が無ければ skip する（unit config は REDIS_URL を
 * 到達できないポートに向けるので、開発用 Redis にはつながない）。
 *
 * BullMQ's moveToFinished returns -3 (JobNotInState) for a job outside the active
 * list. This checks on a real BullMQ queue that the stalled handler does not move a
 * waiting / prioritized job. Skipped without Redis (the unit config points REDIS_URL
 * at an unreachable port, so the dev Redis is never reached).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import { getRedisConfig, isRedisAvailable } from "../../src/config/redis";
import {
  handleStalledJob,
  type StalledJobAccessor,
} from "../../src/services/worker-stall-recovery.service";
import type { JobFailureError } from "../../src/utils/job-failure";

const redisAvailable = await isRedisAvailable();

interface Data {
  webPageId: string;
  url: string;
}

/** page-analyze-worker.ts の stalledJobAccessor と同じ形 / same shape as the worker's accessor */
function accessorFor(queue: Queue<Data>): StalledJobAccessor {
  return {
    getJob: async (jobId: string) => {
      const job = await queue.getJob(jobId);
      if (!job || !job.id) return null;
      return {
        id: job.id,
        progress: typeof job.progress === "number" ? job.progress : 0,
        processedOn: job.processedOn,
        data: { webPageId: job.data.webPageId, url: job.data.url },
        moveToFailed: async (err: JobFailureError, token: string, fetchNext?: boolean) => {
          await job.moveToFailed(err, token, fetchNext);
        },
        moveToCompleted: async (value: unknown, token: string, fetchNext?: boolean) => {
          await job.moveToCompleted(value, token, fetchNext);
        },
        getState: async (): Promise<string> => job.getState(),
        isLocked: async (): Promise<boolean> => {
          const client = await queue.client;
          return (await client.exists(queue.toKey(`${jobId}:lock`))) === 1;
        },
      };
    },
  };
}

describe.skipIf(!redisAvailable)("handleStalledJob on a real BullMQ queue (L-4)", () => {
  let queue: Queue<Data>;

  beforeEach(() => {
    const config = getRedisConfig();
    queue = new Queue<Data>(`stall-recovery-test-${randomUUID()}`, {
      connection: { host: config.host, port: config.port, maxRetriesPerRequest: null },
    });
  });

  afterEach(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it("BullMQ itself refuses moveToFailed with token 0 on a waiting job", async () => {
    const job = await queue.add("t", { webPageId: "wp", url: "https://a.example" });
    expect(await job.getState()).toBe("waiting");
    await expect(job.moveToFailed(new Error("x"), "0", false)).rejects.toThrow(/active/i);
  });

  it.each([
    ["waiting", {}],
    ["prioritized", { priority: 10 }],
  ] as const)("a %s stalled job is left to BullMQ's retry", async (state, opts) => {
    const job = await queue.add("t", { webPageId: "wp", url: "https://a.example" }, opts);
    expect(await job.getState()).toBe(state);

    const result = await handleStalledJob(job.id ?? "", accessorFor(queue));

    expect(result).toMatchObject({ success: true, action: "left_for_retry" });
    expect(await job.getState()).toBe(state);
  });

  it("an active job holding its real lock is left alone; once the lock key is gone it is failed (TDA L-1)", async () => {
    const config = getRedisConfig();
    const worker = new Worker<Data>(queue.name, null, {
      autorun: false,
      connection: { host: config.host, port: config.port, maxRetriesPerRequest: null },
    });
    try {
      const added = await queue.add("t", { webPageId: "wp", url: "https://a.example" });
      const token = "lock-token-test";
      const fetched = await worker.getNextJob(token, { block: false });
      expect(fetched?.id).toBe(added.id);
      expect(await added.getState()).toBe("active");

      // A worker holds the lock: token "0" would skip BullMQ's check, so the handler must not move it.
      const held = await handleStalledJob(added.id ?? "", accessorFor(queue));
      expect(held).toMatchObject({ success: true, action: "skipped" });
      expect(await added.getState()).toBe("active");

      // The lock key is gone (the worker died): the handler fails the orphaned active job.
      const client = await queue.client;
      expect(await client.del(queue.toKey(`${added.id}:lock`))).toBe(1);
      const orphaned = await handleStalledJob(added.id ?? "", accessorFor(queue));
      expect(orphaned).toMatchObject({ success: true, action: "moved_to_failed" });
      expect(await added.getState()).toBe("failed");
    } finally {
      await worker.close();
    }
  });
});
