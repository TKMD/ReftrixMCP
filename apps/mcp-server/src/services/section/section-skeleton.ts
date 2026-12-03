// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section skeleton styles from measured layout / 実測のレイアウトからの骨格スタイル
 *
 * ADR-0056 Amendment 3。`layout.generate_code` が HTML スニペットを持たないセクションの骨格を作る
 * とき、`layout_info` の実測の key（`measuredGrid` / `spacing` / `typeScale` / `alignment`）から
 * CSS の宣言（grid の列数・gap・padding・見出しのサイズ）を作る。値は DB の JSON から読むので
 * 型・範囲・キーワードを検証し直し、検証を通った数値とキーワードだけを CSS に書く（任意の文字列は
 * 書かない）。実測でない行（`measured !== true`）や実測の key が無い行は null（従来の骨格のまま）。
 *
 * ADR-0056 Amendment 3. When `layout.generate_code` builds the skeleton of a section without an
 * HTML snippet, it derives CSS declarations (grid column count, gap, padding, heading sizes) from the
 * measured `layout_info` keys (`measuredGrid` / `spacing` / `typeScale` / `alignment`). The values
 * come from DB JSON, so they are re-validated (type, range, keyword) and only validated numbers and
 * keywords reach the CSS (never free-form strings). Rows that were not measured
 * (`measured !== true`) or lack the measured keys yield null (the previous skeleton is kept).
 *
 * @module services/section/section-skeleton
 */

import { SECTION_GEOMETRY_MAX_COORD, cleanDisplay, cleanFlexDirection } from "./section-geometry";

/** CSS の宣言 1 つ（プロパティ名は kebab-case）/ One CSS declaration (kebab-case property) */
export type CssDeclaration = readonly [property: string, value: string];

/** 骨格のスタイル / Skeleton styles */
export interface SectionSkeleton {
  /** `<section>` の宣言 / Declarations for the `<section>` */
  section: CssDeclaration[];
  /** 見出しのレベル → 宣言 / Heading level → declarations */
  headings: Partial<Record<number, CssDeclaration[]>>;
  /** 本文（段落）の宣言 / Body (paragraph) declarations */
  body: CssDeclaration[];
  /** 骨格の見出しに使うレベル（実測の最小のレベル、無ければ 2）/ Level for the skeleton heading */
  headingLevel: number;
}

/** grid の列数の上限 / Ceiling of the grid column count */
export const SKELETON_MAX_COLUMNS = 24;

/** 文字サイズ・行の高さの上限（px）/ Ceiling of font size and line height (px) */
const MAX_FONT_PX = 1_000;

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** 範囲内の有限な数 / A finite number within [min, max] */
function bounded(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : undefined;
}

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;

/** grid の列数・flex の向き / Grid column count and flex direction */
function trackDeclarations(grid: Record<string, unknown>, kind: "grid" | "flex"): CssDeclaration[] {
  if (kind === "grid") {
    const columns = bounded(grid["columns"], 1, SKELETON_MAX_COLUMNS);
    return columns === undefined
      ? []
      : [["grid-template-columns", `repeat(${Math.floor(columns)}, minmax(0, 1fr))`]];
  }
  const direction = cleanFlexDirection(grid["direction"]);
  return direction === undefined ? [] : [["flex-direction", direction]];
}

function gridDeclarations(raw: unknown): CssDeclaration[] {
  const grid = asRecord(raw);
  const display = grid ? cleanDisplay(grid["display"]) : undefined;
  if (!grid || display === undefined) return [];
  const kind = display.includes("grid") ? "grid" : display.includes("flex") ? "flex" : undefined;
  if (kind === undefined) return [];
  const gap = bounded(grid["gap"], 0, SECTION_GEOMETRY_MAX_COORD);
  return [
    ["display", kind],
    ...trackDeclarations(grid, kind),
    ...(gap === undefined ? [] : [["column-gap", px(gap)] as CssDeclaration]),
  ];
}

const SPACING_PROPS: ReadonlyArray<readonly [string, string, boolean]> = [
  ["paddingTop", "padding-top", false],
  ["paddingRight", "padding-right", false],
  ["paddingBottom", "padding-bottom", false],
  ["paddingLeft", "padding-left", false],
  ["marginTop", "margin-top", true],
  ["marginBottom", "margin-bottom", true],
];

