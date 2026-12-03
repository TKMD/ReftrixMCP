// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Palette impression: the page's actual colours → `ColorImpression`
 * ページの実際の色から `ColorImpression`（色彩印象）を導く
 *
 * Vision を使えないときの WorldView のフォールバックが使う。以前は CSS 変数の値を
 * `includes("blue")` / `includes("#0")` で部分一致していただけで、CSS 変数を持たないページは全部
 * `neutral and balanced` になった（2026-11-09、見た目の違う 2 サイトが同一文字列）。ここでは次の順に
 * 実際の色を集める:
 *   1. スクリーンショットから決定論的に抽出した色とテーマ（`visualFeatures`、描画された色そのもの）
 *   2. 無ければ、CSS 変数のうち色と分かる値と、HTML / 外部 CSS の色宣言（出現数で重み付け）
 * 色は HSL に直して色相の族・明度・彩度で語り、配色の調和（補色・類似色など）も色相の関係から決める。
 * 出力の文字列に入るのは検証済みの `#rrggbb` と固定の語彙だけで、ページ由来の文字列は入らない。
 *
 * Used by the WorldView fallback when Vision is unavailable. It used to substring-match CSS custom
 * property values, so any page without such variables got `neutral and balanced` (2026-11-09: two
 * visually different sites, identical text). Colours are now gathered from, in order, the
 * deterministic screenshot extraction (`visualFeatures`, the rendered colours themselves), else the
 * colour-valued CSS variables and the colour declarations in the HTML / external CSS (weighted by
 * frequency). They are described by hue family, lightness and saturation; harmony comes from hue
 * relationships. The output contains only validated `#rrggbb` values and a fixed vocabulary, never
 * page-supplied strings.
 *
 * @module services/narrative/analyzers/palette-impression
 */

import type { ColorImpression } from "../types/narrative.types";
import type { CSSVariableExtractionResult } from "../../visual/css-variable-extractor.service";
import type { VisualFeatures } from "../../../tools/page/output.schemas";
import { rgbToHex, rgbToHsl, hslToRgb } from "../../../utils/color";

// =============================================================================
// Types
// =============================================================================

/** 色の役割。surface = 面（背景）、ink = 文字・線・塗り、accent = スクショ抽出のアクセント */
type ColorRole = "surface" | "ink" | "accent";

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface WeightedColor extends Rgb {
  hex: string; // #rrggbb（小文字）
  weight: number;
  role: ColorRole;
}

type Theme = "light" | "dark" | "mixed";

/** 集めた色 / The gathered colours */
export interface CollectedPalette {
  colors: WeightedColor[];
  /** 面の明暗。分からなければ undefined */
  theme: Theme | undefined;
  source: "screenshot" | "css" | "none";
}

export interface PaletteInput {
  visualFeatures?: VisualFeatures | undefined;
  cssVariables?: CSSVariableExtractionResult | undefined;
  /** HTML（`<style>` とインラインスタイルを含む）/ HTML, with `<style>` and inline styles */
  html?: string | undefined;
  /** 外部 CSS / External CSS */
  externalCss?: string | undefined;
}

/** 色相の族 / Hue families */
export type HueFamily = "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink";

interface Hsl {
  h: number; // 0-360
  s: number; // 0-1
  l: number; // 0-1
}

interface Analyzed {
  c: WeightedColor;
  hsl: Hsl;
}

// =============================================================================
// Limits / 上限
// =============================================================================

/** 走査する CSS / HTML の最大長（文字）。巨大ページで時間を使わない */
const MAX_SCAN_CHARS = 600_000;
/** 1 回の走査で見る宣言の最大数 */
const MAX_DECLARATIONS = 8_000;
/** 集める色の種類の最大数（重みの小さいものを捨てる）*/
const MAX_DISTINCT_COLORS = 64;

// =============================================================================
// Colour parsing / 色の解釈
// =============================================================================

