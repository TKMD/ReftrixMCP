// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Part live geometry (VR-M-01)
 *
 * 取り込み時（Phase 0）に、実際に描画されたページの要素へ番号（`data-reftrix-pid`）を振り、
 * フルページのスクリーンショットを撮る直前に、パーツ候補の位置・表示状態・computed style を測る。
 * 番号付きの HTML はパーツ抽出だけが使い、保存・ハッシュ・埋め込みに渡す HTML からは外す。
 *
 * At ingest (Phase 0) each element of the rendered page gets a `data-reftrix-pid`, and right
 * before the full-page screenshot the position, visibility and computed styles of every part
 * candidate are measured. Only part extraction sees the numbered HTML; every persisted, hashed or
 * embedded string has the attribute removed.
 *
 * ページ由来の値は信用しない。`page.evaluate` はページの JavaScript 環境で動き、プロトタイプは
 * 差し替えられうるため、Node 側で型・範囲・許可キーを検証し直す。
 * Values returned by the page are untrusted (the evaluate runs in the page's realm), so they are
 * re-validated in Node.
 *
 * @module services/part/part-live-geometry
 */

import type { CDPSession, Page } from "playwright";
import {
  DEFAULT_PART_EXTRACTION_CONFIG,
  PART_COMPUTED_STYLE_KEYS,
  PART_COMPUTED_STYLE_MAX_CHARS,
  type PartType,
} from "./types";
import { identifyPartTypeFromAttrs } from "./part-extraction.service";
import { logger } from "../../utils/logger";
import sharp from "../../utils/sharp-safe";
import {
  PART_PID_ATTR,
  PART_PID_MAX_ELEMENTS,
  duplicatePartPids,
  readPartPid,
  stripPartPids,
} from "../../utils/part-pid";
import {
  PART_PAINT_ORDER_MAX_LAYOUT_NODES,
  PART_PAINT_ORDER_TIMEOUT_MS,
  capturePaintOrderSnapshot,
  findPaintOrderRescues,
} from "./part-paint-order";

export { PART_PID_ATTR, PART_PID_MAX_ELEMENTS, readPartPid, stripPartPids };

/** 1 要素あたりの class 文字列の上限 / Max class-string length returned per element */
const CLASS_MAX_CHARS = 512;

/** 表示とみなす最小の見えている面積の割合 / Min visible-area ratio to count as visible */
export const PART_MIN_VISIBLE_RATIO = 0.5;

/** スクリーンショット前後で位置がずれてよい上限（px）/ Max drift across the screenshot (px) */
export const PART_GEOMETRY_STABLE_TOLERANCE_PX = 2;

/** 座標の上限（巨大値の拒否）/ Coordinate magnitude ceiling */
const MAX_COORD = 1_000_000;

/** 文書座標の位置と、測れたときの computed style / Document-coordinate rect and styles */
export interface PartLiveGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  styles?: Record<string, string>;
  /**
   * 描画確認が時間内に届かなかった候補。パーツとしては残すが、位置は保存しない（抽出は従来の
   * 位置を使う。style は実測を使う）。
   * The paint check ran out of time before reaching this candidate: the part is kept but its
   * position is not stored (extraction uses the usual position; the measured styles are kept).
   */
  unverified?: true;
  /**
   * `checkVisibility()` が false で、非表示と確かめられた候補。抽出はパーツにしない（座標は 0）。
   * Proven hidden (`checkVisibility()` is false); extraction does not make it a part (rect is 0).
   */
  hidden?: true;
}

/** pid → 位置 / pid → geometry (only visible, stable candidates) */
export type PartGeometryMap = Map<number, PartLiveGeometry>;

