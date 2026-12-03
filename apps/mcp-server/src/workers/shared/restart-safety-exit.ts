// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Bounded safety after a watchdog-requested restart (INV-WORKER-PROGRESS-WATCHDOG-001).
 * watchdog が求めた再起動の後の上限付きの安全策。
 *
 * `requestPlannedRestart` returns true once the IPC send succeeds, but the supervisor may still drop
 * the message (its verifier rejects it, or the child is not in its binding table). The page worker has
 * already started `close()` by then, so without a shutdown it would sit closed and silently stop
 * taking jobs. If no `shutdown` message arrives within {@link restartSafetyExitDelayMs} after the close
 * settles, the process logs an error and exits with code 1; the supervisor treats that as an
 * unexpected exit and restarts the worker.
 * `requestPlannedRestart` は IPC の送信に成功すれば true を返すが、supervisor が捨てることはある（verifier
 * が弾く、binding table に無い）。page worker はその時点で `close()` を始めているので、shutdown が来なければ
 * 閉じたまま黙って job を取らなくなる。close の決着から {@link restartSafetyExitDelayMs} 以内に `shutdown`
 * が来なければ error を記録して code 1 で終了し、supervisor が予期しない終了として再起動する。
 *
 * @module workers/shared/restart-safety-exit
 */

import { logger } from "../../utils/logger";
import { safeParseInt } from "../../utils/safe-parse-int";

/**
 * Same env parsing as the supervisor (`getWorkerSupervisor` shutdownTimeoutMs: default 10000, range
 * 1000..3600000; `getRestartDelayMsForType("page")`: default 3000, range 500..86400000; out of range →
 * default). The worker does not import the supervisor module; the standing test pins these against it.
 * supervisor と同じ env の読み方（shutdownTimeoutMs: 既定 10000・範囲 1000..3600000、
 * `getRestartDelayMsForType("page")`: 既定 3000・範囲 500..86400000。範囲外は既定値）。worker は
 * supervisor の module を import しない。常設テストが supervisor の値と一致することを固定する。
 */
const SUPERVISOR_SHUTDOWN_TIMEOUT_DEFAULT_MS = 10000;
const SUPERVISOR_SHUTDOWN_TIMEOUT_MIN_MS = 1000;
const SUPERVISOR_SHUTDOWN_TIMEOUT_MAX_MS = 3_600_000;
const PAGE_RESTART_DELAY_DEFAULT_MS = 3000;
const PAGE_RESTART_DELAY_MIN_MS = 500;
const PAGE_RESTART_DELAY_MAX_MS = 86_400_000;

/**
 * Largest delay `setTimeout` keeps (2^31 - 1 ms); a longer one fires after 1 ms. The bounds above keep
 * the sum far below it (at most 1 h + 24 h); the clamp is a backstop.
 * `setTimeout` が守る最長の待ち（2^31 - 1 ms）。それより長いと 1 ms で発火する。上の範囲で和はこれを
 * 大きく下回る（最大 1 時間 + 24 時間）。clamp は念のため。
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * How long a closed worker waits for the supervisor's `shutdown` before exiting on its own: the
 * supervisor's shutdown timeout plus the page restart delay (13 s by default). No env var of its own.
 * 閉じた worker が supervisor の `shutdown` を待つ時間: supervisor の shutdown timeout と page の再起動
 * 待ちの和（既定 13 秒）。専用の env var は持たない。
 */
export function restartSafetyExitDelayMs(): number {
  const shutdownTimeoutMs = safeParseInt(
    process.env.WORKER_SHUTDOWN_TIMEOUT_MS,
    SUPERVISOR_SHUTDOWN_TIMEOUT_DEFAULT_MS,
    { min: SUPERVISOR_SHUTDOWN_TIMEOUT_MIN_MS, max: SUPERVISOR_SHUTDOWN_TIMEOUT_MAX_MS }
  );
  const restartDelayMs = safeParseInt(
    process.env.WORKER_RESTART_DELAY_MS,
    PAGE_RESTART_DELAY_DEFAULT_MS,
    { min: PAGE_RESTART_DELAY_MIN_MS, max: PAGE_RESTART_DELAY_MAX_MS }
  );
  return Math.min(shutdownTimeoutMs + restartDelayMs, MAX_TIMER_DELAY_MS);
}

/** Subscribe to IPC messages; returns the unsubscribe / IPC メッセージを購読し、解除関数を返す */
export type IpcMessageSubscriber = (listener: (message: unknown) => void) => () => void;

/** Dependencies (tests inject them) / 依存（テストが差し替える） */
export interface RestartSafetyExitDeps {
  delayMs?: number;
  exit?: (code: number) => void;
  subscribe?: IpcMessageSubscriber;
}

const subscribeToProcessMessages: IpcMessageSubscriber = (listener) => {
  process.on("message", listener);
  return (): void => {
    process.off("message", listener);
  };
};

function isShutdownMessage(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === "shutdown"
  );
}

/**
 * Exit with code 1 unless a `shutdown` message arrives before `delayMs` has passed after `closed`
 * settles. Listening starts at once, so a shutdown that arrives before the close settles counts.
 * `closed` の決着から `delayMs` 以内に `shutdown` が来なければ code 1 で終了する。購読はすぐ始めるので、
 * close の決着より前に来た shutdown も数える。
 */
export function exitUnlessShutdownArrives(
  closed: Promise<unknown>,
  deps: RestartSafetyExitDeps = {}
): void {
  const delayMs = deps.delayMs ?? restartSafetyExitDelayMs();
  const exit = deps.exit ?? ((code: number): void => process.exit(code));
  let shutdownArrived = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const unsubscribe = (deps.subscribe ?? subscribeToProcessMessages)((message) => {
    if (!isShutdownMessage(message)) return;
    shutdownArrived = true;
    if (timer !== null) clearTimeout(timer);
    unsubscribe();
  });

  const arm = (): void => {
    if (shutdownArrived) return;
    timer = setTimeout(() => {
      unsubscribe();
      logger.error(
        "[PageAnalyzeWorker] No shutdown arrived after the watchdog restart request; exiting so the supervisor restarts the worker",
        { delayMs }
      );
      exit(1);
    }, delayMs);
  };
  closed.then(arm, arm);
}
