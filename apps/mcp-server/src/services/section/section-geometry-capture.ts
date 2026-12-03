// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section measured geometry: browser capture / セクション実測のブラウザ側
 *
 * Phase 0 の取り込みで番号を確保し、スクリーンショット直後に 1 回の `page.evaluate` で測る。
 * 検証と変換は `section-geometry.ts`（純関数）。ADR-0056。
 * Ensures numbering during Phase 0 ingest and measures with one `page.evaluate` right after the
 * screenshot. Validation and conversion live in `section-geometry.ts` (pure). ADR-0056.
 *
 * @module services/section/section-geometry-capture
 */

import type { Page } from "playwright";
import { logger } from "../../utils/logger";
import { PART_PID_ATTR, duplicatePartPids } from "../../utils/part-pid";
import {
  assignPartPids,
  selectPartCandidatePids,
  type NumberedElementMeta,
} from "../part/part-live-geometry";
import {
  SECTION_EXTRAS_SCAN_CAP,
  SECTION_MEDIA_MAX_ITEMS,
  SECTION_MEDIA_MIN_AREA_PX,
} from "./section-geometry-extras";
import {
  SECTION_GEOMETRY_MAX_ELEMENTS,
  SECTION_GEOMETRY_TIMEOUT_MS,
  SECTION_ROOT_MIN_HEIGHT_PX,
  SECTION_ROOT_MIN_WIDTH_RATIO,
  SECTION_STYLE_MAX_CHARS,
  applySectionExtras,
  countNonNumericRows,
  parseSectionGeometryPayload,
  type SectionGeometry,
} from "./section-geometry";

// =============================================
// 時間の上限 / Time limits
// =============================================

/** 番号付けにかける時間の上限（ms）/ Numbering time budget (ms) */
export const SECTION_NUMBERING_TIMEOUT_MS = 5_000;

/**
 * 取り込みの締め切りの手前に残す余裕（ms）。測定はこれを差し引いた残りの時間しか使わない。
 * Margin kept before the ingest deadline; measurement only uses the time left after it.
 */
export const SECTION_GEOMETRY_DEADLINE_MARGIN_MS = 5_000;

/** ブラウザ内で経過時間を確かめる間隔（要素数）/ Elements between in-page time checks */
const IN_PAGE_TIME_CHECK_EVERY = 256;

/**
 * 上限時間内に決着した値か、時間切れ・失敗の理由を返す（例外は外に出さない）。
 * Returns the settled value, or the reason for a timeout or rejection (never throws).
 */
