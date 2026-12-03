// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション候補の選別（ADR-0056 Amendment 2）。
 *
 * - 汎用のクラス語（block / container / wrapper / module / component）は候補にしない。
 * - 実測（Phase 0）があるときは、ページ全体を包む要素を幅の広い子に分けた「視覚的なブロック」も
 *   候補にする（ページの高さ規模の要素だけを分け、通常のセクションの中は分けない）。
 * - 親子の重複は「他の候補を 2 つ以上含む要素は落とす」で解く（子が縦に積まれ、親の高さの多くを
 *   覆うときだけ。header / footer / nav は中を分けない）。
 * - 分けられずに 1 つの要素になった大きなブロック（ビューポートの 1.5 倍以上）は、背景色の変化か
 *   見出し行で帯に分ける（`splitInnerBands`、ADR-0056 Amendment 6）。
 *
 * Section candidate selection (ADR-0056 Amendment 2).
 * - Generic class words (block / container / wrapper / module / component) are not candidates.
 * - With measured geometry (Phase 0), page-scale wrappers are split into their wide children
 *   ("visual blocks"), which become candidates too; ordinary sections are never split.
 * - Parent/child duplicates are resolved by dropping an element that contains two or more other
 *   candidates (only when those are stacked vertically and cover most of the parent; header /
 *   footer / nav are never split).
 * - A visual block that stays one element and is at least 1.5 viewports tall is split into bands
 *   at background-colour changes or heading rows (`splitInnerBands`, ADR-0056 Amendment 6).
 *
 * @module @reftrixmcp/webdesign-core/section-detector/candidates
 */

import type * as cheerio from "cheerio";
import type { MeasuredRect, SectionMeasuredGeometry } from "../types/section.types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CheerioAnyElement = cheerio.Cheerio<any>;
type CheerioAPI = cheerio.CheerioAPI;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DomNode = any;

// =========================================
// 定数 / Constants
// =========================================

/** 実測にビューポートが無いときの既定 / Viewport assumed when the measurement has none */
export const DEFAULT_MEASURED_VIEWPORT = { width: 1920, height: 1080 } as const;

/** セクションの根の最小幅（ビューポート幅の割合）/ Min section-root width (share of viewport) */
export const SECTION_MIN_WIDTH_RATIO = 0.5;

/** セクションの根の最小の高さ（px）/ Min section-root height (px) */
export const SECTION_MIN_HEIGHT_PX = 40;

/**
 * この高さ（ビューポートの高さの倍数）を超える要素だけを「ページ全体の wrapper」として子に分ける。
 * Only elements taller than this many viewport heights are split as page wrappers.
 */
export const PAGE_WRAPPER_MIN_VIEWPORTS = 2;

/**
 * 文書の高さのこの割合以上を覆う要素も（ビューポートの 2 倍以下でも）ページの wrapper とみなす。
 * Elements covering at least this share of the document height are page wrappers too.
 */
export const PAGE_WRAPPER_MIN_DOCUMENT_SHARE = 0.9;

/**
 * wrapper の子とみなす最小の高さ（ビューポートの高さの割合）。この高さ以上の子が 2 つ以上
 * 無ければ wrapper ではない（見出し行と本文の 2 段だけのセクションを分けない）。
 * Min height (share of viewport height) of a wrapper child; a wrapper needs at least two such
 * children (a section made of a heading row and a body is not split).
 */
export const WRAPPER_CHILD_MIN_HEIGHT_RATIO = 0.25;

/** 子が親の高さを覆う割合の下限（wrapper とみなす）/ Min share of the parent covered by children */
export const WRAPPER_MIN_COVERAGE = 0.6;

/**
 * 2 つの帯の重なりが小さい方の高さに対してこの割合を超えたら「重なっている」とみなす。
 * Two bands overlap when the overlap exceeds this share of the smaller height.
 */
export const BAND_OVERLAP_RATIO = 0.5;

