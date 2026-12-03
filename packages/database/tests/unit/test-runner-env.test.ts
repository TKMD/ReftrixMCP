// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * テスト runner の DB 接続先（tracked-issues/testing.md §53、TDA M-2）。
 * DATABASE_URL / ADMIN_DATABASE_URL のキーが無いと、@prisma/client を require した時点で
 * packages/database/.env（開発 DB）の値が入り、RLS テストが開発 DB に対して走る。
 * vitest.config.ts はキーを必ず埋め（未設定なら空文字）、26432 を拒否する。
 * Without the keys, requiring @prisma/client copies the development DB URLs from
 * packages/database/.env and the RLS tests run against it; vitest.config.ts always sets the keys
 * (empty when unset) and rejects port 26432.
 */
import { describe, expect, it } from "vitest";
import "@prisma/client";

const DEV_DB_PORT_RE = /:26432(?:[/?#]|$)/;

describe("test runner database env", () => {
  it("DATABASE_URL and ADMIN_DATABASE_URL are defined strings after @prisma/client loads", () => {
    expect(typeof process.env.DATABASE_URL).toBe("string");
    expect(typeof process.env.ADMIN_DATABASE_URL).toBe("string");
  });

  it("neither points at the development database port 26432", () => {
    expect(process.env.DATABASE_URL ?? "").not.toMatch(DEV_DB_PORT_RE);
    expect(process.env.ADMIN_DATABASE_URL ?? "").not.toMatch(DEV_DB_PORT_RE);
  });
});
