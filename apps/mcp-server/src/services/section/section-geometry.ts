// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section measured geometry / セクションの実測位置
 *
 * 取り込み時（Phase 0）に、フルページのスクリーンショット直後の描画済みページから、番号
 * （`data-reftrix-pid`）付き要素の文書座標の矩形と、セクションの根になりうる大きな要素の
 * レイアウト用 computed style（display / grid / gap / flex-direction / padding / margin）を
 * 1 回の `page.evaluate` で測る。Phase 1 のセクション検出はこの矩形を位置に使い、推定値
 * （見出し・段落・画像の数からの見積もり）は測れなかった要素だけに使う。
 *
 * At ingest (Phase 0), right after the full-page screenshot, one `page.evaluate` measures the
 * document-space rect of every numbered (`data-reftrix-pid`) element and, for elements large
 * enough to be a section root, the layout computed styles (display / grid / gap /
 * flex-direction / padding / margin). Phase 1 section detection uses these rects as positions and
 * keeps the count-based estimate only for elements that could not be measured.
 *
 * パーツの実測（`PART_LIVE_GEOMETRY_ENABLED`）とは独立して常に動く。番号は同じ属性・同じ採番を
 * 共有する。ページ由来の値は信用せず、Node 側で型・範囲・文字列長を検証し直す。失敗・要素数超過・
 * 時間切れは fail-open（実測なし、従来の推定を使う）で、logger.warn を残す。
 *
 * ブラウザでの測定は `section-geometry-capture.ts`。本モジュールは検証と `layout_info` 変換だけの
 * 純関数で、保存処理からも軽く import できる。
 * Browser measurement lives in `section-geometry-capture.ts`; this module holds only the pure
 * validation and `layout_info` conversion, cheap to import from the save path.
 *
 * Runs regardless of part live geometry (`PART_LIVE_GEOMETRY_ENABLED`); both share the same
 * attribute and numbering. Page-returned values are untrusted and re-validated in Node. Any
 * failure, element-count overflow or timeout is fail-open (no measurement, the estimate is used)
 * and logged with logger.warn.
 *
 * @module services/section/section-geometry
 */

import { PART_PID_MAX_ELEMENTS } from "../../utils/part-pid";
import {
  buildExtras,
  readExtrasRow,
  type SectionAlignment,
  type SectionMediaItem,
  type SectionTypeScale,
} from "./section-geometry-extras";
import {
  SECTION_COLOR_MAX_CHARS,
  SECTION_GEOMETRY_MAX_COORD,
  SECTION_STYLE_MAX_CHARS,
  cleanCssColor,
  cleanStyleString,
  cleanVisibleColor,
  isCoord,
  isPositiveSize,
  parsePx,
  readRect,
  type SectionRect,
} from "./section-geometry-values";

export {
  SECTION_GEOMETRY_MAX_COORD,
  SECTION_STYLE_MAX_CHARS,
  cleanStyleString,
  cleanVisibleColor,
  parsePx,
  type SectionRect,
};

// =============================================
// 定数 / Constants
// =============================================

/** 測る要素数の上限（番号付けの上限と同じ）/ Max measured elements (same as the numbering cap) */
export const SECTION_GEOMETRY_MAX_ELEMENTS = PART_PID_MAX_ELEMENTS;

/** 番号の上限（`readPartPid` と同じ 7 桁）/ Max pid value (7 digits, as `readPartPid`) */
const MAX_PID = 9_999_999;

/**
 * セクションの根とみなして computed style を取る要素の最小幅（ビューポート幅に対する割合）。
 * Min width, as a share of the viewport width, for an element to get layout styles.
 */
// `@reftrixmcp/webdesign-core` の SECTION_MIN_WIDTH_RATIO と同じ値（保存処理から軽く import できるよう
// ここでは定数のまま。一致はテストで確かめる、TDA L-4）/ Same value as the detector's floor; equality
// is asserted by a test (TDA L-4) so this light module need not import the detector
export const SECTION_ROOT_MIN_WIDTH_RATIO = 0.5;

/** 同じく最小の高さ（px）/ Min height (px) for the same */
export const SECTION_ROOT_MIN_HEIGHT_PX = 40;

