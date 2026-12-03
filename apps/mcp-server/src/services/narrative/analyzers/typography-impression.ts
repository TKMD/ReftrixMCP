// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Typography impression: the page's actual typefaces and sizes → `TypographyPersonality`
 * ページの実際の書体と文字サイズから `TypographyPersonality`（タイポグラフィの性格）を導く
 *
 * Vision を使えないときの WorldView のフォールバックが使う。以前は Phase 4 がタイポグラフィ抽出結果を
 * 渡さなかったため、どのページも既定値 `modern sans-serif / medium / subtle` になった
 * （2026-11-09、見た目の違う 2 サイトが同一文字列）。`TypographyExtractorService` が HTML と外部 CSS から
 * 取った書体・サイズ階層・行間から、見出しと本文の書体の種類、本文の大きさと行間による読みやすさ、
 * 見出しと本文の大きさの比による階層を決める。書体名はページ由来なので、文字種と長さを絞ってから使う。
 *
 * Used by the WorldView fallback when Vision is unavailable. Phase 4 never passed the typography
 * extraction, so every page got the default `modern sans-serif / medium / subtle` (2026-11-09: two
 * visually different sites, identical text). From the typefaces, size hierarchy and line heights the
 * `TypographyExtractorService` reads out of the HTML and external CSS, this derives the heading and
 * body typeface kinds, readability from body size and line height, and hierarchy from the
 * heading-to-body size ratio. Typeface names are page-supplied, so they are restricted in character
 * set and length before use.
 *
 * @module services/narrative/analyzers/typography-impression
 */

import type { TypographyPersonality } from "../types/narrative.types";
import type {
  FontFamily,
  TypographyExtractionResult,
} from "../../visual/typography-extractor.service";

// =============================================================================
// Helpers
// =============================================================================

export type TypefaceKind = "serif" | "sans" | "mono" | "display" | "script";

const KIND_LABEL: Readonly<Record<TypefaceKind, string>> = {
  serif: "classic serif",
  sans: "modern sans-serif",
  mono: "technical monospace",
  display: "display/decorative",
  script: "handwritten/script",
};

/**
 * 書体名からの種類（総称ファミリーが無いときの手がかり）。名前に "Serif" を含む書体（"Instrument Serif"
 * など）もセリフ体とする。"Sans Serif" は除く。
 * Kind hints by well-known family name; a name containing "Serif" ("Instrument Serif" etc.) is a
 * serif too, except "Sans Serif".
 */
const SERIF_NAMES =
  /(playfair|georgia|times|garamond|cormorant|baskerville|merriweather|lora|bodoni|didot|crimson|spectral|libre caslon|mincho|明朝|(?<!sans[ -]?)\bserif\b)/i;
const DISPLAY_NAMES =
  /(oswald|bebas|anton|impact|abril|alfa slab|bangers|monoton|poster|archivo black)/i;
const SCRIPT_NAMES =
  /(pacifico|caveat|dancing script|great vibes|sacramento|lobster|satisfy|handwrit)/i;
const MONO_NAMES = /(mono|courier|consolas|menlo|fira code|source code|jetbrains|ibm plex mono)/i;

const GENERIC_NAMES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-sans-serif",
  "ui-serif",
  "ui-monospace",
  "-apple-system",
  "blinkmacsystemfont",
  "inherit",
  "initial",
]);

/** 書体名を表示用に絞る: 文字・数字・空白・ピリオド・ハイフンのみ、最大 4 語・40 文字 */
function cleanFontName(name: string): string | null {
  const cleaned = name
    .replace(/[^\p{L}\p{N} .-]/gu, "")
    .split(/\s+/)
    .slice(0, 4)
    .join(" ")
    .slice(0, 40)
    .trim();
  const generic = GENERIC_NAMES.has(cleaned.toLowerCase());
  return cleaned.length < 2 || generic ? null : cleaned;
}