/** セクションにならない要素 / Elements that are never sections */
export const NON_SECTION_TAGS = new Set([
  "html",
  "head",
  "body",
  "script",
  "style",
  "link",
  "meta",
  "title",
  "base",
  "noscript",
  "template",
  "svg",
  "path",
  "img",
  "picture",
  "source",
  "video",
  "audio",
  "iframe",
  "canvas",
  "input",
  "button",
  "select",
  "textarea",
  "option",
  "label",
  "a",
  "span",
  "br",
  "hr",
  "li",
  "dt",
  "dd",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

/** 中を分けないランドマーク / Landmarks that are never split */
const ATOMIC_TAGS = new Set(["header", "footer", "nav"]);
const ATOMIC_ROLES = new Set(["banner", "contentinfo", "navigation"]);

// =========================================
// 実測の参照 / Measured geometry lookup
// =========================================

/** 実測のビューポート / Viewport of a measurement */
export function measuredViewport(geometry: SectionMeasuredGeometry): {
  width: number;
  height: number;
} {
  const vp = geometry.viewport;
  if (
    vp &&
    Number.isFinite(vp.width) &&
    Number.isFinite(vp.height) &&
    vp.width > 0 &&
    vp.height > 0
  ) {
    return { width: vp.width, height: vp.height };
  }
  // ビューポートが無ければ、幅は測った要素の最大幅（狭いビューポートの実測を捨てない）
  // Without a viewport the width is the widest measured element (narrow captures are kept)
  return {
    width: widestRect(geometry) ?? DEFAULT_MEASURED_VIEWPORT.width,
    height: DEFAULT_MEASURED_VIEWPORT.height,
  };
}

/** 測った要素の最大幅（無ければ undefined）/ Width of the widest measured element */
function widestRect(geometry: SectionMeasuredGeometry): number | undefined {
  let widest = 0;
  for (const rect of geometry.rects.values()) {
    if (Number.isFinite(rect.width) && rect.width > widest) widest = rect.width;
  }
  return widest > 0 ? widest : undefined;
}

/**
 * 要素の実測。`null` は描画されていない（`hiddenPids` にある: display:none・大きさ 0）、
 * `undefined` は測れなかった（番号が無い、または番号の実測が無い: 重複・測る前に消えた要素）。
 * The measurement of an element: `null` = not rendered (in `hiddenPids`: display:none or zero
 * size); `undefined` = not measured (no number, or no measurement for it: duplicated, or removed
 * before measuring).
 */
export function rectOf(
  $el: CheerioAnyElement,
  geometry: SectionMeasuredGeometry
): MeasuredRect | null | undefined {
  const pid = readPid($el, geometry.pidAttribute);
  if (pid === undefined) return undefined;
  if (geometry.hiddenPids?.has(pid)) return null;
  const rect = geometry.rects.get(pid);
  if (!rect || !isFiniteRect(rect)) return undefined;
  return rect.height > 0 && rect.width > 0 ? rect : null;
}

/** 番号属性（0 以上 7 桁以内の整数）/ The number attribute (non-negative, at most 7 digits) */
function readPid($el: CheerioAnyElement, attribute: string): number | undefined {
  const v = $el.attr(attribute);
  return typeof v === "string" && /^\d{1,7}$/.test(v) ? Number(v) : undefined;
}

/** 有限で y が負でない矩形か / A finite rect with a non-negative y */
function isFiniteRect(rect: MeasuredRect): boolean {
  return [rect.y, rect.height, rect.width].every((v) => Number.isFinite(v)) && rect.y >= 0;
}

/** セクションの根になれる大きさか / Large enough to be a section root */
export function isSectionSized(rect: MeasuredRect, viewportWidth: number): boolean {
  return (
    rect.width >= viewportWidth * SECTION_MIN_WIDTH_RATIO && rect.height >= SECTION_MIN_HEIGHT_PX
  );
}

/** 2 つの帯の重なり（px）/ Vertical overlap of two bands (px) */
function overlapPx(a: MeasuredRect, b: MeasuredRect): number {
  return Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

/** 2 つの帯が大きく重なるか / Whether two bands overlap substantially */
export function bandsOverlap(a: MeasuredRect, b: MeasuredRect): boolean {
  const smaller = Math.min(a.height, b.height);
  return smaller > 0 && overlapPx(a, b) > smaller * BAND_OVERLAP_RATIO;
}

/** 帯が縦に積まれているか（大きな重なりが無い）/ Bands are stacked (no substantial overlap) */
function isStacked(rects: readonly MeasuredRect[]): boolean {
  const sorted = [...rects].sort((a, b) => a.y - b.y);
  for (let i = 1; i < sorted.length; i++) {
    if (bandsOverlap(sorted[i - 1]!, sorted[i]!)) return false;
  }
  return true;
}

/** 子の帯が親の高さを覆う割合（重なりは数えない）/ Share of the parent covered by the children */
function coverage(parent: MeasuredRect, rects: readonly MeasuredRect[]): number {
  if (parent.height <= 0) return 0;
  const sorted = [...rects].sort((a, b) => a.y - b.y);
  let covered = 0;
  let cursor = parent.y;
  for (const r of sorted) {
    const start = Math.max(cursor, r.y, parent.y);
    const end = Math.min(r.y + r.height, parent.y + parent.height);
    if (end > start) covered += end - start;
    cursor = Math.max(cursor, end);
  }
  return covered / parent.height;
}

// =========================================
// 視覚的なブロック / Visual blocks (measured only)
// =========================================

interface MeasuredNode {
  $el: CheerioAnyElement;
  rect: MeasuredRect;
  /** header / footer に挟まれたページの本文の包み（`markMainRegion`）/ The page's main area */
  mainRegion?: boolean;
}

/**
 * wrapper を辿るときに子として残す、上端に固定した低い帯か: セクションの大きさ（幅 50% 以上・高さ
 * 40px 以上）、上端と高さがどちらもビューポートの 25% 未満、クラス・id・タグ・role が header / nav /
 * footer の landmark（`isNavigationLandmark`）。候補の選別（`index.ts` の `filterMeasuredCandidates`）
 * とは条件が違う: あちらは上端がビューポート内・高さ 25% 以下・navigation の語（footer を含まない）・
 * リンク 3 つ以上で navigation の候補を残し、ここは wrapper の子に残すかだけを決める（候補として
 * 残るかは今までどおりあちらが決める）。残さないと、その見出し（ロゴの h1）が包みの「子の外の
 * 自分の見出し」に数えられ、包みが丸ごと 1 つのブロックになる（ADR-0056 Amendment 12）。
 * Whether a fixed element is a short top bar kept as a child in the wrapper walk: section-sized (at
 * least 50% wide and 40px tall), top and height both under a quarter of the viewport, and a header /
 * nav / footer landmark by class, id, tag or role (`isNavigationLandmark`). This differs from
 * candidate filtering (`filterMeasuredCandidates` in `index.ts`), which keeps a navigation candidate
 * with its top inside the viewport, height at most a quarter, navigation words (no footer) and three
 * or more links; this check only decides whether the bar stays a wrapper child (whether it survives
 * as a candidate is still decided there). When it was skipped, its heading (an h1 logo) counted as
 * the wrapper's own heading outside its children and kept the whole wrapper one block (ADR-0056
 * Amendment 12).
 */
function isFixedTopBar($el: CheerioAnyElement, rect: MeasuredRect, limits: WrapperLimits): boolean {
  return (
    rect.y < limits.minChild &&
    rect.height < limits.minChild &&
    isSectionSized(rect, limits.viewportWidth) &&
    isNavigationLandmark($el)
  );
}

/**
 * 最も近い、セクションの大きさの子孫（それより内側には入らない）。fixed の要素は描画位置が
 * 文書の流れと無関係なので、その中も含めて除く。ただし上端に固定した低いナビゲーションの帯
 * （`isFixedTopBar`）は 1 つの子として残す。
 * Nearest section-sized descendants (not descending further). Fixed elements and their subtrees
 * are skipped: their painted position is unrelated to the document flow. A short navigation bar
 * fixed to the top (`isFixedTopBar`) is kept as one child.
 */
function wideDescendants(
  $node: CheerioAnyElement,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry,
  limits: WrapperLimits
): MeasuredNode[] {
  const viewportWidth = limits.viewportWidth;
  const out: MeasuredNode[] = [];
  const walk = ($parent: CheerioAnyElement): void => {
    $parent.children().each((_: number, child: DomNode) => {
      const $child = $(child);
      const tag = String(child.tagName ?? "").toLowerCase();
      if (NON_SECTION_TAGS.has(tag)) return;
      const rect = rectOf($child, geometry);
      if (rect && rect.positioning === "fixed") {
        if (isFixedTopBar($child, rect, limits)) out.push({ $el: $child, rect });
        return;
      }
      if (rect && isSectionSized(rect, viewportWidth)) {
        out.push({ $el: $child, rect });
        return;
      }
      walk($child);
    });
  };
  walk($node);
  return out;
}

/**
 * 大きく重なる子のうち小さい方を外す（背景の装飾・スライドの重ね・ピン留めの余白）。ただし
 * 大きな子の上端に重なる低い header / nav（透明なヘッダーの下に hero が潜る作り）は外さない
 * （ADR-0056 Amendment 11）。`maxHeaderHeight` 以上の高さの header / nav（見えない全画面の
 * メニューの重ねなど）は今までどおり外す。
 * Drops the smaller of two substantially overlapping children (decorative layers, stacked
 * slides, pin spacers), except a short header / nav over the top of a larger child (a hero under a
 * transparent header; ADR-0056 Amendment 11). A header / nav at least `maxHeaderHeight` tall (an
 * invisible full-screen menu overlay, ...) is dropped as before.
 */
function dropOverlapped(nodes: MeasuredNode[], maxHeaderHeight: number): MeasuredNode[] {
  const sorted = [...nodes].sort((a, b) => b.rect.height - a.rect.height);
  const kept: MeasuredNode[] = [];
  for (const n of sorted) {
    const free = !kept.some((k) => bandsOverlap(k.rect, n.rect));
    if (free || isHeaderOverTop(n, kept, maxHeaderHeight)) kept.push(n);
  }
  return kept.sort((a, b) => a.rect.y - b.rect.y);
}

/**
 * 大きな子の上端に重なる低い header / nav か（`maxHeaderHeight` 未満で、上端どうしの差が自分の
 * 高さ未満）。重ねた層の装飾ではなく、ページのナビゲーションの帯。
 * Whether a short header / nav (under `maxHeaderHeight`) lies over the top of a larger child (the
 * tops differ by less than its own height): the page's navigation band, not a decorative layer.
 */
function isHeaderOverTop(
  node: MeasuredNode,
  kept: readonly MeasuredNode[],
  maxHeaderHeight: number
): boolean {
  if (node.rect.height >= maxHeaderHeight || !isNavigationLandmark(node.$el)) return false;
  return kept.some(
    (k) =>
      k.rect.height > node.rect.height &&
      bandsOverlap(k.rect, node.rect) &&
      Math.abs(node.rect.y - k.rect.y) < node.rect.height
  );
}

/**
 * ページ全体を包む要素を幅の広い子に分け、分けられなくなった要素を視覚的なブロックとして返す。
 * 分けるのはビューポートの 2 倍を超える高さ、または文書の 90% 以上を覆う要素で、子が縦に積まれて
 * 親の 60% 以上を覆い、ビューポートの 25% 以上の高さの子（または header / footer / nav）が 2 つ
 * 以上あるときだけ。子が 1 つで親の大半を覆うならそのまま中へ進む。sticky の子（追従ヘッダーを
 * 除く）を持つ要素は分けない。大きく重なる子は小さい方を外す。
 *
 * Splits page-scale wrappers into their wide children and returns the elements that can no
 * longer be split as visual blocks. Only elements taller than two viewports or covering 90% of
 * the document are split, and only when the children are stacked, cover at least 60% of the
 * parent and at least two of them are 25% of a viewport tall (or header / footer / nav); a single
 * child covering most of the parent is passed through. Elements with sticky children (other than
 * a sticky header) are not split; of two overlapping children the smaller is dropped.
 */
export function collectVisualBlocks(
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry
): CheerioAnyElement[] {
  const viewport = measuredViewport(geometry);
  const documentHeight =
    Number.isFinite(geometry.documentHeight) && geometry.documentHeight > 0
      ? geometry.documentHeight
      : Number.POSITIVE_INFINITY;
  const limits: WrapperLimits = {
    viewportWidth: viewport.width,
    pageScale: viewport.height * PAGE_WRAPPER_MIN_VIEWPORTS,
    documentScale: documentHeight * PAGE_WRAPPER_MIN_DOCUMENT_SHARE,
    documentHeight,
    minChild: viewport.height * WRAPPER_CHILD_MIN_HEIGHT_RATIO,
  };
  const blocks: CheerioAnyElement[] = [];
  const visit = (node: MeasuredNode | null, depth: number): void => {
    const next =
      node && depth > MAX_WRAPPER_DEPTH ? null : wrapperChildren(node, $, geometry, limits);
    if (next === null) {
      if (node) blocks.push(node.$el);
      return;
    }
    for (const kid of markMainRegion(next)) visit(kid, depth + 1);
  };
  visit(null, 0);
  return blocks;
}

/**
 * 分けた wrapper の子のうち、header / footer / nav に前後を挟まれた唯一の子（ページの本文の包み）に
 * 印を付ける。この子は高さによらず wrapper として扱う（短いページの本文は 2 ビューポートに届かず、
 * 中の帯が分けられなかった。ADR-0056 Amendment 11）。
 * Marks the only child of a split wrapper that sits between header / footer / nav landmarks (the
 * page's main area); it is treated as a wrapper whatever its height (on a short page the main area
 * is under two viewports and its bands were never split; ADR-0056 Amendment 11).
 */
function markMainRegion(kids: readonly MeasuredNode[]): MeasuredNode[] {
  const body = kids.filter((k) => !isNavigationLandmark(k.$el));
  const main = body.length === 1 ? body[0] : undefined;
  if (!main) return [...kids];
  const at = kids.indexOf(main);
  const framed =
    kids.slice(0, at).some((k) => isNavigationLandmark(k.$el)) &&
    kids.slice(at + 1).some((k) => isNavigationLandmark(k.$el));
  return framed ? kids.map((k) => (k === main ? { ...k, mainRegion: true } : k)) : [...kids];
}

/** wrapper を辿る深さの上限 / Max depth of the wrapper walk */
const MAX_WRAPPER_DEPTH = 64;

interface WrapperLimits {
  viewportWidth: number;
  /** ビューポートの 2 倍 / two viewports */
  pageScale: number;
  /** 文書の 90% / 90% of the document */
  documentScale: number;
  /** 文書の高さ（測れなければ無限大）/ Document height (infinite when unknown) */
  documentHeight: number;
  /** wrapper の子の最小の高さ / min height of a wrapper child */
  minChild: number;
}

/**
 * ページの wrapper になりうるか（body とページの本文の包みは常に、ほかは高さで）/ Whether it can be
 * a page wrapper (always the body and the page's main area, otherwise by height)
 */
function isPageScale(node: MeasuredNode | null, limits: WrapperLimits): boolean {
  if (node === null || node.mainRegion === true) return true;
  return node.rect.height > limits.pageScale || node.rect.height >= limits.documentScale;
}

/** 子が親の大半を覆うか（body は常に）/ Whether children cover most of the parent */
function coversParent(node: MeasuredNode | null, kids: readonly MeasuredNode[]): boolean {
  if (node === null) return true;
  return (
    coverage(
      node.rect,
      kids.map((k) => k.rect)
    ) >= WRAPPER_MIN_COVERAGE
  );
}

/** 追従配置（sticky）の子があるか（追従ヘッダーを除く）/ Has sticky children (not a sticky header) */
function hasStickyContent(kids: readonly MeasuredNode[]): boolean {
  // 他の子と重なる sticky の子だけ（重ねて見せる構成）。帯状のページ内リンクは数えない
  // Only sticky children overlapping another child (a layered composition); an in-page link bar
  // stacked between sections does not count
  return kids.some(
    (k) =>
      k.rect.positioning === "sticky" &&
      !isNavigationLandmark(k.$el) &&
      kids.some((other) => other !== k && bandsOverlap(other.rect, k.rect))
  );
}

/** wrapper の子として数える子が 2 つ以上あるか / At least two children count as wrapper children */
function hasTwoSectionChildren(kids: readonly MeasuredNode[], limits: WrapperLimits): boolean {
  return (
    kids.filter((k) => k.rect.height >= limits.minChild || isNavigationLandmark(k.$el)).length >= 2
  );
}

/**
 * 分けずに 1 つのブロックにするか: 重ねて見せる sticky の子を持つ、または子の外に自分の見える
 * 見出しを持つ。/ Kept whole: layered sticky children, or its own visible heading outside them.
 */
function keepsWhole(
  node: MeasuredNode,
  wide: readonly MeasuredNode[],
  kids: readonly MeasuredNode[],
  geometry: SectionMeasuredGeometry
): boolean {
  return hasStickyContent(wide) || hasOwnListingHeading(node, kids, geometry);
}

/**
 * 子の外に自分の見える見出しを持つか（項目を並べた 1 つのセクションで、wrapper ではない）。
 * Whether the element has its own visible heading outside its children (one section listing
 * items, not a wrapper).
 */
function hasOwnListingHeading(
  node: MeasuredNode,
  kids: readonly MeasuredNode[],
  geometry: SectionMeasuredGeometry
): boolean {
  return hasVisibleOwnHeading(
    node.$el,
    kids.map((k) => k.$el.get(0)),
    geometry
  );
}

/**
 * wrapper として中へ進む子（null なら node 自身が 1 つのブロック）。ビューポートの 2 倍を超える、
 * または文書のほぼ全体を覆う要素だけを wrapper とみなす。sticky の子（追従ヘッダーを除く）を持つ
 * 要素はスクロールで重ねて見せる 1 つの構成なので分けない。子が 1 つで親の大半を覆えば中へ進む。
 * Children to walk into when `node` is a wrapper (null: `node` itself is one block). Only elements
 * taller than two viewports or covering nearly the whole document are wrappers; one with sticky
 * children (other than a sticky header) is a scroll-pinned composition and is not split; a single
 * child covering most of the parent is passed through.
 */
function wrapperChildren(
  node: MeasuredNode | null,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry,
  limits: WrapperLimits
): MeasuredNode[] | null {
  const wide = wideDescendants(node ? node.$el : $("body"), $, geometry, limits);
  if (!isPageScale(node, limits) && !closesWithPageFooter(wide, limits)) return null;
  const kids = dropOverlapped(wide, limits.minChild);
  if (node && keepsWhole(node, wide, kids, geometry)) return null;
  if (kids.length === 0 || !coversParent(node, kids)) return null;
  if (kids.length === 1) return kids;
  return hasTwoSectionChildren(kids, limits) ? kids : null;
}

/** navigation / footer の語 / Navigation and footer words */
const LANDMARK_TOKENS = /^(nav|navi|navigation|navbar|gnav|globalnav|menu|header|footer)$/;

/** クラスと id の語（camelCase も分ける）/ Class and id words (camelCase split too) */
function classIdWords($el: CheerioAnyElement): string[] {
  return `${String($el.attr("class") ?? "")} ${String($el.attr("id") ?? "")}`
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s\-_./:]+/);
}

/**
 * header / footer / nav（role・クラス語を含む）か。wrapper の子として高さが低くても数える。
 * header / footer / nav by tag, role or class words; counted as a wrapper child even when short.
 */
function isNavigationLandmark($el: CheerioAnyElement): boolean {
  if (isAtomicLandmark($el)) return true;
  return classIdWords($el).some((w) => LANDMARK_TOKENS.test(w));
}

/** footer（`<footer>`・role contentinfo・クラスか id の語 footer）か / A footer by tag, role or word */
function isFooterLandmark($el: CheerioAnyElement): boolean {
  const tag = String($el.prop("tagName") ?? "").toLowerCase();
  if (tag === "footer" || String($el.attr("role") ?? "").toLowerCase() === "contentinfo") {
    return true;
  }
  return classIdWords($el).includes("footer");
}

/**
 * ページの footer で閉じる要素か: セクションの大きさの子が 2 つ以上あり、最も下の子が footer で、
 * その下端が文書の下端から `PAGE_FOOTER_BOTTOM_TOLERANCE_PX` 以内。ページの footer を含む要素は 1 つの
 * セクションではなく、高さによらずページの包み（ADR-0056 Amendment 12）。
 * Whether the element closes with the page footer: two or more section-sized children, the lowest
 * a footer whose bottom is within `PAGE_FOOTER_BOTTOM_TOLERANCE_PX` of the document bottom. An element that
 * holds the page footer is not one section but a page wrapper, whatever its height (ADR-0056
 * Amendment 12).
 */
/**
 * ページの footer の下端と文書の下端の差の上限（px）。見出し行の余白の下限（`INNER_BAND_MIN_GAP_PX`）と
 * 同じ値だが別の役割（ADR-0056 Amendment 12）。
 * Max distance (px) between the page footer's bottom and the document bottom. Same value as the
 * heading-row whitespace floor (`INNER_BAND_MIN_GAP_PX`) but a separate role (ADR-0056
 * Amendment 12).
 */
export const PAGE_FOOTER_BOTTOM_TOLERANCE_PX = 48;

function closesWithPageFooter(wide: readonly MeasuredNode[], limits: WrapperLimits): boolean {
  if (wide.length < 2) return false;
  const bottom = (n: MeasuredNode): number => n.rect.y + n.rect.height;
  const last = wide.reduce((a, b) => (bottom(b) > bottom(a) ? b : a));
  return (
    isFooterLandmark(last.$el) &&
    bottom(last) >= limits.documentHeight - PAGE_FOOTER_BOTTOM_TOLERANCE_PX
  );
}

// =========================================
// 親子の重複の解消 / Parent-child resolution
// =========================================

/** クラス名の語のうち、構造を表すだけで部品の関係を示さないもの / Structural words */
const STRUCTURAL_WORDS = new Set([
  "section",
  "sections",
  "container",
  "wrapper",
  "wrap",
  "inner",
  "outer",
  "block",
  "item",
  "items",
  "list",
  "area",
  "box",
  "content",
  "contents",
  "main",
  "top",
  "body",
  "row",
  "col",
  "grid",
]);

function meaningfulWords($el: CheerioAnyElement): Set<string> {
  return new Set(
    String($el.attr("class") ?? "")
      .toLowerCase()
      .split(/[\s\-_]+/)
      .filter((w) => w.length > 2 && !STRUCTURAL_WORDS.has(w))
  );
}

/**
 * 中の候補がすべて外側のクラス名の語を共有するか（`hero-section` の中の `hero-inner` /
 * `hero-images` は部品）。実測が無いときだけ使う。
 * Whether every inner candidate shares a class word with the outer element (`hero-inner` /
 * `hero-images` inside `hero-section` are parts). Used only without geometry.
 */
function kidsArePartsOf($el: CheerioAnyElement, kids: readonly DomNode[], $: CheerioAPI): boolean {
  const outer = meaningfulWords($el);
  if (outer.size === 0) return false;
  return kids.every((k) => [...meaningfulWords($(k))].some((w) => outer.has(w)));
}

/** 見出しとして見える最小の大きさ（px、visually-hidden の 1px を除く）/ Min visible heading size */
const VISIBLE_HEADING_MIN_PX = 8;

/**
 * 実測で見えている見出しのうち、中の候補（`kids`）のどれにも含まれないものを持つか。
 * 番号・実測の無い見出しと visually-hidden（1px）の見出しは数えない。
 * Whether a measured, visible heading lies outside every inner candidate. Headings without a
 * measurement and visually hidden (1px) headings do not count.
 */
function hasVisibleOwnHeading(
  $el: CheerioAnyElement,
  kids: readonly DomNode[],
  geometry: SectionMeasuredGeometry
): boolean {
  const inKid = (node: DomNode): boolean => {
    for (let n = node; n; n = n.parent) {
      if (kids.includes(n)) return true;
    }
    return false;
  };
  return $el
    .find("h1, h2, h3, h4, h5, h6")
    .toArray()
    .some((h: DomNode) => !inKid(h) && isVisibleHeading(h, geometry));
}

/** 実測があり、visually-hidden より大きい見出しか / A measured heading larger than visually hidden */
function isVisibleHeading(heading: DomNode, geometry: SectionMeasuredGeometry): boolean {
  const v = heading.attribs?.[geometry.pidAttribute];
  if (typeof v !== "string" || !/^\d{1,7}$/.test(v)) return false;
  const pid = Number(v);
  if (geometry.hiddenPids?.has(pid)) return false;
  const rect = geometry.rects.get(pid);
  return (
    rect !== undefined &&
    rect.width >= VISIBLE_HEADING_MIN_PX &&
    rect.height >= VISIBLE_HEADING_MIN_PX
  );
}

/**
 * 中の候補（`kids`）のどれにも含まれない見出しを持つか。
 * Whether the element has a heading that is inside none of the inner candidates.
 */
function hasOwnHeading($el: CheerioAnyElement, kids: readonly DomNode[]): boolean {
  const inKid = (node: DomNode): boolean => {
    for (let p = node; p; p = p.parent) {
      if (kids.includes(p)) return true;
    }
    return false;
  };
  return $el
    .find("h1, h2, h3, h4, h5, h6")
    .toArray()
    .some((h: DomNode) => !inKid(h));
}

/** 中を分けないランドマークか / A landmark that is never split */
export function isAtomicLandmark($el: CheerioAnyElement): boolean {
  const tag = String($el.prop("tagName") ?? "").toLowerCase();
  const role = String($el.attr("role") ?? "").toLowerCase();
  return ATOMIC_TAGS.has(tag) || ATOMIC_ROLES.has(role);
}

/**
 * 実測があるとき、中の候補が縦に積まれて外側の 60% 以上を覆うか（外側が wrapper か）。どちらかの
 * 実測が無ければ真（従来どおり中を残す）。
 * With geometry, whether the inner candidates are stacked and cover at least 60% of the outer one
 * (the outer one is a wrapper). True when measurements are missing (inner ones are kept).
 */
function innerCandidatesTileOuter(
  $el: CheerioAnyElement,
  kids: readonly DomNode[],
  byNode: ReadonlyMap<DomNode, CheerioAnyElement>,
  geometry: SectionMeasuredGeometry
): boolean {
  if (hasVisibleOwnHeading($el, kids, geometry)) return false;
  const outer = rectOf($el, geometry);
  const rects = kids
    .map((k) => rectOf(byNode.get(k)!, geometry))
    .filter((r): r is MeasuredRect => r !== null && r !== undefined);
  if (!outer || rects.length < 2) return true;
  return isStacked(rects) && coverage(outer, rects) >= WRAPPER_MIN_COVERAGE;
}

/**
 * 候補の入れ子を解く。他の候補（入れ子を解いた後の数）を 2 つ以上含む要素は落として中の候補を
 * 残し、それ以外は外側を残して中を落とす。実測があるときは、中の候補が縦に積まれて外側の 60%
 * 以上を覆う場合だけ落とす（重なったスライドや、外側の一部しか占めない小さな候補では落とさない）。
 * header / footer / nav（role を含む）は中を分けない。返り値は文書順。
 *
 * Resolves nested candidates. An element containing two or more other candidates (counted after
 * resolving them) is dropped in favour of those; otherwise the outer element is kept and the
 * inner ones are dropped. With measured geometry the outer element is dropped only when the inner
 * candidates are stacked and cover at least 60% of it (not for layered slides or small inner
 * candidates). header / footer / nav (roles included) are never split. Returns document order.
 */
export function resolveNestedCandidates(
  candidates: CheerioAnyElement[],
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry | undefined
): CheerioAnyElement[] {
  const byNode = new Map<DomNode, CheerioAnyElement>();
  for (const $el of candidates) {
    const node = $el.get(0);
    if (node && !byNode.has(node)) byNode.set(node, $el);
  }
  const children = new Map<DomNode, DomNode[]>();
  const roots: DomNode[] = [];
  for (const node of byNode.keys()) {
    let parent = node.parent;
    while (parent && !byNode.has(parent)) parent = parent.parent;
    if (parent) {
      const list = children.get(parent) ?? [];
      list.push(node);
      children.set(parent, list);
    } else {
      roots.push(node);
    }
  }

  const resolve = (node: DomNode): DomNode[] => {
    const $el = byNode.get(node)!;
    const kids = (children.get(node) ?? []).flatMap(resolve);
    if (kids.length < 2 || isAtomicLandmark($el)) return [node];
    const keepOuter = geometry
      ? !innerCandidatesTileOuter($el, kids, byNode, geometry)
      : hasOwnHeading($el, kids) || kidsArePartsOf($el, kids, $);
    return keepOuter ? [node] : kids;
  };

  const kept = new Set<DomNode>(roots.flatMap(resolve));
  // 文書順に戻す / back to document order
  const order: CheerioAnyElement[] = [];
  $("*").each((_: number, el: DomNode) => {
    if (kept.has(el)) order.push(byNode.get(el)!);
  });
  return order;
}

// =========================================
// 帯の分割 / Inner band split (measured only, ADR-0056 Amendment 6)
// =========================================

/**
 * 帯に分けるブロックの最小の高さ（ビューポートの高さの倍数）。通常の 1 セクションは触らない。
 * Min block height (in viewport heights) to be split into bands; ordinary sections are untouched.
 */
export const INNER_SPLIT_MIN_HEIGHT_RATIO = 1.5;

/** 帯の数の上限。超えたら分けない / Max bands; over it the block is not split */
export const INNER_BAND_MAX = 10;

/** 帯の数の下限 / Min bands */
export const INNER_BAND_MIN_COUNT = 2;

/**
 * 見出し行で分けるときの、見出しの直前の余白の下限（px）。足りなければその見出しでは分けない。
 * Min whitespace (px) before a heading row; below it the heading does not start a band.
 */
export const INNER_BAND_MIN_GAP_PX = 48;

/**
 * 背景色の変化を数える子の最小の幅（根の幅に対する割合）。狭い色付きの箱は帯の境界にしない。
 * Min child width (share of the root width) for a background to count; narrow boxes do not.
 */
export const INNER_BAND_MIN_WIDTH_RATIO = 0.9;

/** 不透明とみなす alpha の下限 / Min alpha treated as an opaque background */
export const OPAQUE_BACKGROUND_MIN_ALPHA = 0.95;

/**
 * 題名の h1 を飛ばして次のレベルの見出し行で分けるとき（ADR-0056 Amendment 7）の、帯の高さの下限
 * （ビューポートの高さの倍数）。下限未満の帯が項目の一覧のように続く（`looksLikeItemList`）ときは
 * 分けず、それ以外の短い帯は隣の帯に付ける。h1 の下に項目（記事のカードなど）が並ぶ一覧を、項目ごと
 * の帯に刻まないため。
 * Min band height (in viewport heights) when the title h1 is skipped and the next heading level
 * makes the rows (ADR-0056 Amendment 7). A run of sub-floor bands that looks like a list of items
 * (`looksLikeItemList`) cancels the split; any other short band joins its neighbour. So a list of
 * items (article cards) under an h1 is not cut into one band per item.
 */
export const INNER_TITLED_BAND_MIN_HEIGHT_RATIO = 0.4;

/** 単一の子を辿って帯のある階層を探す深さの上限 / Max descent through single wrapping children */
const INNER_SPLIT_MAX_DESCENT = 6;

/** 単一の子が親の高さのこの割合以上を覆うとき、その中へ進む / Single child must cover this share */
const INNER_SINGLE_CHILD_MIN_COVERAGE = 0.9;

/** 帯の分割でも子として数えない要素 / Elements never counted as children of a band split */
const INNER_IGNORED_TAGS = new Set([
  "script",
  "style",
  "link",
  "meta",
  "template",
  "noscript",
  "br",
]);

/** 見出し要素のセレクタ / Heading selector */
const HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6";

/**
 * 帯への分割の対象: 視覚的なブロックそのもの、またはそのブロックを含む最も近い生き残った候補
 * （`main` など、入れ子の解決で外側が残ったもの。ADR-0056 Amendment 7）。生き残った候補のうち、
 * ブロックから親をたどって最初に当たるものだけを対象にし、さらに外側の候補は対象にしない。
 * Band-split targets: the visual block itself, or the nearest surviving candidate that contains it
 * (`main` etc., where the nested resolution kept the outer one; ADR-0056 Amendment 7). Walking up
 * from the block, only the first surviving candidate is a target; candidates further out are not.
 */
export function bandSplitTargets(
  survivors: readonly CheerioAnyElement[],
  blockNodes: ReadonlySet<unknown>
): Set<unknown> {
  const alive = new Set<unknown>(survivors.map((s) => s.get(0)));
  const targets = new Set<unknown>();
  for (const block of blockNodes) {
    for (let n = block as DomNode; n; n = n.parent) {
      if (alive.has(n)) {
        targets.add(n);
        break;
      }
    }
  }
  return targets;
}

/** 分割した帯 1 つ / One band of a split block */
export interface InnerBand {
  /** 1 から数える帯の番号 / 1-based band number */
  index: number;
  /** 帯の総数 / Number of bands */
  of: number;
  startY: number;
  endY: number;
  /** 帯を成す DOM ノード（分割した階層の子の連続した並び）/ DOM nodes of the band (consecutive children) */
  nodes: DomNode[];
}

/**
 * 根の selector に帯の番号を付ける。`querySelector` では解決できない形にしてあり（再取得の経路は
 * 根の全体ではなく、保存した帯の実測の位置を使う）、検出器の外で根の selector だけを取り出せる。
 * Adds the band number to the root selector. The result is deliberately not a valid CSS selector:
 * re-query paths then fall back to the stored band geometry instead of measuring the whole root.
 */
export function bandSelector(rootSelector: string, index: number): string {
  return `${rootSelector}::band(${index})`;
}

/**
 * computed `background-color` が不透明な色（alpha 0.95 以上）のとき、`r,g,b` を返す。透明・半透明・
 * 形が合わない値は undefined（背景なしとして扱う）。
 * Returns `r,g,b` for an opaque computed `background-color` (alpha at least 0.95); undefined for
 * transparent, translucent or malformed values (treated as no background).
 */
export function parseOpaqueBackground(value: string | undefined): string | undefined {
  // 公開 API: 呼び出し側の検証を信用せず、文字列以外は背景なしにする（SEC L-1）
  // Public API: callers' validation is not trusted; a non-string means no background (SEC L-1)
  if (typeof value !== "string") return undefined;
  const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([0-9.]+)\s*)?\)$/.exec(
    value.trim().toLowerCase()
  );
  if (!m) return undefined;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  const channels = [m[1], m[2], m[3]].map(Number);
  if (!Number.isFinite(alpha) || alpha < OPAQUE_BACKGROUND_MIN_ALPHA) return undefined;
  if (channels.some((c) => !Number.isFinite(c) || c > 255)) return undefined;
  return channels.join(",");
}