/** 番号を振ったときに返る要素の識別情報 / Identity returned for each numbered element */
export interface NumberedElementMeta {
  pid: number;
  tagName: string;
  classAttr: string | null;
  role: string | null;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Node-side re-validation of the styles a page returned. The browser-side cut runs in the page's
 * own JavaScript realm, where `getComputedStyle` / `String.prototype.slice` can be replaced, so
 * it is only a first filter (SEC M-1): keep allow-listed keys with string values, drop NUL,
 * cut to `PART_COMPUTED_STYLE_MAX_CHARS` and remove a surrogate half left by the cut.
 * Returns undefined when nothing valid remains.
 *
 * ページが返した styles を Node 側で検証し直す（ブラウザ内の切り詰めはページに差し替えられうる）。
 */
export function sanitizePartComputedStyles(raw: unknown): Record<string, string> | undefined {
  if (Object.prototype.toString.call(raw) !== "[object Object]") return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of PART_COMPUTED_STYLE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const v = src[key];
    if (typeof v !== "string") continue;
    const clean = v
      .slice(0, PART_COMPUTED_STYLE_MAX_CHARS * 2)
      .split("\u0000")
      .join("")
      .slice(0, PART_COMPUTED_STYLE_MAX_CHARS)
      .replace(LONE_SURROGATE, "");
    if (clean.length > 0) out[key] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isFiniteCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
}

/**
 * ページ内の要素に文書順で番号を振り、各要素のタグ名・class・role を返す。
 * 既存の同名属性（ページが仕込んだもの）は先に全部外す。
 * Numbers elements in document order and returns tag / class / role per element. Any attribute
 * of the same name already in the page is removed first.
 */
export async function assignPartPids(
  page: Page,
  maxElements: number = PART_PID_MAX_ELEMENTS
): Promise<NumberedElementMeta[]> {
  const raw: unknown = await page.evaluate(
    (args: { attr: string; cap: number; classMax: number }) => {
      document.querySelectorAll("[" + args.attr + "]").forEach((e) => {
        e.removeAttribute(args.attr);
      });
      const out: Array<[string, string | null, string | null]> = [];
      if (!document.body) return out;
      const all = document.body.querySelectorAll("*");
      if (all.length > args.cap) return null;
      const n = all.length;
      for (let i = 0; i < n; i++) {
        const el = all[i] as Element;
        el.setAttribute(args.attr, String(i));
        const cls = el.getAttribute("class");
        out.push([
          el.tagName,
          cls === null ? null : cls.slice(0, args.classMax),
          el.getAttribute("role"),
        ]);
      }
      return out;
    },
    { attr: PART_PID_ATTR, cap: maxElements, classMax: CLASS_MAX_CHARS }
  );
  if (raw === null) {
    throw new Error(`more than ${maxElements} elements; part geometry is skipped for this page`);
  }
  if (!Array.isArray(raw)) return [];
  const limit = Math.min(raw.length, maxElements);
  const metas: NumberedElementMeta[] = [];
  for (let i = 0; i < limit; i++) {
    const entry: unknown = raw[i];
    if (!Array.isArray(entry) || entry.length !== 3) continue;
    const [tag, cls, role] = entry as unknown[];
    if (typeof tag !== "string" || tag.length === 0 || tag.length > 64) continue;
    metas.push({
      pid: i,
      tagName: tag,
      classAttr: typeof cls === "string" ? cls.slice(0, CLASS_MAX_CHARS) : null,
      role: typeof role === "string" ? role.slice(0, 64) : null,
    });
  }
  return metas;
}

/** ブラウザから返る 1 要素分の生データ / Raw per-element row returned by the browser */
type RawGeometryRow = [number, unknown, unknown, unknown, unknown, unknown, unknown];

/** 測定の状態（ブラウザから返る番号）/ Measurement status (the number returned by the browser) */
export const PART_MEASURE_STATUS = {
  /** 位置を使える / Position usable */
  ok: 0,
  /** 見えるかもしれないが位置は使えない（大きさ 0・切り取り・文書の外）/ Maybe visible, no usable position */
  unverified: 1,
  /** `checkVisibility()` が false（非表示と確かめられた）/ `checkVisibility()` is false (proven hidden) */
  hidden: 2,
} as const;

/**
 * 指定した番号の要素を測る。`checkVisibility()` が false の要素は `hidden`、大きさが 0・文書の外・
 * 包含ブロックの連鎖にある祖先の overflow で半分以上切り取られる要素は `unverified`（位置を使わない）、
 * それ以外は位置付きで返す。番号が見つからない・2 回現れる要素は返さない（抽出は従来どおり扱う）。
 * `withStyles` のときは computed style も返す（`hidden` を除く）。
 *
 * Measures the listed elements. `checkVisibility() === false` gives `hidden`; zero size, outside
 * the document, or more than half clipped by the overflow of an ancestor on the element's
 * containing-block chain gives `unverified` (no usable position); anything else comes back with
 * its position. Pids that are missing or occur twice are not returned (extraction treats them as
 * usual). With `withStyles` the computed styles come back too (not for `hidden`).
 */
export async function measurePartGeometry(
  page: Page,
  pids: readonly number[],
  withStyles: boolean
): Promise<PartGeometryMap> {
  const wanted = new Set(pids);
  const raw: unknown = await page.evaluate(
    (args: {
      attr: string;
      pids: number[];
      keys: string[];
      maxChars: number;
      minRatio: number;
    }) => {
      const idx = new Map<string, Element>();
      const dup = new Set<string>();
      document.querySelectorAll("[" + args.attr + "]").forEach((e) => {
        const k = e.getAttribute(args.attr) ?? "";
        if (idx.has(k)) dup.add(k);
        idx.set(k, e);
      });
      const de = document.documentElement;
      const bd = document.body;
      // スクロール量は scrollingElement から読む（ページが `var scrollY = 0` や `function scrollX(){}` で上書きしても正しい）。無いときだけ window の数値。innerWidth / innerHeight は数値でなければ documentElement から。
      // Scroll offsets come from scrollingElement (correct even when the page shadows them, e.g. `var scrollY = 0` or `function scrollX(){}`), window's only when there is none; innerWidth / innerHeight fall back to documentElement when not numbers.
      const [sx, sy] = [window.scrollX, window.scrollY, window.innerWidth, window.innerHeight].map(
        (v, i) => {
          const se = document.scrollingElement;
          if (i < 2 && se) return i === 0 ? se.scrollLeft : se.scrollTop;
          if (typeof v === "number") return v;
          const root = document.documentElement;
          return (
            Number([root.scrollLeft, root.scrollTop, root.clientWidth, root.clientHeight][i]) || 0
          );
        }
      ) as [number, number, number, number];
      const docW = Math.max(de.scrollWidth, bd ? bd.scrollWidth : 0);
      const docH = Math.max(de.scrollHeight, bd ? bd.scrollHeight : 0);
      // 祖先ごとの位置の種類（0 = 通常の流れ・relative・sticky、1 = absolute、2 = fixed）、
      // 包含ブロックになるか（transform・filter・perspective・contain）、切り取る矩形
      // Per ancestor: position kind (0 flow / relative / sticky, 1 absolute, 2 fixed), whether it
      // forms a containing block for absolute / fixed descendants, and its clip rect
      const descCache = new Map<
        Element,
        { kind: number; positioned: boolean; contains: boolean; clip: DOMRect | null }
      >();
      const out: Array<[number, number, number, number, number, unknown, number]> = [];
      for (const pid of args.pids) {
        if (dup.has(String(pid))) continue;
        const el = idx.get(String(pid));
        if (!el) continue;
        // 0 = 描画されうる、1 = 透明・visibility で今は見えない（位置なしで残す）、2 = 非表示
        // （display:none など、既定の checkVisibility() が false）。content-visibility:auto で画面外に
        // ある内容は既定の判定では見えるので捨てない（TDA M-2）
        // 0 may paint, 1 transparent or visibility-hidden now (kept without a position), 2 hidden
        // (display:none etc.: the default checkVisibility() is false). Off-screen content-visibility:auto
        // content passes the default check and is not dropped (TDA M-2)
        const vis = [el].map((e) => {
          const f = (e as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
          if (typeof f !== "function") return 0;
          if (!f.call(e)) return 2;
          return f.call(e, { opacityProperty: true, visibilityProperty: true }) ? 0 : 1;
        })[0];
        if (vis === 2) {
          out.push([pid, 0, 0, 0, 0, null, 2]);
          continue;
        }
        const r = el.getBoundingClientRect();
        const chain: Element[] = [];
        for (let p = el.parentElement; p && p !== bd && p !== de; p = p.parentElement)
          chain.push(p);
        const descs = chain.map((p) => {
          const hit = descCache.get(p);
          if (hit) return hit;
          const ps = getComputedStyle(p);
          const d = {
            kind: ps.position === "fixed" ? 2 : ps.position === "absolute" ? 1 : 0,
            positioned: ps.position !== "static",
            contains:
              ps.transform !== "none" ||
              ps.filter !== "none" ||
              ps.perspective !== "none" ||
              /paint|layout|strict|content/.test(ps.contain),
            clip:
              ps.overflowX !== "visible" || ps.overflowY !== "visible"
                ? p.getBoundingClientRect()
                : null,
          };
          descCache.set(p, d);
          return d;
        });
        const ep = getComputedStyle(el).position;
        // 祖先は、要素の包含ブロックの連鎖にあるときだけ切り取る（fixed は transform などの祖先まで、
        // absolute は位置指定された祖先まで、それ以外の祖先を素通りする）
        // An ancestor clips only when it is on the element's containing-block chain (fixed skips
        // ancestors up to one with a transform etc., absolute skips unpositioned ancestors)
        const box = descs.reduce(
          (acc, d) => {
            const onChain =
              acc.kind === 0 ||
              (acc.kind === 1 && (d.positioned || d.contains)) ||
              (acc.kind === 2 && d.contains);
            if (!onChain) return acc;
            if (d.clip) {
              acc.l = Math.max(acc.l, d.clip.left);
              acc.t = Math.max(acc.t, d.clip.top);
              acc.r = Math.min(acc.r, d.clip.right);
              acc.b = Math.min(acc.b, d.clip.bottom);
            }
            acc.kind = d.kind;
            return acc;
          },
          {
            l: Math.max(r.left, -sx),
            t: Math.max(r.top, -sy),
            r: Math.min(r.right, docW - sx),
            b: Math.min(r.bottom, docH - sy),
            kind: ep === "fixed" ? 2 : ep === "absolute" ? 1 : 0,
          }
        );
        const area = r.width * r.height;
        const visibleArea = Math.max(0, box.r - box.l) * Math.max(0, box.b - box.t);
        const usable =
          vis === 0 && r.width >= 1 && r.height >= 1 && visibleArea >= args.minRatio * area;
        let styles: unknown = null;
        if (args.keys.length > 0) {
          const cs = getComputedStyle(el);
          const s: Record<string, string> = {};
          for (const k of args.keys) {
            const v = cs.getPropertyValue(k);
            if (v) s[k] = v.slice(0, args.maxChars);
          }
          styles = s;
        }
        out.push([pid, r.left + sx, r.top + sy, r.width, r.height, styles, usable ? 0 : 1]);
      }
      return out;
    },
    {
      attr: PART_PID_ATTR,
      pids: [...wanted],
      keys: withStyles ? [...PART_COMPUTED_STYLE_KEYS] : [],
      maxChars: PART_COMPUTED_STYLE_MAX_CHARS,
      minRatio: PART_MIN_VISIBLE_RATIO,
    }
  );
  return parseMeasuredRows(raw, wanted, withStyles);
}

/** ブラウザから返った行を検証して位置の表にする / Validates the browser's rows into the map */
function parseMeasuredRows(
  raw: unknown,
  wanted: ReadonlySet<number>,
  withStyles: boolean
): PartGeometryMap {
  const map: PartGeometryMap = new Map();
  if (!Array.isArray(raw)) return map;
  let nonNumericRows = 0;
  for (const entry of raw as unknown[]) {
    const row = asRow(entry);
    if (!row) continue;
    const [pid, x, y, w, h, styles, status] = row;
    if (!isNewWantedPid(pid, wanted, map)) continue;
    const geometry = geometryFromRow(x, y, w, h, status);
    if (!geometry) {
      nonNumericRows += nonNumericRowCount(row);
      continue;
    }
    const clean = withStyles && !geometry.hidden ? sanitizePartComputedStyles(styles) : undefined;
    if (clean) geometry.styles = clean;
    map.set(pid, geometry);
  }
  warnIfAllNonNumeric(raw.length, nonNumericRows, map);
  return map;
}

/** 位置を持ちうる行で座標が数値でなければ 1 / 1 for a non-hidden row whose rect is not numeric */
function nonNumericRowCount(row: RawGeometryRow): number {
  const [, x, y, w, h, , status] = row;
  return status !== PART_MEASURE_STATUS.hidden && !finiteRect(x, y, w, h) ? 1 : 0;
}

/**
 * 座標が数値でない行があり、位置を持つ項目が 1 つも残らないとき 1 回だけ warn する（件数のみ、
 * ページの文字は出さない）。黙って全部捨てると原因が見えないため（criterion.com の
 * `function scrollX(){}` で 39 件すべてが消えた）。
 * Warns once, counts only (no page text), when rows had non-numeric coordinates and no entry kept
 * a position: dropping everything silently hid the cause (criterion.com's `function scrollX(){}`
 * dropped all 39 parts).
 */
function warnIfAllNonNumeric(rows: number, nonNumericRows: number, map: PartGeometryMap): void {
  if (nonNumericRows === 0) return;
  for (const g of map.values()) if (hasPosition(g)) return;
  logger.warn(
    "[PartLiveGeometry] Every measured position was non-numeric; parts use the usual path",
    {
      rows,
      nonNumericRows,
    }
  );
}

/** 依頼した番号で、まだ表に無いか / A requested pid not yet in the map */
function isNewWantedPid(
  pid: unknown,
  wanted: ReadonlySet<number>,
  map: PartGeometryMap
): pid is number {
  return Number.isInteger(pid) && wanted.has(pid as number) && !map.has(pid as number);
}

/** 7 要素の配列だけを行とみなす / Only a 7-element array is a row */
function asRow(entry: unknown): RawGeometryRow | null {
  return Array.isArray(entry) && entry.length === 7 ? (entry as RawGeometryRow) : null;
}

/** 4 つの座標がすべて有限で範囲内か / Whether all four coordinates are finite and in range */
function finiteRect(x: unknown, y: unknown, w: unknown, h: unknown): boolean {
  return isFiniteCoord(x) && isFiniteCoord(y) && isFiniteCoord(w) && isFiniteCoord(h);
}

/**
 * 1 行の状態と座標から位置を作る。座標が有限でない・状態が不明なら null。位置を使える行は大きさが
 * 正でなければ位置を使わない（unverified）。
 * Builds one entry from a row's status and rect; null for a non-finite rect or an unknown status.
 * A usable row without a positive size becomes unverified.
 */
function geometryFromRow(
  x: unknown,
  y: unknown,
  w: unknown,
  h: unknown,
  status: unknown
): PartLiveGeometry | null {
  if (status === PART_MEASURE_STATUS.hidden)
    return { x: 0, y: 0, width: 0, height: 0, hidden: true };
  if (status !== PART_MEASURE_STATUS.ok && status !== PART_MEASURE_STATUS.unverified) return null;
  if (!finiteRect(x, y, w, h)) return null;
  const rect = { x: x as number, y: y as number, width: w as number, height: h as number };
  const usable = status === PART_MEASURE_STATUS.ok && rect.width > 0 && rect.height > 0;
  return usable ? rect : { ...rect, unverified: true };
}

/** 位置を使える（hidden でも unverified でもない）/ Has a usable position (neither hidden nor unverified) */
export function hasPosition(g: PartLiveGeometry | undefined): g is PartLiveGeometry {
  return g !== undefined && !g.unverified && !g.hidden;
}

/** 位置を使える項目だけ / Only the entries with a usable position */
export function positionedOnly(geometry: PartGeometryMap): PartGeometryMap {
  const out: PartGeometryMap = new Map();
  for (const [pid, g] of geometry) if (hasPosition(g)) out.set(pid, g);
  return out;
}

/** 位置を使わずに残す（style は残す）/ Keeps an entry without a position (styles kept) */
export function asUnverified(g: PartLiveGeometry): PartLiveGeometry {
  return { ...g, unverified: true };
}

/**
 * スクリーンショット前（before）と後（after）の測定を突き合わせ、両方で位置を使えて、位置と大きさの
 * ずれが許容内の要素だけを位置付きで返す。ずれた・後で測れなかった要素は返さない（呼び出し側が
 * unverified として残す）。
 * Matches the measurements before and after the screenshot and returns, with their position, only
 * elements usable in both whose rect moved within tolerance. Elements that moved or could not be
 * measured afterwards are not returned (the caller keeps them as unverified).
 */
export function keepStableGeometry(
  before: PartGeometryMap,
  after: PartGeometryMap,
  tolerancePx: number = PART_GEOMETRY_STABLE_TOLERANCE_PX
): PartGeometryMap {
  const out: PartGeometryMap = new Map();
  for (const [pid, g] of before) {
    const a = after.get(pid);
    if (!hasPosition(g) || !hasPosition(a)) continue;
    if (
      Math.abs(a.x - g.x) > tolerancePx ||
      Math.abs(a.y - g.y) > tolerancePx ||
      Math.abs(a.width - g.width) > tolerancePx ||
      Math.abs(a.height - g.height) > tolerancePx
    ) {
      continue;
    }
    out.set(pid, g);
  }
  return out;
}

/** 描画確認で一致とみなす画素の割合の下限 / Min share of matching pixels for the paint check */
export const PART_PAINT_MATCH_MIN = 0.8;

/** 描画確認で必要な描画画素の最小数 / Min painted pixels for the paint check */
export const PART_PAINT_MIN_PIXELS = 16;

/**
 * 描画確認にかける時間の上限（ms）。超えたら残りの組は確認せず、その候補は位置を保存せずに
 * パーツとして残す（`unverified`）。
 * Time cap for the paint check (ms); groups it does not reach are not checked and their
 * candidates stay as parts without a stored position (`unverified`).
 */
export const PART_PAINT_CHECK_BUDGET_MS = 15_000;

/**
 * 描画確認の予算を、取り込みにここまでかかった時間のこの割合に抑える（既定で有効にするための
 * 費用の上限: 取り込みとパーツ抽出の時間の増加を +20% 以内にする）。最初の組は常に確認する。
 * 帯の撮影と判定を重ねて組が安くなったので 10% から 15% にした（ADR-0056 Amendment 14
 * revision 3。10% では長いページで 2 組目に届かなかった）。
 * The paint check is also held to this share of the time the ingest has taken so far (the cost
 * limit for having it on by default: ingest plus part extraction may grow by at most 20%). The
 * first group is always checked. Raised from 10% to 15% once band captures and judging overlap
 * (ADR-0056 Amendment 14 revision 3; at 10% long pages never reached a second group).
 */
export const PART_PAINT_CHECK_SHARE = 0.15;

/**
 * 描画確認のスクリーンショット 1 枚の最小タイムアウト（ms）。最初の組だけに使う（最初の組は予算が
 * 0 に近くても確認する）。2 組目からは残りの予算を撮影の数で分け、下限は設けない（TDA M-1）。
 * Min timeout per paint-check shot (ms), for the first group only (it is checked even on a
 * near-zero budget). From the second group on, the remaining budget is split over the shots with
 * no floor (TDA M-1).
 */
export const PAINT_MIN_SHOT_TIMEOUT_MS = 1_000;

/**
 * 組の撮影の締め切り。`now` は描画確認に渡された時計（テストで差し替える）、`floorMs` は 1 枚の
 * 待ちの下限（最初の組だけ `PAINT_MIN_SHOT_TIMEOUT_MS`、以後は 0）。
 * A group's capture deadline: `now` is the clock given to the paint check (replaced in tests);
 * `floorMs` is the per-shot minimum wait (`PAINT_MIN_SHOT_TIMEOUT_MS` for the first group, 0 after).
 */
export interface ShotClock {
  endAt: number;
  now: () => number;
  floorMs: number;
}

/**
 * 次の 1 枚の待ち（ms）: 締め切りまでの残りを、残りの撮影の数で分けたもの（下限 `floorMs`）。
 * 0 以下なら予算切れ（撮らない）。
 * The wait for the next shot (ms): the time left before the deadline split over the shots still
 * to take (at least `floorMs`). Zero or less means the budget is spent (do not shoot).
 */
export function shotWaitMs(clock: ShotClock, shotsLeft: number): number {
  const per = Math.floor((clock.endAt - clock.now()) / Math.max(1, shotsLeft));
  return Math.max(clock.floorMs, per);
}

/** 予算切れ / The paint-check budget is spent */
class PaintBudgetSpentError extends Error {
  constructor() {
    super("paint-check budget spent");
  }
}

/** 次の 1 枚の待ち。予算切れなら投げる / The next shot's wait; throws when the budget is spent */
function nextShotWaitMs(clock: ShotClock, shotsLeft: number): number {
  const waitMs = shotWaitMs(clock, shotsLeft);
  if (waitMs <= 0) throw new PaintBudgetSpentError();
  return waitMs;
}
/**
 * 撮影に使わず重なり順の確認に残す予算の割合と上限（TDA-PPA-M-1 監査 M-1。予算を撮影で使い切ると
 * 確認が締め切りで空になり、半透明だけの一致がページ全体で落ちる）。
 * Share of the budget (capped) kept for the paint-order confirmation instead of shots: if the
 * shots use it all, the confirmation hits its deadline and every translucent-only match drops.
 */
const PAINT_RESCUE_RESERVE_SHARE = 0.1;
const PAINT_RESCUE_RESERVE_MAX_MS = 1_500;

/**
 * 重なり順のスナップショットを撮るノード数（テキストを含む）の上限。レイアウト要素の上限と同じ。
 * Max nodes (text included) for taking the paint-order snapshot; same as the layout-object cap.
 */
export const PART_PAINT_ORDER_MAX_NODES = PART_PAINT_ORDER_MAX_LAYOUT_NODES;

/** アニメーションの再開を待つ上限（ms）/ Max wait for resuming animations (ms) */
export const PART_ANIMATION_RESUME_TIMEOUT_MS = 2_000;

/**
 * 取り込み全体の締め切りの手前に残す余裕（ms）。これを差し引いた残りが描画確認の予算の上限。
 * Margin kept before the ingest deadline; the paint-check budget never runs into it.
 */
export const PART_PAINT_DEADLINE_MARGIN_MS = 10_000;

/**
 * 描画確認の縮小率。縮小すると細い文字や小さなアイコンの画素が消えるので等倍で見る。
 * Scale for the paint check; downscaling erases thin text and small icons, so check at full size.
 */
const PAINT_SCALE = 1;

/** 単色の背景色（2 色で背景が透けているかを見分ける）/ Two solid backdrops */
const PAINT_BACKDROPS = ["#ff00ff", "#00ff00"] as const;

/**
 * 描画として数える画素の不透明度の下限。2 色の背景での差から画素ごとに不透明度を推定する
 * （rgba の文字色や opacity を持つ要素も描画として数える）。
 * Min estimated opacity for a pixel to count as painted; opacity is estimated per pixel from the
 * difference between the two backdrops (so rgba text colours and opacity count as paint).
 */
const PAINT_ALPHA_MIN = 0.5;
/** 1 チャンネルあたりの画素の差の許容 / Per-channel pixel tolerance */
const PAINT_CHANNEL_TOLERANCE = 16;

/** RGB の生画素 / Raw RGB image */
export interface RawRgbImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * 不透明として数える画素の不透明度の下限。これ以上の画素は一致の幅が許容差だけになる（TDA-PPA-M-1）。
 * Min opacity for a pixel to count as solid; such pixels match only within the tolerance.
 */
const PAINT_SOLID_ALPHA_MIN = 0.85;

/** 描画確認の結果 / Result of the paint check for one candidate */
export interface PaintMatch {
  /** 一致した画素の割合 / Share of matching pixels */
  ratio: number;
  /**
   * 半透明の画素だけで判定した。背景が分からず一致の幅が広いので、重なり順で上に不透明な層が
   * 無いことを確かめるまで残さない（TDA-PPA-M-1）。
   * Judged on translucent pixels only: the match range is wide, so keep it only after the paint
   * order shows nothing opaque above it.
   */
  translucent: boolean;
}

/**
 * パーツ自身の描画がスクリーンショットに写っているかを判定する（純関数）。
 * `onA` / `onB` は候補だけを表示し背景を 2 色に替えた描画。2 枚の差から画素ごとに不透明度 α と
 * 背景を除いた色（α を掛けた色）を求め、α が下限以上の画素を候補自身の描画とみなす。実際の背景は
 * 分からないので、スクリーンショット（`shot`）の画素が「その色 + 任意の背景 × (1 − α)」の範囲に
 * 入れば一致とする。不透明な画素が `PART_PAINT_MIN_PIXELS` 以上あればそれだけで割合を求め、
 * 足りなければ半透明の画素も含めて求めて `translucent` を立てる。描画画素が少なすぎるときは null。
 *
 * Decides whether a part's own paint shows in the screenshot (pure). `onA` / `onB` render only
 * the candidates over two solid backdrops; from their difference each pixel gets an opacity α and
 * a premultiplied colour, and pixels with α at or above the minimum count as the candidate's own
 * paint. The real background is unknown, so a `shot` pixel matches when it lies within
 * "premultiplied colour + any background × (1 − α)". With at least `PART_PAINT_MIN_PIXELS` solid
 * pixels the share is taken over them alone; otherwise over all painted pixels with `translucent`
 * set. Returns null when too few painted pixels exist (the candidate paints nothing).
 */
export function paintMatch(
  shot: RawRgbImage,
  onA: RawRgbImage,
  onB: RawRgbImage,
  rect: { x: number; y: number; width: number; height: number }
): PaintMatch | null {
  return paintMatchFromCounts(paintCounts(shot, onA, onB, rect));
}

/**
 * 描画確認の画素の数（描画・一致・不透明・不透明で一致）。行で分けた画像ごとに数えて足すと、
 * 1 枚で数えたのと同じになる（矩形は画像の範囲に切り詰めて数える）。
 * Pixel counts of the paint check (painted, matching, solid, solid matching). Counting per
 * row-split image and adding gives the same as counting on one image (the rect is clamped to
 * the image).
 */
export interface PaintCounts {
  painted: number;
  match: number;
  solid: number;
  solidMatch: number;
}

/** 数を足す / Adds counts into `into` */
export function addPaintCounts(into: PaintCounts, more: PaintCounts): void {
  into.painted += more.painted;
  into.match += more.match;
  into.solid += more.solid;
  into.solidMatch += more.solidMatch;
}

/** 数から判定する（`paintMatch` と同じ規則）/ Decides from counts (same rule as `paintMatch`) */
export function paintMatchFromCounts(c: PaintCounts): PaintMatch | null {
  if (c.painted < PART_PAINT_MIN_PIXELS) return null;
  if (c.solid >= PART_PAINT_MIN_PIXELS)
    return { ratio: c.solidMatch / c.solid, translucent: false };
  return { ratio: c.match / c.painted, translucent: true };
}

/** 矩形の中の画素を数える（純関数）/ Counts the pixels inside the rect (pure) */
export function paintCounts(
  shot: RawRgbImage,
  onA: RawRgbImage,
  onB: RawRgbImage,
  rect: { x: number; y: number; width: number; height: number }
): PaintCounts {
  const w = Math.min(shot.width, onA.width, onB.width);
  const h = Math.min(shot.height, onA.height, onB.height);
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(w, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(h, Math.ceil(rect.y + rect.height));
  let painted = 0;
  let match = 0;
  let solid = 0;
  let solidMatch = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ia = (y * onA.width + x) * 3;
      const ib = (y * onB.width + x) * 3;
      const is = (y * shot.width + x) * 3;
      // 背景の差 (A − B) は R: +255, G: −255, B: +255。透ける割合 t = 1 − α
      // Backdrop difference (A − B) is R +255, G −255, B +255; t = 1 − α is the see-through share
      let t = 0;
      for (let k = 0; k < 3; k++) {
        const diff = onA.data[ia + k]! - onB.data[ib + k]!;
        t += (k === 1 ? -diff : diff) / 255;
      }
      t = Math.min(1, Math.max(0, t / 3));
      if (1 - t < PAINT_ALPHA_MIN) continue;
      painted++;
      let ok = true;
      for (let k = 0; k < 3 && ok; k++) {
        const backA = k === 1 ? 0 : 255;
        const backB = 255 - backA;
        // α を掛けた色（2 枚の推定の平均）/ Premultiplied colour (mean of both estimates)
        const pre = (onA.data[ia + k]! - backA * t + onB.data[ib + k]! - backB * t) / 2;
        const s = shot.data[is + k]!;
        ok = s >= pre - PAINT_CHANNEL_TOLERANCE && s <= pre + t * 255 + PAINT_CHANNEL_TOLERANCE;
      }
      if (ok) match++;
      if (1 - t >= PAINT_SOLID_ALPHA_MIN) {
        solid++;
        if (ok) solidMatch++;
      }
    }
  }
  return { painted, match, solid, solidMatch };
}

/** `paintMatch` の割合だけを返す / The share from `paintMatch` only */
export function paintMatchRatio(
  shot: RawRgbImage,
  onA: RawRgbImage,
  onB: RawRgbImage,
  rect: { x: number; y: number; width: number; height: number }
): number | null {
  return paintMatch(shot, onA, onB, rect)?.ratio ?? null;
}

async function toRawRgb(png: Buffer, scaledWidth: number): Promise<RawRgbImage> {
  const { data, info } = await sharp(png)
    .resize({ width: scaledWidth, kernel: "nearest" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    data: new Uint8Array(data.buffer, data.byteOffset, data.length),
    width: info.width,
    height: info.height,
  };
}

/** 背景の確認で見る格子の分割数 / Sample grid for the backdrop check */
const BACKDROP_SAMPLES = 16;
/** 背景色とみなすチャンネルの許容差 / Channel tolerance for a backdrop pixel */
const BACKDROP_TOLERANCE = 24;
/**
 * 候補の外の標本のうち、2 色の背景がそろっていることが必要な割合。候補の子孫は枠の外にも
 * 描かれる（インラインのリンクの中の画像など）ので低めにする。古いフレームなら 2 枚が同じ
 * ページになり、背景がそろう標本は 0 になる。
 * Share of samples outside the candidates that must show both backdrops. Kept low because a
 * candidate's subtree can paint outside its box (an image inside an inline link); a stale frame
 * shows the same page in both shots, so no sample shows both backdrops.
 */
const BACKDROP_MIN_SHARE = 0.25;
/** 判定に必要な標本の最小数 / Min samples needed to judge */
const BACKDROP_MIN_SAMPLES = 8;

/**
 * 隔離の 2 枚に、候補の外では 2 色の背景（#ff00ff / #00ff00）が写っているか。古いフレームを
 * 撮ると 2 枚がページのままになり、全候補が一致してしまう（SEC M-2）。その組は使わない。
 * 候補の外の標本が少なすぎて判断できないときは true。
 * Whether both isolated shots show the two backdrops outside the candidates. A stale frame shows
 * the page in both shots, which would make every candidate match (SEC M-2); such a group is not
 * used. Returns true when too few samples lie outside the candidates to judge.
 */
export function isolationShotsValid(
  onA: RawRgbImage,
  onB: RawRgbImage,
  rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }>
): boolean {
  const width = Math.min(onA.width, onB.width);
  const height = Math.min(onA.height, onB.height);
  if (width <= 0 || height <= 0) return false;
  const near = (v: number, want: number): boolean => Math.abs(v - want) <= BACKDROP_TOLERANCE;
  let samples = 0;
  let matches = 0;
  for (let sy = 0; sy < BACKDROP_SAMPLES; sy++) {
    const y = Math.floor(((sy + 0.5) * height) / BACKDROP_SAMPLES);
    for (let sx = 0; sx < BACKDROP_SAMPLES; sx++) {
      const x = Math.floor(((sx + 0.5) * width) / BACKDROP_SAMPLES);
      // 候補の近く（はみ出す描画を含む）は見ない / Skip points near a candidate
      if (
        rects.some(
          (r) => x >= r.x - 2 && x < r.x + r.width + 2 && y >= r.y - 2 && y < r.y + r.height + 2
        )
      ) {
        continue;
      }
      samples++;
      const ia = (y * onA.width + x) * 3;
      const ib = (y * onB.width + x) * 3;
      if (
        near(onA.data[ia]!, 255) &&
        near(onA.data[ia + 1]!, 0) &&
        near(onA.data[ia + 2]!, 255) &&
        near(onB.data[ib]!, 0) &&
        near(onB.data[ib + 1]!, 255) &&
        near(onB.data[ib + 2]!, 0)
      ) {
        matches++;
      }
    }
  }
  if (samples < BACKDROP_MIN_SAMPLES) return true;
  return matches >= BACKDROP_MIN_SHARE * samples;
}

const ISO_ATTR = "data-reftrix-iso";

/**
 * 隔離のスタイルを付ける（印の付いた候補とその子孫だけを表示し、背景を単色にする）。描画確認の
 * 間は付けたままにし、組ごとには印だけを付け替える。外すとページ全体が描き直され、大きなページ
 * では次の操作が数十秒待たされるため。スタイルは adoptedStyleSheets で足す（CSP に左右されない）。
 * Installs the isolation style (only marked candidates and their subtrees show, over a solid
 * backdrop). It stays for the whole paint check and only the marks move between groups: removing
 * it repaints the whole page, which makes the next call wait tens of seconds on large pages.
 * The style goes in through adoptedStyleSheets (not subject to the page's CSP).
 */
async function installIsolation(page: Page): Promise<void> {
  await page.evaluate((iso: string) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      // <use> が参照する SVG の symbol は隠さない（参照先のスタイルが複製にも効くため）
      // Never hide SVG symbols: their styles also apply to the copies <use> renders
      "*:not([" +
        iso +
        "]):not([" +
        iso +
        "] *):not(symbol):not(symbol *){visibility:hidden!important}" +
        "[" +
        iso +
        "]{visibility:visible!important}" +
        "*,*::before,*::after{transition:none!important}" +
        "html{background:#ff00ff!important}"
    );
    (window as unknown as { __reftrixIso?: CSSStyleSheet }).__reftrixIso = sheet;
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, ISO_ATTR);
}

