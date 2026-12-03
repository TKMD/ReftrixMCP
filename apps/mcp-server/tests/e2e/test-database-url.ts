// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * E2Eテスト用データベースURL / Database URL for E2E tests
 *
 * セキュリティ注意 / Security notes:
 * - 本番DB接続情報をハードコードしないこと / Never hardcode real DB credentials.
 * - DATABASE_URL が未設定・空のとき、開発 DB（localhost:26432）に切り替えない。到達できない URL
 *   （127.0.0.1:1）にして、DB を使う E2E テストを接続エラーで失敗させる（既存の skip 経路はそのまま）。
 *   以前は開発 DB に切り替わり、DATABASE_URL を空にした実行が開発 DB に接続を試みた
 *   （tracked-issues/testing.md §53）。
 *   When DATABASE_URL is unset or empty, do not fall back to the development DB (localhost:26432).
 *   Resolve to an unreachable URL (127.0.0.1:1) so DB-backed E2E tests fail with a connection error
 *   (existing skip paths are unchanged). The old fallback made a run with an empty DATABASE_URL try the
 *   development DB (tracked-issues/testing.md §53).
 *
 * @see SEC-H2: E2EテストにおけるハードコードされたDB接続文字列の集約
 */

/** DATABASE_URL が無いときの到達できない URL / Unreachable URL used when DATABASE_URL is missing */
export const UNSET_TEST_DATABASE_URL = "postgresql://unset:unset@127.0.0.1:1/database_url_unset";

/**
 * 環境変数から E2E の DB URL を決める / Resolves the E2E database URL from the environment
 */
export function resolveTestDatabaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  const url = env.DATABASE_URL?.trim();
  if (url !== undefined && url !== "") {
    return url;
  }
  return UNSET_TEST_DATABASE_URL;
}

/**
 * E2Eテスト用データベースURL / E2E database URL
 *
 * DATABASE_URL が設定されていればそれを使い、無ければ到達できない URL を使う。
 * Uses DATABASE_URL when set; otherwise the unreachable URL above.
 */
export const TEST_DATABASE_URL = resolveTestDatabaseUrl(process.env);

if (TEST_DATABASE_URL === UNSET_TEST_DATABASE_URL) {
  console.error(
    "[E2E] DATABASE_URL is unset or empty; any DB-backed E2E test that runs will fail to connect. Pass a throwaway DATABASE_URL."
  );
}