const NAMED_COLOR_TABLE: Readonly<Record<string, readonly [number, number, number]>> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  orange: [255, 165, 0],
  purple: [128, 0, 128],
  pink: [255, 192, 203],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  navy: [0, 0, 128],
  teal: [0, 128, 128],
  maroon: [128, 0, 0],
  gold: [255, 215, 0],
  crimson: [220, 20, 60],
  tomato: [255, 99, 71],
  coral: [255, 127, 80],
  indigo: [75, 0, 130],
  violet: [238, 130, 238],
  magenta: [255, 0, 255],
  cyan: [0, 255, 255],
  lime: [0, 255, 0],
  olive: [128, 128, 0],
  silver: [192, 192, 192],
  beige: [245, 245, 220],
  ivory: [255, 255, 240],
};

/** Map にする: ページ由来の文字列（"constructor" など）で Object.prototype を引かない */
/** A Map, so page-supplied strings such as "constructor" never reach Object.prototype */
const NAMED_COLORS: ReadonlyMap<string, readonly [number, number, number]> = new Map(
  Object.entries(NAMED_COLOR_TABLE)
);

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toRgb(r: number, g: number, b: number): Rgb | null {
  return [r, g, b].every(Number.isFinite)
    ? { r: clampByte(r), g: clampByte(g), b: clampByte(b) }
    : null;
}

/** アルファ（0-1）。無い・解釈できないときは 1 / Alpha 0-1; 1 when absent or unreadable */
function parseAlpha(token: string | undefined): number {
  if (token === undefined) return 1;
  const t = token.trim();
  const v = t.endsWith("%") ? parseFloat(t) / 100 : parseFloat(t);
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

const HEX_COLOR = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/;
const FUNCTION_COLOR = /^(rgba?|hsla?)\(\s*([^)]{1,60})\)$/;

/** `#rgb` `#rgba` `#rrggbb` `#rrggbbaa`（アルファ 0 は透明として null）/ hex forms; alpha 0 → null */
function parseHex(v: string): Rgb | null {
  const digits = HEX_COLOR.exec(v)?.[1];
  if (!digits) return null;
  const full = digits.length <= 4 ? [...digits].map((c) => c + c).join("") : digits;
  if (full.length === 8 && parseInt(full.slice(6, 8), 16) === 0) return null;
  return toRgb(
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16)
  );
}

function rgbChannel(p: string): number {
  return p.endsWith("%") ? (parseFloat(p) / 100) * 255 : parseFloat(p);
}

function hslToRgbSafe(h: number, s: number, l: number): Rgb | null {
  if (![h, s, l].every(Number.isFinite)) return null;
  const rgb = hslToRgb(((h % 360) + 360) % 360, clampPercent(s), clampPercent(l));
  return toRgb(rgb.r, rgb.g, rgb.b);
}

function clampPercent(n: number): number {
  return Math.max(0, Math.min(100, n));
}

/** `rgb()` `rgba()` `hsl()` `hsla()`（カンマ・空白・スラッシュ区切り）/ functional notations */
function parseFunctional(v: string): Rgb | null {
  const m = FUNCTION_COLOR.exec(v);
  const kind = m?.[1];
  const body = m?.[2];
  if (!kind || !body) return null;
  const p = body.split(/[\s,/]+/).filter((x) => x.length > 0);
  if (p.length < 3 || parseAlpha(p[3]) === 0) return null;
  return kind.startsWith("rgb")
    ? toRgb(rgbChannel(p[0] as string), rgbChannel(p[1] as string), rgbChannel(p[2] as string))
    : hslToRgbSafe(
        parseFloat(p[0] as string),
        parseFloat(p[1] as string),
        parseFloat(p[2] as string)
      );
}

/**
 * CSS の色 1 つを RGB にする。解釈できない・透明なものは null。
 * Parses one CSS colour to RGB; null for unparseable or fully transparent values.
 */