/** 測定にかける時間の上限（ms）/ Measurement time budget (ms) */
export const SECTION_GEOMETRY_TIMEOUT_MS = 10_000;

// =============================================
// 型 / Types
// =============================================

/** セクション根要素のグリッド・フレックス情報 / Grid / flex info of a section root */
export interface SectionGridInfo {
  /** computed `display`（例: grid / flex / block）/ computed `display` */
  display: string;
  /** グリッドの列数（`grid-template-columns` のトラック数）/ Grid column count */
  columns?: number;
  /** 列間の gap（px）/ Column gap (px) */
  gap?: number;
  /** computed `grid-template-columns` / computed `grid-template-columns` */
  template?: string;
  /** computed `flex-direction`（flex のとき）/ computed `flex-direction` (flex only) */
  direction?: string;
}

/** セクション根要素の余白（px）/ Section-root spacing (px) */
export interface SectionSpacingInfo {
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  marginTop?: number;
  marginBottom?: number;
}

/**
 * 文書の流れから外れて描画される配置（computed `position` が fixed / sticky のときだけ記録）。
 * Out-of-flow placement, recorded only when the computed `position` is fixed or sticky.
 */
export type SectionPositioning = "fixed" | "sticky";

/** 1 要素分の実測 / Measurement of one element */
export interface SectionElementGeometry extends SectionRect {
  grid?: SectionGridInfo;
  spacing?: SectionSpacingInfo;
  /**
   * computed `position` が fixed / sticky のとき（セクションの根になりうる大きな要素だけ）。
   * セクション検出が固定のオーバーレイ（cookie バナー・読み込み画面・ドロワー）を除くのに使う。
   * `layout_info` には書かない。
   * Set when the computed `position` is fixed / sticky (large, section-root-sized elements only).
   * Section detection uses it to drop fixed overlays (cookie banners, loaders, drawers). Not
   * written into `layout_info`.
   */
  positioning?: SectionPositioning;
  /**
   * computed `background-color`（`rgb()` / `rgba()` の許可リストに合う値だけ、セクションの根に
   * なりうる大きな要素だけ）。検出器が大きなブロックを背景色の変化で帯に分けるのに使う
   * （ADR-0056 Amendment 6）。透明でない値だけが根の色として `layout_info.background` に入る
   * （Amendment 15。この key 名では書かない）。
   * Computed `background-color` (only values matching the `rgb()` / `rgba()` allowlist, large
   * section-root-sized elements only). The detector uses it to split a large block into bands at
   * background changes (ADR-0056 Amendment 6). Only a non-transparent value reaches `layout_info`,
   * as the root colour `background` (Amendment 15; never under this key name).
   */
  backgroundColor?: string;
  /** 見出し・本文の computed な文字スタイル（ADR-0056 Amendment 3）/ Type scale (Amendment 3) */
  typeScale?: SectionTypeScale;
  /** 面積の大きいメディアの矩形 / Rects of the largest media */
  media?: SectionMediaItem[];
  /** left / center / right / Collapsed alignment */
  alignment?: SectionAlignment;
}

/** ページ 1 枚分の実測 / Measured geometry of one page */
export interface SectionGeometry {
  viewport: { width: number; height: number };
  /** 文書の高さ（px）/ Document height (px) */
  documentHeight: number;
  /** pid → 実測 / pid → measurement */
  elements: Map<number, SectionElementGeometry>;
  /**
   * 大きさ 0 で描画されていない要素（display:none など）の番号。セクション検出はこの要素を
   * セクションにしない。ここに無く `elements` にも無い番号（重複・測る前に消えた要素）は
   * 「測れなかった」扱い（ADR-0056 Amendment 2）。
   * Numbers of zero-size, unrendered elements (display:none, ...); section detection does not make
   * them sections. A number in neither set (duplicated, or removed before measuring) counts as
   * "not measured" (ADR-0056 Amendment 2).
   */
  hiddenPids?: Set<number>;
}

/**
 * セクション 1 件の実測情報（`layout_info` に追加する key の元）。実測できたセクションにだけ付く。
 * Measured info of one section (source of the additive `layout_info` keys); only on measured
 * sections.
 */
