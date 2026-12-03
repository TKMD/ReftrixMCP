// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-CACHE-PROCESS-KIND-007
 *
 * Embedding cache の `<root>/mcp-server/` を使い close で flush するのは MCP server 本体
 * だけ。従来は `REFTRIX_WORKER_CHILD_TYPE` の無いプロセス (手動起動の worker とその
 * Phase 5 child) も `mcp-server/` を使い skipFlushOnClose=false だったため、起動時に
 * MCP server の 105MB の cache を読み、同じファイルを書き合っていた (最後に書いた方が勝つ)。
 * 本 INV は次を assert する:
 *   - MCP server の印が無いプロセスは supervisor 経由か否かに関わらず per-pid dir
 *     (`<label>-<pid>`) を使い、close で flush しない
 *   - 印は `src/index.ts` の main() が立て、env ではないので fork 先に引き継がない
 *   - MCP server の shutdown は上限付きで cache を close して flush する
 *   - 死んだ `worker-<pid>` dir は起動時 sweep で回収される
 *
 * Only the MCP server uses `<root>/mcp-server/` and flushes on close. Processes without
 * `REFTRIX_WORKER_CHILD_TYPE` (manually launched workers and their Phase 5 children)
 * used `mcp-server/` with skipFlushOnClose=false, read the MCP server's 105 MB cache at
 * start and raced it (last writer wins). This INV asserts every non-MCP process uses a
 * per-pid dir and skips the close flush, the MCP server mark is module state set by
 * `src/index.ts` main() (never inherited by forks), the MCP server shutdown closes the
 * cache with a bound, and dead `worker-<pid>` dirs are swept.
 *
 * executable invariant. `.skip()` / `.todo()` forbidden; failure = P0 incident.
 *
 * @module tests/regression/standing/large-page/inv-cache-process-kind-007
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as path from "path";
import * as os from "os";
import { assertInvName } from "../_setup/inv-assert";
import { sweepDeadWorkerDirs } from "../../../../src/services/cache-orphan-sweep";
import type * as LayoutEmbeddingNs from "../../../../src/services/layout-embedding.service";

const INV = "INV-CACHE-PROCESS-KIND-007";
const SRC_INDEX = path.resolve(__dirname, "../../../../src/index.ts");

type LayoutEmbeddingModule = typeof LayoutEmbeddingNs;

/** Fresh module instance (module state = no MCP server mark). */
async function freshModule(): Promise<LayoutEmbeddingModule> {
  vi.resetModules();
  return import("../../../../src/services/layout-embedding.service");
}

async function readCacheText(dbPath: string): Promise<string> {
  return fs.readFile(path.join(dbPath, "cache.json"), "utf8");
}

/**
 * Writes a pretty-printed cache.json with one entry. A write by PersistentCache is
 * compact JSON, so the file keeps its newlines until something flushes.
 */
async function seedCache(dbPath: string): Promise<void> {
  await fs.mkdir(dbPath, { recursive: true });
  const now = Date.now();
  const body = {
    entries: {
      k: {
        value: { embedding: [0.1], modelName: "m", textHash: "h", createdAt: now },
        createdAt: now,
        expiresAt: now + 60_000,
        lastAccessedAt: now,
        accessCount: 0,
      },
    },
    accessOrder: ["k"],
    stats: { hits: 0, misses: 0, evictionCount: 0, writeErrorCount: 0, readErrorCount: 0 },
  };
  await fs.writeFile(path.join(dbPath, "cache.json"), JSON.stringify(body, null, 2), "utf8");
}

