// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section measured geometry: type scale, media and alignment / セクション実測の文字・メディア・配置
 *
 * ADR-0056 Amendment 3。Phase 0 で矩形・レイアウトの測定の後に、別の `page.evaluate` で、セクションの
 * 根になりうる要素ごとに (1) 見出し h1-h6 と本文の computed な文字スタイル、(2) 面積の大きい
 * メディア（img / video / svg / canvas と、根自身の背景画像）の矩形、(3) text-align /
 * justify-content / align-items を取る。
 * ブラウザが返す値は信用せず、ここで型・範囲・キーワード・文字数を検証し直す。
 * 画像の URL・font-family の全体・テキスト本文は取らない（構造のメタデータだけ）。
 *
 * ADR-0056 Amendment 3. In Phase 0, after the rect and layout measurement and in a separate
 * `page.evaluate`, for each element that can root a section: (1) the computed type styles of h1-h6
 * and the body text, (2) the rects of the largest media (img / video / svg / canvas, plus the root's
 * own background image), and (3) text-align /
 * justify-content / align-items. Browser values are untrusted and re-validated here (type, range,
 * keyword, length). Image URLs, full font-family lists and text content are never collected
 * (structural metadata only).
 *
 * @module services/section/section-geometry-extras
 */

import {
  cleanStyleString,
  cleanVisibleColor,
  parsePx,
  readRect,
  type SectionRect,
} from "./section-geometry-values";

// =============================================
// 定数 / Constants
// =============================================

/** 1 セクションに記録するメディアの最大数（面積の大きい順）/ Max media items per section (largest first) */
export const SECTION_MEDIA_MAX_ITEMS = 6;

/** メディアとして記録する最小の面積（px²、アイコンを除く）/ Min area (px²) to record media (skips icons) */
export const SECTION_MEDIA_MIN_AREA_PX = 2_500;

/** 根 1 つあたりに調べる見出し・メディア要素の上限 / Heading / media elements scanned per root */
export const SECTION_EXTRAS_SCAN_CAP = 300;

/** 文字サイズ・行の高さの上限（px）/ Ceiling of a font size or line height (px) */
export const SECTION_FONT_SIZE_MAX_PX = 1_000;

/** font-family の先頭の名前の最大文字数 / Max length of the first font-family name */
export const SECTION_FONT_FAMILY_MAX_CHARS = 64;

/** 記録するメディアの種類 / Recorded media kinds */
const MEDIA_KINDS = new Set(["img", "video", "svg", "canvas", "bg"]);

// =============================================
// 型 / Types
// =============================================

/** 1 つの文字スタイル（computed）/ One computed type style */
export interface SectionTypeStyle {
  /** px / px */
  fontSize: number;
  /** px（`normal` は記録しない）/ px (`normal` is not recorded) */
  lineHeight?: number;
  /** 1-1000 / 1-1000 */
  fontWeight?: number;
  /** 先頭の font-family の名前だけ / First font-family name only */
  fontFamily?: string;
  /**
   * computed `color`（`rgb()` / `rgba()`、透明は持たない。ADR-0056 Amendment 15）。この key の無い
   * 古い行もそのまま読める。
   * Computed `color` (`rgb()` / `rgba()`, never transparent; ADR-0056 Amendment 15). Older rows
   * without it still read as before.
   */
  color?: string;
}

/** 見出し 1 つ分（レベルごとに先頭の 1 件）/ One heading style (first per level) */
export interface SectionHeadingStyle extends SectionTypeStyle {
  level: 1 | 2 | 3 | 4 | 5 | 6;
}

/** セクション内の文字の尺度 / Type scale within a section */
export interface SectionTypeScale {
  headings: SectionHeadingStyle[];
  /** 最初の段落、無ければ根自身の computed スタイル / First paragraph, else the root's own style */
  body?: SectionTypeStyle;
}

/** メディアの種類 / Media kind */
export type SectionMediaKind = "img" | "video" | "svg" | "canvas" | "bg";

/** メディア 1 件（文書座標の矩形。URL は持たない）/ One media item (document-space rect; no URL) */
export interface SectionMediaItem {
  kind: SectionMediaKind;
  bbox: SectionRect;
}

/** セクションの配置 / Section alignment */
export type SectionAlignment = "left" | "center" | "right";

/** 要素 1 つ分の追加の実測 / Extra measurement of one element */
export interface SectionExtras {
  typeScale?: SectionTypeScale;
  media?: SectionMediaItem[];
  alignment?: SectionAlignment;
}

/** ブラウザが返す追加の行 / Raw extras row from the browser */
type RawExtrasRow = [
  pid: unknown,
  headings: unknown,
  body: unknown,
  media: unknown,
  textAlign: unknown,
  justifyContent: unknown,
  alignItems: unknown,
];