export function parseCssColor(value: string): Rgb | null {
  const v = value.trim().toLowerCase();
  if (v.length === 0 || v.length > 80) return null;
  const named = NAMED_COLORS.get(v);
  if (named) return { r: named[0], g: named[1], b: named[2] };
  return parseHex(v) ?? parseFunctional(v);
}

// =============================================================================
// Gathering: rendered colours / スクリーンショットの色
// =============================================================================

function makeColor(rgb: Rgb, weight: number, role: ColorRole): WeightedColor {
  return {
    hex: rgbToHex(rgb.r, rgb.g, rgb.b).toLowerCase(),
    r: rgb.r,
    g: rgb.g,
    b: rgb.b,
    weight,
    role,
  };
}

/** 色文字列の並びから色を作る。重みと役割は添字から決める / Builds colours from strings by index */
function colorsFromList(
  list: readonly string[],
  weightAt: (i: number) => number,
  roleAt: (i: number) => ColorRole
): WeightedColor[] {
  const out: WeightedColor[] = [];
  list.forEach((text, i) => {
    const rgb = parseCssColor(text);
    if (rgb) out.push(makeColor(rgb, weightAt(i), roleAt(i)));
  });
  return out;
}

const firstIsSurface = (i: number): ColorRole => (i === 0 ? "surface" : "ink");

/** 占有率つきのパレット、無ければ支配色 / The palette with shares, else the dominant colours */
function renderedBase(vf: VisualFeatures): WeightedColor[] {
  const palette = vf.colors?.palette ?? [];
  const fromPalette = colorsFromList(
    palette.map((item) => item.color),
    (i) => Math.max(0.1, palette[i]?.percentage ?? 0),
    firstIsSurface
  );
  if (fromPalette.length > 0) return fromPalette;
  return colorsFromList(vf.colors?.dominant ?? [], (i) => Math.max(1, 30 - i * 8), firstIsSurface);
}

/** スクリーンショットから決定論的に抽出された色（描画された色）/ Rendered colours */
function fromVisualFeatures(
  vf: VisualFeatures | undefined
): { colors: WeightedColor[]; theme: Theme | undefined } | null {
  if (!vf) return null;
  const accents = colorsFromList(
    vf.colors?.accent ?? [],
    (i) => Math.max(2, 10 - i * 2),
    () => "accent"
  );
  const colors = [...renderedBase(vf), ...accents];
  return colors.length > 0 ? { colors, theme: vf.theme?.type } : null;
}

// =============================================================================
// Gathering: CSS / CSS から集める
// =============================================================================

const BORDER_PROPERTY = /^border(-(top|right|bottom|left))?(-color)?$/;
const INK_PROPERTIES: ReadonlySet<string> = new Set(["fill", "stroke", "outline-color"]);
const PROPERTY_ROLES: ReadonlyMap<string, { role: ColorRole; weight: number }> = new Map([
  ["background", { role: "surface", weight: 3 }],
  ["background-color", { role: "surface", weight: 3 }],
  ["color", { role: "ink", weight: 1.5 }],
]);

/** 色を持つ CSS プロパティ → 役割と重み / Colour-bearing CSS properties → role and weight */
function propertyRole(prop: string): { role: ColorRole; weight: number } | null {
  const known = PROPERTY_ROLES.get(prop);
  if (known) return known;
  return INK_PROPERTIES.has(prop) || BORDER_PROPERTY.test(prop) ? { role: "ink", weight: 1 } : null;
}

/** html / body / :root / * だけのセレクタか（ページ全体の面と文字色）/ Page-wide selector? */
function isPageWideSelector(selector: string): boolean {
  return /^(?:html|body|:root|\*)(?:\s*,\s*(?:html|body|:root|\*))*$/i.test(selector.trim());
}

/** 値の中の色トークン（最大 12 語を見て、解釈できた最初の 3 つ）/ Colour tokens in a value */
const COLOR_TOKEN = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(\s*[^)]{1,60}\)|\b[a-z]{3,10}\b/gi;