/** 分割の対象になる子 / A child considered by the split */
interface BandKid {
  node: DomNode;
  $el: CheerioAnyElement;
  rect: MeasuredRect;
  /** 横に並ぶ子をまとめた行のときの子（y の順）/ Members when this is a row of side-by-side children (y order) */
  members?: DomNode[];
  /** 行の子の幅（x の順）/ Member widths of a row, in x order */
  cellWidths?: number[];
}

/** 測れなかった子の中に見える中身があるか / Whether an unmeasured child carries visible content */
function hasVisibleContent($child: CheerioAnyElement): boolean {
  return $child.text().trim() !== "" || $child.find("img, video, canvas, svg, picture").length > 0;
}

/**
 * 親の直下の、描画されている子。描画されていない子と fixed の子は数えない。測れなかった子が中身を
 * 持つなら null（帯の位置を決められないので分けない）。
 * Rendered direct children of a parent; unrendered and fixed ones are skipped. Null when an
 * unmeasured child holds content (its band cannot be placed, so nothing is split).
 */
function renderedKids(
  $parent: CheerioAnyElement,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry
): BandKid[] | null {
  const kids: BandKid[] = [];
  let unplaceable = false;
  $parent.children().each((_: number, child: DomNode) => {
    const tag = String(child.tagName ?? "").toLowerCase();
    if (unplaceable || INNER_IGNORED_TAGS.has(tag)) return;
    const $child = $(child);
    const rect = rectOf($child, geometry);
    if (rect === null) return;
    if (rect === undefined) {
      unplaceable = hasVisibleContent($child);
      return;
    }
    if (rect.positioning !== "fixed") kids.push({ node: child, $el: $child, rect });
  });
  return unplaceable ? null : kids;
}