/** 種類の判定表: 先に当たったものを採る / Kind rules, first match wins */
const KIND_RULES: ReadonlyArray<{
  kind: TypefaceKind;
  names: RegExp;
  category: FontFamily["category"];
}> = [
  { kind: "script", names: SCRIPT_NAMES, category: "cursive" },
  { kind: "display", names: DISPLAY_NAMES, category: "display" },
  { kind: "mono", names: MONO_NAMES, category: "monospace" },
  { kind: "serif", names: SERIF_NAMES, category: "serif" },
];

function kindOf(family: FontFamily): TypefaceKind {
  const rule = KIND_RULES.find(
    (r) => r.names.test(family.primary) || family.category === r.category
  );
  return rule?.kind ?? "sans";
}

/** CSS の長さの値として読む最大長 / Max length of a CSS length value that is parsed */
const LENGTH_VALUE_MAX_CHARS = 64;

/**
 * 長さ（px）を読む。rem / em は 16px 換算。clamp / min / max は含まれる数値の最大を取る。
 * `vw` や `%` だけで決まらないものは null。
 * Parses a length to px (rem / em at 16px; clamp / min / max take the largest term); null when only
 * viewport or percentage units are present.
 */
export function parseLengthPx(value: string | undefined): number | null {
  if (!value) return null;
  // ページ由来の値。長さの値に 64 文字を超える意味は無いので切り、数値は曖昧さの無い形で読む（ReDoS 回避）
  // Page-supplied: cut to 64 chars and use an unambiguous number pattern (no polynomial backtracking)
  const text = value.slice(0, LENGTH_VALUE_MAX_CHARS);
  const re = /(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(px|rem|em)\b/gi;
  const pxs: number[] = [];
  let m: RegExpExecArray | null;
  while (pxs.length < 6 && (m = re.exec(text)) !== null) {
    const num = parseFloat(m[1] as string);
    if (Number.isFinite(num) && num > 0)
      pxs.push((m[2] as string).toLowerCase() === "px" ? num : num * 16);
  }
  return pxs.length > 0 ? Math.max(...pxs) : null;
}

/** 行間を倍率で読む（単位なし = 倍率、px / rem は本文サイズで割る）/ Line height as a ratio */
function lineHeightRatio(value: string | undefined, fontPx: number | null): number | null {
  if (!value) return null;
  const v = value.slice(0, LENGTH_VALUE_MAX_CHARS).trim().toLowerCase();
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v)) {
    const r = parseFloat(v);
    return Number.isFinite(r) && r > 0 ? r : null;
  }
  const px = parseLengthPx(v);
  return px !== null && fontPx !== null && fontPx > 0 ? px / fontPx : null;
}

