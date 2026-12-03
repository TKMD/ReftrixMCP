// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 の lazy loading 発火スクロール（ADR-0056 Amendment 8、tracked-issues testing.md §51 (h)）。
 * 解析する HTML の直列化・要素の番号付け・実測は、このスクロールの**後**に行う。スクロールで mount
 * される要素（IntersectionObserver 等）が、保存される HTML・番号・実測・スクリーンショットの
 * すべてに同じ状態で載るため。
 *
 * Phase 0 lazy-loading trigger scroll (ADR-0056 Amendment 8, tracked-issues testing.md §51 (h)).
 * HTML serialization, element numbering and measurement run AFTER this scroll, so elements mounted
 * on scroll (IntersectionObserver etc.) appear in the stored HTML, the numbering, the measurement
 * and the screenshot in the same state.
 *
 * 境界 / Bounds:
 * - 反復は `LAZY_SCROLL_MAX_ITERATIONS`（50）まで、歩幅は max(viewport, 500px)。文書の高さは開始時
 *   に 1 回だけ読む（スクロール中に伸びる無限スクロールは追わない: 追うと full-page の
 *   スクリーンショット・Phase 0 のバッファが際限なく大きくなる）。
 * - 終了時は必ず先頭に戻す。スクロールで unmount する仮想化リストは先頭付近の窓だけが DOM に残る
 *   （スクロール前と同じ状態）。
 * - Iterations cap at `LAZY_SCROLL_MAX_ITERATIONS` (50), step max(viewport, 500px). The document
 *   height is read once at the start (infinite scroll that grows while scrolling is not followed:
 *   following it would make the full-page screenshot and the Phase 0 buffers unbounded). The scroll
 *   always returns to the top, so a virtualised list that unmounts off-screen rows keeps only the
 *   window near the top (the same state as before scrolling).
 */
import type { Page } from "playwright";
import { logger, isDevelopment } from "../utils/logger";

/** Lazy Loadingスクロール最小ステップ幅(px) / Min scroll step for lazy loading (px) */
export const LAZY_SCROLL_MIN_STEP_PX = 500;
/** Lazy Loadingスクロール最大反復回数 / Max lazy loading scroll iterations */
export const LAZY_SCROLL_MAX_ITERATIONS = 50;
/** スクロール後描画安定待ち(ms) / Paint stabilization wait after scroll (ms) */
export const LAZY_SCROLL_STABILIZE_MS = 500;
/** rAFタイムアウト(ms) / requestAnimationFrame timeout (ms) */
export const RAF_TIMEOUT_MS = 2000;

export interface LazyScrollResult {
  /** スクロールしたか（寸法が無効ならしない）/ Whether it scrolled (not on invalid dimensions) */
  scrolled: boolean;
  iterations: number;
}

/**
 * フルページのスクリーンショットを撮る取り込みだけがスクロールする（従来と同じ条件）。WebGL サイト
 * は fullPage を強制的に無効にするのでスクロールしない。
 * Only an ingest taking a full-page screenshot scrolls (the same condition as before); WebGL sites
 * force fullPage off and do not scroll.
 */
export function shouldScrollForLazyContent(
  options: { skipScreenshot?: boolean; fullPage?: boolean },
  webglDetected: boolean
): boolean {
  if (options.skipScreenshot === true || webglDetected) return false;
  return options.fullPage ?? true;
}

function isValidDimensions(scrollHeight: number, viewportHeight: number): boolean {
  return Number.isFinite(scrollHeight) && Number.isFinite(viewportHeight) && scrollHeight > 0;
}

/** 1 歩のスクロールと rAF 2 フレーム待ち（失敗は無視）/ One step plus a 2-frame rAF wait */
async function scrollStepAndWait(page: Page, y: number): Promise<void> {
  await page.evaluate((sy: number) => window.scrollTo(0, sy), y);
  // requestAnimationFrame 2フレーム完了待ち + 2秒タイムアウトガード
  // Wait for 2 rAF frames + 2s timeout guard (consistent with section-screenshot-fallback.service.ts)
  await Promise.race([
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })
    ),
    page.waitForTimeout(RAF_TIMEOUT_MS),
  ]).catch(() => {
    /* non-fatal */
  });
}

async function runScrollLoop(
  page: Page,
  scrollHeight: number,
  viewportHeight: number
): Promise<number> {
  const scrollStep = Math.max(viewportHeight, LAZY_SCROLL_MIN_STEP_PX);
  let iterations = 0;
  for (let y = 0; y < scrollHeight && iterations < LAZY_SCROLL_MAX_ITERATIONS; y += scrollStep) {
    await scrollStepAndWait(page, y);
    iterations++;
  }
  return iterations;
}

/**
 * ページ全体をスクロールして lazy な要素を mount / 描画させ、先頭に戻して描画の安定を待つ。
 * 失敗しても例外は投げない（Graceful Degradation: 取り込みは続く）。
 * Scrolls the whole page so lazy elements mount and paint, returns to the top and waits for the
 * paint to settle. Never throws (graceful degradation: the ingest continues).
 */
export async function scrollThroughPageForLazyContent(page: Page): Promise<LazyScrollResult> {
  try {
    const scrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    // SEC: NaN/Infinity防御 — 無効値の場合はスクロールスキップ
    // SEC: NaN/Infinity defense — skip scroll on invalid dimensions
    if (!isValidDimensions(scrollHeight, viewportHeight)) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Skipping lazy loading scroll: invalid dimensions", {
          scrollHeight,
          viewportHeight,
        });
      }
      return { scrolled: false, iterations: 0 };
    }
    const iterations = await runScrollLoop(page, scrollHeight, viewportHeight);
    // 先頭に戻す / Scroll back to top
    await page.evaluate(() => window.scrollTo(0, 0));
    // 描画安定待ち / Wait for paint stabilization
    await page.waitForTimeout(LAZY_SCROLL_STABILIZE_MS);
    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Lazy loading scroll completed", {
        scrollHeight,
        viewportHeight,
        iterations,
      });
    }
    return { scrolled: true, iterations };
  } catch (scrollError) {
    // Graceful Degradation: スクロール失敗時も取り込みは続行
    // Graceful Degradation: continue the ingest even if scroll fails
    logger.warn("[PageIngestAdapter] Lazy loading scroll failed (non-fatal)", {
      error: scrollError instanceof Error ? scrollError.message : String(scrollError),
    });
    return { scrolled: false, iterations: 0 };
  }
}