/**
 * `article`（タグまたは role）か。1 つの記事は 1 つのまとまりで、小見出しの行で刻まない
 * （題名の h1 + h2 の小見出しの長い記事、ADR-0056 Amendment 7）。
 * Whether the element is an `article` (tag or role). One article is one composition and is not
 * cut at its subheadings (a long-form article with a title h1 and h2 subheads; ADR-0056
 * Amendment 7).
 */
function isArticle($el: CheerioAnyElement): boolean {
  const tag = String($el.prop("tagName") ?? "").toLowerCase();
  return tag === "article" || String($el.attr("role") ?? "").toLowerCase() === "article";
}

/**
 * 帯に分ける階層（2 つ以上の子が並ぶ要素）を探す。子が 1 つで親の高さの大半を覆うときはその中へ
 * 進む（`section > div.inner > ...` のような包みを辿る）。
 * Finds the level that holds the bands (an element with two or more children). A single child that
 * covers most of its parent is passed through (wrappers such as `section > div.inner > ...`).
 */
function findBandLevel(
  $root: CheerioAnyElement,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry
): { kids: BandKid[]; rect: MeasuredRect } | null {
  let $cur = $root;
  let rect = rectOf($root, geometry);
  for (let depth = 0; depth <= INNER_SPLIT_MAX_DESCENT; depth += 1) {
    if (isArticle($cur)) return null;
    const kids = renderedKids($cur, $, geometry);
    if (!kids || !rect || kids.length === 0) return null;
    if (kids.length >= 2) return { kids, rect };
    const only = kids[0]!;
    if (only.rect.height < rect.height * INNER_SINGLE_CHILD_MIN_COVERAGE) return null;
    $cur = only.$el;
    rect = only.rect;
  }
  return null;
}