export interface SectionLayoutGeometry {
  bbox: SectionRect;
  viewport: { width: number; height: number };
  grid?: SectionGridInfo;
  spacing?: SectionSpacingInfo;
  typeScale?: SectionTypeScale;
  media?: SectionMediaItem[];
  alignment?: SectionAlignment;
  /**
   * 根の computed `background-color`（透明は持たない、ADR-0056 Amendment 15）。帯・分割断片・
   * 統合したセクションは根の色が当てはまらないので持たない。
   * The root's computed `background-color` (never transparent; ADR-0056 Amendment 15). Bands, split
   * fragments and merged sections carry none (the root's colour does not apply to them).
   */
  background?: string;
  /**
   * 大きなブロックを帯に分けたときの帯の番号（1 から）と総数（ADR-0056 Amendment 6）。帯の `bbox` は
   * 根の x・幅と帯の y・高さで、grid / spacing / typeScale / media / alignment は根のものなので持たない。
   * `layout_info` には書かない。
   * 1-based band index and count when a large block was split into bands (ADR-0056 Amendment 6).
   * The band's `bbox` is the root's x and width with the band's y and height; the root's grid /
   * spacing / typeScale / media / alignment do not apply and are left out. Not written into
   * `layout_info`.
   */
  band?: { index: number; of: number };
}

/** `layout_info` に書く additive key / Additive keys written into `layout_info` */
export interface SectionLayoutInfoKeys {
  measured: boolean;
  bbox?: SectionRect;
  viewport?: { width: number; height: number };
  /**
   * 実測したグリッド・フレックス情報。既存の `layout_info.grid`（`layout-to-code` 等が
   * `{ columns?: number; gap?: string }` として読む）とは形が違うので別の key に書く（TDA M-1）。
   * Measured grid / flex info. Written under its own key because the existing `layout_info.grid`
   * is read as `{ columns?: number; gap?: string }` by `layout-to-code` and others (TDA M-1).
   */
  measuredGrid?: SectionGridInfo;
  spacing?: SectionSpacingInfo;
  /**
   * 見出し h1-h6（レベルごとに先頭）と本文の computed な文字スタイル（ADR-0056 Amendment 3）。
   * Computed type styles of h1-h6 (first per level) and the body text (Amendment 3).
   */
  typeScale?: SectionTypeScale;
  /** 面積の大きいメディアの矩形（最大 6 件、URL なし）/ Largest media rects (max 6, no URLs) */
  media?: SectionMediaItem[];
  /**
   * left / center / right。既存の `layout_info.alignment`（文字列）と同じ形。
   * Same shape as the existing string `layout_info.alignment`.
   */
  alignment?: SectionAlignment;
  /**
   * 根の computed `background-color`（`rgb()` / `rgba()`、透明は書かない。ADR-0056 Amendment 15）。
   * The root's computed `background-color` (`rgb()` / `rgba()`; transparent is not written;
   * ADR-0056 Amendment 15).
   */
  background?: string;
}

// =============================================
// Node 側の検証 / Node-side validation
// =============================================

/**
 * computed `grid-template-columns` のトラック数。行名 `[a]` は数えない。`none` は undefined。
 * Track count of a computed `grid-template-columns`; line names `[a]` are ignored.
 */
export function countGridColumns(template: string): number | undefined {
  if (template === "none") return undefined;
  // 括弧の外の空白だけで区切る（`minmax(0px, 1fr)` は 1 トラック）
  // Split on whitespace outside parentheses only (`minmax(0px, 1fr)` is one track)
  let depth = 0;
  let tracks = 0;
  let inToken = false;
  for (const ch of template.replace(/\[[^\]]*\]/g, " ")) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    const separator = depth === 0 && /\s/.test(ch);
    if (!separator && !inToken) tracks++;
    inToken = !separator;
  }
  return tracks > 0 ? tracks : undefined;
}

/** 生の style 行（ブラウザから）/ Raw style row from the browser */
type RawStyleRow = [
  pid: unknown,
  display: unknown,
  gridTemplateColumns: unknown,
  columnGap: unknown,
  flexDirection: unknown,
  paddingTop: unknown,
  paddingRight: unknown,
  paddingBottom: unknown,
  paddingLeft: unknown,
  marginTop: unknown,
  marginBottom: unknown,
  position?: unknown,
  backgroundColor?: unknown,
];

