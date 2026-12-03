// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * E2E の DB URL は未設定・空のとき開発 DB に切り替えず、到達できない URL にして明示的に失敗させる（tracked-issues/testing.md §53）。
 * An unset or empty DATABASE_URL must not fall back to the development DB; it resolves to an
 * unreachable URL so DB-backed E2E tests fail (or take their existing skip path) without touching any real DB (§53).
 */
import { describe, expect, it } from "vitest";
import { UNSET_TEST_DATABASE_URL, resolveTestDatabaseUrl } from "./test-database-url";

describe("resolveTestDatabaseUrl (§53 fail-closed)", () => {
  it("returns DATABASE_URL when it is set", () => {
    const url = "postgresql://reftrix:pw@127.0.0.1:36999/reftrix";
    expect(resolveTestDatabaseUrl({ DATABASE_URL: url })).toBe(url);
  });

  it("returns the unreachable sentinel when DATABASE_URL is unset", () => {
    expect(resolveTestDatabaseUrl({})).toBe(UNSET_TEST_DATABASE_URL);
  });

  it("returns the unreachable sentinel when DATABASE_URL is empty or whitespace", () => {
    expect(resolveTestDatabaseUrl({ DATABASE_URL: "" })).toBe(UNSET_TEST_DATABASE_URL);
    expect(resolveTestDatabaseUrl({ DATABASE_URL: "   " })).toBe(UNSET_TEST_DATABASE_URL);
  });

  it("the sentinel targets port 1 on loopback and never the development DB port 26432", () => {
    const sentinel = new URL(UNSET_TEST_DATABASE_URL);
    expect(sentinel.hostname).toBe("127.0.0.1");
    expect(sentinel.port).toBe("1");
    expect(UNSET_TEST_DATABASE_URL).not.toContain("26432");
  });
});
