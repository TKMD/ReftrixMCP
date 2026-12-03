// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";
import { countWaitingJobs, toPublishedJobState } from "../../src/queues/queue-job-state";

describe("queue-job-state", () => {
  it("countWaitingJobs counts waiting and prioritized jobs", async () => {
    const getJobCountByTypes = vi.fn(async () => 7);
    await expect(countWaitingJobs({ getJobCountByTypes })).resolves.toBe(7);
    expect(getJobCountByTypes).toHaveBeenCalledWith("waiting", "prioritized");
  });

  it.each([
    ["waiting", "waiting"],
    ["prioritized", "waiting"],
    ["waiting-children", "waiting"],
    ["active", "active"],
    ["completed", "completed"],
    ["failed", "failed"],
    ["delayed", "delayed"],
    ["unknown", "unknown"],
    ["something-new", "unknown"],
  ])("toPublishedJobState(%s) = %s", (input, expected) => {
    expect(toPublishedJobState(input)).toBe(expected);
  });
});

describe("getJobStatus publishes a waiting state for a prioritized job", () => {
  const fakeJob = {
    id: "job-1",
    progress: 0,
    timestamp: 1,
    getState: async (): Promise<string> => "prioritized",
  };
  const fakeQueue = { getJob: async () => fakeJob } as never;

  it("page-analyze getJobStatus", async () => {
    const { getJobStatus } = await import("../../src/queues/page-analyze-queue");
    const status = await getJobStatus(fakeQueue, "job-1");
    expect(status?.state).toBe("waiting");
  });

  it("embedding-backfill getEmbeddingBackfillJobStatus", async () => {
    const { getEmbeddingBackfillJobStatus } =
      await import("../../src/queues/embedding-backfill-queue");
    const status = await getEmbeddingBackfillJobStatus(fakeQueue, "job-1");
    expect(status?.state).toBe("waiting");
  });
});