/** position を含まない古い形の行の長さ / Row length without `position` (older shape) */
const STYLE_ROW_LENGTH_BASE = 11;

/** position を含み background-color を含まない行の長さ / Row length with `position`, no background */
const STYLE_ROW_LENGTH_POSITION = 12;

/** position と background-color を含む行の長さ / Row length with `position` and background colour */
const STYLE_ROW_LENGTH = 13;

/** 受け付ける背景色の長さの上限（`rgba(255, 255, 255, 0.123)` で 26 文字）/ Max background colour length */
export const SECTION_BACKGROUND_MAX_CHARS = SECTION_COLOR_MAX_CHARS;

/**
 * computed `background-color` の検証（許可リストの形・長さの上限。制御文字は共通の清掃で除く）。
 * それ以外の値は捨てる。検出器（帯の分割）が使う値で、透明（alpha 0）も残す。
 * Validates a computed `background-color` (allow-listed shape, length cap; control characters are
 * stripped by the shared cleaner). Anything else is dropped. Used by the detector (band split), so
 * transparent (alpha 0) values are kept.
 */
export function cleanBackgroundColor(raw: unknown): string | undefined {
  return cleanCssColor(raw);
}

/** 記録する computed `position` / Recorded computed `position` keywords */
const RECORDED_POSITIONING = new Set<SectionPositioning>(["fixed", "sticky"]);

/** fixed / sticky のときだけ値を返す / Returns the keyword only for fixed / sticky */
export function cleanPositioning(raw: unknown): SectionPositioning | undefined {
  const value = cleanStyleString(raw)?.toLowerCase();
  return value !== undefined && RECORDED_POSITIONING.has(value as SectionPositioning)
    ? (value as SectionPositioning)
    : undefined;
}

/**
 * computed `display` のキーワード（2 値構文を含む）。これ以外の語を含む値は捨てる（TDA L-1）。
 * Keywords of a computed `display` (two-value syntax included); any other word drops the value.
 */
const DISPLAY_KEYWORDS = new Set([
  "block",
  "inline",
  "run-in",
  "flow",
  "flow-root",
  "table",
  "flex",
  "grid",
  "ruby",
  "list-item",
  "contents",
  "none",
  "inline-block",
  "inline-flex",
  "inline-grid",
  "inline-table",
  "inline-list-item",
  "table-row",
  "table-cell",
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-column",
  "table-column-group",
  "table-caption",
  "-webkit-box",
  "-webkit-inline-box",
]);

/** computed `flex-direction` のキーワード / Keywords of a computed `flex-direction` */
const FLEX_DIRECTIONS = new Set(["row", "row-reverse", "column", "column-reverse"]);

/** grid-template-columns に許す文字（行名を外した後）/ Allowed characters (after line names) */
const GRID_TEMPLATE_SAFE = /^[0-9a-z.%() ,-]+$/;

/** 許可したキーワードだけの `display` / A `display` made only of allow-listed keywords */
export function cleanDisplay(raw: unknown): string | undefined {
  const value = cleanStyleString(raw)?.toLowerCase();
  if (value === undefined) return undefined;
  const words = value.split(/\s+/);
  return words.length <= 3 && words.every((w) => DISPLAY_KEYWORDS.has(w))
    ? words.join(" ")
    : undefined;
}

/** 許可したキーワードの `flex-direction` / An allow-listed `flex-direction` */
export function cleanFlexDirection(raw: unknown): string | undefined {
  const value = cleanStyleString(raw)?.toLowerCase();
  return value !== undefined && FLEX_DIRECTIONS.has(value) ? value : undefined;
}

/**
 * `grid-template-columns` から行名 `[...]` を外し、安全な文字だけの値を返す（それ以外は捨てる）。
 * Drops line names `[...]` from `grid-template-columns`; keeps the value only when every
 * character is in the safe set (otherwise omitted).
 */
