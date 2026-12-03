// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Child-side planned restart request (IPC `planned-restart-request`).
 * 子プロセス側の計画的再起動の要求（IPC `planned-restart-request`）。
 *
 * The supervisor answers it with the same restart it runs when `maxJobsBeforeRestart` is reached
 * (`initiateRestart` → IPC `shutdown` → `worker.close()`, which waits for the job in flight to settle,
 * then respawn). It never pauses the worker, so it is safe on the failure path (INV-NEXT-JOB-RACE-001).
 * supervisor は `maxJobsBeforeRestart` 到達時と同じ再起動で応える（`initiateRestart` → IPC `shutdown` →
 * 実行中の job の決着を待つ `worker.close()` → 再起動）。worker を pause しないので失敗経路でも安全。
 *
 * @module workers/shared/planned-restart-request
 */

import type { WorkerType } from "../../types/worker-type";
import type { WorkerIpcMessage } from "../../schemas/worker-ipc.schema";
import { logger } from "../../utils/logger";

/**
 * Ask the supervisor for a planned restart. Returns false when there is no IPC channel (the worker
 * was not started by the supervisor) or the send fails; never throws.
 * supervisor に計画的再起動を要求する。IPC が無い（supervisor 外で起動）か送信に失敗したら false。throw しない。
 */
export function requestPlannedRestart(workerType: WorkerType, reason: string): boolean {
  if (typeof process.send !== "function") {
    logger.warn("[PlannedRestartRequest] No IPC channel; restart not requested", {
      workerType,
      reason,
    });
    return false;
  }
  const message: WorkerIpcMessage = {
    type: "planned-restart-request",
    workerType,
    timestamp: Date.now(),
  };
  try {
    process.send(message);
    logger.warn("[PlannedRestartRequest] Planned restart requested", { workerType, reason });
    return true;
  } catch (error) {
    logger.warn("[PlannedRestartRequest] IPC send failed; restart not requested", {
      workerType,
      reason,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