function parsedTokens(value: string): Rgb[] {
  COLOR_TOKEN.lastIndex = 0;
  const found: Rgb[] = [];
  let looked = 0;
  let t: RegExpExecArray | null;
  while (looked < 12 && found.length < 3 && (t = COLOR_TOKEN.exec(value)) !== null) {
    looked++;
    const rgb = parseCssColor(t[0]);
    if (rgb) found.push(rgb);
  }
  return found;
}

function declarationColors(prop: string, value: string, pageWide: boolean): WeightedColor[] {
  const meta = propertyRole(prop);
  if (!meta) return [];
  const weight = meta.weight * (pageWide ? 4 : 1);
  return parsedTokens(value).map((rgb) => makeColor(rgb, weight, meta.role));
}

/** `a: b; c: d` を宣言に分けて色を拾う / Splits a declaration list and collects colours */
function scanDeclarationList(
  list: string,
  pageWide: boolean,
  into: WeightedColor[],
  counter: { n: number }
): void {
  for (const decl of list.split(";")) {
    if (counter.n >= MAX_DECLARATIONS) return;
    const colon = decl.indexOf(":");
    if (colon <= 0 || colon > 40) continue;
    counter.n++;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    into.push(...declarationColors(prop, decl.slice(colon + 1, colon + 201), pageWide));
  }
}

/** `{` の手前から、直前の区切りまでのセレクタ（`<style>` の `>` より後ろだけ）*/
function selectorBefore(scan: string, open: number): string {
  const boundary = Math.max(
    scan.lastIndexOf("}", open),
    scan.lastIndexOf("{", open - 1),
    scan.lastIndexOf(";", open)
  );
  const raw = scan.slice(Math.max(boundary + 1, open - 300), open);
  return raw.slice(raw.lastIndexOf(">") + 1);
}

/**
 * `{}` の規則を線形に走査する（正規表現の多項式バックトラックを避ける）。@media などの入れ物は
 * 中の規則を次の周回で読む。
 * Scans `{}` rules linearly (no polynomial regex backtracking); containers such as `@media` are
 * entered and their inner rules read on the next turn.
 */
function scanRules(scan: string, into: WeightedColor[], counter: { n: number }): void {
  let i = 0;
  // 見つけた `}` を覚え、入れ子の `{` が続いても先を読み直さない（線形、INV-NARRATIVE-CSS-TIME-BOUND-001）
  // Remember the found `}` so a run of nested `{` does not re-scan ahead (linear)
  let knownClose = -1;
  while (i < scan.length && counter.n < MAX_DECLARATIONS) {
    const open = scan.indexOf("{", i);
    if (open < 0) return;
    const close = knownClose > open ? knownClose : scan.indexOf("}", open + 1);
    if (close < 0) return;
    knownClose = close;
    const nested = scan.indexOf("{", open + 1);
    if (nested !== -1 && nested < close) {
      i = nested;
      continue;
    }
    const pageWide = isPageWideSelector(selectorBefore(scan, open));
    scanDeclarationList(scan.slice(open + 1, close), pageWide, into, counter);
    i = close + 1;
  }
}

const INLINE_STYLE = /\sstyle\s*=\s*"([^"]{0,2000})"/gi;

function scanInlineStyles(scan: string, into: WeightedColor[], counter: { n: number }): void {
  INLINE_STYLE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while (counter.n < MAX_DECLARATIONS && (m = INLINE_STYLE.exec(scan)) !== null) {
    scanDeclarationList(m[1] ?? "", false, into, counter);
  }
}

/**
 * CSS / HTML テキストの色宣言を数える。html / body / :root の宣言は重みを上げる。HTML のインライン
 * スタイルも拾う。
 * Counts colour declarations in CSS / HTML text; html / body / :root declarations weigh more, and
 * inline `style` attributes are read too.
 */