export function cleanGridTemplate(raw: unknown): string | undefined {
  const value = cleanStyleString(raw)
    ?.toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (value === undefined || value === "" || value === "none") return undefined;
  return GRID_TEMPLATE_SAFE.test(value) ? value : undefined;
}

/** grid のときの列の情報を足す / Adds column info for grid containers */
function addGridTemplate(grid: SectionGridInfo, rawTemplate: unknown): void {
  const template = cleanGridTemplate(rawTemplate);
  if (template === undefined) return;
  grid.template = template;
  const columns = countGridColumns(template);
  if (columns !== undefined) grid.columns = columns;
}

/** gap（grid / flex のときだけ意味がある）/ gap (meaningful for grid / flex only) */
function addGap(grid: SectionGridInfo, rawGap: unknown): void {
  const gap = parsePx(rawGap);
  if (gap !== undefined && gap >= 0) grid.gap = gap;
}

function buildGrid(row: RawStyleRow): SectionGridInfo | undefined {
  const display = cleanDisplay(row[1]);
  if (display === undefined) return undefined;
  const grid: SectionGridInfo = { display };
  const isGrid = display.includes("grid");
  const isFlex = display.includes("flex");
  if (isGrid) addGridTemplate(grid, row[2]);
  if (isGrid || isFlex) addGap(grid, row[3]);
  if (isFlex) {
    const direction = cleanFlexDirection(row[4]);
    if (direction !== undefined) grid.direction = direction;
  }
  return grid;
}

const SPACING_KEYS = [
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginBottom",
] as const;

function buildSpacing(row: RawStyleRow): SectionSpacingInfo | undefined {
  const spacing: SectionSpacingInfo = {};
  SPACING_KEYS.forEach((key, i) => {
    const v = parsePx(row[5 + i]);
    // padding は負にならない / padding is never negative
    if (v !== undefined && (key.startsWith("margin") || v >= 0)) spacing[key] = v;
  });
  return Object.keys(spacing).length > 0 ? spacing : undefined;
}

/** 番号として使える値か / A usable pid value */
function readPid(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isInteger(v)) return undefined;
  return v >= 0 && v <= MAX_PID ? v : undefined;
}

/** 1 行を読む（番号が使えなければ null）/ Reads one row (null when the pid is unusable) */
function readRow(entry: unknown): { pid: number; rect: SectionRect | null } | null {
  if (!Array.isArray(entry) || entry.length !== 5) return null;
  const [pid, x, y, w, h] = entry as unknown[];
  const validPid = readPid(pid);
  return validPid === undefined ? null : { pid: validPid, rect: readRect(x, y, w, h) };
}

function parseRects(
  rows: unknown[],
  duplicates: ReadonlySet<number>
): Map<number, SectionElementGeometry> {
  const elements = new Map<number, SectionElementGeometry>();
  const seen = new Set<number>();
  const dup = new Set<number>(duplicates);
  for (const entry of rows) {
    const row = readRow(entry);
    if (!row) continue;
    if (seen.has(row.pid)) {
      dup.add(row.pid);
      continue;
    }
    seen.add(row.pid);
    if (row.rect) elements.set(row.pid, row.rect);
  }
  for (const pid of dup) elements.delete(pid);
  return elements;
}

/** 長さの合う style 行か / A style row of a known length */
function readStyleRow(entry: unknown): RawStyleRow | undefined {
  if (!Array.isArray(entry)) return undefined;
  const lengthOk =
    entry.length === STYLE_ROW_LENGTH ||
    entry.length === STYLE_ROW_LENGTH_POSITION ||
    entry.length === STYLE_ROW_LENGTH_BASE;
  return lengthOk && typeof entry[0] === "number" ? (entry as RawStyleRow) : undefined;
}

function applyStyles(elements: Map<number, SectionElementGeometry>, styles: unknown): void {
  if (!Array.isArray(styles)) return;
  // 同じ番号の 2 行目以降は使わない / only the first row per pid is used
  const styled = new Set<number>();
  for (const entry of styles as unknown[]) {
    const row = readStyleRow(entry);
    const pid = row?.[0] as number | undefined;
    const geometry = pid === undefined ? undefined : elements.get(pid);
    if (!row || pid === undefined || !geometry || styled.has(pid)) continue;
    styled.add(pid);
    applyStyleRow(geometry, row);
  }
}

