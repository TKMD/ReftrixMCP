// SPDX-License-Identifier: AGPL-3.0-only
/**
 * WorkerActiveLockService — waiting on its own Redis client (INV-WORKER-LOCK-003).
 *
 * The real-Redis standing test (`inv-worker-lock-003-owned-client-first-call`)
 * covers the first-call race. These cases need control over the client's
 * status and events, so the owned client is a fake:
 *   - the 3 s timeout path resolves and leaves no listener behind,
 *   - after `end` (retry strategy gave up) the client reconnects,
 *   - after `close()` it does not.
 *
 * 自前 client の待ち合わせ: timeout 経路で listener が残らないこと、`end` から
 * 再接続すること、`close()` 後は再接続しないことを偽の client で確かめる。
 */
import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { holder } = vi.hoisted(() => ({ holder: { current: undefined as unknown } }));

vi.mock("../../src/config/redis", () => ({
  createRedisClient: (): unknown => holder.current,
}));

import { WorkerActiveLockService } from "../../src/services/worker-active-lock.service";

class FakeRedis extends EventEmitter {
  status: string;
  connect = vi.fn(async (): Promise<void> => {
    this.status = "connecting";
  });
  eval = vi.fn(async (): Promise<number> => 1);
  quit = vi.fn(async (): Promise<string> => {
    this.status = "end";
    return "OK";
  });
  constructor(status: string) {
    super();
    this.status = status;
  }
  becomeReady(): void {
    this.status = "ready";
    this.emit("ready");
  }
}

describe("WorkerActiveLockService owned client (INV-WORKER-LOCK-003)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up waiting after 3 s, still sends the command, and leaves no listener", async () => {
    const fake = new FakeRedis("connecting");
    holder.current = fake;
    const svc = new WorkerActiveLockService();

    const pending = svc.extendLock("page", "nonce-1");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fake.eval).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(true);

    expect(fake.eval).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount("ready")).toBe(0);
    expect(fake.listenerCount("end")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnects from end and waits for ready before the command", async () => {
    const fake = new FakeRedis("end");
    holder.current = fake;
    const svc = new WorkerActiveLockService();

    const pending = svc.extendLock("page", "nonce-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.eval).not.toHaveBeenCalled();

    fake.becomeReady();
    await expect(pending).resolves.toBe(true);
    expect(fake.eval).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount("ready")).toBe(0);
    expect(fake.listenerCount("end")).toBe(0);
  });

  it("does not reconnect after close()", async () => {
    const fake = new FakeRedis("ready");
    holder.current = fake;
    const svc = new WorkerActiveLockService();

    await svc.close();
    expect(fake.status).toBe("end");
    await svc.extendLock("page", "nonce-1");
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it("an injected client is used as is (no connect, no wait)", async () => {
    const fake = new FakeRedis("end");
    holder.current = undefined;
    const svc = new WorkerActiveLockService({ redis: fake as never });

    await svc.extendLock("page", "nonce-1");
    expect(fake.connect).not.toHaveBeenCalled();
    expect(fake.eval).toHaveBeenCalledTimes(1);
  });
});