/** 隔離のスタイルと印を必ず外す / Always removes the isolation style and marks */
async function removeIsolation(page: Page): Promise<void> {
  await page.evaluate((iso: string) => {
    const w = window as unknown as { __reftrixIso?: CSSStyleSheet };
    const sheet = w.__reftrixIso;
    if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    delete w.__reftrixIso;
    document.querySelectorAll("[" + iso + "]").forEach((e) => e.removeAttribute(iso));
  }, ISO_ATTR);
}

/**
 * 隔離のもとで、組の候補にだけ印を付け、2 色の背景でスクリーンショットを撮る。フレームは待たない
 * （スクリーンショットが新しいフレームを撮る。requestAnimationFrame の待ちには時間の上限が無い）。
 * Under the isolation, marks only this group's candidates and shoots over the two backdrops. No
 * frame wait: the screenshot captures a fresh frame, and a requestAnimationFrame wait has no
 * timeout.
 */
async function screenshotIsolated(
  page: Page,
  pids: readonly number[],
  fullPage: boolean,
  clock: ShotClock
): Promise<Buffer[]> {
  await markGroup(page, pids);
  const shots: Buffer[] = [];
  for (let i = 0; i < PAINT_BACKDROPS.length; i++) {
    await setBackdrop(page, PAINT_BACKDROPS[i]!);
    // 残りの予算を残りの撮影の数で分ける / Split what is left over the shots still to take
    const timeout = nextShotWaitMs(clock, PAINT_BACKDROPS.length - i);
    shots.push(await page.screenshot({ fullPage, type: "png", timeout }));
  }
  return shots;
}