/** 1 行の style を要素の実測に足す / Adds one style row to an element's measurement */
function applyStyleRow(geometry: SectionElementGeometry, row: RawStyleRow): void {
  const grid = buildGrid(row);
  if (grid) geometry.grid = grid;
  const spacing = buildSpacing(row);
  if (spacing) geometry.spacing = spacing;
  const positioning = cleanPositioning(row[11]);
  if (positioning) geometry.positioning = positioning;
  const backgroundColor = cleanBackgroundColor(row[12]);
  if (backgroundColor) geometry.backgroundColor = backgroundColor;
}

/**
 * 追加の測定の行（文字・メディア・配置）を、矩形のある要素に足す。同じ番号の 2 行目以降は使わない。
 * Adds the extras rows (type scale, media, alignment) to measured elements; only the first row
 * per pid is used.
 */
function applyExtras(elements: Map<number, SectionElementGeometry>, extras: unknown): void {
  if (!Array.isArray(extras)) return;
  const seen = new Set<number>();
  // 行数にも上限を置く（ページが返す配列の長さは信用しない）/ cap the row count (the page's array length is untrusted)
  for (const entry of (extras as unknown[]).slice(0, SECTION_GEOMETRY_MAX_ELEMENTS)) {
    const found = readExtrasRow(entry);
    if (!found || seen.has(found.pid)) continue;
    seen.add(found.pid);
    const geometry = elements.get(found.pid);
    if (geometry) {
      Object.assign(
        geometry,
        buildExtras(found.row, geometry.grid?.display, geometry.grid?.direction)
      );
    }
  }
}

/**
 * 別の evaluate で測った追加の行（`measureSectionExtrasRaw` の戻り値）を実測に足す（検証は
 * ここで行う。不正な行は捨てる）。
 * Adds the extras rows measured by a separate evaluate (`measureSectionExtrasRaw`) to a
 * measurement; validation happens here and invalid rows are dropped.
 */
export function applySectionExtras(geometry: SectionGeometry, rows: unknown): void {
  applyExtras(geometry.elements, rows);
}

/** ページ全体の値（ビューポート・文書の高さ）を読む / Reads page-level values */
function readPageMetrics(raw: unknown): {
  vw: number;
  vh: number;
  docH: number;
  rows: unknown;
  styles: unknown;
  extras: unknown;
  hidden: unknown;
} | null {
  if (Object.prototype.toString.call(raw) !== "[object Object]") return null;
  const { vw, vh, docH, rows, styles, extras, hidden } = raw as Record<string, unknown>;
  if (!isPositiveSize(vw) || !isPositiveSize(vh)) return null;
  if (!isCoord(docH) || docH < 0) return null;
  return { vw, vh, docH, rows, styles, extras, hidden };
}

/**
 * 描画されていない要素の番号を読む（番号として不正・重複・実測のある番号は入れない）。
 * Reads the numbers of unrendered elements (skipping invalid, duplicated and measured ones).
 */
function parseHiddenPids(
  raw: unknown,
  rows: readonly unknown[],
  duplicates: ReadonlySet<number>,
  maxElements: number
): Set<number> {
  if (!Array.isArray(raw) || raw.length > maxElements) return new Set();
  // 矩形の行にある番号・2 回以上出る番号は除く（ページのスクリプトが複製しうる）
  // Skip numbers that have a rect row or occur more than once (page scripts can copy numbers)
  const excluded = new Set<number>(duplicates);
  for (const entry of rows) {
    const pid = Array.isArray(entry) ? readPid(entry[0]) : undefined;
    if (pid !== undefined) excluded.add(pid);
  }
  const counts = new Map<number, number>();
  for (const v of raw as unknown[]) {
    const pid = readPid(v);
    if (pid !== undefined) counts.set(pid, (counts.get(pid) ?? 0) + 1);
  }
  return new Set(
    [...counts].filter(([pid, n]) => n === 1 && !excluded.has(pid)).map(([pid]) => pid)
  );
}

/**
 * 測定結果の矩形の行数と、座標が数値でない行の数（ログ用。ページの文字は数えない）。
 * Row count of the payload and how many rows have non-numeric coordinates (for logging; no page text).
 */
