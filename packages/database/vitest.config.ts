// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from "vitest/config";

/**
 * DB の URL: 未設定なら空文字、開発 DB（26432）は拒否（tracked-issues/testing.md §53、TDA M-2）。
 * キーが無いと @prisma/client が require 時に packages/database/.env の開発 DB の値を入れ、RLS テストが
 * skip されずに開発 DB に対して走る。空文字なら Prisma は上書きせず、既存の skipIf がそのまま効く。
 * Database URLs: empty when unset, the development DB (26432) rejected (§53, TDA M-2). Without the keys
 * @prisma/client copies the development DB URLs from packages/database/.env on require and the RLS tests
 * run against it; an empty string is not overwritten and the existing skipIf checks still apply.
 */
function testDatabaseUrl(name: "DATABASE_URL" | "ADMIN_DATABASE_URL"): string {
  const url = process.env[name] ?? "";
  if (/:26432(?:[/?#]|$)/.test(url)) {
    throw new Error(
      `${name} points at port 26432 (the developer database); tests must use a throwaway database URL`
    );
  }
  return url;
}

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    pool: "forks",
    maxWorkers: 3, // メモリ枯渇防止: 各ワーカー約3.5GB消費
    include: ["tests/**/*.test.ts"],
    env: {
      DATABASE_URL: testDatabaseUrl("DATABASE_URL"),
      ADMIN_DATABASE_URL: testDatabaseUrl("ADMIN_DATABASE_URL"),
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.d.ts",
        "src/**/index.ts",
        "src/**/*.test.ts",
        "src/seed.ts", // エントリーポイント（個別シード関数はテスト済み）
        "node_modules/",
        "dist/",
      ],
      thresholds: {
        statements: 80,
        branches: 70,
        functions: 85,
        lines: 80,
      },
    },
  },
});
