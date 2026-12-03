// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `web_pages` upsert arguments for the ingest path (W0 / W1)
 * ingest 経路で `web_pages` に書く upsert の引数（W0 / W1）
 *
 * 2 つの書き込みの引数をここに 1 か所で作る。worker（W0）と phase-0-ingest（W1）が呼び、
 * 常設テスト（Phase 0 cleanup が解析済みページを消さないこと）も同じ関数で行を作る。
 * テストが worker のコードを写すと、worker が変わってもテストだけが古くなるため
 * （tracked-issues testing.md §58 L-3）。挙動は切り出し前と同じ。
 *
 * Both write arguments are built here, once. The worker (W0) and phase-0-ingest (W1) call these, and
 * the standing test for the Phase 0 cleanup builds its rows with the same functions, so the test does
 * not go stale when the worker changes (tracked-issues testing.md §58 L-3). Behaviour is unchanged
 * from before the extraction.
 *
 * - W0: early INSERT before the fetch (`PHASE0_EARLY_INSERT`). Creates the skeleton row, or resets an
 *   existing row to `pending` (and `lastAnalyzedPhase` to null). It updates `web_pages` before any
 *   child row is written; the Phase 0 cleanup's `FOR UPDATE` depends on that order.
 * - W1: Phase 0.5, after the fetch. Writes html / hash / crawledAt; it writes `analysisStatus` only
 *   when W0 did not (legacy path).
 *
 * @module workers/phases/web-page-ingest-writes
 */

import type { Prisma } from "@prisma/client";

/**
 * W0: 先行 INSERT の upsert 引数 / Early-INSERT upsert arguments
 */
export function buildEarlyInsertUpsertArgs(params: {
  webPageId: string;
  normalizedUrl: string;
  now?: Date;
}): Prisma.WebPageUpsertArgs {
  return {
    where: { url: params.normalizedUrl },
    create: {
      id: params.webPageId,
      url: params.normalizedUrl,
      title: null,
      description: null,
      sourceType: "user_provided",
      usageScope: "inspiration_only",
      crawledAt: params.now ?? new Date(),
      analysisStatus: "pending",
    },
    update: {
      // 既存行は `analysisStatus='pending'` に戻すだけ (retry 想定)。
      // `htmlContent` / `htmlHash` は Phase 0.5 (W1) で書き換える。
      // Existing row: reset `analysisStatus='pending'` only (retry flow).
      // `htmlContent` / `htmlHash` are refreshed later by Phase 0.5 (W1).
      analysisStatus: "pending",
      analysisError: null,
      analysisCompletedAt: null,
      lastAnalyzedPhase: null,
    },
    select: { id: true },
  };
}

/**
 * W1: Phase 0.5 の upsert 引数 / Phase 0.5 upsert arguments
 *
 * `phase0EarlyInsertEnabled=true` のとき W0 が `analysisStatus='pending'` を書き込み済みのため、
 * `analysisStatus` は再度上書きしない（legacy 経路 = false のときだけ自身で書く）。
 * When `phase0EarlyInsertEnabled=true`, W0 already wrote `analysisStatus='pending'`, so it is not
 * overwritten here (only the legacy path, `false`, writes it).
 */
export function buildPhase05UpsertArgs(params: {
  webPageId: string;
  normalizedUrl: string;
  sanitizedHtml: string;
  htmlHash: string;
  phase0EarlyInsertEnabled: boolean;
  /**
   * 取り込んだページの title / description（`sanitizePageMetaText` で整形済みのもの）。
   * 取れなかったときは渡さない: create は null、update は既存値を残す。
   * The ingested page's title / description (already through `sanitizePageMetaText`). Omit when
   * none was found: create writes null, update keeps the existing value.
   */
  title?: string | null;
  description?: string | null;
  now?: Date;
}): Prisma.WebPageUpsertArgs {
  const crawledAt = params.now ?? new Date();
  const create: Prisma.WebPageUncheckedCreateInput = {
    id: params.webPageId,
    url: params.normalizedUrl,
    title: params.title ?? null,
    description: params.description ?? null,
    sourceType: "user_provided",
    usageScope: "inspiration_only",
    htmlContent: params.sanitizedHtml,
    htmlHash: params.htmlHash,
    crawledAt,
  };
  const update: Prisma.WebPageUncheckedUpdateInput = {
    htmlContent: params.sanitizedHtml,
    htmlHash: params.htmlHash,
    crawledAt,
  };
  // 取れたときだけ更新する（取れなかった再解析で既存の title を消さない）
  // Update only when found (a re-analysis that found none must not wipe an existing title)
  if (params.title) update.title = params.title;
  if (params.description) update.description = params.description;
  if (!params.phase0EarlyInsertEnabled) {
    // legacy 挙動: 自身で `analysisStatus='pending'` を書き込む
    // legacy behavior: write `analysisStatus='pending'` here
    create.analysisStatus = "pending";
    update.analysisStatus = "pending";
  }
  return {
    where: { url: params.normalizedUrl },
    create,
    update,
    select: { id: true },
  };
}