/** 子の連続した並び（両端を含む添字）/ A run of children (inclusive indices) */
interface Segment {
  first: number;
  last: number;
}

/**
 * 空のスペーサーとみなす高さの上限（px）。見出しとして見える最小の高さ（`VISIBLE_HEADING_MIN_PX`）
 * 未満の子で、見える中身（文字・画像など）が無いものだけ（ADR-0056 Amendment 7）。
 * Height under which an empty child is a spacer (px): below the smallest visible heading
 * (`VISIBLE_HEADING_MIN_PX`) and with no visible content (text, images, ...); ADR-0056 Amendment 7.
 */
const INNER_SPACER_MAX_PX = VISIBLE_HEADING_MIN_PX;

/** 空のスペーサーか（余白の印: 低く、見える中身が無い）/ An empty spacer: short, no visible content */
function isSpacer(kid: BandKid): boolean {
  return kid.rect.height < INNER_SPACER_MAX_PX && !hasVisibleContent(kid.$el);
}

/**
 * 直前の中身のある子（空のスペーサーを飛ばす）。余白は、スペーサーではなく中身との間で測る。
 * The nearest earlier child with content (empty spacers are skipped): whitespace is measured to
 * content, not to a spacer.
 */
function previousContentKid(kids: readonly BandKid[], index: number): BandKid | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (!isSpacer(kids[i]!)) return kids[i];
  }
  return undefined;
}

