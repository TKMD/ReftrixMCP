// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-WORKER-LOCK-003 — the lock service's OWN Redis client must not fail the
 * first command of a fresh process.
 *
 * Regression (2026-11-09 analysis-performance test): every job logged
 * "checkExistingLock failed (redis unavailable)" / "per-job lock acquire threw
 * (fail-open)" and then "[Redis] Connected". `new WorkerActiveLockService()`
 * creates a `purpose: "client"` connection (`lazyConnect: true`,
 * `enableOfflineQueue: false`), so a command sent before the connection is
 * ready is rejected at once and the caller fails open — the dual-run guard
 * was off on that path. The other standing tests inject a client with
 * `enableOfflineQueue: true`, which hid this.
 *
 * 自前の接続（lazyConnect + offline queue なし）では、接続前の最初のコマンドが
 * 即座に失敗し、呼び出し側が fail-open していた。他の常設テストは offline queue
 * ありの client を注入していたため見逃していた。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  WorkerActiveLockService,
  generateBootToken,
} from "../../../../src/services/worker-active-lock.service";
import { assertInvName } from "../_setup/inv-assert";

describe("INV-WORKER-LOCK-003: owned client is ready before the first lock command", () => {
  let savedRedisUrl: string | undefined;
  let service: WorkerActiveLockService | null = null;

  beforeEach(() => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-WORKER-LOCK-003");
    savedRedisUrl = process.env.REDIS_URL;
    if (!savedRedisUrl) {
      throw new Error("[INV-WORKER-LOCK-003] REDIS_URL not set by globalSetup");
    }
  });

  afterEach(async () => {
    await service?.close();
    service = null;
    process.env.REDIS_URL = savedRedisUrl;
  });

  it("INV-WORKER-LOCK-003: OC1 — first probeExistingLock on a fresh owned client reaches Redis (not unavailable)", async () => {
    service = new WorkerActiveLockService();
    const probe = await service.probeExistingLock("embedding-backfill");
    expect(probe.unavailable).toBe(false);
  });

  it("INV-WORKER-LOCK-003: OC2 — first tryAcquireLock on a fresh owned client acquires (ok), and a second fresh service sees already_held", async () => {
    service = new WorkerActiveLockService();
    const nonce = generateBootToken();
    const first = await service.tryAcquireLock("page", nonce);
    expect(first).toEqual({ ok: true });
    const other = new WorkerActiveLockService();
    try {
      const second = await other.tryAcquireLock("page", generateBootToken());
      expect(second.ok).toBe(false);
      expect(second.ok === false && second.reason).toBe("already_held");
    } finally {
      await other.close();
      await service.releaseLock("page", nonce);
    }
  });

  it("INV-WORKER-LOCK-003: OC3 — concurrent first calls on one fresh owned client all reach Redis", async () => {
    service = new WorkerActiveLockService();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => service!.probeExistingLock("embedding-backfill"))
    );
    for (const r of results) expect(r.unavailable).toBe(false);
  });

  it("INV-WORKER-LOCK-003: OC4 — unreachable Redis still reports unavailable within a bounded time (fail-open contract kept)", async () => {
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    service = new WorkerActiveLockService();
    const t0 = Date.now();
    const probe = await service.probeExistingLock("embedding-backfill");
    expect(probe.unavailable).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 20_000);
});
