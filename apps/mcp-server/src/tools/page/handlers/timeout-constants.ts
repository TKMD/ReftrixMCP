// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * page.analyze timeout constants (leaf module, no imports).
 * page.analyze のタイムアウト定数（import を持たない leaf module）。
 *
 * Kept apart from `timeout-utils.ts` so the worker (`workers/phases/types.ts`) can derive the
 * progress watchdog from it without importing the page schemas, which import `phases/types.ts`
 * back (an import cycle would leave the constant uninitialised at module load).
 * `timeout-utils.ts` から分けたのは、worker（`workers/phases/types.ts`）が page の schema を
 * import せずに進捗の watchdog をここから導くため（schema は `phases/types.ts` を import し返すので、
 * 循環すると module 読み込み時に定数が未初期化になる）。
 *
 * @module tools/page/handlers/timeout-constants
 */

/**
 * 最大延長タイムアウト（25分）
 *
 * CPU_LARGE (20分) + オーバーヘッド (5分) を考慮した最大値。
 * ユーザー指定のタイムアウトがこれより大きい場合はユーザー指定を使用。
 */
export const MAX_EXTENDED_TIMEOUT = 25 * 60 * 1000; // 25分 = 1,500,000ms