/**
 * `index` の子の直前の境界: 直前の中身のある子の下端と、その子の上端の中点（中身が無ければ直前の子）。
 * The boundary before the child at `index`: the midpoint between the previous content child's
 * bottom and this child's top (the previous child when none has content).
 */
function boundaryBefore(kids: readonly BandKid[], index: number): number {
  const upper = previousContentKid(kids, index) ?? kids[index - 1]!;
  return (upper.rect.y + upper.rect.height + kids[index]!.rect.y) / 2;
}

/** 連続した並びの上端と下端（根の端は根の矩形、間は余白の中点）/ Top and bottom of a run */
function segmentBounds(
  kids: readonly BandKid[],
  seg: Segment,
  outer: MeasuredRect
): { startY: number; endY: number } {
  const startY = seg.first === 0 ? outer.y : boundaryBefore(kids, seg.first);
  const endY =
    seg.last === kids.length - 1 ? outer.y + outer.height : boundaryBefore(kids, seg.last + 1);
  return { startY, endY };
}

/** 境界の添字（その子から新しい帯が始まる）から連続した並びを作る / Runs from cut indices */
function segmentsFromCuts(count: number, cuts: readonly number[]): Segment[] {
  const starts = [0, ...cuts, count];
  const segments: Segment[] = [];
  for (let i = 0; i < starts.length - 1; i += 1) {
    segments.push({ first: starts[i]!, last: starts[i + 1]! - 1 });
  }
  return segments;
}

/**
 * 低すぎる帯（ビューポートの 25% 未満）を次の帯に付ける。最後の帯が低ければ前の帯に付ける。
 * Attaches a band shorter than a quarter of the viewport to the next band; a short last band goes
 * to the previous one.
 */
function mergeShortSegments(
  kids: readonly BandKid[],
  segments: readonly Segment[],
  outer: MeasuredRect,
  minHeight: number
): Segment[] {
  const heightOf = (seg: Segment): number => {
    const b = segmentBounds(kids, seg, outer);
    return b.endY - b.startY;
  };
  const merged: Segment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && heightOf(prev) < minHeight) {
      merged[merged.length - 1] = { first: prev.first, last: seg.last };
    } else {
      merged.push(seg);
    }
  }
  const last = merged[merged.length - 1];
  const before = merged[merged.length - 2];
  if (last && before && heightOf(last) < minHeight) {
    merged.splice(merged.length - 2, 2, { first: before.first, last: last.last });
  }
  return merged;
}

/** 子の背景の印（根の幅の 9 割以上の子の不透明な色。無ければ "none"）/ Background token of a child */
function backgroundToken(kid: BandKid, outer: MeasuredRect): string {
  if (kid.rect.width < outer.width * INNER_BAND_MIN_WIDTH_RATIO) return "none";
  return parseOpaqueBackground(kid.rect.backgroundColor) ?? "none";
}

/** 手掛かり 1: 隣の子と背景の印が違う境目 / Cue 1: boundaries where the background token changes */
function backgroundCuts(kids: readonly BandKid[], outer: MeasuredRect): number[] {
  const cuts: number[] = [];
  for (let i = 1; i < kids.length; i += 1) {
    if (backgroundToken(kids[i]!, outer) !== backgroundToken(kids[i - 1]!, outer)) cuts.push(i);
  }
  return cuts;
}

/** 見出し 1 つ / One heading */
interface HeadingRow {
  kidIndex: number;
  level: number;
  rect: MeasuredRect;
}

/** 描画されている見出しの矩形（番号があり、visually-hidden より大きい）/ Rect of a rendered heading */
function visibleHeadingRect(
  heading: DomNode,
  geometry: SectionMeasuredGeometry
): MeasuredRect | undefined {
  const v = heading.attribs?.[geometry.pidAttribute];
  if (typeof v !== "string" || !/^\d{1,7}$/.test(v)) return undefined;
  const pid = Number(v);
  if (geometry.hiddenPids?.has(pid)) return undefined;
  const rect = geometry.rects.get(pid);
  const visible =
    rect !== undefined &&
    rect.width >= VISIBLE_HEADING_MIN_PX &&
    rect.height >= VISIBLE_HEADING_MIN_PX &&
    [rect.y, rect.height].every((n) => Number.isFinite(n));
  return visible ? rect : undefined;
}

/** 子ごとの見出し（子自身が見出しのときを含む）/ Headings per child, a heading child included */
function collectHeadings(
  kids: readonly BandKid[],
  geometry: SectionMeasuredGeometry
): HeadingRow[] {
  const rows: HeadingRow[] = [];
  kids.forEach((kid, kidIndex) => {
    // 見出しそのものの子と子の中の見出し（行は複数の子を持つ）
    // Heading members and headings inside them (a row holds several members)
    const nodes = [
      ...kid.$el.filter(HEADING_SELECTOR).toArray(),
      ...kid.$el.find(HEADING_SELECTOR).toArray(),
    ];
    for (const node of nodes) {
      const rect = visibleHeadingRect(node, geometry);
      const level = Number(String(node.tagName ?? "").charAt(1));
      if (rect && level >= 1 && level <= 6) rows.push({ kidIndex, level, rect });
    }
  });
  return rows;
}

/** 見出し行として比べる見出しの数の上限 / Max highest-level headings compared */
const HEADING_ROW_SCAN_LIMIT = 60;

/**
 * 手掛かり 2: 最も高いレベルの見出しが、横に並ばず 2 行以上あるとき、2 行目以降の見出しを含む子から
 * 新しい帯を始める。見出しの直前の余白が `INNER_BAND_MIN_GAP_PX` 未満なら、その見出しでは分けない
 * （余白は確認条件で、単独では分けない）。同じ子に 2 つ以上の見出しがある、見出しが横に並ぶ（カード
 * 格子）、最も高いレベルの見出しが 1 つだけ（自分の h2 + 項目の h3）ときは null。ページの題名の h1
 * が 1 つだけのときは、それを最も高いレベルに数えず、次のレベルを行にする。ただし
 * `INNER_TITLED_BAND_MIN_HEIGHT_RATIO` 未満の帯が項目の一覧のように続くなら分けない（Amendment 7）。
 * Cue 2: when the highest-level heading occurs in two or more rows, none side by side, each
 * heading row after the first starts a band at the child that holds it. A heading whose preceding
 * whitespace is under `INNER_BAND_MIN_GAP_PX` does not start a band (whitespace only confirms; it
 * never splits alone). Null when two headings share a child, headings sit side by side (card
 * grid), or the highest level occurs once (an own h2 with h3 items). A single h1 (the page title)
 * is not counted as the highest level: the next level makes the rows, unless a run of bands
 * shorter than `INNER_TITLED_BAND_MIN_HEIGHT_RATIO` viewports looks like a list of items (ADR-0056
 * Amendment 7).
 */
function bandsAtHeadingRows(
  kids: readonly BandKid[],
  geometry: SectionMeasuredGeometry,
  outer: MeasuredRect,
  viewportHeight: number
): InnerBand[] | null {
  const found = topLevelHeadingRows(kids, geometry);
  if (!found) return null;
  const cuts = cutsAtHeadingRows(kids, found);
  if (found.titleKid === undefined) {
    return bandsFromCuts(kids, cuts, outer, viewportHeight * WRAPPER_CHILD_MIN_HEIGHT_RATIO);
  }
  // 題名の h1 を飛ばしたときは、下限未満の帯が項目の一覧（似た子が似た高さで続く）なら分けない。
  // それ以外の短い帯（CTA・ロゴの帯など）は隣の帯に付ける
  // With the title h1 skipped: a run of sub-floor bands that look like a list of items (similar
  // first children of similar heights) cancels the split; any other short band (a call-to-action
  // or logo strip) joins its neighbour
  const floor = viewportHeight * INNER_TITLED_BAND_MIN_HEIGHT_RATIO;
  if (looksLikeItemList(kids, segmentsFromCuts(kids.length, cuts), outer, floor)) return null;
  return bandsFromCuts(kids, cuts, outer, floor);
}