/** 追加の行の長さ / Length of an extras row */
export const EXTRAS_ROW_LENGTH = 7;

// =============================================
// 文字スタイル / Type styles
// =============================================

/** computed `font-weight`（数値）/ A computed numeric `font-weight` */
export function cleanFontWeight(raw: unknown): number | undefined {
  const value = cleanStyleString(raw);
  if (value === undefined || !/^\d{1,4}$/.test(value)) return undefined;
  const weight = Number(value);
  return weight >= 1 && weight <= 1000 ? weight : undefined;
}

/**
 * font-family の先頭の名前（引用符を外す）。文字・数字・空白・`_ . -` だけの名前を許し、それ以外は
 * 捨てる（CSS に戻すときにそのまま安全であるように）。
 * First font-family name, unquoted. Letters, digits, spaces and `_ . -` only; anything else is
 * dropped so the value is safe wherever it is later written back.
 */
export function cleanFontFamily(raw: unknown): string | undefined {
  const value = cleanStyleString(raw);
  if (value === undefined) return undefined;
  const quoted = /^\s*(["'])([^"']*)\1/.exec(value);
  const first = (quoted ? quoted[2] : value.split(",")[0]) ?? "";
  const name = first.trim();
  if (name.length === 0 || name.length > SECTION_FONT_FAMILY_MAX_CHARS) return undefined;
  return /^[\p{L}\p{N} _.-]+$/u.test(name) ? name : undefined;
}

function cleanTypePx(raw: unknown): number | undefined {
  const px = parsePx(raw);
  return px !== undefined && px > 0 && px <= SECTION_FONT_SIZE_MAX_PX ? px : undefined;
}

/** 見出しの行の長さ（色なしの古い形 / 色あり）/ Heading row lengths (older without colour / with colour) */
const HEADING_ROW_LENGTHS = new Set([5, 6]);

/** 本文の行の長さ（色なしの古い形 / 色あり）/ Body row lengths (older without colour / with colour) */
const BODY_ROW_LENGTHS = new Set([4, 5]);

/** [fontSize, lineHeight, fontWeight, fontFamily, color?] を文字スタイルにする / Reads a type style */
function readTypeStyle(
  size: unknown,
  lineHeight: unknown,
  weight: unknown,
  family: unknown,
  color?: unknown
): SectionTypeStyle | undefined {
  const fontSize = cleanTypePx(size);
  if (fontSize === undefined) return undefined;
  const style: SectionTypeStyle = { fontSize };
  const lh = cleanTypePx(lineHeight);
  if (lh !== undefined) style.lineHeight = lh;
  const fw = cleanFontWeight(weight);
  if (fw !== undefined) style.fontWeight = fw;
  const ff = cleanFontFamily(family);
  if (ff !== undefined) style.fontFamily = ff;
  const fc = cleanVisibleColor(color);
  if (fc !== undefined) style.color = fc;
  return style;
}

function readHeadingLevel(v: unknown): SectionHeadingStyle["level"] | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 6
    ? (v as SectionHeadingStyle["level"])
    : undefined;
}

/** 見出し 1 行を読む（使えなければ undefined）/ Reads one heading row (undefined when unusable) */
function readHeadingRow(row: unknown): SectionHeadingStyle | undefined {
  if (!Array.isArray(row) || !HEADING_ROW_LENGTHS.has(row.length)) return undefined;
  const level = readHeadingLevel(row[0]);
  const style =
    level === undefined ? undefined : readTypeStyle(row[1], row[2], row[3], row[4], row[5]);
  return level !== undefined && style ? { level, ...style } : undefined;
}

/** レベルごとに先頭の 1 件、レベル順 / First usable heading per level, in level order */
function readHeadings(rows: unknown): SectionHeadingStyle[] {
  const byLevel = new Map<number, SectionHeadingStyle>();
  for (const row of (Array.isArray(rows) ? rows : []).slice(0, SECTION_EXTRAS_SCAN_CAP)) {
    const heading = readHeadingRow(row);
    if (heading && !byLevel.has(heading.level)) byLevel.set(heading.level, heading);
  }
  return [...byLevel.values()].sort((a, b) => a.level - b.level);
}

/**
 * 見出しの行と本文の行から文字の尺度を作る。使える見出しはレベルごとに先頭の 1 件、レベル順。
 * 何も読めなければ undefined。
 * Builds the type scale from heading rows and the body row: first usable heading per level, in
 * level order; undefined when nothing is readable.
 */
export function readTypeScale(headings: unknown, body: unknown): SectionTypeScale | undefined {
  const list = readHeadings(headings);
  const bodyStyle =
    Array.isArray(body) && BODY_ROW_LENGTHS.has(body.length)
      ? readTypeStyle(body[0], body[1], body[2], body[3], body[4])
      : undefined;
  if (list.length === 0 && bodyStyle === undefined) return undefined;
  return bodyStyle ? { headings: list, body: bodyStyle } : { headings: list };
}

// =============================================
// メディア / Media
// =============================================

/**
 * メディアの行を読む。面積の大きい順に上位 `SECTION_MEDIA_MAX_ITEMS` 件。使える行が無ければ
 * undefined。
 * Reads media rows: the largest `SECTION_MEDIA_MAX_ITEMS` by area; undefined when none is usable.
 */
export function readMedia(raw: unknown): SectionMediaItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: SectionMediaItem[] = [];
  for (const row of raw.slice(0, SECTION_EXTRAS_SCAN_CAP) as unknown[]) {
    if (!Array.isArray(row) || row.length !== 5) continue;
    const kind = row[0];
    if (typeof kind !== "string" || !MEDIA_KINDS.has(kind)) continue;
    const bbox = readRect(row[1], row[2], row[3], row[4]);
    if (bbox) items.push({ kind: kind as SectionMediaKind, bbox });
  }
  if (items.length === 0) return undefined;
  const area = (m: SectionMediaItem): number => m.bbox.width * m.bbox.height;
  // 面積が同じなら先に出た方を残す（安定ソート）/ stable sort keeps document order on ties
  return items.sort((a, b) => area(b) - area(a)).slice(0, SECTION_MEDIA_MAX_ITEMS);
}