function scanColorDeclarations(text: string, into: WeightedColor[]): void {
  const scan = text.slice(0, MAX_SCAN_CHARS);
  const counter = { n: 0 };
  scanRules(scan, into, counter);
  scanInlineStyles(scan, into, counter);
}

/** CSS 変数のうち色と分かる値 / Colour-valued CSS custom properties */
function variableColors(vars: CSSVariableExtractionResult | undefined): WeightedColor[] {
  const found: WeightedColor[] = [];
  for (const v of vars?.variables ?? []) {
    const rgb = v.category === "color" ? parseCssColor(v.value) : null;
    if (rgb) found.push(makeColor(rgb, 2, "ink"));
  }
  return found;
}

/** 同じ色を足し合わせ、重みの小さいものを捨てる / Merges equal colours, keeps the heaviest */
function mergeColors(colors: WeightedColor[]): WeightedColor[] {
  const byKey = new Map<string, WeightedColor>();
  for (const c of colors) {
    const key = `${c.hex}|${c.role}`;
    const hit = byKey.get(key);
    if (hit) hit.weight += c.weight;
    else byKey.set(key, { ...c });
  }
  return [...byKey.values()].sort((a, b) => b.weight - a.weight).slice(0, MAX_DISTINCT_COLORS);
}

function hslOf(c: Rgb): Hsl {
  const hsl = rgbToHsl(c.r, c.g, c.b);
  return { h: hsl.h, s: hsl.s / 100, l: hsl.l / 100 };
}

/** 面（background）の重み付き平均の明るさから明暗を決める / Theme from the surface colours */
function themeFromSurfaces(colors: WeightedColor[]): Theme | undefined {
  const surfaces = colors.filter((c) => c.role === "surface");
  const base = surfaces.length > 0 ? surfaces : colors;
  const weight = base.reduce((sum, c) => sum + c.weight, 0);
  if (weight <= 0) return undefined;
  const mean = base.reduce((sum, c) => sum + hslOf(c).l * c.weight, 0) / weight;
  return themeOfLightness(mean);
}

function themeOfLightness(l: number): Theme {
  if (l < 0.35) return "dark";
  return l > 0.65 ? "light" : "mixed";
}

/**
 * 実際の色を集める。スクリーンショットの抽出があればそれを優先し、無ければ CSS から集める。
 * Gathers the actual colours: the screenshot extraction when present, else CSS.
 */
export function collectPaletteColors(input: PaletteInput): CollectedPalette {
  const rendered = fromVisualFeatures(input.visualFeatures);
  if (rendered) {
    return { colors: mergeColors(rendered.colors), theme: rendered.theme, source: "screenshot" };
  }
  const found = variableColors(input.cssVariables);
  scanColorDeclarations(input.html ?? "", found);
  scanColorDeclarations(input.externalCss ?? "", found);
  if (found.length === 0) return { colors: [], theme: undefined, source: "none" };
  const colors = mergeColors(found);
  return { colors, theme: themeFromSurfaces(colors), source: "css" };
}

// =============================================================================
// Describing / 語る
// =============================================================================

/**
 * 無彩色として扱うか。黒・白・灰に加え、ほぼ黒・ほぼ白に見える低彩度の色（本文の濃い紫がかった黒、
 * クリーム色の背景など）も含める。これらは配色の個性ではなく文字と地の色だから。
 * Whether to treat as achromatic: black, white and gray, plus low-saturation colours that read as
 * near-black or near-white (a purple-tinged body text, a cream background) since they are text and
 * ground rather than the palette's character.
 */
function isNeutral(hsl: Hsl): boolean {
  const extreme = hsl.l < 0.08 || hsl.l > 0.95;
  const tintedEdge = hsl.s < 0.45 && (hsl.l < 0.22 || hsl.l > 0.88);
  return hsl.s < 0.12 || extreme || tintedEdge;
}

