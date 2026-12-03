// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-WORKER-STALL-NON-ACTIVE-NO-MOVE-001
 *
 * 背景: BullMQ の `stalled` イベントはジョブを waiting に戻した後に発火する
 * （`maxStalledCount` を超えたジョブも waiting に戻し、次に取り出すときに processor を
 * 実行せず failed にする）。`handleStalledJob` は waiting のジョブに
 * `moveToFailed(..., "0")` を呼んでいたが、BullMQ の moveToFinished は active リストに無い
 * ジョブに -3 (JobNotInState) を返すので毎回失敗していた（TDA L-4）。また token "0" は
 * BullMQ の removeLock の照合を飛ばすので、ロックを持つ worker がいる active のジョブも
 * 動かせてしまう。判定は processedOn ではなくロックキーそのもので行う（TDA L-1）。
 *
 * Context: BullMQ emits `stalled` after it has moved the job back to waiting (a job
 * over `maxStalledCount` is also moved to wait and failed on the next fetch without
 * running the processor). `handleStalledJob` called `moveToFailed(..., "0")` on the
 * waiting job, which moveToFinished rejects with -3 (JobNotInState) for any job
 * outside the active list (TDA L-4). Token "0" also skips removeLock's check, so the
 * lock key itself, not processedOn, decides whether a worker holds the job (TDA L-1).
 *
 * 不変条件 / Invariant: the stalled handler only moves (fails / completes) a job
 * that is `active` and has no lock key. Non-active live jobs are left to BullMQ's
 * stall retry (`left_for_retry`); an active job whose lock key exists is left alone
 * however old its processedOn is; finished jobs are skipped; `unknown` is not_found.
 */

import { describe, expect, it, vi } from "vitest";
import {
  classifyStalledJobState,
  handleStalledJob,
  type StalledJobAccessor,
} from "../../../../src/services/worker-stall-recovery.service";
import { assertInvName } from "../_setup/inv-assert";

const INV = "INV-WORKER-STALL-NON-ACTIVE-NO-MOVE-001";
const HOUR_MS = 3_600_000;

function accessorFor(
  state: string,
  opts: { locked: boolean; processedOn?: number; progress?: number }
): { accessor: StalledJobAccessor; moves: ReturnType<typeof vi.fn> } {
  // moveToFinished semantics: only an active job can be moved.
  const moves = vi.fn(async () => {
    if (state !== "active") throw new Error("Job is not in the active state. (-3)");
  });
  const accessor: StalledJobAccessor = {
    getJob: async () => ({
      id: "job-1",
      progress: opts.progress ?? 30,
      processedOn: opts.processedOn ?? Date.now() - HOUR_MS,
      data: { webPageId: "019bc000-0000-7000-8000-000000000001", url: "https://a.example" },
      moveToFailed: moves,
      moveToCompleted: moves,
      getState: async () => state,
      isLocked: async () => opts.locked,
    }),
  };
  return { accessor, moves };
}

describe(INV, () => {
  it.each(["waiting", "prioritized", "delayed", "waiting-children"])(
    `${INV}: a %s stalled job is left to BullMQ's retry and never moved`,
    async (state) => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      for (const progress of [0, 30, 95]) {
        const { accessor, moves } = accessorFor(state, { locked: false, progress });
        const result = await handleStalledJob("job-1", accessor);
        expect(result).toMatchObject({ success: true, action: "left_for_retry" });
        expect(moves).not.toHaveBeenCalled();
      }
    }
  );

  it.each(["completed", "failed"])(`${INV}: a %s job is skipped`, async (state) => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { accessor, moves } = accessorFor(state, { locked: false });
    const result = await handleStalledJob("job-1", accessor);
    expect(result).toMatchObject({ success: true, action: "skipped" });
    expect(moves).not.toHaveBeenCalled();
  });

  it(`${INV}: an unknown job (gone) is not_found`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { accessor, moves } = accessorFor("unknown", { locked: false });
    const result = await handleStalledJob("job-1", accessor);
    expect(result).toMatchObject({ success: true, action: "not_found" });
    expect(moves).not.toHaveBeenCalled();
  });

  it(`${INV}: an active job holding its lock is not moved, however old processedOn is`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    for (const progress of [0, 30, 95]) {
      const { accessor, moves } = accessorFor("active", {
        locked: true,
        processedOn: Date.now() - 24 * HOUR_MS,
        progress,
      });
      const result = await handleStalledJob("job-1", accessor);
      expect(result).toMatchObject({ success: true, action: "skipped" });
      expect(moves).not.toHaveBeenCalled();
    }
  });

  it(`${INV}: an active job without a lock is moved, however recent processedOn is`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { accessor, moves } = accessorFor("active", {
      locked: false,
      processedOn: Date.now() - 1_000,
    });
    const result = await handleStalledJob("job-1", accessor);
    expect(result).toMatchObject({ success: true, action: "moved_to_failed" });
    expect(moves).toHaveBeenCalledTimes(1);
    expect(classifyStalledJobState("active", false)).toBeNull();
    expect(classifyStalledJobState("active", true)).toBe("skipped");
  });
});