describe(`${INV}: only the MCP server uses mcp-server/ and flushes on close`, () => {
  let root = "";
  const saved = {
    childType: process.env.REFTRIX_WORKER_CHILD_TYPE,
    root: process.env.REFTRIX_EMBEDDING_CACHE_ROOT,
    enabled: process.env.EMBEDDING_CACHE_ENABLED,
  };

  beforeEach(async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    root = await fs.mkdtemp(path.join(os.tmpdir(), "reftrix-cache-kind-"));
    process.env.REFTRIX_EMBEDDING_CACHE_ROOT = root;
    delete process.env.REFTRIX_WORKER_CHILD_TYPE;
    delete process.env.EMBEDDING_CACHE_ENABLED;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const [key, value] of [
      ["REFTRIX_WORKER_CHILD_TYPE", saved.childType],
      ["REFTRIX_EMBEDDING_CACHE_ROOT", saved.root],
      ["EMBEDDING_CACHE_ENABLED", saved.enabled],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it(`${INV}: a process without the MCP mark or REFTRIX_WORKER_CHILD_TYPE uses worker-<pid>`, async () => {
    const mod = await freshModule();
    const cfg = mod.resolvePerWorkerCacheConfig();
    expect(cfg.dbPath).toBe(path.join(root, `worker-${process.pid}`));
  });

  it(`${INV}: a supervised child keeps <type>-<pid> even without the MCP mark`, async () => {
    process.env.REFTRIX_WORKER_CHILD_TYPE = "embedding-backfill";
    const mod = await freshModule();
    expect(mod.resolvePerWorkerCacheConfig().dbPath).toBe(
      path.join(root, `embedding-backfill-${process.pid}`)
    );
  });

  it(`${INV}: the MCP mark selects mcp-server/ and wins over an inherited child type`, async () => {
    process.env.REFTRIX_WORKER_CHILD_TYPE = "page";
    const mod = await freshModule();
    mod.markEmbeddingCacheMcpServerProcess();
    expect(mod.resolvePerWorkerCacheConfig().dbPath).toBe(path.join(root, "mcp-server"));
    // The mark is module state, not env: nothing a fork could inherit.
    expect(Object.values(process.env).some((v) => v === "mcp-server")).toBe(false);
  });

  it(`${INV}: a non-MCP process does not flush on close`, async () => {
    const mod = await freshModule();
    const cfg = mod.resolvePerWorkerCacheConfig();
    await seedCache(cfg.dbPath as string);
    mod.initializeEmbeddingCache(cfg);
    expect((await mod.getEmbeddingCacheStats())?.size).toBe(1); // loaded
    await mod.closeEmbeddingCache();
    expect(await readCacheText(cfg.dbPath as string)).toContain("\n");
  });

  it(`${INV}: the MCP server flushes through the bounded shutdown close`, async () => {
    const mod = await freshModule();
    mod.markEmbeddingCacheMcpServerProcess();
    const cfg = mod.resolvePerWorkerCacheConfig();
    await seedCache(cfg.dbPath as string);
    mod.initializeEmbeddingCache(cfg);
    expect((await mod.getEmbeddingCacheStats())?.size).toBe(1);
    await mod.closeEmbeddingCacheForShutdown(5_000);
    const text = await readCacheText(cfg.dbPath as string);
    expect(text).not.toContain("\n");
    expect(Object.keys((JSON.parse(text) as { entries: object }).entries)).toEqual(["k"]);
  });

  it(`${INV}: close during initialisation does not overwrite an existing cache.json`, async () => {
    const mod = await freshModule();
    mod.markEmbeddingCacheMcpServerProcess();
    const cfg = mod.resolvePerWorkerCacheConfig();
    await seedCache(cfg.dbPath as string);
    // SIGTERM right after the MCP server creates the cache: close() runs while
    // cache.json is still being read.
    mod.initializeEmbeddingCache(cfg);
    await mod.closeEmbeddingCacheForShutdown(5_000);
    const text = await readCacheText(cfg.dbPath as string);
    expect(Object.keys((JSON.parse(text) as { entries: object }).entries)).toEqual(["k"]);
  });

  it(`${INV}: close does not replace a cache.json that failed to load`, async () => {
    const mod = await freshModule();
    mod.markEmbeddingCacheMcpServerProcess();
    const cfg = mod.resolvePerWorkerCacheConfig();
    await fs.mkdir(cfg.dbPath as string, { recursive: true });
    const corrupt = '{"entries": {"k": ';
    await fs.writeFile(path.join(cfg.dbPath as string, "cache.json"), corrupt, "utf8");
    mod.initializeEmbeddingCache(cfg);
    await mod.closeEmbeddingCacheForShutdown(5_000);
    expect(await readCacheText(cfg.dbPath as string)).toBe(corrupt);
  });

  it(`${INV}: the shutdown close resolves within its bound when close() hangs or fails`, async () => {
    const mod = await freshModule();
    const { PersistentCache } = await import("../../../../src/services/persistent-cache");
    mod.markEmbeddingCacheMcpServerProcess();
    mod.initializeEmbeddingCache(mod.resolvePerWorkerCacheConfig());

    vi.spyOn(PersistentCache.prototype, "close").mockImplementation(
      () => new Promise<void>(() => {})
    );
    const started = Date.now();
    await mod.closeEmbeddingCacheForShutdown(50);
    expect(Date.now() - started).toBeLessThan(2_000);

    vi.spyOn(PersistentCache.prototype, "close").mockRejectedValue(new Error("disk full"));
    mod.initializeEmbeddingCache(mod.resolvePerWorkerCacheConfig());
    await expect(mod.closeEmbeddingCacheForShutdown(5_000)).resolves.toBeUndefined();
  });

  it(`${INV}: src/index.ts marks the MCP server and awaits the bounded close before exit`, () => {
    const src = fsSync.readFileSync(SRC_INDEX, "utf8");
    const mainBody = src.slice(src.indexOf("async function main(): Promise<void> {"));
    expect(mainBody.indexOf("markEmbeddingCacheMcpServerProcess();")).toBeGreaterThan(0);
    const shutdown = mainBody.slice(mainBody.indexOf("const handleShutdown"));
    const started = shutdown.indexOf("closeEmbeddingCacheForShutdown()");
    const awaited = shutdown.indexOf("await embeddingCacheClosed;");
    const exited = shutdown.indexOf("process.exit(exitCode);");
    expect(started).toBeGreaterThan(0);
    // Started before the supervisor shutdown so it runs alongside it.
    expect(started).toBeLessThan(shutdown.indexOf("supervisor.shutdown()"));
    expect(awaited).toBeGreaterThan(started);
    expect(awaited).toBeLessThan(exited);
  });

  it(`${INV}: a dead worker-<pid> dir is swept at startup`, async () => {
    const deadPid = 2_147_483_000;
    const dir = path.join(root, `worker-${deadPid}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "cache.json"), "{}", "utf8");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(dir, old, old);

    const removed = sweepDeadWorkerDirs(root, process.pid, { now: () => Date.now() }, () => false);
    expect(removed).toBe(1);
    expect(fsSync.existsSync(dir)).toBe(false);
  });
});