/** 色相（度）→ 族の上限 / Upper hue bound (degrees) → family */
const HUE_BANDS: ReadonlyArray<readonly [number, HueFamily]> = [
  [15, "red"],
  [45, "orange"],
  [70, "yellow"],
  [165, "green"],
  [200, "teal"],
  [255, "blue"],
  [290, "purple"],
  [345, "pink"],
];

export function hueFamilyOf(h: number): HueFamily {
  const hue = ((h % 360) + 360) % 360;
  return HUE_BANDS.find(([upper]) => hue < upper)?.[1] ?? "red";
}

const FAMILY_EMOTION: Readonly<Record<HueFamily, string>> = {
  red: "passion",
  orange: "energy",
  yellow: "optimism",
  green: "growth",
  teal: "calm",
  blue: "trust",
  purple: "creativity",
  pink: "playfulness",
};

function toneWord(hsl: Hsl): string {
  if (hsl.l < 0.25) return "deep";
  if (hsl.l > 0.8 && hsl.s < 0.7) return "pale";
  if (hsl.s > 0.7 && hsl.l >= 0.35 && hsl.l <= 0.7) return "vivid";
  return hsl.s < 0.35 ? "muted" : "";
}

function neutralName(hsl: Hsl): string {
  if (hsl.l < 0.25) return "near-black";
  return hsl.l > 0.85 ? "near-white" : "gray";
}

function describeColor(x: Analyzed): string {
  const tone = toneWord(x.hsl);
  return `${tone ? `${tone} ` : ""}${hueFamilyOf(x.hsl.h)} (${x.c.hex})`;
}

/** 色相の間の角度差（0-180）/ Angular difference between two hues (0-180) */
function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** 基準色相から見た各色相の角度差 / Distance of each hue from the first */
function spreadsFrom(base: number, hues: readonly number[]): number[] {
  return hues.map((h) => hueDistance(base, h));
}

const within = (value: number, target: number, tolerance: number): boolean =>
  Math.abs(value - target) <= tolerance;

/** 重みのある色相の関係から配色の調和を決める / Harmony from the weighted hue relationships */
function classifyHarmony(hues: readonly number[]): ColorImpression["harmony"] {
  if (hues.length <= 1) return "monochromatic";
  const base = hues[0] as number;
  const d = spreadsFrom(base, hues.slice(1));
  if (Math.max(...d) <= 25) return "monochromatic";
  if (hues.every((a) => hues.every((b) => hueDistance(a, b) <= 65))) return "analogous";
  if (d.every((x) => within(x, 180, 30))) return "complementary";
  if (d.filter((x) => within(x, 150, 20)).length >= 2) return "split-complementary";
  if (d.filter((x) => within(x, 120, 25)).length >= 2) return "triadic";
  return "mixed";
}

function harmonyOf(chromatic: Array<{ hue: number; weight: number }>): ColorImpression["harmony"] {
  const total = chromatic.reduce((s, c) => s + c.weight, 0);
  if (total <= 0) return "monochromatic";
  // 重みの 8% 未満の色は調和の判断に使わない / ignore hues under 8% of the weight
  return classifyHarmony(chromatic.filter((c) => c.weight / total >= 0.08).map((c) => c.hue));
}

/** 面の色の濃淡にすぎない（同じ族で明度が近い）彩色か / A tint of the surface colour? */
function isTintOfSurface(x: Analyzed, surface: Analyzed): boolean {
  const surfaceFamily = isNeutral(surface.hsl) ? null : hueFamilyOf(surface.hsl.h);
  return hueFamilyOf(x.hsl.h) === surfaceFamily && Math.abs(x.hsl.l - surface.hsl.l) < 0.3;
}