/** 組の候補にだけ隔離の印を付ける / Marks only this group's candidates for the isolation */
async function markGroup(page: Page, pids: readonly number[]): Promise<void> {
  await page.evaluate(
    (a: { attr: string; iso: string; pids: number[] }) => {
      document.querySelectorAll("[" + a.iso + "]").forEach((e) => e.removeAttribute(a.iso));
      const want = new Set(a.pids.map(String));
      document.querySelectorAll("[" + a.attr + "]").forEach((e) => {
        if (want.has(e.getAttribute(a.attr) ?? "")) e.setAttribute(a.iso, "");
      });
    },
    { attr: PART_PID_ATTR, iso: ISO_ATTR, pids: [...pids] }
  );
}

/** 隔離の背景色を替える / Sets the isolation backdrop colour */
async function setBackdrop(page: Page, color: string): Promise<void> {
  await page.evaluate((c: string) => {
    const sheet = (window as unknown as { __reftrixIso?: CSSStyleSheet }).__reftrixIso;
    const rules = sheet?.cssRules;
    const rule = rules ? (rules[rules.length - 1] as CSSStyleRule | undefined) : undefined;
    rule?.style.setProperty("background", c, "important");
  }, color);
}

/**
 * 組の撮影を候補のある行の帯に絞るときの上下の余白（px）。帯の中に候補の外の標本（背景の確認）と、
 * 枠の外へはみ出す子孫の描画が入るようにする。
 * Rows of padding above and below a group's band, so the band holds samples outside the
 * candidates (backdrop check) and subtree paint that spills outside a box.
 */
export const PAINT_BAND_PAD_PX = 64;

/** 組の撮影の帯（スクリーンショットの画素座標）/ A group's capture band (screenshot pixels) */
export interface PaintBand {
  y: number;
  height: number;
}

/**
 * 組の候補を含む行の帯を求める（上下に余白、スクリーンショットの範囲に収める）。
 * The band of rows holding a group's candidates, padded and clamped to the screenshot.
 */
export function paintBandFor(
  rects: ReadonlyArray<{ y: number; height: number }>,
  shotHeight: number,
  pad: number = PAINT_BAND_PAD_PX
): PaintBand | null {
  if (rects.length === 0 || shotHeight <= 0) return null;
  let top = Infinity;
  let bottom = -Infinity;
  for (const r of rects) {
    top = Math.min(top, r.y);
    bottom = Math.max(bottom, r.y + r.height);
  }
  const y = Math.max(0, Math.floor(top) - pad);
  const end = Math.min(shotHeight, Math.ceil(bottom) + pad);
  return end > y ? { y, height: end - y } : null;
}

/**
 * 撮影 1 回の固定費を行数に直した値。freee.co.jp（1920 px 幅）での実測で、撮影は 1 回約 55 ms +
 * 1,000 行あたり約 14 ms、decode は 1,000 行あたり約 5.5 ms なので、固定費は約 2,800 行分。
 * One capture's fixed cost in rows. Measured on freee.co.jp (1920 px wide): a capture costs about
 * 55 ms plus about 14 ms per 1,000 rows and decoding about 5.5 ms per 1,000 rows, so the fixed
 * cost equals about 2,800 rows.
 */
export const PAINT_CAPTURE_FIXED_ROWS = 2800;

/**
 * 組の撮影で、候補の行の間がこの行数以下なら 1 枚にまとめる（統一ビューポート 2 枚分、固定費の
 * 行数より短めにして撮影の回数を増やしすぎない）。それより長い隙間は撮らずに帯を分ける。
 * Rows between a group's candidates up to which one capture covers both (two unified viewports,
 * kept under the fixed cost in rows so the capture count does not grow much); a longer gap is
 * skipped and the band is split.
 */
export const PAINT_CLIP_MERGE_GAP_PX = 2160;

/**
 * 組の撮影 1 枚の行数の目安（統一ビューポート 4 枚分）。長い範囲は行で分けて撮る。残りが余白程度
 * なら前の帯に含めるので、1 枚は最大でこの行数 + 余白 2 本分（4,448 行）。帯で撮るとき decode
 * した画素を同時に持つのは 2 枚 × 4,448 行まで（1920 px 幅で約 51 MB。分けなければ行数に比例し、
 * 1920 × 15,000 のページでは 2 枚で約 173 MB）。フルページに戻る経路は画像全体を decode する。
 * Target rows of one capture of a group (four unified viewports). A longer range is captured in
 * row chunks; a remainder of about the padding joins the last band, so one shot has at most this
 * plus two paddings (4,448 rows). On the band path at most two decoded images of 4,448 rows are
 * held at once (about 51 MB at 1920 px wide; unsplit it grows with the page, about 173 MB for two
 * images of a 1920 × 15,000 page). The full-page fallback decodes the whole image.
 */
export const PAINT_CLIP_MAX_ROWS = 4320;

/**
 * 組の候補を含む行を、隙間の短い範囲ごとにまとめ、各範囲を `maxRows` 行以下に分けた撮影の帯の列
 * （上から順、重ならない）。各候補の行は帯のどれかに含まれる（上下に `pad` 行の余白、スクリーン
 * ショットの範囲に収める）。
 * The capture bands for a group: the candidates' padded rows merged across gaps of at most
 * `mergeGap`, each range cut into pieces of at most `maxRows` rows (top to bottom, disjoint).
 * Every candidate row lies in one of them (padded by `pad`, clamped to the screenshot).
 */
export function paintClipsFor(
  rects: ReadonlyArray<{ y: number; height: number }>,
  shotHeight: number,
  pad: number = PAINT_BAND_PAD_PX,
  mergeGap: number = PAINT_CLIP_MERGE_GAP_PX,
  maxRows: number = PAINT_CLIP_MAX_ROWS
): PaintBand[] {
  if (shotHeight <= 0) return [];
  const ranges = rects
    .map((r): [number, number] => [
      Math.max(0, Math.floor(r.y) - pad),
      Math.min(shotHeight, Math.ceil(r.y + r.height) + pad),
    ])
    .filter(([lo, hi]) => hi > lo);
  return cutRowRanges(mergeRowRanges(ranges, mergeGap), Math.max(1, Math.floor(maxRows)), pad);
}