/** 似た高さとみなす比（大きい方 / 小さい方）/ Max height ratio of two similar bands */
const SIMILAR_BAND_HEIGHT_RATIO = 1.3;

/** 子のタグとクラス（項目の同じ作りを見分ける印）/ Tag and class of a child (the same make) */
function kidSignature(kid: BandKid): string {
  const tag = String(kid.node.tagName ?? "").toLowerCase();
  return `${tag}.${String(kid.$el.attr("class") ?? "").trim()}`;
}

/**
 * 下限未満の帯が、連続して `INNER_BAND_MIN_COUNT` 以上あり、先頭の子のタグとクラスが同じで高さが
 * 似ている（項目・カードの一覧）か。
 * Whether `INNER_BAND_MIN_COUNT` or more consecutive sub-floor bands share the first child's tag
 * and class and have similar heights (a list of items or cards).
 */
function looksLikeItemList(
  kids: readonly BandKid[],
  segments: readonly Segment[],
  outer: MeasuredRect,
  floor: number
): boolean {
  let run = 0;
  let prev: { signature: string; height: number } | undefined;
  for (const seg of segments) {
    const { startY, endY } = segmentBounds(kids, seg, outer);
    const height = endY - startY;
    if (height >= floor) {
      run = 0;
      prev = undefined;
      continue;
    }
    const signature = kidSignature(kids[seg.first]!);
    const similar =
      prev !== undefined &&
      prev.signature === signature &&
      Math.max(height, prev.height) <= Math.min(height, prev.height) * SIMILAR_BAND_HEIGHT_RATIO;
    run = similar ? run + 1 : 1;
    prev = { signature, height };
    if (run >= INNER_BAND_MIN_COUNT) return true;
  }
  return false;
}

/** 分ける見出し行と、題名の h1 がある kid（無ければ undefined）/ Rows to cut at, and the title h1's kid */
interface HeadingRows {
  rows: HeadingRow[];
  /** 題名の h1 を含む子の添字。h1 が 1 つだけで、次のレベルの行で分けるときだけ / Kid holding the lone title h1 */
  titleKid?: number;
}

/**
 * 分ける見出しのレベル。最も高いレベルが h1 の 1 つだけ（ページの題名）で、より低いレベルの見出しが
 * あるときは、題名を飛ばして次に高いレベルを使う。題名の h1 は 1 行で、行にはならないため。
 * The heading level that makes the rows. When the highest level is a single h1 (the page title)
 * and a lower level exists, the title is skipped and the next-highest level is used: one h1 is a
 * single row and could never split anything.
 */
function rowLevel(headings: readonly HeadingRow[]): { level: number; title?: HeadingRow } {
  const top = Math.min(...headings.map((h) => h.level));
  const atTop = headings.filter((h) => h.level === top);
  const deeper = headings.filter((h) => h.level > top);
  if (top !== 1 || atTop.length !== 1 || deeper.length === 0) return { level: top };
  return { level: Math.min(...deeper.map((h) => h.level)), title: atTop[0]! };
}

/**
 * 分ける見出しの行（y の順）。2 行未満、または横に並ぶ・同じ子に 2 つあるときは null。
 * The rows of the splitting heading level in y order; null for fewer than two rows, or when two
 * share a child or sit side by side.
 */
function topLevelHeadingRows(
  kids: readonly BandKid[],
  geometry: SectionMeasuredGeometry
): HeadingRows | null {
  const headings = collectHeadings(kids, geometry);
  if (headings.length === 0) return null;
  const { level, title } = rowLevel(headings);
  // 横に並ぶ子をまとめた行では、行ごとに最も上の見出しだけを数える（ADR-0056 Amendment 12）
  // In a row of side-by-side children only the row's topmost heading counts (ADR-0056 Amendment 12)
  const rows = headings
    .filter((h) => h.level === level)
    .sort((a, b) => a.rect.y - b.rect.y)
    .filter(
      (h, i, all) =>
        !kids[h.kidIndex]!.members || all.findIndex((o) => o.kidIndex === h.kidIndex) === i
    );
  if (rows.length < 2 || rows.length > HEADING_ROW_SCAN_LIMIT) return null;
  for (let i = 1; i < rows.length; i += 1) {
    const sameKid = rows[i]!.kidIndex === rows[i - 1]!.kidIndex;
    if (sameKid || bandsOverlap(rows[i - 1]!.rect, rows[i]!.rect)) return null;
  }
  return title ? { rows, titleKid: title.kidIndex } : { rows };
}

/**
 * 2 行目以降の見出しの子から新しい帯を始める（直前の余白が下限未満なら始めない）。題名の h1 が最初の
 * 行より前の子にあるときは、最初の行の子からも始める（題名を含む先頭の部分が 1 つの帯になる）。
 * Cuts at the children of the second and later heading rows (not when the preceding whitespace is
 * under the minimum). When the title h1 sits in a child before the first row, the first row's
 * child starts a band too, so the leading part holding the title is a band of its own.
 */
function cutsAtHeadingRows(kids: readonly BandKid[], found: HeadingRows): number[] {
  const { rows, titleKid } = found;
  const starts = titleKid !== undefined && titleKid < rows[0]!.kidIndex ? rows : rows.slice(1);
  const cuts: number[] = [];
  for (const row of starts) {
    const prev = previousContentKid(kids, row.kidIndex);
    if (!prev) continue;
    const last = cuts[cuts.length - 1];
    if (
      opensBand(kids[row.kidIndex]!, prev, row.rect.y) &&
      (last === undefined || row.kidIndex > last)
    ) {
      cuts.push(row.kidIndex);
    }
  }
  return cuts;
}

/** 同じ形とみなす行の子の幅の差（大きい方に対する割合）/ Width tolerance of same-shape rows */
const ROW_SHAPE_WIDTH_TOLERANCE = 0.05;

/**
 * 見出しのある子 `kid` から帯を始めてよいか。直前の中身のある子 `prev` と同じ形の行（子の数が同じで、
 * x の順の子の幅の差がどれも 5% 以内。カードの格子の続き）では始めない。どちらかが横に並ぶ子の行
 * なら行の区切りが境目を確かめるので余白を求めず、それ以外は見出しの直前の余白が
 * `INNER_BAND_MIN_GAP_PX` 以上のときだけ（ADR-0056 Amendment 12）。
 * Whether a band may start at the heading child `kid`. Not when it is a row of the same shape as the
 * previous content child `prev` (same member count, each width in x order within 5%: the card grid
 * continues). When either is a row of side-by-side children the row break confirms the boundary and
 * no whitespace is required; otherwise the whitespace before the heading must be at least
 * `INNER_BAND_MIN_GAP_PX` (ADR-0056 Amendment 12).
 */
function opensBand(kid: BandKid, prev: BandKid, headingY: number): boolean {
  const wa = prev.cellWidths;
  const wb = kid.cellWidths;
  const sameShape =
    wa !== undefined &&
    wb !== undefined &&
    wa.length === wb.length &&
    wa.every((w, i) => Math.abs(w - wb[i]!) <= Math.max(w, wb[i]!) * ROW_SHAPE_WIDTH_TOLERANCE);
  if (sameShape) return false;
  const rowBreak = kid.members !== undefined || prev.members !== undefined;
  return headingY - (prev.rect.y + prev.rect.height) >= (rowBreak ? 0 : INNER_BAND_MIN_GAP_PX);
}

/** 連続した並びを帯にする / Turns runs into bands */
function toBands(
  kids: readonly BandKid[],
  segments: readonly Segment[],
  outer: MeasuredRect
): InnerBand[] {
  return segments.map((seg, i) => ({
    index: i + 1,
    of: segments.length,
    ...segmentBounds(kids, seg, outer),
    nodes: kids.slice(seg.first, seg.last + 1).flatMap((k) => k.members ?? [k.node]),
  }));
}

/** 手掛かりの境界から、下限を満たす帯（2 以上 INNER_BAND_MAX 以下）を作る / Bands from cuts, or null */
function bandsFromCuts(
  kids: readonly BandKid[],
  cuts: readonly number[],
  outer: MeasuredRect,
  minHeight: number
): InnerBand[] | null {
  if (cuts.length === 0) return null;
  const segments = mergeShortSegments(kids, segmentsFromCuts(kids.length, cuts), outer, minHeight);
  if (segments.length < INNER_BAND_MIN_COUNT || segments.length > INNER_BAND_MAX) return null;
  return toBands(kids, segments, outer);
}

