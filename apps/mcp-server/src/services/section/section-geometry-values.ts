// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section geometry: shared value validation / セクション実測の共通の値検証
 *
 * ページ由来の値（座標・寸法・文字列）を Node 側で検証し直す小さな関数群。`section-geometry.ts` と
 * `section-geometry-extras.ts` が共有する（互いに import し合わないための葉のモジュール）。
 * Small Node-side validators for page-provided values, shared by `section-geometry.ts` and
 * `section-geometry-extras.ts` (a leaf module so the two do not import each other).
 *
 * @module services/section/section-geometry-values
 */

/** 座標・寸法の絶対値の上限 / Coordinate and size magnitude ceiling */
export const SECTION_GEOMETRY_MAX_COORD = 1_000_000;

/** computed style 文字列 1 つの上限 / Max length of one computed-style string */
export const SECTION_STYLE_MAX_CHARS = 256;

/** 文書座標の矩形 / Document-space rect */
export interface SectionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= SECTION_GEOMETRY_MAX_COORD;
}

export function isPositiveSize(v: unknown): v is number {
  return isCoord(v) && v > 0;
}

// 制御文字（NUL を含む）と、切り詰めで残ったサロゲートの片割れ
// Control characters (NUL included) and surrogate halves left by a cut
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed here
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** ページ由来の文字列を検証して切り詰める / Validates and cuts a page-provided string */
export function cleanStyleString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const clean = v
    .slice(0, SECTION_STYLE_MAX_CHARS * 2)
    .replace(CONTROL_CHARS, "")
    .trim()
    .slice(0, SECTION_STYLE_MAX_CHARS)
    .replace(LONE_SURROGATE, "");
  return clean.length > 0 ? clean : undefined;
}

/** 受け付ける色の長さの上限（`rgba(255, 255, 255, 0.123)` で 26 文字）/ Max colour length */
export const SECTION_COLOR_MAX_CHARS = 64;

/** 許可する色の形（computed の `rgb()` / `rgba()` の数値だけ、ADR-0056 Amendment 6）/ Allowed colour shape */
const CSS_COLOR_SAFE = /^rgba?\([0-9., ]+\)$/;

/**
 * computed な色（`background-color` / `color`）の検証。許可リストの形・長さの上限だけを見る
 * （制御文字は共通の清掃で除く）。それ以外の値は捨てる。
 * Validates a computed colour (`background-color` / `color`): allow-listed shape and length cap
 * only (control characters are stripped by the shared cleaner). Anything else is dropped.
 */
export function cleanCssColor(raw: unknown): string | undefined {
  const value = cleanStyleString(raw)?.toLowerCase();
  if (value === undefined || value.length > SECTION_COLOR_MAX_CHARS) return undefined;
  return CSS_COLOR_SAFE.test(value) ? value : undefined;
}

/**
 * 保存する色（ADR-0056 Amendment 15、`layout_info.background` / `typeScale.*.color`）。`cleanCssColor` を
 * 通り、成分が 3 つ（rgb）か 4 つ（rgba）の有限の数で、透明（alpha 0）でないものだけ。
 * A colour to persist (ADR-0056 Amendment 15; `layout_info.background` / `typeScale.*.color`): passes `cleanCssColor`,
 * has 3 (rgb) or 4 (rgba) finite numeric components, and is not transparent (alpha 0).
 */
export function cleanVisibleColor(raw: unknown): string | undefined {
  const value = cleanCssColor(raw);
  if (value === undefined) return undefined;
  const open = value.indexOf("(");
  const parts = value
    .slice(open + 1, -1)
    .split(/[ ,]+/)
    .filter((p) => p.length > 0);
  const expected = value.startsWith("rgba(") ? 4 : 3;
  if (parts.length !== expected) return undefined;
  const nums = parts.map((p) => (/^(\d+(\.\d*)?|\.\d+)$/.test(p) ? Number(p) : NaN));
  if (!nums.every((n) => Number.isFinite(n))) return undefined;
  return expected === 4 && nums[3] === 0 ? undefined : value;
}

/** "12px" / "0px" → 数値。px 以外・負値・非有限は undefined / "12px" → number, else undefined */
export function parsePx(v: unknown): number | undefined {
  const s = cleanStyleString(v);
  if (s === undefined || !/^-?\d+(\.\d+)?px$/.test(s)) return undefined;
  const n = Number(s.slice(0, -2));
  return Number.isFinite(n) && Math.abs(n) <= SECTION_GEOMETRY_MAX_COORD ? n : undefined;
}

/**
 * 矩形として使える値か。x は全幅の装飾で負になりうる。y・幅・高さは負を拒否する。
 * A usable rect: x may be negative (full-bleed tricks); y, width and height may not.
 */
export function readRect(x: unknown, y: unknown, w: unknown, h: unknown): SectionRect | null {
  if (!isCoord(x) || !isCoord(y) || y < 0) return null;
  if (!isPositiveSize(w) || !isPositiveSize(h)) return null;
  return { x, y, width: w, height: h };
}
