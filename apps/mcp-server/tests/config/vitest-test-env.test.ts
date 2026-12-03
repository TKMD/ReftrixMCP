// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * テスト用 env の接続先（tracked-issues/testing.md §53、TDA H-1）。
 * Connection env for the test runner (§53, TDA H-1).
 *
 * DATABASE_URL のキーが無いと、Prisma が require 時に packages/database/.env（開発 DB）の値を入れる。
 * runner は必ずキーを埋め（未設定なら空文字）、開発用ポートを拒否する。
 * Without the DATABASE_URL key Prisma copies the development DB URL from packages/database/.env on
 * require; the runner always sets the key (empty when unset) and rejects the developer ports.
 */
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TEST_EMBEDDING_CACHE_ROOT,
  unitTestDatabaseEnv,
  unitTestRedisUrl,
} from "../../vitest.test-env.mjs";

describe("test embedding cache root", () => {
  it("keeps test processes out of the live default cache root", () => {
    expect(TEST_EMBEDDING_CACHE_ROOT.startsWith(path.resolve(os.tmpdir()) + path.sep)).toBe(true);
    expect(path.basename(TEST_EMBEDDING_CACHE_ROOT)).not.toBe("reftrix-embedding-cache");
  });

  it("is applied to the test process env by the runner", () => {
    expect(process.env.REFTRIX_EMBEDDING_CACHE_ROOT).toBe(TEST_EMBEDDING_CACHE_ROOT);
  });
});

describe("unitTestDatabaseEnv", () => {
  it("defaults both database URLs to an empty string when unset", () => {
    expect(unitTestDatabaseEnv({})).toEqual({ DATABASE_URL: "", ADMIN_DATABASE_URL: "" });
  });

  it("passes a throwaway URL through", () => {
    const url = "postgresql://reftrix:pw@127.0.0.1:36999/reftrix";
    expect(unitTestDatabaseEnv({ DATABASE_URL: url, ADMIN_DATABASE_URL: "" })).toEqual({
      DATABASE_URL: url,
      ADMIN_DATABASE_URL: "",
    });
  });

  it("rejects the developer database port 26432", () => {
    expect(() =>
      unitTestDatabaseEnv({ DATABASE_URL: "postgresql://reftrix:x@localhost:26432/reftrix" })
    ).toThrow(/26432/);
    expect(() =>
      unitTestDatabaseEnv({ ADMIN_DATABASE_URL: "postgresql://admin:x@127.0.0.1:26432/reftrix" })
    ).toThrow(/ADMIN_DATABASE_URL/);
  });

  it("does not reject other ports that merely contain 26432", () => {
    const url = "postgresql://reftrix:pw@127.0.0.1:264320/reftrix";
    expect(unitTestDatabaseEnv({ DATABASE_URL: url }).DATABASE_URL).toBe(url);
  });
});

describe("unitTestRedisUrl", () => {
  it("defaults to an unreachable port and rejects 27379", () => {
    expect(unitTestRedisUrl({})).toBe("redis://127.0.0.1:1");
    expect(() => unitTestRedisUrl({ REDIS_URL: "redis://localhost:27379" })).toThrow(/27379/);
  });
});

describe("runner env (vitest.config.mts)", () => {
  it("DATABASE_URL is always a defined string inside the test process", () => {
    // Launch with the key unset and this still holds: the config sets it before Prisma loads .env.
    expect(typeof process.env.DATABASE_URL).toBe("string");
    expect(process.env.DATABASE_URL ?? "").not.toMatch(/:26432(?:[/?#]|$)/);
  });
});
