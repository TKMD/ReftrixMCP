// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * exitUnlessShutdownArrives: the closed page worker exits with code 1 when the supervisor never sends
 * `shutdown` after a watchdog restart request (INV-WORKER-PROGRESS-WATCHDOG-001 e3-e5 cover the worker).
 * exitUnlessShutdownArrives: watchdog の再起動要求の後に supervisor が `shutdown` を送らなければ、閉じた
 * page worker は code 1 で終了する（worker 側は常設 INV-WORKER-PROGRESS-WATCHDOG-001 e3-e5）。
 */

import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  exitUnlessShutdownArrives,
  type IpcMessageSubscriber,
} from "../../../src/workers/shared/restart-safety-exit";

const DELAY_MS = 13_000;

function fakeIpc(): {
  subscribe: IpcMessageSubscriber;
  send: (m: unknown) => void;
  count: () => number;
} {
  const emitter = new EventEmitter();
  return {
    subscribe: (listener) => {
      emitter.on("message", listener);
      return () => emitter.off("message", listener);
    },
    send: (message) => emitter.emit("message", message),
    count: () => emitter.listenerCount("message"),
  };
}

describe("exitUnlessShutdownArrives", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exits with code 1 once the delay has passed after the close settles", async () => {
    const ipc = fakeIpc();
    const exit = vi.fn();
    let settle: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      settle = resolve;
    });
    exitUnlessShutdownArrives(closed, { delayMs: DELAY_MS, exit, subscribe: ipc.subscribe });

    // The wait starts when the close settles, not before / 待ちは close の決着から始まる
    await vi.advanceTimersByTimeAsync(10 * DELAY_MS);
    expect(exit).not.toHaveBeenCalled();
    settle();
    await vi.advanceTimersByTimeAsync(DELAY_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(ipc.count()).toBe(0);
  });

  it("does not exit when a shutdown arrives after the close; other messages do not count", async () => {
    const ipc = fakeIpc();
    const exit = vi.fn();
    exitUnlessShutdownArrives(Promise.resolve(), {
      delayMs: DELAY_MS,
      exit,
      subscribe: ipc.subscribe,
    });
    await vi.advanceTimersByTimeAsync(DELAY_MS / 2);
    ipc.send({ type: "heartbeat" });
    ipc.send("shutdown");
    ipc.send({ type: "shutdown" });
    await vi.advanceTimersByTimeAsync(10 * DELAY_MS);
    expect(exit).not.toHaveBeenCalled();
    expect(ipc.count()).toBe(0);
  });

  it("does not exit when the shutdown arrived before the close settled", async () => {
    const ipc = fakeIpc();
    const exit = vi.fn();
    let settle: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      settle = resolve;
    });
    exitUnlessShutdownArrives(closed, { delayMs: DELAY_MS, exit, subscribe: ipc.subscribe });
    ipc.send({ type: "shutdown" });
    settle();
    await vi.advanceTimersByTimeAsync(10 * DELAY_MS);
    expect(exit).not.toHaveBeenCalled();
  });

  it("arms the wait even when the close rejects", async () => {
    const ipc = fakeIpc();
    const exit = vi.fn();
    exitUnlessShutdownArrives(Promise.reject(new Error("close failed")), {
      delayMs: DELAY_MS,
      exit,
      subscribe: ipc.subscribe,
    });
    await vi.advanceTimersByTimeAsync(DELAY_MS);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