// =============================================
// 配置 / Alignment
// =============================================

const TEXT_ALIGN_MAP: ReadonlyMap<string, SectionAlignment> = new Map([
  ["center", "center"],
  ["-webkit-center", "center"],
  ["-moz-center", "center"],
  ["right", "right"],
  ["end", "right"],
  ["-webkit-right", "right"],
  ["left", "left"],
  ["start", "left"],
  ["justify", "left"],
  ["-webkit-left", "left"],
]);

const FLEX_AXIS_MAP: ReadonlyMap<string, SectionAlignment> = new Map([
  ["center", "center"],
  ["flex-end", "right"],
  ["end", "right"],
  ["right", "right"],
  ["flex-start", "left"],
  ["start", "left"],
  ["left", "left"],
  ["normal", "left"],
]);

function mapKeyword(
  table: ReadonlyMap<string, SectionAlignment>,
  raw: unknown
): SectionAlignment | undefined {
  const v = cleanStyleString(raw)?.toLowerCase();
  return v === undefined ? undefined : table.get(v);
}

/**
 * 配置を left / center / right に畳む。text-align が決め手で、既定（left / start）のままの flex・
 * grid の根は主軸（row は justify-content、column は align-items）の寄せを見る。
 * Collapses to left / center / right. `text-align` decides; a flex / grid root left at the default
 * looks at its main-axis placement (justify-content for row, align-items for column).
 */
export function deriveAlignment(
  display: string | undefined,
  flexDirection: string | undefined,
  textAlign: unknown,
  justifyContent: unknown,
  alignItems: unknown
): SectionAlignment | undefined {
  const text = mapKeyword(TEXT_ALIGN_MAP, textAlign);
  if (text === "center" || text === "right") return text;
  const flexLike = display !== undefined && (display.includes("flex") || display.includes("grid"));
  if (flexLike) {
    const column = flexDirection !== undefined && flexDirection.startsWith("column");
    const axis = mapKeyword(FLEX_AXIS_MAP, column ? alignItems : justifyContent);
    if (axis === "center" || axis === "right") return axis;
  }
  return text;
}

// =============================================
// 行 / Rows
// =============================================

/** 長さの合う追加の行と、その番号 / An extras row of the known length, with its pid */
export function readExtrasRow(entry: unknown): { pid: number; row: RawExtrasRow } | undefined {
  if (!Array.isArray(entry) || entry.length !== EXTRAS_ROW_LENGTH) return undefined;
  const pid: unknown = entry[0];
  return typeof pid === "number" ? { pid, row: entry as RawExtrasRow } : undefined;
}

/**
 * 1 行を検証して `SectionExtras` にする。`display` / `flexDirection` は同じ要素の style 行から
 * 検証済みの値を渡す（配置の判定に使う）。
 * Validates one row into `SectionExtras`; `display` / `flexDirection` are the already-validated
 * values from the same element's style row (used for alignment).
 */
export function buildExtras(
  row: RawExtrasRow,
  display: string | undefined,
  flexDirection: string | undefined
): SectionExtras {
  const extras: SectionExtras = {};
  const typeScale = readTypeScale(row[1], row[2]);
  if (typeScale) extras.typeScale = typeScale;
  const media = readMedia(row[3]);
  if (media) extras.media = media;
  const alignment = deriveAlignment(display, flexDirection, row[4], row[5], row[6]);
  if (alignment) extras.alignment = alignment;
  return extras;
}
