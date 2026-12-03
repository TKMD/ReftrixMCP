// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-CACHE-WRITE-SINGLE-FLIGHT-005
 *
 * `PersistentCache.saveToDisk()` は全 entry を JSON 化して丸ごと書き直す。
 * `LayoutEmbeddingService` は `cache.set()` を await せずに呼ぶため、従来は embedding
 * 1 件ごとに cache 全体の書き込みが並行に積み上がり、105MB の cache.json で 1 件あたり
 * 約 200MB ずつ RSS が増えて Phase 5 text child が 4096MB の kill 閾値に達していた
 * (実測: background_text child が 13 件で 4364MB、2026-11-25)。
 * 本 INV は、書き込みが同時に 1 本だけで、その間の save 要求が 1 本にまとめられ、
 * まとめた書き込みが全 entry を含むことを assert する。
 *
 * `saveToDisk()` rewrites the whole cache on every call and `LayoutEmbeddingService`
 * calls `cache.set()` without awaiting it, so full-cache writes piled up in parallel
 * (about 200 MB of RSS per embedding with a 105 MB cache.json; the Phase 5 text child
 * hit the 4096 MB kill threshold after 13 embeddings). This INV asserts at most one
 * write is in flight, saves requested meanwhile coalesce into one, and the coalesced
 * write contains every entry.
 *
 * executable invariant. `.skip()` / `.todo()` forbidden; failure = P0 incident.
 *
 * @module tests/regression/standing/large-page/inv-cache-write-single-flight-005
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { assertInvName } from "../_setup/inv-assert";
import { PersistentCache } from "../../../../src/services/persistent-cache";
import { CACHE_TEMP_REGEX } from "../../../../src/services/cache-temp-const";

const INV = "INV-CACHE-WRITE-SINGLE-FLIGHT-005";
const BURST = 20;

interface RenameProbe {
  impl: (oldPath: string, newPath: string) => Promise<void>;
  calls: () => number;
  maxConcurrent: () => number;
}

/** DI seam: a slow rename that records how many writes overlap. */
function makeRenameProbe(delayMs: number): RenameProbe {
  let inFlight = 0;
  let max = 0;
  let calls = 0;
  return {
    impl: async (oldPath, newPath): Promise<void> => {
      calls++;
      inFlight++;
      max = Math.max(max, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        await fs.rename(oldPath, newPath);
      } finally {
        inFlight--;
      }
    },
    calls: () => calls,
    maxConcurrent: () => max,
  };
}

async function countOrphanTemps(dir: string): Promise<number> {
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  return files.filter((f) => CACHE_TEMP_REGEX.test(f)).length;
}

describe(`${INV}: cache writes are single-flight and coalesced`, () => {
  let tmpDir = "";
  let cache: PersistentCache<string> | null = null;

  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV));

  afterEach(async () => {
    if (cache) {
      await cache.close().catch(() => {});
      cache = null;
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it(`${INV}: a burst of un-awaited set() calls never overlaps writes and persists every entry`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-"));
    const probe = makeRenameProbe(30);
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      renameImpl: probe.impl,
    });

    // Same call pattern as LayoutEmbeddingService: set() is not awaited per item.
    const pending: Promise<void>[] = [];
    for (let i = 0; i < BURST; i++) {
      pending.push(cache.set(`k${i}`, `v${i}`));
    }
    await Promise.all(pending);

    expect(probe.maxConcurrent()).toBe(1);
    // One write for the first set, one coalesced write for the other 19.
    expect(probe.calls()).toBeLessThanOrEqual(2);

    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(body.entries)).toHaveLength(BURST);
    expect(await countOrphanTemps(tmpDir)).toBe(0);
  });

  it(`${INV}: a set() issued while a write is in flight resolves only after a write that contains it`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-late-"));
    const probe = makeRenameProbe(30);
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      renameImpl: probe.impl,
    });

    const first = cache.set("first", "1");
    await new Promise((resolve) => setTimeout(resolve, 5)); // first write is now in flight
    await cache.set("late", "2");

    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(body.entries).sort()).toEqual(["first", "late"]);
    await first;
    expect(probe.maxConcurrent()).toBe(1);
  });

  it(`${INV}: a queued write does not run after close() with skipFlushOnClose (no empty overwrite)`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-close-"));
    const probe = makeRenameProbe(30);
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      skipFlushOnClose: true,
      renameImpl: probe.impl,
    });

    const first = cache.set("first", "1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = cache.set("second", "2");
    await cache.close();
    cache = null;
    await Promise.allSettled([first, queued]);

    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    // The in-flight write landed; nothing overwrote it with the cleared map.
    expect(Object.keys(body.entries)).toEqual(["first"]);
    expect(await countOrphanTemps(tmpDir)).toBe(0);
  });

  it(`${INV}: a failed in-flight write does not reject the queued coalesced write`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-inflight-fail-"));
    let calls = 0;
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      writeRetries: 1,
      renameImpl: async (oldPath, newPath): Promise<void> => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (calls === 1) throw new Error("first write fails");
        await fs.rename(oldPath, newPath);
      },
    });

    const first = cache.set("first", "1");
    first.catch(() => {}); // asserted below; avoid an unhandled rejection meanwhile
    await new Promise((resolve) => setTimeout(resolve, 5)); // first write in flight
    const queuedA = cache.set("a", "2");
    const queuedB = cache.set("b", "3");

    await expect(first).rejects.toThrow("first write fails");
    await expect(queuedA).resolves.toBeUndefined();
    await expect(queuedB).resolves.toBeUndefined();
    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    // The queued write carries every entry, including the one whose write failed.
    expect(Object.keys(body.entries).sort()).toEqual(["a", "b", "first"]);
    expect(await countOrphanTemps(tmpDir)).toBe(0);
  });

  it(`${INV}: a failed queued write rejects every coalesced caller`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-queued-fail-"));
    let calls = 0;
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      writeRetries: 1,
      renameImpl: async (oldPath, newPath): Promise<void> => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (calls > 1) throw new Error("queued write fails");
        await fs.rename(oldPath, newPath);
      },
    });

    const first = cache.set("first", "1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = [cache.set("a", "2"), cache.set("b", "3"), cache.set("c", "4")];

    await expect(first).resolves.toBeUndefined();
    const results = await Promise.allSettled(queued);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(calls).toBe(2); // the three callers shared one queued write
    expect(await countOrphanTemps(tmpDir)).toBe(0);
  });

  it(`${INV}: close() with the final flush during an in-flight write persists the latest entries`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-sf-close-flush-"));
    const probe = makeRenameProbe(30);
    cache = new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      skipFlushOnClose: false,
      renameImpl: probe.impl,
    });

    const first = cache.set("first", "1");
    await new Promise((resolve) => setTimeout(resolve, 5)); // first write in flight
    const second = cache.set("second", "2");
    await cache.close();
    cache = null;
    await Promise.all([first, second]);

    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(body.entries).sort()).toEqual(["first", "second"]);
    expect(probe.maxConcurrent()).toBe(1);
    expect(await countOrphanTemps(tmpDir)).toBe(0);
  });
});
