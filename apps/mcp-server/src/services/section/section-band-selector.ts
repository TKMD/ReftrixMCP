// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Band selector detection / 帯の selector の判定
 *
 * 大きなブロックを帯に分けたセクションの `sectionSelector` は、根の selector + `::band(n)`
 * （`@reftrixmcp/webdesign-core` の `bandSelector`、ADR-0056 Amendment 6）。この形は根の全体を指して
 * しまうので、再取得の経路（section screenshot fallback・パーツの bbox）は `querySelector` が例外を
 * 投げることに頼らず、明示的に判定して再取得しない（SEC L-2）。
 * The `sectionSelector` of a band section is the root selector plus `::band(n)` (`bandSelector` in
 * `@reftrixmcp/webdesign-core`, ADR-0056 Amendment 6). Re-query paths (the section screenshot fallback
 * and part bboxes) detect it explicitly and never re-query it, instead of relying on
 * `querySelector` throwing (SEC L-2).
 *
 * @module services/section/section-band-selector
 */

/**
 * 帯の selector の末尾（`bandSelector` が付ける形）。`page.evaluate` の中は import できないので、
 * `part-bbox-playwright.service.ts` の本体に同じ正規表現を書く（一致をテストで固定している）。
 * The trailing form added by `bandSelector`. `page.evaluate` bodies cannot import, so
 * `part-bbox-playwright.service.ts` repeats the same regex (a test pins the match).
 */
export const BAND_SELECTOR_PATTERN = /::band\(\d+\)$/;

/** 帯の selector か / Whether a selector is a band selector */
export function isBandSelector(selector: string): boolean {
  return BAND_SELECTOR_PATTERN.test(selector);
}
