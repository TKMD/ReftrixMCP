// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-CACHE-NO-REWRITE-ON-HIT-006
 *
 * `PersistentCache.get()` は hit のたびに 100ms 後の debounce 書き込みを予約しており、
 * 書き込みは cache 全体を整形 JSON で書き直していた。MCP server の 4203 件の cache で
 * 1 回 478ms (maxSize 10000 で約 1.1s) event loop を止め、検索 P95 500ms の目標を超えていた。
 * 本 INV は、hit では書き込まないこと、set などの変更は引き続き書くこと、書いたファイルが
 * 整形なしであること、以前の整形済み cache.json も読めることを assert する。
 *
 * `PersistentCache.get()` scheduled a debounced write 100 ms after every hit, and the
 * write rewrote the whole cache as pretty-printed JSON: 478 ms of event loop per write
 * with the MCP server's 4203-entry cache (about 1.1 s at maxSize 10000), above the 500 ms
 * search P95 target. This INV asserts a hit never writes, mutations still write, the
 * written file is compact, and older pretty-printed cache.json files still load.
 *
 * executable invariant. `.skip()` / `.todo()` forbidden; failure = P0 incident.
 *
 * @module tests/regression/standing/large-page/inv-cache-no-rewrite-on-hit-006
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { assertInvName } from "../_setup/inv-assert";
import { PersistentCache } from "../../../../src/services/persistent-cache";

const INV = "INV-CACHE-NO-REWRITE-ON-HIT-006";
/** Longer than the 100 ms save debounce, so a scheduled write would have fired. */
const PAST_DEBOUNCE_MS = 300;

interface RenameCounter {
  impl: (oldPath: string, newPath: string) => Promise<void>;
  calls: () => number;
}

/** DI seam: counts every completed write (each write ends in one rename). */
function makeRenameCounter(): RenameCounter {
  let calls = 0;
  return {
    impl: async (oldPath, newPath): Promise<void> => {
      calls++;
      await fs.rename(oldPath, newPath);
    },
    calls: () => calls,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `done` every 10 ms; fails after `timeoutMs` (bounded, no fixed sleep). */
async function waitUntil(done: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await wait(10);
  }
}

describe(`${INV}: a cache hit never rewrites the cache file`, () => {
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

  function open(counter: RenameCounter): PersistentCache<string> {
    return new PersistentCache<string>({
      dbPath: tmpDir,
      maxSize: 100,
      defaultTtlMs: 60_000,
      enableLogging: false,
      sweepOnInit: false,
      skipFlushOnClose: true,
      renameImpl: counter.impl,
    });
  }

  it(`${INV}: repeated get() hits schedule no disk write, while set() still persists`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-hit-"));
    const counter = makeRenameCounter();
    cache = open(counter);

    await cache.set("a", "1");
    expect(counter.calls()).toBe(1);

    for (let i = 0; i < 10; i++) {
      expect(await cache.get("a")).toBe("1");
    }
    await wait(PAST_DEBOUNCE_MS);
    expect(counter.calls()).toBe(1);

    await cache.set("b", "2");
    expect(counter.calls()).toBe(2);
    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(body.entries).sort()).toEqual(["a", "b"]);
  });

  it(`${INV}: an expired entry removed by get() is still persisted`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-hit-exp-"));
    const counter = makeRenameCounter();
    cache = open(counter);

    await cache.set("short", "x", 20);
    await cache.set("long", "y");
    expect(counter.calls()).toBe(2);
    await wait(40);

    expect(await cache.get("short")).toBeNull();
    await waitUntil(() => counter.calls() >= 3);
    expect(counter.calls()).toBe(3);
    const body = JSON.parse(await fs.readFile(path.join(tmpDir, "cache.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(body.entries)).toEqual(["long"]);
  });

  it(`${INV}: the written cache.json is compact JSON`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-hit-compact-"));
    cache = open(makeRenameCounter());

    await cache.set("a", "1");
    const content = await fs.readFile(path.join(tmpDir, "cache.json"), "utf8");
    expect(content).not.toContain("\n");
    expect(content).toBe(JSON.stringify(JSON.parse(content)));
  });

  it(`${INV}: an older pretty-printed cache.json still loads`, async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-hit-legacy-"));
    const now = Date.now();
    const legacy = {
      entries: {
        old: {
          value: "legacy",
          createdAt: now,
          expiresAt: now + 60_000,
          lastAccessedAt: now,
          accessCount: 3,
        },
      },
      accessOrder: ["old"],
      stats: { hits: 0, misses: 0, evictionCount: 0, writeErrorCount: 0, readErrorCount: 0 },
    };
    await fs.writeFile(path.join(tmpDir, "cache.json"), JSON.stringify(legacy, null, 2), "utf8");

    cache = open(makeRenameCounter());
    expect(await cache.get("old")).toBe("legacy");
  });
});