/** 行の範囲を、隙間が `gap` 以下ならまとめる（上から順）/ Merges row ranges across gaps of at most `gap` */
function mergeRowRanges(ranges: Array<[number, number]>, gap: number): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of [...ranges].sort((p, q) => p[0] - q[0])) {
    const last = merged[merged.length - 1];
    if (last && lo - last[1] <= gap) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

/**
 * 各範囲を `step` 行ごとの帯に分ける。残りが余白程度なら前の帯に含める（余白だけの帯を撮らない）。
 * Cuts each range into bands of `step` rows; a remainder of about the padding joins the last band
 * (no band of padding only).
 */
function cutRowRanges(
  ranges: ReadonlyArray<[number, number]>,
  step: number,
  pad: number
): PaintBand[] {
  const bands: PaintBand[] = [];
  for (const [lo, hi] of ranges) {
    let y = lo;
    while (hi - y > step + 2 * pad) {
      bands.push({ y, height: step });
      y += step;
    }
    bands.push({ y, height: hi - y });
  }
  return bands;
}

/** 帯の行数の合計 / Total rows of the bands */
function bandRows(bands: readonly PaintBand[]): number {
  return bands.reduce((n, b) => n + b.height, 0);
}

/** 画像の行の範囲を、画素をコピーせずに取り出す / Rows of an image without copying pixels */
export function rowsOf(image: RawRgbImage, y: number, height: number): RawRgbImage {
  const start = Math.min(image.height, Math.max(0, y));
  const end = Math.min(image.height, start + Math.max(0, height));
  return {
    data: image.data.subarray(start * image.width * 3, end * image.width * 3),
    width: image.width,
    height: end - start,
  };
}

/** 帯の撮影に使う CDP セッション（Chromium のみ）/ CDP session for band captures (Chromium only) */
async function openBandCapture(page: Page): Promise<CDPSession | null> {
  try {
    return await page.context().newCDPSession(page);
  } catch {
    return null;
  }
}

/**
 * 隔離のもとで組の候補に印を付け、2 色の背景で帯だけを撮る。clip は文書座標の行（DPR 1 のとき
 * スクリーンショットの画素と同じ）、`captureBeyondViewport` は Playwright のフルページ撮影と同じ。
 * 同じ行のフルページ撮影と画素単位で一致する（optimizeForSpeed は PNG の圧縮を変えるだけ）。
 * Under the isolation, marks the group and captures only its band over the two backdrops. The clip
 * is in document rows (equal to screenshot pixels at DPR 1) and `captureBeyondViewport` matches
 * Playwright's full-page capture, so the pixels equal the same rows of a full-page shot
 * (optimizeForSpeed only changes the PNG compression).
 */
async function screenshotIsolatedBands(
  page: Page,
  session: CDPSession,
  pids: readonly number[],
  bands: readonly PaintBand[],
  width: number,
  clock: ShotClock
): Promise<Buffer[][]> {
  await markGroup(page, pids);
  const shots: Buffer[][] = bands.map(() => []);
  const total = PAINT_BACKDROPS.length * bands.length;
  let taken = 0;
  for (const color of PAINT_BACKDROPS) {
    await setBackdrop(page, color);
    for (let i = 0; i < bands.length; i++) {
      const band = bands[i]!;
      // 組の撮影すべてで締め切りを分ける / All captures of the group share the deadline
      const waitMs = nextShotWaitMs(clock, total - taken++);
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          session.send("Page.captureScreenshot", {
            format: "png",
            clip: { x: 0, y: band.y, width, height: band.height, scale: 1 },
            captureBeyondViewport: true,
            optimizeForSpeed: true,
          }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`band capture timeout after ${waitMs}ms`)),
              waitMs
            );
          }),
        ]);
        shots[i]!.push(Buffer.from(result.data, "base64"));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
  return shots;
}

/** 描画確認 1 回分の状態 / State of one paint check */
export interface PaintRun {
  page: Page;
  fullPage: boolean;
  shot: RawRgbImage;
  scaledWidth: number;
  shotWidth: number;
  shotHeight: number;
  ratio: number;
  inside: PartGeometryMap;
  out: PartGeometryMap;
  mismatched: PartGeometryMap;
  /** 半透明の画素だけで一致した候補（重なり順で確かめるまで残さない）/ Translucent-only matches */
  translucentOnly: PartGeometryMap;
  bandSession: CDPSession | null;
  checkedGroups: number;
  staleGroups: number;
  bandGroups: number;
}

/**
 * 組の撮影。帯で撮ったときは帯ごとの 2 枚（`bands[i]` に `shots[i]`）、フルページで撮ったときは
 * 帯が無く `shots[0]` が 2 枚。
 * A group's captures: per band two shots (`shots[i]` for `bands[i]`) when captured as bands, or no
 * bands and the two full-page shots in `shots[0]`.
 */
export interface GroupShots {
  shots: Buffer[][];
  bands: PaintBand[] | null;
}

/** スクリーンショットに収まる候補だけ（はみ出すと切り抜きが欠ける）/ Candidates inside the shot */
function candidatesInsideShot(
  geometry: PartGeometryMap,
  scale: number,
  shotWidth: number,
  shotHeight: number
): PartGeometryMap {
  const inside: PartGeometryMap = new Map();
  for (const [pid, g] of geometry) {
    const fits =
      g.x >= 0 &&
      g.y >= 0 &&
      (g.x + g.width) * scale <= shotWidth + 1 &&
      (g.y + g.height) * scale <= shotHeight + 1;
    if (fits) inside.set(pid, g);
  }
  return inside;
}

/** 組の候補の矩形をスクリーンショットの画素座標にする / Group rects in screenshot pixels */
function scaledRects(
  group: readonly number[],
  inside: PartGeometryMap,
  ratio: number
): Array<{ x: number; y: number; width: number; height: number }> {
  return group.map((pid) => {
    const g = inside.get(pid)!;
    return { x: g.x * ratio, y: g.y * ratio, width: g.width * ratio, height: g.height * ratio };
  });
}

/**
 * 次の組を始めるか。予算が正なら最初の組は必ず確認する。以後は、見込みの時間（`predictedMs`）が
 * 残りの予算を超えるなら始めない。
 * Whether to start the next group: with a positive budget the first group always runs; later ones
 * only if their expected time (`predictedMs`) fits in what is left.
 */
export function shouldStartGroup(
  budgetMs: number,
  checkedGroups: number,
  leftMs: number,
  predictedMs: number
): boolean {
  if (budgetMs <= 0) return false;
  return checkedGroups === 0 || (leftMs > 0 && leftMs >= predictedMs);
}

/**
 * 組の費用の重み（撮る行数 + 撮影の回数 × 固定費の行数）。フルページで撮るときは画像の高さ 1 枚分。
 * A group's cost weight: captured rows plus captures × the fixed cost in rows (one image of the
 * screenshot's height for full-page shots).
 */
export function paintGroupWeight(bands: readonly PaintBand[] | null, shotHeight: number): number {
  if (!bands) return shotHeight + PAINT_CAPTURE_FIXED_ROWS;
  return bandRows(bands) + bands.length * PAINT_CAPTURE_FIXED_ROWS;
}

/**
 * 次の組の見込みの時間: 確かめた組にかかった時間を重みで割った単価 × 次の組の重み。
 * The next group's expected time: the time per weight of the groups checked so far times the
 * next group's weight.
 */
export function predictGroupMs(spentMs: number, spentWeight: number, nextWeight: number): number {
  if (spentWeight <= 0) return spentMs;
  return (spentMs / spentWeight) * nextWeight;
}

/**
 * 組の 2 枚を撮る。帯の撮影が使えればそれで、使えなければ（以後も）フルページで撮る。フルページの
 * 撮影が失敗・時間切れなら null（描画確認をここで終える）。
 * Takes a group's two shots: as a band when possible, otherwise (from then on) full-page. Returns
 * null when the full-page shots fail or time out (the paint check stops there).
 */