/**
 * 大きなブロックを帯に分ける。分けるのは全部満たすときだけ: 高さがビューポートの 1.5 倍以上、根が
 * header / footer / nav・fixed・sticky でない、帯のある階層の子が縦に積まれて親の 6 割以上を覆い、
 * 重ねて見せる sticky の子が無い、帯の高さがビューポートの 25% 以上（足りない帯は次の帯に付ける）、
 * 帯が 2 以上 10 以下。手掛かりは優先順に (1) 隣と背景色が違う境目、(2) 最も高いレベルの見出し行
 * （直前の余白が 48px 以上）。分けないときは null。画素は使わない。
 *
 * Splits a large block into bands, only when all hold: at least 1.5 viewports tall; the root is not
 * a header / footer / nav and not fixed or sticky; the children of the band level are stacked and
 * cover at least 60% of their parent, with no layered sticky children; each band is at least a
 * quarter of the viewport (a shorter one joins the next); and there are 2 to 10 bands. Cues in
 * priority order: (1) a background colour that differs from the neighbour, (2) heading rows of the
 * highest heading level (with at least 48px of whitespace before). Null when nothing is split.
 * Pixels are never used.
 */
export function splitInnerBands(
  $root: CheerioAnyElement,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry
): InnerBand[] | null {
  const outer = rectOf($root, geometry);
  const viewport = measuredViewport(geometry);
  if (!outer || !isSplittableRoot($root, outer, viewport.height)) return null;
  const kids = stackedBandKids($root, $, geometry);
  if (!kids) return null;
  const minHeight = viewport.height * WRAPPER_CHILD_MIN_HEIGHT_RATIO;
  return (
    bandsFromCuts(kids, backgroundCuts(kids, outer), outer, minHeight) ??
    bandsAtHeadingRows(kids, geometry, outer, viewport.height)
  );
}

/**
 * 根として分けてよいか: header / footer / nav・fixed・sticky でなく、高さがビューポートの 1.5 倍以上。
 * Whether the root may be split: not a landmark, fixed or sticky, and at least 1.5 viewports tall.
 */
function isSplittableRoot(
  $root: CheerioAnyElement,
  outer: MeasuredRect,
  viewportHeight: number
): boolean {
  if (outer.positioning !== undefined || isAtomicLandmark($root)) return false;
  return outer.height >= viewportHeight * INNER_SPLIT_MIN_HEIGHT_RATIO;
}

/**
 * 帯のある階層の子（y の順）。縦に積まれ、親の 6 割以上を覆い、重ねて見せる sticky が無いときだけ。
 * 積まれていないときは、横に並ぶ子（縦に重なる子）を行にまとめ、幅いっぱいの子が見出しを持つ行が
 * あれば行を子として返す（ADR-0056 Amendment 12）。
 * The children of the band level in y order, only when stacked, covering at least 60% of their
 * parent, with no layered sticky child. When they are not stacked, side-by-side (vertically
 * overlapping) children are grouped into rows, returned when a row of one full-width child holds a
 * heading (ADR-0056 Amendment 12).
 */
function stackedBandKids(
  $root: CheerioAnyElement,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry
): BandKid[] | null {
  const level = findBandLevel($root, $, geometry);
  if (!level) return null;
  const kids = dropEmptyLayers(level.kids).sort((a, b) => a.rect.y - b.rect.y);
  if (hasStickyContent(kids)) return null;
  // 積まれていなければ横に並ぶ子を行にまとめ、幅いっぱいの題名の行があるときだけ使う（Amendment 12）
  // Not stacked: group side-by-side children into rows, used only with a full-width titled row
  const stacked = isStacked(kids.map((k) => k.rect));
  const rows = stacked ? kids : groupRows(kids, $);
  if (!rows || (!stacked && !hasFullWidthTitledRow(rows, level.rect, geometry))) return null;
  return coverage(
    level.rect,
    rows.map((k) => k.rect)
  ) >= WRAPPER_MIN_COVERAGE
    ? rows
    : null;
}

/**
 * 中身の無い子（文字・画像などが無い）のうち、中身のある子と大きく重なるもの（背景の装飾の層）を
 * 外す。wrapper を辿るときに重なりの小さい方を外すのと同じ扱い（ADR-0056 Amendment 12）。
 * Drops content-less children (no text, images, ...) that substantially overlap a child with
 * content (a decorative background layer), as the wrapper walk drops overlapping layers (ADR-0056
 * Amendment 12).
 */
function dropEmptyLayers(kids: readonly BandKid[]): BandKid[] {
  const filled = kids.filter((k) => hasVisibleContent(k.$el));
  return kids.filter(
    (k) => filled.includes(k) || !filled.some((f) => bandsOverlap(f.rect, k.rect))
  );
}

/** 重なりとみなさない端の重なり（px、実測の丸め）/ Edge overlap not counted (px, measurement rounding) */
const INTERSECT_TOLERANCE_PX = 1;

/**
 * 2 つの矩形が縦にも横にも 1px を超えて重なるか（重ねた層）/ Whether two rects overlap both ways by
 * more than 1px (layers)
 */
function intersects(a: MeasuredRect, b: MeasuredRect): boolean {
  const xOverlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  return xOverlap > INTERSECT_TOLERANCE_PX && overlapPx(a, b) > INTERSECT_TOLERANCE_PX;
}

/**
 * 縦に重なる子（横に並ぶセル）を 1 つの行にまとめる（y の順の子を受け取る）。行どうしは重ならない。
 * 1 つだけの行は元の子のまま。行の中に縦にも横にも重なる子（重ねた層）があれば横に並ぶ行ではない
 * ので null（ADR-0056 Amendment 12）。
 * Groups children that overlap vertically (cells side by side) into rows; takes children in y
 * order, and the rows never overlap. A row of one is the child itself. Null when two members of a
 * row overlap both vertically and horizontally (layers, not cells side by side; ADR-0056
 * Amendment 12).
 */
function groupRows(kids: readonly BandKid[], $: CheerioAPI): BandKid[] | null {
  const rows: BandKid[][] = [];
  let bottom = Number.NEGATIVE_INFINITY;
  for (const kid of kids) {
    const row = rows[rows.length - 1];
    const kidBottom = kid.rect.y + kid.rect.height;
    if (row && kid.rect.y < bottom) {
      row.push(kid);
      bottom = Math.max(bottom, kidBottom);
    } else {
      rows.push([kid]);
      bottom = kidBottom;
    }
  }
  const layered = rows.some((row) =>
    row.some((a, i) => row.slice(i + 1).some((b) => intersects(a.rect, b.rect)))
  );
  return layered ? null : rows.map((row) => (row.length === 1 ? row[0]! : rowKid(row, $)));
}

/** 行の子を 1 つの子にする（矩形は和、背景は持たない）/ One child for a row (union rect, no background) */
function rowKid(row: readonly BandKid[], $: CheerioAPI): BandKid {
  const top = Math.min(...row.map((k) => k.rect.y));
  const left = Math.min(...row.map((k) => k.rect.x));
  const bottom = Math.max(...row.map((k) => k.rect.y + k.rect.height));
  const right = Math.max(...row.map((k) => k.rect.x + k.rect.width));
  const members = row.map((k) => k.node);
  const cellWidths = [...row].sort((a, b) => a.rect.x - b.rect.x).map((k) => k.rect.width);
  return {
    node: members[0]!,
    $el: $(members),
    rect: { x: left, y: top, width: right - left, height: bottom - top },
    members,
    cellWidths,
  };
}

/**
 * 行にまとめたとき、幅いっぱい（帯のある階層の幅の 9 割以上）の 1 つの子が見出しを持つ行があるか。
 * 見出しが幅いっぱいの行にもあれば、その見出しはセクションの題名で、カードの題名だけの格子
 * （どの行もカードが横に並ぶ）は分けない（ADR-0056 Amendment 12）。
 * With rows grouped, whether a row made of one full-width child (at least 90% of the band level's
 * width) holds a heading. Then the headings are section titles; a grid of card titles only (every
 * row is cards side by side) is not split (ADR-0056 Amendment 12).
 */
function hasFullWidthTitledRow(
  rows: readonly BandKid[],
  level: MeasuredRect,
  geometry: SectionMeasuredGeometry
): boolean {
  return rows.some(
    (r) =>
      !r.members &&
      r.rect.width >= level.width * INNER_BAND_MIN_WIDTH_RATIO &&
      collectHeadings([r], geometry).length > 0
  );
}