/** 族ごとに、面の濃淡ではない最も目立つ彩色を選ぶ / The most prominent chromatic colour per family */
function bestPerFamily(
  chromatic: Analyzed[],
  surface: Analyzed
): Array<{ x: Analyzed; score: number }> {
  const byFamily = new Map<HueFamily, { x: Analyzed; score: number }>();
  for (const x of chromatic) {
    if (x === surface || isTintOfSurface(x, surface)) continue;
    const family = hueFamilyOf(x.hsl.h);
    const score = x.c.weight * (0.3 + x.hsl.s);
    if (score > (byFamily.get(family)?.score ?? 0)) byFamily.set(family, { x, score });
  }
  return [...byFamily.values()].sort((a, b) => b.score - a.score);
}

/** 色の濃淡違いではない、色相の族ごとの最大の彩色（最大 2 つ）/ Up to 2 distinct accent colours */
function pickAccents(chromatic: Analyzed[], surface: Analyzed): Analyzed[] {
  const ranked = bestPerFamily(chromatic, surface);
  const top = ranked[0]?.score ?? 0;
  return ranked
    .filter((a) => a.score >= top * 0.15)
    .slice(0, 2)
    .map((a) => a.x);
}

/** 重みが最大の面（無ければ全体で最大）/ The heaviest surface colour (else the heaviest colour) */
function pickSurface(all: Analyzed[]): Analyzed {
  const surfaces = all.filter((x) => x.c.role === "surface");
  return (surfaces.length > 0 ? surfaces : all)[0] as Analyzed;
}

/** "overall" の最大長 / Max length of the overall text */
const OVERALL_MAX_CHARS = 180;

function overallText(
  theme: Theme,
  surface: Analyzed,
  accents: Analyzed[],
  hasChroma: boolean,
  second: Analyzed | undefined
): string {
  if (!hasChroma) {
    const hexes = [surface.c.hex, second?.c.hex].filter((h): h is string => h !== undefined);
    return `${theme} theme with a monochrome palette (${hexes.join(", ")})`;
  }
  const base = isNeutral(surface.hsl)
    ? `${neutralName(surface.hsl)} (${surface.c.hex})`
    : describeColor(surface);
  const accentText =
    accents.length > 0 ? ` with ${accents.map(describeColor).join(" and ")} accents` : "";
  return `${theme} theme on ${base}${accentText}`.slice(0, OVERALL_MAX_CHARS).trimEnd();
}

/** 感情: アクセントの族が主、無ければ面の族、無彩色なら明暗で / emotion: accent, else surface, else theme */
function emotionOf(lead: HueFamily | null, theme: Theme): string {
  if (lead) return FAMILY_EMOTION[lead];
  if (theme === "dark") return "elegance";
  return theme === "light" ? "clarity" : "neutral";
}

/**
 * 集めた色から `ColorImpression` を作る。色が無ければ null（呼び出し側が既定値を使う）。
 * Builds a `ColorImpression`; null when there are no colours (the caller keeps its default).
 */
export function describePalette(palette: CollectedPalette): ColorImpression | null {
  if (palette.colors.length === 0) return null;
  const all: Analyzed[] = palette.colors.map((c) => ({ c, hsl: hslOf(c) }));
  const surface = pickSurface(all);
  const chromatic = all.filter((x) => !isNeutral(x.hsl));
  const accents = pickAccents(chromatic, surface);
  const theme = palette.theme ?? themeOfLightness(surface.hsl.l);

  const surfaceFamily = isNeutral(surface.hsl) ? null : hueFamilyOf(surface.hsl.h);
  const accentFamily = accents[0] ? hueFamilyOf(accents[0].hsl.h) : null;
  const second = all.find((x) => x !== surface);

  return {
    overall: overallText(theme, surface, accents, chromatic.length > 0, second),
    dominantEmotion: emotionOf(accentFamily ?? surfaceFamily, theme),
    harmony: harmonyOf(
      chromatic.map((x) => ({ hue: x.hsl.h, weight: x.c.weight * (0.3 + x.hsl.s) }))
    ),
  };
}