async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<{ value: T } | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
    return { value };
  } catch (error) {
    // 取り残した Promise の失敗で unhandled rejection を出さない / no unhandled rejection later
    promise.catch(() => undefined);
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// =============================================
// ブラウザでの測定 / Browser measurement
// =============================================

/**
 * 番号付き要素を 1 回の `page.evaluate` で測る。コールバックは引数位置の無名関数にする
 * （名前付き関数は tsx の keepNames で `__name` が注入され、ブラウザで ReferenceError になる。
 * `INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`）。
 *
 * ブラウザ内の処理は要素数の上限に加えて `budgetMs` で打ち切る（Node 側で時間切れにしても
 * evaluate は止められないため、後続のページ操作を長く待たせない、TDA L-3）。打ち切ったら null。
 *
 * Measures numbered elements in one `page.evaluate`. The callback is an argument-position
 * anonymous function (a named function gets a `__name` injection under tsx keepNames and throws
 * in the browser; `INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`). Besides the element cap, the in-page
 * work stops after `budgetMs` (a Node-side timeout cannot cancel the evaluate, so this keeps the
 * following page operations from waiting long; TDA L-3); it then returns null.
 */
export async function measureSectionGeometryRaw(page: Page, budgetMs: number): Promise<unknown> {
  return page.evaluate(
    (args: {
      attr: string;
      cap: number;
      minWidthRatio: number;
      minHeight: number;
      maxChars: number;
      budgetMs: number;
      checkEvery: number;
    }) => {
      const t0 = performance.now();
      const de = document.documentElement;
      const bd = document.body;
      // スクロール量は scrollingElement から読む（ページが `var scrollY = 0` や `function scrollX(){}` で上書きしても正しい）。無いときだけ window の数値。innerWidth / innerHeight は数値でなければ documentElement から。
      // Scroll offsets come from scrollingElement (correct even when the page shadows them, e.g. `var scrollY = 0` or `function scrollX(){}`), window's only when there is none; innerWidth / innerHeight fall back to documentElement when not numbers.
      const [sx, sy, vw, vh] = [
        window.scrollX,
        window.scrollY,
        window.innerWidth,
        window.innerHeight,
      ].map((v, i) => {
        const se = document.scrollingElement;
        if (i < 2 && se) return i === 0 ? se.scrollLeft : se.scrollTop;
        if (typeof v === "number") return v;
        const root = document.documentElement;
        return (
          Number([root.scrollLeft, root.scrollTop, root.clientWidth, root.clientHeight][i]) || 0
        );
      }) as [number, number, number, number];
      const docH = Math.max(de.scrollHeight, bd ? bd.scrollHeight : 0);
      const els = document.querySelectorAll("[" + args.attr + "]");
      if (els.length > args.cap) return null;
      const minWidth = vw * args.minWidthRatio;
      const rows: Array<[number, number, number, number, number]> = [];
      // 大きさ 0（display:none など）の番号 / numbers of zero-size elements (display:none, ...)
      const hidden: number[] = [];
      const styles: unknown[][] = [];
      for (let i = 0; i < els.length; i++) {
        if (i % args.checkEvery === 0 && performance.now() - t0 > args.budgetMs) return null;
        const el = els[i] as Element;
        // 属性が無ければ "null" になり、数字の検査で落ちる / a missing attribute becomes "null"
        const v = String(el.getAttribute(args.attr));
        if (!/^\d{1,7}$/.test(v)) continue;
        const r = el.getBoundingClientRect();
        const pid = Number(v);
        if (Math.min(r.width, r.height) <= 0) {
          hidden.push(pid);
          continue;
        }
        rows.push([pid, r.left + sx, r.top + sy, r.width, r.height]);
        if (Math.min(r.width - minWidth, r.height - args.minHeight) < 0) continue;
        const cs = getComputedStyle(el);
        styles.push(
          [
            cs.display,
            cs.gridTemplateColumns,
            cs.columnGap,
            cs.flexDirection,
            cs.paddingTop,
            cs.paddingRight,
            cs.paddingBottom,
            cs.paddingLeft,
            cs.marginTop,
            cs.marginBottom,
            cs.position,
            cs.backgroundColor,
          ].reduce<unknown[]>(
            (acc, s) => {
              acc.push(typeof s === "string" ? s.slice(0, args.maxChars) : null);
              return acc;
            },
            [pid]
          )
        );
      }
      return { vw, vh, docH, rows, styles, hidden };
    },
    {
      attr: PART_PID_ATTR,
      cap: SECTION_GEOMETRY_MAX_ELEMENTS,
      minWidthRatio: SECTION_ROOT_MIN_WIDTH_RATIO,
      minHeight: SECTION_ROOT_MIN_HEIGHT_PX,
      maxChars: SECTION_STYLE_MAX_CHARS,
      budgetMs,
      checkEvery: IN_PAGE_TIME_CHECK_EVERY,
    }
  );
}

/**
 * セクションの根になりうる要素ごとに、見出し・本文の文字スタイル、面積の大きいメディアの矩形、
 * 配置を測る（ADR-0056 Amendment 3）。`measureSectionGeometryRaw` とは別の `page.evaluate` なので、
 * 失敗・時間切れでも矩形・レイアウトの実測は失われない（追加の測定だけが欠ける）。時間の予算を
 * 使い切ったらそこまでの行を返す。コールバックは引数位置の無名関数だけで書く（名前付き関数・
 * 変数に代入した関数は tsx の keepNames で `__name` が注入される。
 * `INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`）。文字スタイルには computed `color` も入る
 * （ADR-0056 Amendment 15。検証は Node 側）。
 *
 * Measures, per element that can root a section, the heading and body type styles (with the
 * computed `color`, ADR-0056 Amendment 15; validated in Node), the rects of the
 * largest media and the alignment (ADR-0056 Amendment 3). It is a separate `page.evaluate` from
 * `measureSectionGeometryRaw`, so a failure or timeout loses only the extras, never the rects or
 * layout. When the time budget runs out it returns the rows gathered so far. Callbacks are
 * argument-position anonymous functions only (named or variable-assigned functions get a `__name`
 * injection under tsx keepNames; `INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`).
 */
export async function measureSectionExtrasRaw(page: Page, budgetMs: number): Promise<unknown> {
  return page.evaluate(
    (args: {
      attr: string;
      cap: number;
      minWidthRatio: number;
      minHeight: number;
      scanCap: number;
      mediaMinArea: number;
      mediaMax: number;
      budgetMs: number;
    }) => {
      const t0 = performance.now();
      // スクロール量は scrollingElement から読む（ページが `var scrollY = 0` や `function scrollX(){}` で上書きしても正しい）。無いときだけ window の数値。innerWidth / innerHeight は数値でなければ documentElement から。
      // Scroll offsets come from scrollingElement (correct even when the page shadows them, e.g. `var scrollY = 0` or `function scrollX(){}`), window's only when there is none; innerWidth / innerHeight fall back to documentElement when not numbers.
      const [sx, sy, vw] = [
        window.scrollX,
        window.scrollY,
        window.innerWidth,
        window.innerHeight,
      ].map((v, i) => {
        const se = document.scrollingElement;
        if (i < 2 && se) return i === 0 ? se.scrollLeft : se.scrollTop;
        if (typeof v === "number") return v;
        const root = document.documentElement;
        return (
          Number([root.scrollLeft, root.scrollTop, root.clientWidth, root.clientHeight][i]) || 0
        );
      }) as [number, number, number, number];
      const minWidth = vw * args.minWidthRatio;
      const els = Array.from(document.querySelectorAll("[" + args.attr + "]"));
      if (els.length > args.cap) return null;
      const roots = els.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= minWidth && r.height >= args.minHeight;
      });
      const rows: unknown[][] = [];
      for (const el of roots) {
        if (performance.now() - t0 > args.budgetMs) break;
        // 属性が無ければ "null" になり、数字の検査で落ちる / a missing attribute becomes "null"
        const v = String(el.getAttribute(args.attr));
        if (!/^\d{1,7}$/.test(v)) continue;
        const cs = getComputedStyle(el);
        // 見出し: レベルごとに先頭の描画されている 1 件 / headings: first rendered one per level
        const levels: Record<string, boolean> = {};
        const headings = Array.from(el.querySelectorAll("h1,h2,h3,h4,h5,h6"))
          .slice(0, args.scanCap)
          .filter((h) => {
            const level = h.tagName.charAt(1);
            if (levels[level]) return false;
            const hr = h.getBoundingClientRect();
            levels[level] = Math.min(hr.width, hr.height) > 0;
            return levels[level];
          })
          .map((h) => {
            const hc = getComputedStyle(h);
            return [
              Number(h.tagName.charAt(1)),
              hc.fontSize,
              hc.lineHeight,
              hc.fontWeight,
              hc.fontFamily,
              hc.color,
            ];
          });
        // 本文: 最初の段落、無ければ根自身 / body: the first paragraph, else the root itself
        const para = el.querySelector("p");
        const bc = para ? getComputedStyle(para) : cs;
        // メディア: 面積が一定以上の img / video / svg / canvas と、根自身の背景画像
        // media: large-enough img / video / svg / canvas, plus the root's own background image
        const media = Array.from(el.querySelectorAll("img,video,svg,canvas"))
          .slice(0, args.scanCap)
          .map((m) => {
            const mr = m.getBoundingClientRect();
            return [m.tagName.toLowerCase(), mr.left + sx, mr.top + sy, mr.width, mr.height];
          })
          .filter((row) => Number(row[3]) * Number(row[4]) >= args.mediaMinArea);
        if (cs.backgroundImage.indexOf("url(") >= 0) {
          const r = el.getBoundingClientRect();
          media.push(["bg", r.left + sx, r.top + sy, r.width, r.height]);
        }
        // 面積の大きい順に上位だけを返す（ページ内でも件数を絞る）/ largest first, capped in the page too
        media.sort((a, b) => Number(b[3]) * Number(b[4]) - Number(a[3]) * Number(a[4]));
        media.length = Math.min(media.length, args.mediaMax);
        rows.push([
          Number(v),
          headings.slice(0, 6),
          [bc.fontSize, bc.lineHeight, bc.fontWeight, bc.fontFamily, bc.color],
          media,
          cs.textAlign,
          cs.justifyContent,
          cs.alignItems,
        ]);
      }
      return rows;
    },
    {
      attr: PART_PID_ATTR,
      cap: SECTION_GEOMETRY_MAX_ELEMENTS,
      minWidthRatio: SECTION_ROOT_MIN_WIDTH_RATIO,
      minHeight: SECTION_ROOT_MIN_HEIGHT_PX,
      scanCap: SECTION_EXTRAS_SCAN_CAP,
      mediaMinArea: SECTION_MEDIA_MIN_AREA_PX,
      mediaMax: SECTION_MEDIA_MAX_ITEMS,
      budgetMs,
    }
  );
}

