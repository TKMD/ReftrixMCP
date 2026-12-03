// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-BACKFILL-PRIORITIZED-JOB-IS-LIVE-001
 *
 * 背景: BullMQ 5 では priority を付けて投入した job は `waiting` ではなく
 * `prioritized` で待つ（使い捨て Redis で実測: priority 10 → `prioritized`、
 * priority なし → `waiting`）。backfill の job は必ず priority を付ける（既定 10）。
 * reconciliation の「job が生きているか」の判定が `prioritized` を外していたため、
 * キューで待っているだけのページを job を失ったと判定し、2026-11-24 の再解析で
 * 54 ページが `supervisor_restart_orphan` になった。
 *
 * Context: in BullMQ 5 a job added with a priority waits in `prioritized`, not
 * `waiting` (measured on a throwaway Redis). Backfill jobs always carry a priority
 * (default 10). The reconciliation liveness check left `prioritized` out, judged
 * pages that were only waiting in the queue as having lost their job, and marked
 * 54 pages `supervisor_restart_orphan` in the 2026-11-24 re-analysis.
 *
 * 不変条件 / Invariant: every BullMQ state in which a worker may still process
 * the job counts as live; finished and unknown states do not. A live job that has
 * not started (not `active`) stops counting as live only when it is older than
 * `LIVE_UNSTARTED_JOB_MAX_AGE_MS` AND the queue is not making progress (L-1 / M-1);
 * while the queue progresses it counts as live at any age; `active` always counts.
 * The checks run through the real `hasActiveQueueJob` (the function every
 * reconciliation section calls), not only the state table.
 */

import { describe, expect, it } from "vitest";
import type { JobState, Queue } from "bullmq";
import {
  LIVE_UNSTARTED_JOB_MAX_AGE_MS,
  QUEUE_STATE_IS_LIVE,
  hasActiveQueueJob,
  isQueueStateActive,
} from "../../../../src/services/backfill-reconciliation.service";
import {
  EMBEDDING_BACKFILL_CATEGORIES,
  buildBackfillJobId,
  type EmbeddingBackfillJobData,
  type EmbeddingBackfillJobResult,
} from "../../../../src/queues/embedding-backfill-queue";
import { assertInvName } from "../_setup/inv-assert";

const INV = "INV-BACKFILL-PRIORITIZED-JOB-IS-LIVE-001";
const PAGE_ID = "019bc000-0000-7000-8000-000000000001";

/** 期待する表（コードの表と別に書く）/ Expected table, written independently of the code */
const EXPECTED: Record<JobState | "unknown", boolean> = {
  active: true,
  waiting: true,
  prioritized: true,
  delayed: true,
  "waiting-children": true,
  completed: false,
  failed: false,
  unknown: false,
};
const STATES = Object.keys(EXPECTED) as Array<JobState | "unknown">;

/** 1 カテゴリだけ job を持つ queue / A queue holding a job for one category only */
function queueWith(
  state: string,
  enqueuedAgoMs: number,
  nowMs: number
): Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult> {
  const jobId = buildBackfillJobId(PAGE_ID, EMBEDDING_BACKFILL_CATEGORIES[0]);
  return {
    getJob: async (id: string) =>
      id === jobId
        ? { id, timestamp: nowMs - enqueuedAgoMs, getState: async () => state }
        : undefined,
  } as unknown as Queue<EmbeddingBackfillJobData, EmbeddingBackfillJobResult>;
}

describe(INV, () => {
  it(`${INV}: the code table covers exactly every BullMQ state plus unknown`, () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    expect(QUEUE_STATE_IS_LIVE).toEqual(EXPECTED);
  });

  it.each(STATES)(`${INV}: %s → hasActiveQueueJob matches the table`, async (state) => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const nowMs = Date.now();
    const live = await hasActiveQueueJob(queueWith(state, 60_000, nowMs), PAGE_ID, {
      nowMs,
      queueProgressing: false,
    });
    expect(live).toBe(EXPECTED[state]);
    expect(isQueueStateActive(state)).toBe(EXPECTED[state]);
  });

  it(`${INV}: a state BullMQ does not define does not count as live`, () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    expect(isQueueStateActive("toString")).toBe(false);
    expect(isQueueStateActive("paused")).toBe(false);
  });

  it(`${INV}: on a stuck queue a prioritized job is live up to the age bound and not after it`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const nowMs = Date.now();
    const stuck = { nowMs, queueProgressing: false };
    const atBound = queueWith("prioritized", LIVE_UNSTARTED_JOB_MAX_AGE_MS, nowMs);
    const pastBound = queueWith("prioritized", LIVE_UNSTARTED_JOB_MAX_AGE_MS + 1, nowMs);
    expect(await hasActiveQueueJob(atBound, PAGE_ID, stuck)).toBe(true);
    expect(await hasActiveQueueJob(pastBound, PAGE_ID, stuck)).toBe(false);
  });

  it(`${INV}: while the queue progresses a prioritized job is live at any age (M-1)`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const nowMs = Date.now();
    const queue = queueWith("prioritized", 10 * LIVE_UNSTARTED_JOB_MAX_AGE_MS, nowMs);
    expect(await hasActiveQueueJob(queue, PAGE_ID, { nowMs, queueProgressing: true })).toBe(true);
    // The default (no run context) never ages a job out.
    expect(await hasActiveQueueJob(queue, PAGE_ID)).toBe(true);
  });

  it(`${INV}: an active job is live past the age bound on a stuck queue`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const nowMs = Date.now();
    const queue = queueWith("active", 10 * LIVE_UNSTARTED_JOB_MAX_AGE_MS, nowMs);
    expect(await hasActiveQueueJob(queue, PAGE_ID, { nowMs, queueProgressing: false })).toBe(true);
  });
});
