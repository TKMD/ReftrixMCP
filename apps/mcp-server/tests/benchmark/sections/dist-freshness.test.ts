// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * webdesign-core の dist が source より古くないかの確認のユニットテスト（ADR-0056 Amendment 10、TDA M-2）
 * Unit tests for the stale-dist check of webdesign-core (ADR-0056 Amendment 10, TDA M-2)
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  STALE_DIST_MESSAGE,
  assertFreshDist,
  checkDistFreshness,
  newestFile,
} from "./dist-freshness";

let pkg: string;

/** ファイルを書き、更新時刻を秒で決める / Writes a file with a given mtime (seconds) */
function put(rel: string, mtimeSec: number): void {
  const file = path.join(pkg, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  utimesSync(file, mtimeSec, mtimeSec);
}

beforeEach(() => {
  pkg = mkdtempSync(path.join(os.tmpdir(), "dist-freshness-"));
});

afterEach(() => {
  rmSync(pkg, { recursive: true, force: true });
});

describe("newestFile", () => {
  it("should find the newest accepted file in nested directories", () => {
    put("src/a.ts", 1000);
    put("src/deep/b.ts", 3000);
    put("src/deep/c.md", 9000);
    const newest = newestFile(path.join(pkg, "src"), (n) => n.endsWith(".ts"));
    expect(newest?.file).toBe(path.join(pkg, "src/deep/b.ts"));
    expect(newest?.mtimeMs).toBe(3_000_000);
  });

  it("should return null for a missing directory or no accepted file", () => {
    expect(newestFile(path.join(pkg, "none"), () => true)).toBeNull();
    put("src/readme.md", 1000);
    expect(newestFile(path.join(pkg, "src"), (n) => n.endsWith(".ts"))).toBeNull();
  });
});

describe("checkDistFreshness", () => {
  it("should be fresh when the dist was built after the newest source file", () => {
    put("src/index.ts", 1000);
    put("dist/index.js", 2000);
    expect(checkDistFreshness(pkg).stale).toBe(false);
  });

  it("should be stale when a source file changed after the build", () => {
    put("src/index.ts", 1000);
    put("dist/index.js", 2000);
    put("src/section-detector/index.ts", 3000);
    const freshness = checkDistFreshness(pkg);
    expect(freshness.stale).toBe(true);
    expect(freshness.src?.file).toBe(path.join(pkg, "src/section-detector/index.ts"));
  });

  it("should be stale when there is no built .js at all", () => {
    put("src/index.ts", 1000);
    expect(checkDistFreshness(pkg)).toMatchObject({ stale: true, dist: null });
  });

  it("should ignore declaration files in src and non-js files in dist", () => {
    put("src/index.ts", 1000);
    put("src/types.d.ts", 5000);
    put("dist/index.js", 2000);
    put("dist/index.d.ts", 500);
    expect(checkDistFreshness(pkg).stale).toBe(false);
  });
});

describe("assertFreshDist", () => {
  const stale = { stale: true, src: null, dist: null };
  const fresh = { stale: false, src: null, dist: null };

  it("should pass a fresh dist silently", () => {
    expect(assertFreshDist(fresh, false)).toBeNull();
    expect(assertFreshDist(fresh, true)).toBeNull();
  });

  it("should refuse a stale dist with the fixed message naming the rebuild command", () => {
    expect(() => assertFreshDist(stale, false)).toThrow(STALE_DIST_MESSAGE);
    expect(STALE_DIST_MESSAGE).toContain("pnpm --filter @reftrixmcp/webdesign-core build");
  });

  it("should only warn with --allow-stale-dist", () => {
    expect(assertFreshDist(stale, true)).toMatch(/^WARNING: --allow-stale-dist/);
  });
});