/** 測定のオプション / Measurement options */
export interface SectionMeasureOptions {
  /** 取り込みの締め切り（epoch ms）/ Ingest deadline (epoch ms) */
  deadlineAt?: number;
  /** 上限時間（既定 `SECTION_GEOMETRY_TIMEOUT_MS`）/ Time budget */
  timeoutMs?: number;
}

/**
 * 測定に使える時間（ms）。締め切りまでの残りから余裕を引いた値と上限の小さい方。
 * Time available for measuring: the smaller of the budget and the time left before the deadline
 * minus the margin.
 */
function measureBudgetMs(options: SectionMeasureOptions): number {
  const timeoutMs = options.timeoutMs ?? SECTION_GEOMETRY_TIMEOUT_MS;
  if (options.deadlineAt === undefined) return timeoutMs;
  return Math.min(timeoutMs, options.deadlineAt - Date.now() - SECTION_GEOMETRY_DEADLINE_MARGIN_MS);
}

/**
 * 取り込み 1 回分のセクション実測。`start` で番号を確保し（パーツ実測が既に振っていれば
 * そのまま使う）、`noteSerializedHtml` で重複番号を覚え、スクリーンショット直後に `measure`。
 * どの段階の失敗・時間切れも例外を外に出さず、実測なし（null）にする（TDA L-3）。
 *
 * One ingest's section measurement: `start` ensures numbering (reusing the part capture's when
 * already assigned), `noteSerializedHtml` remembers duplicate pids, and `measure` runs right
 * after the screenshot. No stage throws; every failure or timeout yields no measurement (null).
 */