export function countNonNumericRows(raw: unknown): { rows: number; nonNumericRows: number } {
  if (Object.prototype.toString.call(raw) !== "[object Object]")
    return { rows: 0, nonNumericRows: 0 };
  const rows = (raw as Record<string, unknown>).rows;
  if (!Array.isArray(rows)) return { rows: 0, nonNumericRows: 0 };
  let nonNumericRows = 0;
  for (const entry of rows as unknown[]) {
    if (Array.isArray(entry) && entry.slice(1, 5).some((v) => typeof v !== "number"))
      nonNumericRows++;
  }
  return { rows: rows.length, nonNumericRows };
}

/** 行の配列が空でなく上限以内か / Non-empty row array within the cap */
function isRowArray(rows: unknown, maxElements: number): rows is unknown[] {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= maxElements;
}

/**
 * ブラウザが返した測定結果を検証して `SectionGeometry` にする（純関数）。全体が不正・空・
 * 上限超過のときは null（fail-open: 呼び出し側は推定にフォールバックする）。重複した番号の
 * 要素は使わない（ページのスクリプトが番号を複製しうる）。
 *
 * Validates the browser payload into a `SectionGeometry` (pure). Returns null when the payload is
 * malformed, empty or over the cap (fail-open: callers fall back to the estimate). Elements whose
 * pid occurs more than once are dropped (page scripts can copy pids).
 */
export function parseSectionGeometryPayload(
  raw: unknown,
  duplicates: ReadonlySet<number> = new Set(),
  maxElements: number = SECTION_GEOMETRY_MAX_ELEMENTS
): SectionGeometry | null {
  const metrics = readPageMetrics(raw);
  if (!metrics || !isRowArray(metrics.rows, maxElements)) return null;
  const elements = parseRects(metrics.rows, duplicates);
  if (elements.size === 0) return null;
  applyStyles(elements, metrics.styles);
  applyExtras(elements, metrics.extras);
  return {
    viewport: { width: metrics.vw, height: metrics.vh },
    documentHeight: metrics.docH,
    elements,
    hiddenPids: parseHiddenPids(metrics.hidden, metrics.rows, duplicates, maxElements),
  };
}

// =============================================
// layout_info へ / Into layout_info
// =============================================

/**
 * pid のセクションの実測情報を作る（実測が無ければ undefined）。
 * Builds a section's measured info for a pid (undefined when not measured).
 */
export function sectionLayoutGeometryFor(
  geometry: SectionGeometry | null | undefined,
  pid: number | undefined
): SectionLayoutGeometry | undefined {
  if (!geometry || pid === undefined) return undefined;
  const g = geometry.elements.get(pid);
  if (!g) return undefined;
  const out: SectionLayoutGeometry = {
    bbox: { x: g.x, y: g.y, width: g.width, height: g.height },
    viewport: { ...geometry.viewport },
  };
  if (g.grid) out.grid = { ...g.grid };
  if (g.spacing) out.spacing = { ...g.spacing };
  if (g.typeScale) out.typeScale = structuredClone(g.typeScale);
  if (g.media) out.media = structuredClone(g.media);
  if (g.alignment) out.alignment = g.alignment;
  setBackground(out, g.backgroundColor);
  return out;
}

/**
 * 透明でない根の色だけを `background` に置く（書く直前にも使い、検証し直す。ADR-0056 Amendment 15）。
 * Sets `background` only for a visible root colour (also used right before writing, so it is
 * re-validated; ADR-0056 Amendment 15).
 */
function setBackground(target: { background?: string }, raw: unknown): void {
  const background = cleanVisibleColor(raw);
  if (background) target.background = background;
}

/**
 * 実測した複数のセクションをまとめた実測（bbox は和、grid / spacing は 1 つの根に属さないので
 * 捨てる）。1 つでも実測が無ければ undefined（推定と混ぜない、TDA M-2）。
 * Combined geometry of several sections: the union bbox, without grid / spacing (no single root).
 * Undefined when any member is unmeasured (never mix with estimates, TDA M-2).
 */