const HEADING_SELECTOR = /^(?:h[1-6]\b|[.#]?(?:title|heading|hero|headline))/i;
const BODY_SELECTOR = /^(?:html\b|body\b|:root\b|p\b|\*)/i;

function pickFamily(families: readonly FontFamily[], matches: RegExp): FontFamily | undefined {
  return families.find((f) => matches.test(f.selector.trim()) && f.primary.length > 0);
}

/**
 * 書体を宣言していない値: 解決されていない CSS 変数（`var(--x)`）と CSS 全体のキーワード。
 * これらは飛ばし、次に宣言された書体を使う（見出しが分からなければ最初の書体に戻る）。
 * Values that declare no typeface: an unresolved CSS variable (`var(--x)`) and the CSS-wide
 * keywords. They are skipped and the next declared face is used (an unknown heading falls back to
 * the first declared face).
 */
const NOT_A_TYPEFACE = /^\s*(?:var\s*\(|(?:inherit|initial|unset|revert|revert-layer)\s*$)/i;

function declaredFamilies(typography: TypographyExtractionResult | undefined): FontFamily[] {
  return (
    typography?.fontFamilies.filter(
      (f) => f.primary.length > 0 && !NOT_A_TYPEFACE.test(f.primary)
    ) ?? []
  );
}

// =============================================================================
// Style / 書体の文面
// =============================================================================

function named(kind: TypefaceKind, name: string | null): string {
  return `${KIND_LABEL[kind]}${name ? ` (${name})` : ""}`;
}

/** 見出しと本文の書体の文面。同じなら 1 つにまとめる / Heading and body text; one phrase when equal */
function styleText(heading: FontFamily, body: FontFamily): string {
  const headKind = kindOf(heading);
  const bodyKind = kindOf(body);
  const bodyText = named(bodyKind, cleanFontName(body.primary));
  const same = headKind === bodyKind && heading.primary === body.primary;
  return same
    ? `${bodyText} typography`
    : `${named(headKind, cleanFontName(heading.primary))} headings with ${bodyText} body`;
}

// =============================================================================
// Readability and hierarchy / 読みやすさと階層
// =============================================================================

function bodySizePx(typography: TypographyExtractionResult): number | null {
  const bodyStyle = typography.styles.find(
    (s) => BODY_SELECTOR.test(s.selector.trim()) && s.fontSize
  );
  return parseLengthPx(typography.fontSizeHierarchy.body) ?? parseLengthPx(bodyStyle?.fontSize);
}

function bodyLineHeight(
  typography: TypographyExtractionResult,
  bodyPx: number | null
): number | null {
  const bodyStyle = typography.styles.find(
    (s) => BODY_SELECTOR.test(s.selector.trim()) && s.lineHeight
  );
  return lineHeightRatio(bodyStyle?.lineHeight, bodyPx);
}

/** 本文の大きさと行間から読みやすさを決める / Readability from body size and line height */
function readabilityOf(
  bodyPx: number | null,
  lh: number | null
): TypographyPersonality["readability"] {
  const small = bodyPx !== null && bodyPx < 14;
  const tight = lh !== null && lh < 1.3;
  if (small || tight) return "low";
  const sizeOk = bodyPx !== null && bodyPx >= 16;
  const lhOk = lh === null || lh >= 1.5;
  return sizeOk && lhOk ? "high" : "medium";
}

/** 見出しと本文の大きさの比、取れなければ段階の数・スケール比から階層を決める */
function hierarchyOf(
  typography: TypographyExtractionResult,
  bodyPx: number | null
): TypographyPersonality["hierarchy"] {
  const h1Px =
    parseLengthPx(typography.fontSizeHierarchy.h1) ??
    parseLengthPx(typography.fontSizeHierarchy.h2);
  if (h1Px !== null && bodyPx !== null && bodyPx > 0) return hierarchyFromRatio(h1Px / bodyPx);
  const sizes = new Set(typography.styles.map((s) => s.fontSize).filter(Boolean));
  if ((typography.scaleRatio ?? 0) >= 1.2 || sizes.size >= 5) return "clear";
  return sizes.size > 0 && sizes.size <= 2 ? "flat" : "subtle";
}

function hierarchyFromRatio(ratio: number): TypographyPersonality["hierarchy"] {
  if (ratio >= 2.2) return "clear";
  return ratio <= 1.4 ? "flat" : "subtle";
}

// =============================================================================
// Main
// =============================================================================

/**
 * 抽出済みのタイポグラフィから性格を作る。書体が 1 つも取れなければ null（呼び出し側が既定値を使う）。
 * Builds the personality from extracted typography; null when no typeface was found (the caller
 * keeps its default).
 */
export function describeTypography(
  typography: TypographyExtractionResult | undefined
): TypographyPersonality | null {
  const families = declaredFamilies(typography);
  if (!typography || families.length === 0) return null;
  const first = families[0] as FontFamily;
  const heading = pickFamily(families, HEADING_SELECTOR) ?? first;
  const body = pickFamily(families, BODY_SELECTOR) ?? first;
  const bodyPx = bodySizePx(typography);
  return {
    style: styleText(heading, body),
    readability: readabilityOf(bodyPx, bodyLineHeight(typography, bodyPx)),
    hierarchy: hierarchyOf(typography, bodyPx),
  };
}

/** ムード判断用の見出しの書体の種類 / The heading typeface kind, for mood heuristics */
export function headingKind(
  typography: TypographyExtractionResult | undefined
): TypefaceKind | null {
  const families = declaredFamilies(typography);
  const heading = pickFamily(families, HEADING_SELECTOR) ?? families[0];
  return heading ? kindOf(heading) : null;
}