export class SectionGeometryCapture {
  private numbered = false;
  private duplicates: Set<number> = new Set();
  /** 自分で番号を振ったときの要素情報（パーツ実測が振った場合は null）/ metas when numbered here */
  private metas: readonly NumberedElementMeta[] | null = null;

  /**
   * 取り込みのオプションに従って開始する。測らない設定（未指定・スクリーンショット無し）のときは
   * 何もしない capture を返す（`measure` は null）。
   * Starts per the ingest options; when not requested (option off or no screenshot) returns an
   * inert capture whose `measure` yields null.
   */
  static async begin(
    page: Page,
    options: { captureSectionGeometry?: boolean; skipScreenshot?: boolean },
    partCapture: { readonly isNumbered: boolean } | null
  ): Promise<SectionGeometryCapture> {
    const capture = new SectionGeometryCapture();
    if (options.captureSectionGeometry === true && options.skipScreenshot !== true) {
      await capture.start(page, partCapture?.isNumbered === true);
    }
    return capture;
  }

  /**
   * 番号を確保する。時間切れ・失敗は実測なしで続ける（番号付けの evaluate は要素数の上限で
   * 有界）。/ Ensures numbering; a timeout or failure continues without geometry (the numbering
   * evaluate is bounded by the element cap).
   */
  async start(
    page: Page,
    alreadyNumbered: boolean,
    timeoutMs: number = SECTION_NUMBERING_TIMEOUT_MS
  ): Promise<void> {
    if (alreadyNumbered) {
      this.numbered = true;
      return;
    }
    const outcome = await settleWithin(assignPartPids(page), timeoutMs, "section numbering");
    if ("error" in outcome) {
      logger.warn(
        "[SectionGeometry] Numbering failed; section positions fall back to the estimate",
        { error: outcome.error }
      );
      return;
    }
    this.numbered = true;
    this.metas = outcome.value;
  }

