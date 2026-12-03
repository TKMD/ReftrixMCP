// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig, devices } from "@playwright/test";

// DATABASE_URL / ADMIN_DATABASE_URL のキーを必ず埋める（未設定なら空文字）。キーが無いと Prisma が require 時に
// packages/database/.env の開発 DB の URL を入れる。開発 DB（26432）は拒否する（tracked-issues/testing.md §53、TDA H-1）。
// Always set the DATABASE_URL / ADMIN_DATABASE_URL keys (empty when unset): without them Prisma copies the
// development DB URL from packages/database/.env on require. The development DB (26432) is rejected (§53, TDA H-1).
for (const name of ["DATABASE_URL", "ADMIN_DATABASE_URL"] as const) {
  process.env[name] ??= "";
  if (/:26432(?:[/?#]|$)/.test(process.env[name] ?? "")) {
    throw new Error(
      `${name} points at port 26432 (the developer database); E2E tests must use a throwaway database URL`
    );
  }
}

/**
 * Playwright Configuration for Reftrix MCP Server E2E Tests
 *
 * E2Eテストの設定ファイル
 * - ブラウザだけのテスト（固定の HTML を `page.setContent` で使い、外部ネットワークに出ない）
 * - CI環境でのヘッドレス実行をサポート
 * Browser-only tests (fixed HTML via `page.setContent`, no external network), headless in CI.
 *
 * 注意 / Note (tracked-issues/testing.md §55, landed 2026-11-11):
 * この suite はブラウザのテストだけを持つ。MCP ツールの handler を呼ぶ流れは `@reftrixmcp/ml`（ESM の dist）に届き、
 * Playwright の require hook が変換して `import.meta` で落ちるため、spec は `src` の module を import しない
 * （handler の流れは vitest の e2e が持つ。`webdesign-tools-e2e.test.ts` は
 * `RUN_E2E_TESTS=true` のときだけ走る opt-in）。`@playwright/test` は runner の `playwright` と同じ版に固定する。
 * This suite holds only browser tests. Flows calling the MCP tool handlers reach `@reftrixmcp/ml` (an ESM dist) that
 * Playwright's require hook transforms, failing on `import.meta`, so specs import no `src` module (handler flows live
 * in the vitest e2e; `webdesign-tools-e2e.test.ts` runs only with `RUN_E2E_TESTS=true`). Keep `@playwright/test` at the same version as the runner `playwright`.
 *
 * 使用方法:
 *   pnpm test:e2e:playwright       # E2Eテスト実行
 *   pnpm test:e2e:playwright:ui    # UIモードで実行（デバッグ用）
 */
export default defineConfig({
  // テストファイルの配置場所
  testDir: "./tests/e2e/playwright",

  // テスト実行の並列度
  fullyParallel: false, // テストは 3 件で、並列にする利点が無い / 3 tests; nothing to gain from parallelism

  // CI環境での設定
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1, // ブラウザを 1 つだけ起動する / one browser at a time

  // レポーター設定
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never" }]]
    : [["list"], ["html", { open: "on-failure" }]],

  // グローバル設定
  use: {
    // spec は `page.setContent` を使い、URL へは移動しない（baseURL は使わない）
    // Specs use `page.setContent` and never navigate, so no baseURL is set.

    // トレース収集（失敗時のみ）
    trace: "on-first-retry",

    // スクリーンショット（失敗時のみ）
    screenshot: "only-on-failure",

    // ヘッドレスモード（CI環境）
    headless: true,

    // タイムアウト設定
    actionTimeout: 30000,
    navigationTimeout: 60000,
  },

  // テスト 1 件のタイムアウト（ブラウザの起動を含む）/ per-test timeout, including the browser launch
  timeout: 120000,

  // expectのタイムアウト
  expect: {
    timeout: 30000,
  },

  // プロジェクト（ブラウザ）設定
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
    // CI環境では複数ブラウザをテスト
    ...(process.env.CI
      ? [
          {
            name: "firefox",
            use: {
              ...devices["Desktop Firefox"],
            },
          },
        ]
      : []),
  ],

  // 出力ディレクトリ
  outputDir: "./tests/e2e/playwright/test-results",

  // グローバルセットアップ/ティアダウン（必要に応じて）
  // globalSetup: './tests/e2e/playwright/global-setup.ts',
  // globalTeardown: './tests/e2e/playwright/global-teardown.ts',
});