function spacingDeclarations(raw: unknown): CssDeclaration[] {
  const spacing = asRecord(raw);
  if (!spacing) return [];
  const out: CssDeclaration[] = [];
  for (const [key, prop, isMargin] of SPACING_PROPS) {
    const min = isMargin ? -SECTION_GEOMETRY_MAX_COORD : 0;
    const v = bounded(spacing[key], min, SECTION_GEOMETRY_MAX_COORD);
    // margin は 0 を書かない（既定と同じ）/ a zero margin is the default, so it is not written
    if (v !== undefined && !(isMargin && v === 0)) out.push([prop, px(v)]);
  }
  return out;
}

function typeDeclarations(raw: unknown): CssDeclaration[] {
  const style = asRecord(raw);
  if (!style) return [];
  const size = bounded(style["fontSize"], 1, MAX_FONT_PX);
  if (size === undefined) return [];
  const out: CssDeclaration[] = [["font-size", px(size)]];
  const lineHeight = bounded(style["lineHeight"], 1, MAX_FONT_PX);
  if (lineHeight !== undefined) out.push(["line-height", px(lineHeight)]);
  const weight = bounded(style["fontWeight"], 1, 1000);
  if (weight !== undefined) out.push(["font-weight", String(Math.round(weight))]);
  return out;
}

const ALIGNMENTS = new Set(["left", "center", "right"]);

function alignmentDeclarations(raw: unknown): CssDeclaration[] {
  return typeof raw === "string" && ALIGNMENTS.has(raw) ? [["text-align", raw]] : [];
}

/** 1 行の見出しのレベル（1〜6 の整数）/ The heading level of a row (an integer 1 to 6) */
function headingLevelOf(row: unknown): number | undefined {
  const level = asRecord(row)?.["level"];
  return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6
    ? level
    : undefined;
}

/** 見出しのレベル → 宣言（レベルごとに先頭、6 行まで）/ Heading level → declarations (first per level, 6 rows) */
function headingDeclarations(rows: unknown): Partial<Record<number, CssDeclaration[]>> {
  const out: Partial<Record<number, CssDeclaration[]>> = {};
  for (const row of (Array.isArray(rows) ? (rows as unknown[]) : []).slice(0, 6)) {
    const level = headingLevelOf(row);
    const decls = level === undefined ? [] : typeDeclarations(row);
    if (level !== undefined && decls.length > 0 && out[level] === undefined) out[level] = decls;
  }
  return out;
}

/**
 * `layout_info`（DB の JSON）から骨格のスタイルを作る。実測でない・使える key が無いときは null。
 * Builds skeleton styles from `layout_info` (DB JSON); null when unmeasured or nothing is usable.
 */
export function buildSectionSkeleton(layoutInfo: unknown): SectionSkeleton | null {
  const info = asRecord(layoutInfo);
  if (!info || info["measured"] !== true) return null;
  const scale = asRecord(info["typeScale"]);
  const section: CssDeclaration[] = [
    ...gridDeclarations(info["measuredGrid"]),
    ...spacingDeclarations(info["spacing"]),
    ...alignmentDeclarations(info["alignment"]),
  ];
  const headings = headingDeclarations(scale?.["headings"]);
  const body = typeDeclarations(scale?.["body"]);
  const levels = Object.keys(headings).map(Number);
  if (section.length + body.length + levels.length === 0) return null;
  return {
    section,
    headings,
    body,
    headingLevel: levels.length > 0 ? Math.min(...levels) : 2,
  };
}

/** `a: b; c: d` 形式の CSS 文字列（空なら空文字）/ CSS text `a: b; c: d` (empty when none) */
export function toCssText(decls: readonly CssDeclaration[]): string {
  return decls.map(([p, v]) => `${p}: ${v}`).join("; ");
}

/** HTML / Vue / Svelte / Astro の `style` 属性（先頭に空白、無ければ空文字）/ A ` style="..."` attribute */
export function toStyleAttr(decls: readonly CssDeclaration[]): string {
  return decls.length > 0 ? ` style="${toCssText(decls)}"` : "";
}

/** React の `style={{ ... }}` 属性（先頭に空白、無ければ空文字）/ A React ` style={{ ... }}` attribute */
export function toReactStyleAttr(decls: readonly CssDeclaration[]): string {
  if (decls.length === 0) return "";
  const entries = decls.map(([p, v]) => {
    const key = p.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    return `${key}: '${v}'`;
  });
  return ` style={{ ${entries.join(", ")} }}`;
}