  /**
   * パーツ種別に当たる要素の番号（自分で番号を振ったときだけ。パーツ実測が振った場合は空）。
   * `capturePartStyles`（パーツ実測が無効でも style を測る経路）が使う。
   * Pids of the part-type elements, only when numbered here (empty when the part capture numbered).
   * Used by `capturePartStyles`, the styles-only path for when part live geometry is off.
   */
  partCandidatePids(): number[] {
    return this.metas ? selectPartCandidatePids(this.metas) : [];
  }

  /** 2 回以上現れた番号（使わない）/ Pids that occurred more than once (not used) */
  duplicatePids(): ReadonlySet<number> {
    return this.duplicates;
  }

  /** 直列化した HTML の重複番号を覚える / Remembers duplicate pids of the serialized HTML */
  noteSerializedHtml(html: string): void {
    if (this.numbered) this.duplicates = duplicatePartPids(html);
  }

  /** 番号を振れたか / Whether numbering succeeded */
  get isNumbered(): boolean {
    return this.numbered;
  }

  /**
   * 追加の測定（文字・メディア・配置）を、残りの時間予算の中で別の evaluate として行う。失敗・
   * 上限超過・時間切れは追加の key が付かないだけで、実測自体は残る（例外は外に出さない）。
   * Runs the extras (type scale, media, alignment) as a separate evaluate within the remaining time
   * budget. A failure, overflow or timeout only leaves the extras off; the measurement stays and
   * nothing throws.
   */
  private async measureExtras(
    page: Page,
    geometry: SectionGeometry,
    remainingMs: number
  ): Promise<void> {
    if (remainingMs <= 0) return;
    const outcome = await settleWithin(
      measureSectionExtrasRaw(page, remainingMs),
      remainingMs,
      "section extras"
    );
    if ("error" in outcome) {
      logger.warn(
        "[SectionGeometry] Extras measurement failed; type scale, media and alignment are left out",
        {
          error: outcome.error,
        }
      );
      return;
    }
    applySectionExtras(geometry, outcome.value);
  }

  /**
   * スクリーンショット直後に測る。上限は min(10 秒, 締め切りまでの残り − 余裕)。時間が残って
   * いなければ測らない。失敗・上限超過・時間切れは null と logger.warn。
   * Measures right after the screenshot within min(10 s, time to the deadline − margin); skips
   * when no time is left. Failure, overflow or timeout → null with logger.warn.
   */
  async measure(page: Page, options: SectionMeasureOptions = {}): Promise<SectionGeometry | null> {
    if (!this.numbered) return null;
    const budgetMs = measureBudgetMs(options);
    if (budgetMs <= 0) {
      logger.warn(
        "[SectionGeometry] No time left before the ingest deadline; section positions fall back to the estimate"
      );
      return null;
    }
    const startedAt = Date.now();
    const outcome = await settleWithin(
      measureSectionGeometryRaw(page, budgetMs),
      budgetMs,
      "section geometry"
    );
    if ("error" in outcome) {
      logger.warn(
        "[SectionGeometry] Measurement failed; section positions fall back to the estimate",
        { error: outcome.error }
      );
      return null;
    }
    const geometry = parseSectionGeometryPayload(outcome.value, this.duplicates);
    if (!geometry) {
      // 件数だけを付ける（座標が数値でない行は、ページが scrollX などを上書きした兆候）
      // Counts only (non-numeric rows point at a page shadowing scrollX and the like)
      logger.warn(
        "[SectionGeometry] No usable measurement (empty, invalid, over the element cap or the in-page time budget); section positions fall back to the estimate",
        countNonNumericRows(outcome.value)
      );
      return null;
    }
    await this.measureExtras(page, geometry, budgetMs - (Date.now() - startedAt));
    logger.info("[SectionGeometry] Measured", {
      elements: geometry.elements.size,
      documentHeight: Math.round(geometry.documentHeight),
      durationMs: Date.now() - startedAt,
    });
    return geometry;
  }
}
