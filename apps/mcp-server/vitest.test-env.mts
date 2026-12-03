// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * unit / integration / e2e テスト（vitest.config.mts）に渡す接続先の env。
 * Connection env for the unit / integration / e2e suites (vitest.config.mts).
 *
 * テストは開発用の Redis（27379）と DB（26432）に絶対につながない。
 * Tests must never reach the developer Redis (27379) or database (26432).
 *
 * DATABASE_URL / ADMIN_DATABASE_URL は未設定なら空文字にする。キーが無いままだと、
 * `@prisma/client` を require した時点で Prisma が `packages/database/.env`（開発 DB）の値を
 * process.env に入れ、DB を使うテストが開発 DB に接続する（tracked-issues/testing.md §53、TDA H-1）。
 * 空文字なら Prisma は上書きせず、既存の `!process.env.DATABASE_URL` の skip 判定もそのまま効く。
 * DATABASE_URL / ADMIN_DATABASE_URL default to an empty string when unset. Without the key,
 * requiring `@prisma/client` copies the development DB URL from `packages/database/.env` into
 * process.env and DB-backed tests connect to it (§53, TDA H-1). An empty string is not
 * overwritten by Prisma and keeps the existing `!process.env.DATABASE_URL` skips working.
 */

import os from "node:os";
import path from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * テスト専用の embedding cache root（`os.tmpdir()` 配下）。稼働中の既定 root
 * （`/tmp/reftrix-embedding-cache`）にテストのプロセスが `worker-<pid>/` を作らないようにする。
 * Test-only embedding cache root under `os.tmpdir()`, so test processes never create
 * `worker-<pid>/` dirs under the live default root.
 */
export const TEST_EMBEDDING_CACHE_ROOT = path.join(os.tmpdir(), "reftrix-embedding-cache-test");

const DEV_REDIS_PORT_RE = /:27379(?:[/?#]|$)/;
const DEV_DB_PORT_RE = /:26432(?:[/?#]|$)/;

/** REDIS_URL: 未設定なら到達できないポート、27379 は拒否 / unreachable unless set; 27379 rejected */
export function unitTestRedisUrl(env: Env = process.env): string {
  const url = env.REDIS_URL || "redis://127.0.0.1:1";
  if (DEV_REDIS_PORT_RE.test(url)) {
    throw new Error(
      "REDIS_URL points at port 27379 (the developer Redis); unit tests must use a throwaway or unreachable Redis"
    );
  }
  return url;
}

/** DB の URL: 未設定なら空文字、26432 は拒否 / empty unless set; 26432 rejected */
function testDatabaseUrl(name: string, value: string | undefined): string {
  const url = value ?? "";
  if (DEV_DB_PORT_RE.test(url)) {
    throw new Error(
      `${name} points at port 26432 (the developer database); tests must use a throwaway database URL`
    );
  }
  return url;
}

/** DATABASE_URL と ADMIN_DATABASE_URL / Both database URLs for the test env */
export function unitTestDatabaseEnv(env: Env = process.env): {
  DATABASE_URL: string;
  ADMIN_DATABASE_URL: string;
} {
  return {
    DATABASE_URL: testDatabaseUrl("DATABASE_URL", env.DATABASE_URL),
    ADMIN_DATABASE_URL: testDatabaseUrl("ADMIN_DATABASE_URL", env.ADMIN_DATABASE_URL),
  };
}
