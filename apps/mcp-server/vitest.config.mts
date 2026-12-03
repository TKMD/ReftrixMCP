// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from "vitest/config";
import { baseTestConfig } from "./vitest.base.config.mts";
import { unitTestDatabaseEnv, unitTestRedisUrl } from "./vitest.test-env.mts";

/**
 * Vitest Configuration
 *
 * テスト実行方法:
 * - pnpm test:smoke       → スモークテスト（tests/smoke/）のみ実行
 *                            vitest.smoke.config.ts を使用
 * - pnpm test:unit        → ユニットテスト（smoke, integration, e2e を除く）
 * - pnpm test:integration → 統合テスト（tests/integration/）のみ実行
 * - pnpm test             → 全テスト実行（デフォルト）
 *
 * スモークテストは CI パイプラインで高速に実行され、
 * MCPツールの登録確認、基本レスポンス確認、型整合性を検証します。
 *
 * v0.4.0 PR7e-β5 ADR-0016 M1: `vitest.base.config.mts` から共通設定を継承する形に
 * refactor。既存挙動は完全保持 (env / coverage / timeout / maxWorkers すべて同値)。
 *
 * v0.4.0 PR7e-β5 ADR-0016 M1: refactored to inherit shared options from
 * `vitest.base.config.mts`. Existing behavior is preserved bit-for-bit
 * (env / coverage / timeout / maxWorkers all unchanged).
 */
export default defineConfig({
  ...baseTestConfig,
  test: {
    ...baseTestConfig.test,
    // Unit tests must never reach the developer's Redis (localhost:27379, the
    // config default). Point REDIS_URL at an unreachable port unless the caller
    // set one (the local gate passes a throwaway URL). A lazily connected
    // client that now waits for `ready` would otherwise connect to 27379.
    // unit test は開発用 Redis（既定の 27379）に絶対につながない。未設定なら
    // 到達不能なポートを指す（gate は使い捨ての URL を渡す）。
    env: {
      ...baseTestConfig.test?.env,
      REDIS_URL: unitTestRedisUrl(),
      // DATABASE_URL / ADMIN_DATABASE_URL のキーを必ず埋める（未設定なら空文字）。キーが無いと Prisma が
      // require 時に packages/database/.env の開発 DB の URL を入れる。26432 は拒否（§53、TDA H-1）。
      // Always set the DATABASE_URL / ADMIN_DATABASE_URL keys (empty when unset): without them Prisma
      // copies the development DB URL from packages/database/.env on require. 26432 is rejected (§53).
      ...unitTestDatabaseEnv(),
    },
    include: ["tests/**/*.test.ts"],
    exclude: [
      "node_modules",
      "dist",
      // ADR-0016 M1: standing regression は専用 config で実行する
      // ADR-0016 M1: standing regression suite runs via its own config.
      "tests/regression/standing/**",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html", "lcov"],
      include: ["src/**/*.ts"],
      exclude: ["node_modules/", "dist/", "tests/", "**/*.test.ts", "**/*.config.ts"],
      // R2D-TI-2 ratchet (2026-11-09): measured 70.81 / 59.91 / 73.37 / 71.47 (statements / branches /
      // functions / lines). The target is 80 / 70 / 85 / 80; the floors below keep it from dropping.
      // Raise them as coverage grows; do not lower them. Gap record: .claude/specs/tracked-issues/testing.md §31.
      thresholds: {
        statements: 70,
        branches: 59,
        functions: 73,
        lines: 71,
      },
    },
  },
});