export function unionLayoutGeometry(
  members: ReadonlyArray<SectionLayoutGeometry | undefined>
): SectionLayoutGeometry | undefined {
  const first = members[0];
  if (!first || members.some((m) => m === undefined)) return undefined;
  const all = members as ReadonlyArray<SectionLayoutGeometry>;
  const left = Math.min(...all.map((m) => m.bbox.x));
  const top = Math.min(...all.map((m) => m.bbox.y));
  const right = Math.max(...all.map((m) => m.bbox.x + m.bbox.width));
  const bottom = Math.max(...all.map((m) => m.bbox.y + m.bbox.height));
  const bbox = { x: left, y: top, width: right - left, height: bottom - top };
  if (!Object.values(bbox).every((v) => Number.isFinite(v))) return undefined;
  return { bbox, viewport: { ...first.viewport } };
}

/**
 * 分割した断片の実測（根の x・幅だけを残し、根の grid / spacing / typeScale / media / alignment は断片に当てはまらないので捨てる）。
 * Geometry of a split fragment: keeps the root's x and width; drops the root's grid / spacing / typeScale / media / alignment.
 */
export function fragmentLayoutGeometry(
  geometry: SectionLayoutGeometry | undefined
): SectionLayoutGeometry | undefined {
  if (!geometry) return undefined;
  return { bbox: { ...geometry.bbox }, viewport: { ...geometry.viewport } };
}

/**
 * 帯のセクションの実測（根の x・幅と、帯の y・高さ。根の grid / spacing / typeScale / media /
 * alignment は帯に当てはまらないので捨てる）。
 * Geometry of a band section: the root's x and width with the band's y and height; the root's
 * grid / spacing / typeScale / media / alignment do not apply.
 */
export function bandLayoutGeometry(
  geometry: SectionLayoutGeometry | undefined,
  band: { index: number; of: number },
  position: { startY: number; height: number } | undefined
): SectionLayoutGeometry | undefined {
  const fragment = fragmentLayoutGeometry(geometry);
  if (!fragment || !position) return undefined;
  if (!Number.isFinite(position.startY) || !Number.isFinite(position.height)) return undefined;
  return {
    ...fragment,
    bbox: { ...fragment.bbox, y: position.startY, height: position.height },
    band: { index: band.index, of: band.of },
  };
}

/**
 * `layout_info` に書く additive key を作る。実測があれば `bbox` の y と高さは保存する `position`
 * から取る（後処理の統合・分割で位置が変わっても `position.startY == bbox.y` を保つ）。
 * 実測が無ければ `{ measured: false }` だけ（読者は推定の位置を信用しない）。
 *
 * Builds the additive `layout_info` keys. When measured, the bbox y and height come from the
 * persisted `position`, so `position.startY == bbox.y` holds even after post-processing merges or
 * splits. Without a measurement only `{ measured: false }` is written (readers must not trust the
 * estimated position).
 */
export function buildSectionLayoutInfoKeys(
  position: { startY: number; endY: number; height: number } | undefined,
  layoutGeometry: SectionLayoutGeometry | undefined
): SectionLayoutInfoKeys {
  if (
    !layoutGeometry ||
    !position ||
    !Number.isFinite(position.startY) ||
    !Number.isFinite(position.height)
  ) {
    return { measured: false };
  }
  const keys: SectionLayoutInfoKeys = {
    measured: true,
    bbox: {
      x: layoutGeometry.bbox.x,
      y: position.startY,
      width: layoutGeometry.bbox.width,
      height: position.height,
    },
    viewport: { ...layoutGeometry.viewport },
  };
  if (layoutGeometry.grid) keys.measuredGrid = { ...layoutGeometry.grid };
  if (layoutGeometry.spacing) keys.spacing = { ...layoutGeometry.spacing };
  if (layoutGeometry.typeScale) keys.typeScale = structuredClone(layoutGeometry.typeScale);
  if (layoutGeometry.media) keys.media = structuredClone(layoutGeometry.media);
  if (layoutGeometry.alignment) keys.alignment = layoutGeometry.alignment;
  // 書く直前にも検証し直す（型の外から来た値を書かない）/ re-validated right before writing
  setBackground(keys, layoutGeometry.background);
  return keys;
}