async function captureGroupShots(
  run: PaintRun,
  group: readonly number[],
  bands: readonly PaintBand[] | null,
  clock: ShotClock
): Promise<GroupShots | null> {
  if (bands && bands.length > 0 && run.bandSession) {
    try {
      const shots = await screenshotIsolatedBands(
        run.page,
        run.bandSession,
        group,
        bands,
        run.shotWidth,
        clock
      );
      return { shots, bands: [...bands] };
    } catch (error) {
      // 予算切れならフルページに戻らずに終える（戻ると締め切りを越える、TDA M-1）
      // Budget spent: stop here instead of falling back (that would overrun the deadline, TDA M-1)
      if (error instanceof PaintBudgetSpentError || shotWaitMs(clock, 2) <= 0) {
        logger.info("[PartLiveGeometry] Paint check stopped at the budget", {
          checkedGroups: run.checkedGroups,
        });
        return null;
      }
      // 帯の撮影が使えなければ以後はフルページで撮る / Fall back to full-page shots from here on
      logger.info("[PartLiveGeometry] Band capture unavailable; using full-page shots", {
        error: error instanceof Error ? error.message : String(error),
      });
      await run.bandSession.detach().catch(() => undefined);
      run.bandSession = null;
    }
  }
  try {
    return {
      shots: [await screenshotIsolated(run.page, group, run.fullPage, clock)],
      bands: null,
    };
  } catch (error) {
    logger.info("[PartLiveGeometry] Paint check stopped early", {
      checkedGroups: run.checkedGroups,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 組の 2 枚を判定に使えるか（帯なら大きさが帯と同じ、かつ古いフレームでない）。
 * Whether a group's shots can be judged: a band must have the band's size, and the frame must
 * not be stale.
 */
function groupShotsUsable(
  a: RawRgbImage,
  b: RawRgbImage,
  view: RawRgbImage,
  banded: boolean,
  rects: ReadonlyArray<{ x: number; y: number; width: number; height: number }>
): boolean {
  if (banded && !bandShotsFit(a, b, view)) return false;
  return isolationShotsValid(a, b, rects);
}

/** 帯の 2 枚が帯と同じ大きさか / Whether both band shots have the band's size */
function bandShotsFit(a: RawRgbImage, b: RawRgbImage, view: RawRgbImage): boolean {
  return (
    a.width === view.width &&
    b.width === view.width &&
    a.height === view.height &&
    b.height === view.height
  );
}

/**
 * 組の撮影で各候補を判定し、結果を run の集合に入れる。帯ごとに 2 枚を decode して同じ行の
 * スクリーンショットと比べ、帯にまたがる候補は画素の数を足して判定する（1 枚で数えたのと同じ）。
 * 大きさの合わない帯・古いフレームの帯にかかる候補は判定しない（残さない）。decode した画素は
 * 帯ごとに捨てる。
 * Judges each candidate of a group from its captures into the run's sets. Per band the two shots
 * are decoded and compared with the same rows of the screenshot; a candidate spanning bands is
 * judged on the summed pixel counts (the same as counting on one image). Candidates touching a
 * band of the wrong size or a stale frame are not judged (kept none). Decoded pixels are dropped
 * band by band.
 */
export async function judgeGroup(
  run: PaintRun,
  group: readonly number[],
  scaled: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
  captured: GroupShots
): Promise<void> {
  const pieces: Array<PaintBand | null> = captured.bands ?? [null];
  const counts: PaintCounts[] = group.map(() => ({
    painted: 0,
    match: 0,
    solid: 0,
    solidMatch: 0,
  }));
  const unjudged = new Set<number>();
  let stale = false;
  if (captured.bands) run.bandGroups++;
  for (let k = 0; k < pieces.length; k++) {
    const usable = await countBand(
      run,
      pieces[k] ?? null,
      captured.shots[k]!,
      scaled,
      counts,
      unjudged
    );
    if (!usable) stale = true;
  }
  if (stale) run.staleGroups++;
  recordJudgements(run, group, counts, unjudged);
}

/**
 * 帯 1 本（フルページなら null）の 2 枚を decode して、かかる候補の画素を数えに足す。古いフレーム
 * （または大きさの合わない撮影）なら、かかる候補を `unjudged` に入れて false を返す。
 * Decodes one band's two shots (null for full-page) and adds the touching candidates' pixel counts.
 * For a stale frame (or a shot of the wrong size) the touching candidates go to `unjudged` and the
 * result is false.
 */
async function countBand(
  run: PaintRun,
  band: PaintBand | null,
  shots: readonly Buffer[],
  scaled: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
  counts: PaintCounts[],
  unjudged: Set<number>
): Promise<boolean> {
  const top = band ? band.y : 0;
  const touching = rectsInRows(scaled, top, band ? band.y + band.height : Infinity);
  if (touching.length === 0) return true;
  // 2 枚は並行に decode する（sharp の作業スレッド）/ Decode both in parallel (sharp's threads)
  const [a, b] = await Promise.all([
    toRawRgb(shots[0]!, run.scaledWidth),
    toRawRgb(shots[1]!, run.scaledWidth),
  ]);
  const view = band ? rowsOf(run.shot, band.y, band.height) : run.shot;
  const shifted = scaled.map((r) => ({ ...r, y: r.y - top }));
  if (!groupShotsUsable(a, b, view, band !== null, shifted)) {
    for (const i of touching) unjudged.add(i);
    return false;
  }
  for (const i of touching) addPaintCounts(counts[i]!, paintCounts(view, a, b, shifted[i]!));
  return true;
}

/** 行の範囲 [top, bottom) にかかる矩形の番号 / Indexes of the rects touching rows [top, bottom) */
function rectsInRows(
  rects: ReadonlyArray<{ y: number; height: number }>,
  top: number,
  bottom: number
): number[] {
  const out: number[] = [];
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    if (Math.floor(r.y) < bottom && Math.ceil(r.y + r.height) > top) out.push(i);
  }
  return out;
}

/** 数えた画素から各候補を判定して run の集合に入れる / Records each candidate's decision */
function recordJudgements(
  run: PaintRun,
  group: readonly number[],
  counts: readonly PaintCounts[],
  unjudged: ReadonlySet<number>
): void {
  for (let i = 0; i < group.length; i++) {
    if (unjudged.has(i)) continue;
    const pid = group[i]!;
    const g = run.inside.get(pid)!;
    const m = paintMatchFromCounts(counts[i]!);
    if (m === null) continue;
    if (m.ratio < PART_PAINT_MATCH_MIN) run.mismatched.set(pid, g);
    else if (m.translucent) run.translucentOnly.set(pid, g);
    else run.out.set(pid, g);
  }
}

/**
 * 予算切れで確かめられなかった組の候補を、位置を保存しないパーツとして返す（従来の経路と同じ扱い）。
 * Candidates of the groups the budget did not reach, as parts without a stored position (as on the
 * usual path).
 */
function unverifiedFrom(
  groups: readonly number[][],
  from: number,
  inside: PartGeometryMap
): PartGeometryMap {
  const unverified: PartGeometryMap = new Map();
  for (const group of groups.slice(from)) {
    for (const pid of group) unverified.set(pid, { ...inside.get(pid)!, unverified: true });
  }
  return unverified;
}

/**
 * 画素が一致しなかった候補と半透明の画素だけで一致した候補を重なり順で確かめ、残すものを out に
 * 入れる。重なり順が無いときは半透明だけの一致も残さない（同系色の不透明な覆いと見分けられないため、
 * TDA-PPA-M-1）。
 * Confirms by paint order the mismatched candidates and those matched on translucent pixels only,
 * adding the kept ones to `out`; without a paint order the latter are dropped too (a
 * similar-coloured opaque layer cannot be told apart, TDA-PPA-M-1).
 */
async function confirmByPaintOrder(
  run: PaintRun,
  snapshot: unknown,
  deadlineAt: number,
  now: () => number
): Promise<{ rescued: number; translucentConfirmed: number }> {
  const counts = { rescued: 0, translucentConfirmed: 0 };
  if ((run.mismatched.size === 0 && run.translucentOnly.size === 0) || snapshot === null) {
    return counts;
  }
  // 半透明だけの一致を先に渡す（処理量の上限で切られるのは後ろの候補）
  // Translucent-only matches go first: the work cap cuts the later candidates
  const ask: PartGeometryMap = new Map([...run.translucentOnly, ...run.mismatched]);
  const viewport = await viewportOf(run.page);
  for (const pid of findPaintOrderRescues(snapshot, ask, viewport, { deadlineAt, now })) {
    run.out.set(pid, ask.get(pid)!);
    if (run.translucentOnly.has(pid)) counts.translucentConfirmed++;
    else counts.rescued++;
  }
  return counts;
}

/** 重なり順のスナップショット（撮影前に撮ったものがあればそれ）/ The paint-order snapshot */
async function paintOrderSnapshotFor(
  page: Page,
  paintOrder: { snapshot: unknown } | undefined,
  hasCandidates: boolean,
  budgetMs: number
): Promise<unknown> {
  if (paintOrder !== undefined) return paintOrder.snapshot;
  if (!hasCandidates) return null;
  return capturePaintOrderSnapshot(page, Math.min(PART_PAINT_ORDER_TIMEOUT_MS, budgetMs));
}

/** スクリーンショットの大きさと DPR / Screenshot size and device pixel ratio */
async function shotMetrics(
  page: Page,
  screenshot: Buffer
): Promise<{ shotWidth: number; shotHeight: number; scale: number }> {
  const meta = await sharp(screenshot).metadata();
  const dpr: unknown = await page.evaluate(() => window.devicePixelRatio);
  const scale = typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return { shotWidth: meta.width ?? 0, shotHeight: meta.height ?? 0, scale };
}

/**
 * スクリーンショットにパーツ自身の描画が写っている候補だけに位置を残す（覆う層・重なった canvas や
 * 動画・まだ描かれていない要素を外す）。画素が一致しなかった候補のうち、重なり順で見て上に
 * 半透明の層や少しの文字しかないもの（グラデーションや見出しが重なるカード画像など）は残す。
 * 予算が届かなかった組の候補は `unverified`（位置なし）で残す。`priority` があれば組を
 * `groupForPaintCheck` で作って並べ、抽出が残しそうな候補に予算を先に届ける。
 * Keeps a position only for candidates whose own paint shows in the screenshot (drops parts under
 * overlays, covering canvases or videos, and elements that paint nothing). Candidates whose pixels
 * did not match are kept when paint order shows only translucent layers or a little text above
 * them (e.g. a card image under a gradient and a caption). Candidates of groups the budget does
 * not reach stay as `unverified` (no position). With `priority` the groups are built and ordered by
 * `groupForPaintCheck`, so the budget reaches the candidates extraction will keep first.
 */
export async function keepPaintedGeometry(
  page: Page,
  geometry: PartGeometryMap,
  screenshot: Buffer,
  fullPage: boolean,
  budgetMs: number = PART_PAINT_CHECK_BUDGET_MS,
  now: () => number = Date.now,
  paintOrder?: { snapshot: unknown },
  priority?: ReadonlySet<number>
): Promise<PartGeometryMap> {
  if (geometry.size === 0) return geometry;
  const startedAt = now();
  const { shotWidth, shotHeight, scale } = await shotMetrics(page, screenshot);
  const scaledWidth = Math.max(1, Math.round(shotWidth * PAINT_SCALE));
  const inside = candidatesInsideShot(geometry, scale, shotWidth, shotHeight);
  // 重なり順は隔離の撮影より前に撮る（隔離を外すと transition が動き出し、止めたアニメーションの
  // もとでは覆いが「非表示」のまま残るため）。
  // Take the paint-order snapshot before any isolated shot (removing the isolation starts CSS
  // transitions, which stay at their start while animations are paused).
  const snapshot = await paintOrderSnapshotFor(page, paintOrder, inside.size > 0, budgetMs);
  // 抽出が残しそうな候補（priority）があれば、それを多く含む組から確認する。無ければ候補の多い組から
  // （予算切れで内側の小さなパーツが先に落ちないように）
  // With a priority set (candidates extraction is likely to keep), check the groups holding most of
  // them first; otherwise the largest groups first (so a budget cut does not drop the inner, smaller
  // parts first)
  const groups = paintGroupsFor(inside, priority);
  // 帯の撮影は DPR 1 のフルページだけ（clip の行がスクリーンショットの画素と一致する）
  // Band captures only for full-page shots at DPR 1 (clip rows equal screenshot pixels)
  const useBands = groups.length > 0 && fullPage && scale === 1 && PAINT_SCALE === 1;
  const run: PaintRun = {
    page,
    fullPage,
    shot: await toRawRgb(screenshot, scaledWidth),
    scaledWidth,
    shotWidth,
    shotHeight,
    ratio: scale * PAINT_SCALE,
    inside,
    out: new Map(),
    mismatched: new Map(),
    translucentOnly: new Map(),
    bandSession: useBands ? await openBandCapture(page) : null,
    checkedGroups: 0,
    staleGroups: 0,
    bandGroups: 0,
  };
  const groupIndex = await checkGroups(run, groups, budgetMs, startedAt, now);
  const unverified = unverifiedFrom(groups, groupIndex, inside);
  const confirmed = await confirmByPaintOrder(run, snapshot, startedAt + budgetMs, now);
  logger.info("[PartLiveGeometry] Paint check", {
    candidates: geometry.size,
    groups: groups.length,
    checkedGroups: run.checkedGroups,
    kept: run.out.size,
    rescuedByPaintOrder: confirmed.rescued,
    translucentOnly: run.translucentOnly.size,
    translucentConfirmed: confirmed.translucentConfirmed,
    paintOrderSnapshot: snapshot !== null,
    staleGroups: run.staleGroups,
    bandGroups: run.bandGroups,
    unverified: unverified.size,
    durationMs: now() - startedAt,
  });
  for (const [pid, g] of unverified) run.out.set(pid, g);
  return run.out;
}

/**
 * 予算の中で組を順に撮って判定し、確かめた組の数（= 届かなかった最初の組の番号）を返す。
 * Captures and judges groups in order within the budget; returns how many were checked (the
 * index of the first group not reached).
 */
async function checkGroups(
  run: PaintRun,
  groups: readonly number[][],
  budgetMs: number,
  startedAt: number,
  now: () => number
): Promise<number> {
  const reserveMs = Math.min(PAINT_RESCUE_RESERVE_MAX_MS, budgetMs * PAINT_RESCUE_RESERVE_SHARE);
  let spentMs = 0;
  let spentWeight = 0;
  let groupIndex = 0;
  const judging = new PendingJudgement(now);
  if (groups.length > 0) await installIsolation(run.page);
  try {
    for (; groupIndex < groups.length; groupIndex++) {
      const left = budgetMs - reserveMs - (now() - startedAt);
      const group = groups[groupIndex]!;
      const scaled = scaledRects(group, run.inside, run.ratio);
      // 帯は候補のある行だけ（隙間の長い行は撮らない）、1 枚は PAINT_CLIP_MAX_ROWS 行まで
      // Bands cover only the candidates' rows (long gaps are skipped), at most PAINT_CLIP_MAX_ROWS each
      const bands = run.bandSession ? paintClipsFor(scaled, run.shotHeight) : null;
      const weight = paintGroupWeight(bands, run.shotHeight);
      const predictedMs = predictGroupMs(spentMs, spentWeight, weight);
      // 最後の判定（ループの後で待つ）も予算に入れる: 直前の判定にかかった時間を残りから引く
      // The last judgement (awaited after the loop) counts too: the previous judgement's time is
      // kept out of what is left
      const usable = left - judging.lastMs;
      if (!shouldStartGroup(budgetMs, run.checkedGroups, usable, predictedMs)) break;
      const groupStartedAt = now();
      // 組の撮影すべてで残りの予算を分ける（注入された時計で測る）。時間切れなら確認済みの組だけで
      // 終える（予算を守る）。最初の組だけは 1 枚あたり PAINT_MIN_SHOT_TIMEOUT_MS まで待つ
      // All captures of the group share what is left, on the injected clock; on a timeout stop with
      // the groups checked so far. Only the first group waits at least PAINT_MIN_SHOT_TIMEOUT_MS
      const clock: ShotClock = {
        endAt: groupStartedAt + Math.max(0, usable),
        now,
        floorMs: run.checkedGroups === 0 ? PAINT_MIN_SHOT_TIMEOUT_MS : 0,
      };
      const captured = await captureGroupShots(run, group, bands, clock);
      if (!captured) break;
      run.checkedGroups++;
      // 前の組の判定を待ってから、この組の判定を始める。判定（decode と画素の比較）は次の組の撮影
      // （ブラウザ側の時間）と重なる。decode した画素を持つのは 1 組分まで
      // Wait for the previous group's judgement, then start this one's; judging (decode and
      // pixel comparison) overlaps the next group's capture (browser time). Decoded pixels are
      // held for one group at a time
      await judging.wait();
      judging.start(judgeGroup(run, group, scaled, captured));
      spentMs += now() - groupStartedAt;
      // フルページに戻ったときは実際に撮った形で重みを数える / Weigh what was actually captured
      spentWeight += paintGroupWeight(captured.bands, run.shotHeight);
    }
    await judging.wait();
  } finally {
    if (groups.length > 0) await removeIsolation(run.page);
    await run.bandSession?.detach().catch(() => undefined);
  }
  return groupIndex;
}

/**
 * 実行中の組の判定（1 つまで）。失敗はすぐに受け取って覚え、`wait` で投げる（待つ前に未処理の
 * reject にならない）。
 * The group judgement in flight (at most one). A failure is caught at once and rethrown by
 * `wait`, so it is never an unhandled rejection before it is awaited.
 */
export class PendingJudgement {
  private pending: Promise<void> | null = null;
  private error: unknown = null;
  private failed = false;
  /** 直前に終わった判定にかかった時間（ms）/ Time the last finished judgement took (ms) */
  lastMs = 0;

  constructor(private readonly now: () => number = Date.now) {}

  start(work: Promise<void>): void {
    const startedAt = this.now();
    this.pending = work
      .catch((error: unknown) => {
        this.failed = true;
        this.error = error;
      })
      .finally(() => {
        this.lastMs = this.now() - startedAt;
      });
  }

  async wait(): Promise<void> {
    const p = this.pending;
    this.pending = null;
    if (p) await p;
    if (this.failed) {
      this.failed = false;
      throw this.error;
    }
  }
}

/** 描画確認の組（優先する候補があれば `groupForPaintCheck`、無ければ大きい順）/ Paint-check groups */
function paintGroupsFor(inside: PartGeometryMap, priority?: ReadonlySet<number>): number[][] {
  if (priority) return groupForPaintCheck(inside, priority);
  return groupDisjointRects(inside).sort((p, q) => q.length - p.length);
}

/** ビューポートの大きさ（取れなければ 0 × 0）/ Viewport size (0 × 0 when unknown) */
async function viewportOf(page: Page): Promise<{ width: number; height: number }> {
  const v = page.viewportSize();
  if (v) return v;
  const raw: unknown = await page
    .evaluate(() => [window.innerWidth, window.innerHeight])
    .catch(() => null);
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return Array.isArray(raw) && ok(raw[0]) && ok(raw[1])
    ? { width: Math.min(raw[0], MAX_COORD), height: Math.min(raw[1], MAX_COORD) }
    : { width: 0, height: 0 };
}

/**
 * 互いに重ならない矩形の組に分ける（入れ子も重なりとみなす）。同じ組の候補を同時に表示しても、
 * 各候補の矩形には自分の子孫の描画しか入らない。大きい順に、入る最初の組へ入れる。
 * Splits rects into groups with no overlap (nesting counts as overlap), so showing a group at
 * once leaves only each candidate's own subtree inside its rect. Largest first, first fit.
 */
export function groupDisjointRects(geometry: PartGeometryMap): number[][] {
  const items = [...geometry].sort((p, q) => q[1].width * q[1].height - p[1].width * p[1].height);
  const groups: Array<Array<[number, PartLiveGeometry]>> = [];
  const overlaps = (p: PartLiveGeometry, q: PartLiveGeometry): boolean =>
    p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
  for (const item of items) {
    const group = groups.find((gr) => gr.every(([, g]) => !overlaps(g, item[1])));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups.map((gr) => gr.map(([pid]) => pid));
}

/**
 * 描画確認の優先度を決める帯の高さ（px）。抽出はセクションごと・タイプごとに上限
 * （`maxPartsPerType`）まで選ぶが、取り込みの時点ではセクションが決まっていないので、ページを
 * この高さの帯に分けてセクションの代わりにする。帯はセクションより小さめにする（統一ビューポート
 * 1080px の半分。帯が小さいほど優先する候補が増え、セクションの枠を取りこぼしにくい）。
 * Height (px) of the slabs that stand in for sections when ranking the paint check. Extraction keeps
 * up to `maxPartsPerType` per type and section, but sections are not known at ingest, so the page is
 * cut into slabs of this height instead. Slabs are kept smaller than a section (half the unified
 * 1080px viewport): smaller slabs prioritize more candidates and miss fewer section slots.
 */
export const PART_PAINT_PRIORITY_SLAB_PX = 540;

/**
 * 帯とタイプごとに、文書順で先頭からこの数の候補を優先する（抽出のタイプ別の上限と同じ）。
 * Per slab and type, this many candidates in document order are prioritized (extraction's per-type
 * cap).
 */
export const PART_PAINT_PRIORITY_PER_TYPE = DEFAULT_PART_EXTRACTION_CONFIG.maxPartsPerType;

/**
 * 描画確認で先に確かめる候補（抽出が残しそうなもの）を選ぶ。位置を測れた候補を、上端の y で
 * `slabPx` の帯に分け、帯とタイプごとに番号の小さい順（= 文書順）で `perType` 件まで選ぶ。
 * タイプの分からない候補は選ばない。
 * Picks the candidates the paint check should reach first (the ones extraction is likely to keep):
 * measured candidates are put in `slabPx` slabs by their top y, and per slab and type the first
 * `perType` by pid (document order) are picked. Candidates of unknown type are not picked.
 */
export function paintCheckPriority(
  geometry: PartGeometryMap,
  types: ReadonlyMap<number, PartType>,
  slabPx: number = PART_PAINT_PRIORITY_SLAB_PX,
  perType: number = PART_PAINT_PRIORITY_PER_TYPE
): Set<number> {
  const slab = Math.max(1, slabPx);
  const counts = new Map<string, number>();
  const out = new Set<number>();
  for (const pid of [...geometry.keys()].sort((p, q) => p - q)) {
    const g = geometry.get(pid)!;
    const type = types.get(pid);
    if (!type || !hasPosition(g)) continue;
    const key = `${Math.floor(Math.max(0, g.y) / slab)}:${type}`;
    const n = counts.get(key) ?? 0;
    if (n >= perType) continue;
    counts.set(key, n + 1);
    out.add(pid);
  }
  return out;
}

/** 描画確認の組（メンバー・行の範囲・優先する候補の数）/ A paint-check group under construction */
interface PaintGroup {
  members: Array<[number, PartLiveGeometry]>;
  top: number;
  bottom: number;
  priority: number;
}

function rectsOverlap(p: PartLiveGeometry, q: PartLiveGeometry): boolean {
  return p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;
}

function joinGroup(group: PaintGroup, item: [number, PartLiveGeometry], isPriority: boolean): void {
  const g = item[1];
  group.members.push(item);
  group.top = Math.min(group.top, g.y);
  group.bottom = Math.max(group.bottom, g.y + g.height);
  if (isPriority) group.priority++;
}

/**
 * 優先する候補を考えて、互いに重ならない矩形の組に分ける（入れ子も重なりとみなす）。まず優先する
 * 候補を小さい順に、入る最初の組へ入れる（小さい葉の候補が同じ組にまとまり、1 組で多くの優先候補を
 * 確かめられる）。残りの候補は小さい順に、重ならず、優先する候補のある組ならその行の範囲に収まる
 * 最初の組へ相乗りさせ（撮影する行は増えない）、入らなければ新しい組にする。並びは、優先する候補の
 * 多い組から、同数なら候補の多い組から。
 * Splits the rects into non-overlapping groups (nesting counts as overlap) with the priority set in
 * mind. Priority candidates go first, smallest first, into the first group they fit (small leaf
 * candidates land together, so one group checks many of them). The other candidates, smallest
 * first, join the first group they do not overlap (within its row range when it holds priority
 * candidates, so no extra rows are captured), or else start a new group. Groups are ordered by
 * priority count, then size, both descending.
 */
export function groupForPaintCheck(
  geometry: PartGeometryMap,
  priority: ReadonlySet<number>
): number[][] {
  const area = (g: PartLiveGeometry): number => g.width * g.height;
  const items = [...geometry].sort((p, q) => area(p[1]) - area(q[1]) || p[0] - q[0]);
  const groups: PaintGroup[] = [];
  const fits = (gr: PaintGroup, g: PartLiveGeometry): boolean =>
    gr.members.every(([, m]) => !rectsOverlap(m, g));
  for (const item of items.filter(([pid]) => priority.has(pid))) {
    const group = groups.find((gr) => fits(gr, item[1]));
    if (group) joinGroup(group, item, true);
    else
      groups.push({
        members: [item],
        top: item[1].y,
        bottom: item[1].y + item[1].height,
        priority: 1,
      });
  }
  for (const item of items.filter(([pid]) => !priority.has(pid))) {
    const g = item[1];
    const inRows = (gr: PaintGroup): boolean =>
      gr.priority === 0 || (g.y >= gr.top && g.y + g.height <= gr.bottom);
    const group = groups.find((gr) => inRows(gr) && fits(gr, g));
    if (group) joinGroup(group, item, false);
    else groups.push({ members: [item], top: g.y, bottom: g.y + g.height, priority: 0 });
  }
  return groups
    .map((gr, i) => ({ gr, i }))
    .sort(
      (p, q) =>
        q.gr.priority - p.gr.priority || q.gr.members.length - p.gr.members.length || p.i - q.i
    )
    .map(({ gr }) => gr.members.map(([pid]) => pid));
}

/**
 * 番号を振った要素のうち、パーツ種別に当たるものの番号だけを返す（抽出と同じ判定）。
 * Returns the pids whose tag / class / role identify a part type (same rule as extraction).
 */
export function selectPartCandidatePids(metas: readonly NumberedElementMeta[]): number[] {
  const out: number[] = [];
  for (const m of metas) {
    if (identifyPartTypeFromAttrs(m.tagName, m.classAttr, m.role) !== null) out.push(m.pid);
  }
  return out;
}

/**
 * 番号 → パーツ種別（抽出と同じ判定、種別の無い要素は入れない）。
 * pid → part type (same rule as extraction; elements without a type are left out).
 */
export function partTypesByPid(metas: readonly NumberedElementMeta[]): Map<number, PartType> {
  const out = new Map<number, PartType>();
  for (const m of metas) {
    const type = identifyPartTypeFromAttrs(m.tagName, m.classAttr, m.role);
    if (type !== null) out.set(m.pid, type);
  }
  return out;
}

/**
 * 描画確認の予算（ms）。上限・取り込みの締め切りまでの残りから余裕を引いたもの・取り込みに
 * ここまでかかった時間の `PART_PAINT_CHECK_SHARE` 倍の最小。
 * The paint-check budget (ms): the smallest of the cap, what is left before the ingest deadline
 * minus the margin, and `PART_PAINT_CHECK_SHARE` of the time the ingest has taken so far.
 */
export function paintCheckBudgetMs(
  deadlineAt?: number,
  now: number = Date.now(),
  startedAt?: number
): number {
  const byDeadline =
    deadlineAt === undefined
      ? PART_PAINT_CHECK_BUDGET_MS
      : deadlineAt - now - PART_PAINT_DEADLINE_MARGIN_MS;
  const byShare =
    startedAt === undefined
      ? PART_PAINT_CHECK_BUDGET_MS
      : Math.max(0, now - startedAt) * PART_PAINT_CHECK_SHARE;
  return Math.min(PART_PAINT_CHECK_BUDGET_MS, byDeadline, byShare);
}

/**
 * 取り込み 1 回分の測定。`start` → `page.content()` → `beforeScreenshot` → screenshot →
 * `afterScreenshot` の順に呼ぶ。失敗しても例外は投げず、位置なし（null）で続ける。
 * One ingest's measurement: call start → page.content() → beforeScreenshot → screenshot →
 * afterScreenshot. Never throws; a failure yields null (no geometry) and the ingest continues.
 */
export class PartGeometryCapture {
  private candidates: number[] = [];
  private candidateTypes = new Map<number, PartType>();
  private before: PartGeometryMap | null = null;
  private duplicates = new Set<number>();
  private failed = false;
  private animationSession: CDPSession | null = null;
  private paintOrderSnapshot: unknown = null;
  private numbered = false;

  /**
   * 番号を振れたか（セクションの実測が番号を共有する、ADR-0056）。
   * Whether numbering succeeded (section geometry shares the numbering, ADR-0056).
   */
  get isNumbered(): boolean {
    return this.numbered;
  }

  /** 番号を振り、パーツ候補を決める / Numbers elements and picks part candidates */
  async start(page: Page): Promise<void> {
    try {
      const metas = await assignPartPids(page);
      this.numbered = true;
      this.candidates = selectPartCandidatePids(metas);
      this.candidateTypes = partTypesByPid(metas);
    } catch (error) {
      this.fail("assign", error);
    }
  }

  /** 描画確認が動くか（測れた候補があり、締め切りまでに予算が残る）/ Whether a paint check will run */
  private paintCheckWillRun(deadlineAt: number | undefined): boolean {
    const positioned = [...(this.before?.values() ?? [])].some(hasPosition);
    return positioned && paintCheckBudgetMs(deadlineAt) > 0;
  }

  /**
   * パーツ候補の番号（実測が null のとき style だけを測る経路が使う）。
   * Part candidate pids (used by the styles-only read when the live geometry comes back null).
   */
  get candidatePids(): readonly number[] {
    return this.candidates;
  }

  /** 2 回以上現れた番号（使わない）/ Pids that occurred more than once (not used) */
  get duplicatePids(): ReadonlySet<number> {
    return this.duplicates;
  }

  /**
   * 番号付きの HTML を受け取り、2 回以上現れる番号を覚える（その要素は使わない）。
   * Takes the numbered HTML and remembers pids that occur more than once (not used).
   */
  noteSerializedHtml(html: string): void {
    this.duplicates = duplicatePartPids(html);
  }

  /**
   * スクリーンショット直前の測定（style 付き）。測定から描画確認が終わるまでアニメーションを止める
   * （撮影中に動く要素や、隔離の撮影の間に入れ替わる表示を減らす）。`release` で再開する。
   * Measurement right before the screenshot. Animations are paused from here until the paint
   * check ends (fewer elements moving during the shot or changing between the isolated shots);
   * `release` resumes them.
   */
  async beforeScreenshot(page: Page, deadlineAt?: number): Promise<void> {
    if (this.failed || this.candidates.length === 0) return;
    await this.pauseAnimations(page);
    try {
      this.before = await measurePartGeometry(page, this.candidates, true);
    } catch (error) {
      this.fail("measure-before", error);
      return;
    }
    // 描画確認をしないと分かっていれば重なり順は撮らない（測れた候補が無い・締め切りまでに予算が
    // 残らない。tracked L-12）
    // Skip the paint order when no paint check will run: no measured candidate, or no budget left
    // before the ingest deadline (tracked L-12)
    if (!this.paintCheckWillRun(deadlineAt)) return;
    // 重なり順はスクリーンショットの前に撮る（大きなページでは撮影後の取得がブラウザの後処理を
    // 待って数十秒かかる）。止めたアニメーションと同じセッションを使う。
    // Take the paint order before the screenshot (on large pages a capture after the shot waits
    // tens of seconds behind the browser), through the session that paused the animations.
    // ノード（テキストを含む）が多すぎるページでは撮らない（スナップショットは大きく、時間切れ
    // でも取り消せない）。数えるのは上限まで。
    // Skip pages with too many nodes, text included: the snapshot is large and a timeout cannot
    // cancel it. Counting stops at the limit.
    const count: unknown = await page
      .evaluate((limit: number) => {
        const walker = document.createTreeWalker(document, NodeFilter.SHOW_ALL);
        let n = 0;
        while (walker.nextNode()) {
          if (++n > limit) break;
        }
        return n;
      }, PART_PAINT_ORDER_MAX_NODES)
      .catch(() => null);
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > PART_PAINT_ORDER_MAX_NODES
    ) {
      return;
    }
    this.paintOrderSnapshot = await capturePaintOrderSnapshot(
      page,
      PART_PAINT_ORDER_TIMEOUT_MS,
      this.animationSession ?? undefined
    );
  }

  /**
   * スクリーンショット直後に測り直し、ずれず、描画確認を通ったものだけに位置を残す。それ以外の
   * 測った候補（ずれた・切り取られた・描画が写らない・確認が届かない・fullPage でないときの先頭の
   * ビューポート外）は捨てずに位置なし（`unverified`）で返し、非表示と確かめた候補は `hidden` で返す。
   * Re-measures after the screenshot and keeps a position only for elements that stayed put and
   * passed the paint check. Every other measured candidate (moved, clipped, paint not shown, not
   * reached, outside the first viewport for a viewport-only shot) comes back without a position
   * (`unverified`), never dropped; proven-hidden ones come back as `hidden`.
   */
  async afterScreenshot(
    page: Page,
    fullPage: boolean,
    viewportHeight: number,
    screenshot?: Buffer,
    deadlineAt?: number,
    startedAt?: number
  ): Promise<PartGeometryMap | null> {
    if (this.failed || !this.before) {
      await this.release();
      return null;
    }
    try {
      const positioned = positionedOnly(this.before);
      const after = await measurePartGeometry(page, [...positioned.keys()], false);
      const stable = keepStableGeometry(positioned, after);
      for (const pid of this.duplicates) stable.delete(pid);
      if (!fullPage) {
        for (const [pid, g] of stable) {
          if (g.y < 0 || g.y + g.height > viewportHeight) stable.delete(pid);
        }
      }
      let checked = stable;
      if (screenshot) {
        if (paintCheckBudgetMs(deadlineAt) <= 0) {
          return this.skip("no time left before the ingest deadline");
        }
        // 予算が割合で 0 に近くても最初の組は確認する（keepPaintedGeometry は最初の組を必ず始める）
        // Even a near-zero share budget checks the first group (keepPaintedGeometry always starts it)
        const budget = Math.max(1, paintCheckBudgetMs(deadlineAt, Date.now(), startedAt));
        // 抽出が残しそうな候補を先に確かめる（PLG-DEFAULT-M-1）/ Reach the likely-kept candidates first
        checked = await keepPaintedGeometry(
          page,
          stable,
          screenshot,
          fullPage,
          budget,
          Date.now,
          { snapshot: this.paintOrderSnapshot },
          paintCheckPriority(stable, this.candidateTypes)
        );
      }
      const kept = this.withUncheckedCandidates(checked);
      // 測った候補が 1 件も無ければ従来の経路に戻す / With no measured candidate, use the usual path
      return kept.size > 0 ? kept : this.skip("no part kept");
    } catch (error) {
      this.fail("measure-after", error);
      return null;
    } finally {
      this.paintOrderSnapshot = null;
      await this.release();
    }
  }

  /**
   * 確認の結果に、位置を残せなかった測った候補を位置なしで足す（従来の経路と同じくパーツとして残る）。
   * 2 回現れる番号は要素を決められないので、style も持たせない。
   * Adds every measured candidate that did not keep a position, without one (it stays a part, as on
   * the usual path). A pid that occurs twice cannot name one element, so it carries no styles.
   */
  private withUncheckedCandidates(checked: PartGeometryMap): PartGeometryMap {
    const out: PartGeometryMap = new Map(checked);
    for (const [pid, g] of this.before ?? []) {
      if (this.duplicates.has(pid)) {
        out.set(pid, { x: 0, y: 0, width: 0, height: 0, unverified: true });
      } else if (!out.has(pid)) {
        out.set(pid, g.hidden ? g : asUnverified(g));
      }
    }
    return out;
  }

  /**
   * 止めたアニメーションを再開する（何度呼んでもよい。撮影が失敗したときも呼ぶ）。
   * Resumes paused animations; idempotent, and also called when the screenshot failed.
   */
  async release(): Promise<void> {
    this.paintOrderSnapshot = null;
    const session = this.animationSession;
    this.animationSession = null;
    if (!session) return;
    let timer: NodeJS.Timeout | undefined;
    let resumed = false;
    try {
      // 大きなページでは再描画を待って数十秒かかることがあるので、待つのは上限まで
      // On large pages this can wait tens of seconds for a repaint, so wait only up to a limit
      resumed = await Promise.race([
        (async (): Promise<boolean> => {
          await session.send("Animation.setPlaybackRate", { playbackRate: 1 });
          await session.send("Animation.disable");
          return true;
        })(),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), PART_ANIMATION_RESUME_TIMEOUT_MS);
        }),
      ]);
      if (!resumed) logger.info("[PartLiveGeometry] Resuming animations is still pending");
    } catch (error) {
      logger.warn("[PartLiveGeometry] Could not resume animations", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (timer) clearTimeout(timer);
      // 再開を待ちきれなかったときは、閉じる処理も残りの命令を待つので完了を待たない
      // When the resume did not finish, detaching also waits for it, so do not await it
      const detached = session.detach().catch(() => undefined);
      if (resumed) await detached;
    }
  }

  /** CDP でアニメーションの再生速度を 0 にする（Chromium 以外では何もしない）/ Pause via CDP */
  private async pauseAnimations(page: Page): Promise<void> {
    if (this.animationSession) return;
    let session: CDPSession | null = null;
    try {
      session = await page.context().newCDPSession(page);
      await session.send("Animation.enable");
      await session.send("Animation.setPlaybackRate", { playbackRate: 0 });
      this.animationSession = session;
    } catch (error) {
      await session?.detach().catch(() => undefined);
      logger.info("[PartLiveGeometry] Animations not paused", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private skip(reason: string): null {
    logger.info("[PartLiveGeometry] Using the usual part path for this page", { reason });
    return null;
  }

  private fail(step: string, error: unknown): void {
    this.failed = true;
    logger.warn("[PartLiveGeometry] Measurement failed; continuing without part geometry", {
      step,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 機能フラグ `PART_LIVE_GEOMETRY_ENABLED`（既定は有効、ADR-0056 Amendment 14 revision 4）。前後の空白を
 * 除き大文字小文字を区別せずに `"false"` のときだけ無効。未設定・空・`"true"`・それ以外の値
 * （`0`・`off`・タイプミスを含む）は有効。
 * Feature flag `PART_LIVE_GEOMETRY_ENABLED` (on by default, ADR-0056 Amendment 14 revision 4). Off
 * only for `"false"` (surrounding spaces and case ignored); unset, empty, `"true"` and any other value
 * (including `0`, `off` and typos) keep it on.
 */
export function isPartLiveGeometryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env["PART_LIVE_GEOMETRY_ENABLED"] ?? "").trim().toLowerCase() !== "false";
}
