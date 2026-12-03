// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector
 *
 * Webページのセクション検出ロジック
 * cheerioを使用してHTMLを解析し、セクションを検出・分類する
 *
 * @module @reftrixmcp/webdesign-core/section-detector
 */

import * as cheerio from "cheerio";
import type { Element as DomElement } from "domhandler";
import { v4 as uuidv4 } from "uuid";
import type {
  SectionDetectorOptions,
  DetectedSection,
  SectionType,
  SectionContent,
  SectionStyle,
  ElementInfo,
  PositionInfo,
  ButtonType,
  SectionClassificationRule,
  SectionDetectOptions,
  SectionMeasuredGeometry,
  MeasuredRect,
} from "../types/section.types";
import {
  ARIA_LANDMARK_ROLES,
  SEMANTIC_TAGS,
  SECTION_TYPE_MAPPINGS,
  HTML_SNIPPET_MAX_SIZE,
} from "../types/section.types";
// CSS identifier escape SSOT (W6 Issue A PR-2 / F-M-01, SEC `019ef01e`).
// id/class token を selector に埋める際の唯一の escape 実装。inline 再実装禁止。
import { escapeCssIdentifier } from "@reftrixmcp/core";
import { joinFooterNeighbours } from "./footer-join";
import {
  DEFAULT_MEASURED_VIEWPORT,
  NON_SECTION_TAGS,
  bandSplitTargets,
  bandSelector,
  collectVisualBlocks,
  isSectionSized,
  measuredViewport,
  rectOf,
  resolveNestedCandidates,
  splitInnerBands,
  type InnerBand,
} from "./candidates";
import { GALLERY_NAMED_MIN_CONFIDENCE, namesGallery } from "./gallery-name";
import { sectionLabelHeading } from "./section-label";
import { classTokens, lookupHeading, lookupTokens, withoutHookClasses } from "./vocabulary";

// Type alias for Cheerio elements
type CheerioElement = cheerio.Cheerio<DomElement>;
type CheerioAPI = cheerio.CheerioAPI;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CheerioAnyElement = cheerio.Cheerio<any>;

// =========================================
// Classification Rules
// =========================================

const CLASSIFICATION_RULES: SectionClassificationRule[] = [
  // Hero detection rules
  {
    name: "hero-class",
    targetType: "hero",
    // ADR-0056 Amendment 2: "banner" は hero と即断しない（日本語サイトのバナー枠はリンクの帯）
    // "banner" no longer means hero by itself (banner tiles are link bands on many sites)
    classPatterns: [/hero/i, /jumbotron/i, /masthead/i],
    idPatterns: [/hero/i],
    baseConfidence: 0.85,
  },
  {
    name: "hero-content",
    targetType: "hero",
    contentConditions: {
      requiresH1: true,
      requiresButton: true,
    },
    positionConditions: {
      isNearTop: true,
    },
    baseConfidence: 0.75,
  },
  // Navigation detection rules
  {
    name: "navigation-tag",
    targetType: "navigation",
    tagNames: ["nav"],
    ariaRoles: ["navigation"], // banner は hero/header エリアを示すため除外
    baseConfidence: 0.95,
  },
  {
    name: "navigation-class",
    targetType: "navigation",
    // ADR-0056 Amendment 2: /header/i を外した（p-card__header・section-header は navigation ではない）
    // /header/i removed (p-card__header, section-header are not navigation)
    classPatterns: [/nav/i, /menu/i, /navigation/i, /navbar/i],
    baseConfidence: 0.8,
  },
  // Feature detection rules (P1-1: ID属性強化)
  {
    name: "feature-id",
    targetType: "feature",
    // id="features", id="feature", id="features-section", id="mcp-tools" などを検出
    idPatterns: [/^features?$/i, /^features?-/i, /mcp-tools/i, /tools/i],
    baseConfidence: 0.85,
  },
  {
    name: "feature-class",
    targetType: "feature",
    classPatterns: [/feature/i, /benefit/i, /service/i, /grid/i, /column/i],
    baseConfidence: 0.8,
  },
  {
    name: "feature-grid",
    targetType: "feature",
    // P1-1: Tailwind グリッドクラスパターン検出
    classPatterns: [
      /grid-cols-[2-4]/i,
      /md:grid-cols-[2-4]/i,
      /lg:grid-cols-[2-4]/i,
      /sm:grid-cols-[2-4]/i,
    ],
    baseConfidence: 0.75,
  },
  {
    name: "feature-content",
    targetType: "feature",
    contentConditions: {
      minImages: 2,
      minHeadings: 2,
    },
    baseConfidence: 0.7,
  },
  // CTA detection rules (P1-1: 信頼度と検出強化)
  {
    name: "cta-id",
    targetType: "cta",
    // id="cta", id="cta-section", id="call-to-action" などを検出
    idPatterns: [/^cta$/i, /^cta-/i, /call-to-action/i],
    baseConfidence: 0.85,
  },
  {
    name: "cta-class",
    targetType: "cta",
    classPatterns: [/cta/i, /call-to-action/i, /action/i, /signup/i],
    baseConfidence: 0.85,
  },
  {
    name: "cta-content",
    targetType: "cta",
    contentConditions: {
      requiresButton: true,
    },
    // P1-1: CTAの基礎信頼度を引き上げ（0.6 → 0.7）
    baseConfidence: 0.7,
  },
  // Testimonial detection rules
  {
    name: "testimonial-class",
    targetType: "testimonial",
    classPatterns: [/testimonial/i, /review/i, /quote/i, /customer/i, /feedback/i],
    baseConfidence: 0.85,
  },
  // Pricing detection rules
  {
    name: "pricing-class",
    targetType: "pricing",
    classPatterns: [/pricing/i, /price/i, /plan/i, /package/i, /subscription/i],
    baseConfidence: 0.9,
  },
  // Footer detection rules
  {
    name: "footer-tag",
    targetType: "footer",
    tagNames: ["footer"],
    ariaRoles: ["contentinfo"],
    baseConfidence: 0.95,
  },
  {
    name: "footer-class",
    targetType: "footer",
    classPatterns: [/footer/i, /bottom/i],
    baseConfidence: 0.8,
  },
  // About detection rules
  {
    name: "about-class",
    targetType: "about",
    classPatterns: [/about/i, /company/i, /team/i, /story/i, /who-we-are/i],
    baseConfidence: 0.85,
  },
  // Contact detection rules
  {
    name: "contact-class",
    targetType: "contact",
    classPatterns: [/contact/i, /get-in-touch/i, /reach/i],
    baseConfidence: 0.85,
  },
  // Gallery detection rules
  {
    name: "gallery-class",
    targetType: "gallery",
    classPatterns: [/gallery/i, /portfolio/i, /showcase/i, /work/i, /project/i],
    idPatterns: [/gallery/i, /portfolio/i, /showcase/i, /stories/i, /works/i, /projects/i],
    baseConfidence: 0.85,
  },
  {
    name: "gallery-content",
    targetType: "gallery",
    contentConditions: {
      minImages: 4,
    },
    // Higher than feature-content (0.7) to prioritize gallery when 4+ images
    baseConfidence: 0.75,
  },
  // Extended type detection rules
  // Partners/Clients detection
  {
    name: "partners-class",
    targetType: "partners",
    classPatterns: [/partners?/i, /clients?/i, /sponsors?/i, /logos?/i, /brands?/i, /trusted/i],
    idPatterns: [/partners?/i, /clients?/i, /sponsors?/i, /logos?/i],
    baseConfidence: 0.85,
  },
  // Team detection
  {
    name: "team-class",
    targetType: "team",
    classPatterns: [/team/i, /members?/i, /people/i, /staff/i, /leadership/i, /board/i],
    idPatterns: [/team/i, /board/i, /members?/i, /leadership/i],
    baseConfidence: 0.85,
  },
  // Stories/Case Studies detection
  {
    name: "stories-class",
    targetType: "stories",
    classPatterns: [/stories/i, /case-stud/i, /success/i, /use-case/i],
    idPatterns: [/stories/i, /cases?/i],
    baseConfidence: 0.85,
  },
  // Research detection
  {
    name: "research-class",
    targetType: "research",
    classPatterns: [/research/i, /study/i, /data/i, /insights?/i, /report/i, /findings?/i],
    idPatterns: [/research/i, /study/i, /insights?/i],
    baseConfidence: 0.85,
  },
  // Subscribe/Newsletter detection
  {
    name: "subscribe-class",
    targetType: "subscribe",
    classPatterns: [/subscribe/i, /newsletter/i, /signup/i, /follow/i, /updates?/i, /notify/i],
    idPatterns: [/subscribe/i, /newsletter/i, /follow/i, /updates?/i],
    baseConfidence: 0.85,
  },
  // Stats/Metrics detection
  {
    name: "stats-class",
    targetType: "stats",
    classPatterns: [/stats?/i, /metrics?/i, /numbers?/i, /figures?/i, /counter/i, /achievements?/i],
    idPatterns: [/stats?/i, /metrics?/i, /numbers?/i],
    baseConfidence: 0.85,
  },
  // FAQ detection
  {
    name: "faq-class",
    targetType: "faq",
    classPatterns: [/faq/i, /questions?/i, /accordion/i, /support/i, /help/i],
    idPatterns: [/faq/i, /questions?/i],
    baseConfidence: 0.85,
  },
];

// =========================================
// Helper Functions
// =========================================

/**
 * 子要素に指定されたクラスパターンがマッチするかチェック
 * Tailwind CSSサイトでは親要素ではなく子要素にグリッドクラス等が設定されることが多いため、
 * 再帰的に子要素をチェックする（深さ3まで）
 *
 * @param $el - 親要素
 * @param $ - Cheerio API
 * @param patterns - チェックするクラスパターンの配列
 * @param maxDepth - 検索する最大の深さ（デフォルト: 3）
 * @returns マッチした場合true
 */
function hasChildMatchingClassPattern(
  $el: CheerioElement,
  $: CheerioAPI,
  patterns: RegExp[],
  maxDepth: number = 3
): boolean {
  if (maxDepth <= 0) return false;

  const children = $el.children();
  for (let i = 0; i < children.length; i++) {
    const $child = $(children[i]) as CheerioElement;
    const childClasses = $child.attr("class") || "";

    // 子要素のクラスをチェック
    for (const pattern of patterns) {
      if (pattern.test(childClasses)) {
        return true;
      }
    }

    // 再帰的に孫要素もチェック
    if (hasChildMatchingClassPattern($child, $, patterns, maxDepth - 1)) {
      return true;
    }
  }

  return false;
}

/**
 * Tailwind CSSのグリッドパターン（子要素チェック用）
 * feature/pricingセクション検出に使用
 */
const TAILWIND_GRID_PATTERNS: RegExp[] = [
  /grid-cols-[2-6]/i,
  /md:grid-cols-[2-6]/i,
  /lg:grid-cols-[2-6]/i,
  /sm:grid-cols-[2-6]/i,
  /xl:grid-cols-[2-6]/i,
  /2xl:grid-cols-[2-6]/i,
  /flex.*gap/i,
  /gap-[0-9]/i,
];

// =========================================
// P2 Enhancement: Tailwind Pattern Dictionary
// =========================================

/**
 * Tailwind CSS Flexboxパターン
 * レイアウト構造の検出に使用
 */
const TAILWIND_FLEX_PATTERNS: RegExp[] = [
  // Basic flex
  /\bflex\b/i,
  /\bflex-row\b/i,
  /\bflex-col\b/i,
  // Alignment
  /\bitems-center\b/i,
  /\bitems-start\b/i,
  /\bitems-end\b/i,
  /\bitems-stretch\b/i,
  /\bitems-baseline\b/i,
  // Justification
  /\bjustify-center\b/i,
  /\bjustify-between\b/i,
  /\bjustify-around\b/i,
  /\bjustify-evenly\b/i,
  /\bjustify-start\b/i,
  /\bjustify-end\b/i,
  // Flex wrap
  /\bflex-wrap\b/i,
  /\bflex-nowrap\b/i,
  // Flex grow/shrink
  /\bflex-1\b/i,
  /\bflex-auto\b/i,
  /\bflex-none\b/i,
  // Responsive prefixes
  /\bsm:flex\b/i,
  /\bmd:flex\b/i,
  /\blg:flex\b/i,
  /\bxl:flex\b/i,
  /\b2xl:flex\b/i,
];

/**
 * Tailwind CSS スペーシングパターン
 * コンテンツ間隔の検出に使用
 */
const TAILWIND_SPACING_PATTERNS: RegExp[] = [
  // Space utilities
  /\bspace-y-[0-9]+\b/i,
  /\bspace-x-[0-9]+\b/i,
  /\bspace-y-px\b/i,
  /\bspace-x-px\b/i,
  // Gap utilities
  /\bgap-[0-9]+\b/i,
  /\bgap-x-[0-9]+\b/i,
  /\bgap-y-[0-9]+\b/i,
  /\bgap-px\b/i,
  // Responsive gap
  /\bsm:gap-[0-9]+\b/i,
  /\bmd:gap-[0-9]+\b/i,
  /\blg:gap-[0-9]+\b/i,
  /\bxl:gap-[0-9]+\b/i,
  /\b2xl:gap-[0-9]+\b/i,
  // Responsive space
  /\bsm:space-[xy]-[0-9]+\b/i,
  /\bmd:space-[xy]-[0-9]+\b/i,
  /\blg:space-[xy]-[0-9]+\b/i,
];

/**
 * Tailwind CSS コンテナパターン
 * セクションの構造検出に使用
 */
const TAILWIND_CONTAINER_PATTERNS: RegExp[] = [
  // Container
  /\bcontainer\b/i,
  // Max width utilities
  /\bmax-w-[0-9]xl\b/i,
  /\bmax-w-screen-[a-z]+\b/i,
  /\bmax-w-full\b/i,
  /\bmax-w-prose\b/i,
  // Centering
  /\bmx-auto\b/i,
  // Padding utilities for container
  /\bpx-[0-9]+\b/i,
  /\bpy-[0-9]+\b/i,
  // Responsive container
  /\bsm:container\b/i,
  /\bmd:container\b/i,
  /\blg:container\b/i,
];

/**
 * Tailwind CSS 背景色パターン
 * CTA/Pricing等のセクション検出に使用
 */
const TAILWIND_BG_PATTERNS: RegExp[] = [
  // Solid colors (common accent colors)
  /\bbg-indigo-[0-9]+\b/i,
  /\bbg-blue-[0-9]+\b/i,
  /\bbg-purple-[0-9]+\b/i,
  /\bbg-green-[0-9]+\b/i,
  /\bbg-red-[0-9]+\b/i,
  /\bbg-orange-[0-9]+\b/i,
  /\bbg-pink-[0-9]+\b/i,
  /\bbg-teal-[0-9]+\b/i,
  // Neutral colors
  /\bbg-gray-[0-9]+\b/i,
  /\bbg-slate-[0-9]+\b/i,
  /\bbg-zinc-[0-9]+\b/i,
  /\bbg-neutral-[0-9]+\b/i,
  /\bbg-stone-[0-9]+\b/i,
  // Special
  /\bbg-white\b/i,
  /\bbg-black\b/i,
  /\bbg-transparent\b/i,
  // Gradient
  /\bbg-gradient-to-[trbl]+\b/i,
  /\bfrom-[a-z]+-[0-9]+\b/i,
  /\bto-[a-z]+-[0-9]+\b/i,
  /\bvia-[a-z]+-[0-9]+\b/i,
];

/**
 * Tailwind CSS テキストスタイルパターン
 * ヘッダー/コンテンツエリアの検出補助
 */
const TAILWIND_TEXT_PATTERNS: RegExp[] = [
  // Font size
  /\btext-[0-9]?xl\b/i,
  /\btext-[2-9]xl\b/i,
  /\btext-lg\b/i,
  /\btext-base\b/i,
  /\btext-sm\b/i,
  /\btext-xs\b/i,
  // Font weight
  /\bfont-bold\b/i,
  /\bfont-semibold\b/i,
  /\bfont-medium\b/i,
  /\bfont-light\b/i,
  /\bfont-extrabold\b/i,
  // Text alignment
  /\btext-center\b/i,
  /\btext-left\b/i,
  /\btext-right\b/i,
  // Text color
  /\btext-white\b/i,
  /\btext-black\b/i,
  /\btext-gray-[0-9]+\b/i,
];

/**
 * Tailwind CSS ナビゲーションパターン
 * ナビゲーション/ヘッダー検出に使用
 */
const TAILWIND_NAV_PATTERNS: RegExp[] = [
  // Fixed/Sticky positioning
  /\bfixed\b/i,
  /\bsticky\b/i,
  /\btop-0\b/i,
  /\bleft-0\b/i,
  /\bright-0\b/i,
  // Z-index (common for nav)
  /\bz-[0-9]+\b/i,
  /\bz-50\b/i,
  // Shadow (common for sticky nav)
  /\bshadow-sm\b/i,
  /\bshadow\b/i,
  /\bshadow-md\b/i,
  // Backdrop
  /\bbackdrop-blur\b/i,
  /\bbg-opacity-[0-9]+\b/i,
];

/**
 * Tailwind CSS ヒーローセクションパターン
 * ヒーロー検出の信頼度向上に使用
 */
const TAILWIND_HERO_PATTERNS: RegExp[] = [
  // Large vertical padding (hero sections typically have)
  /\bpt-[12][0-9]\b/i, // pt-10 ~ pt-29
  /\bpb-[12][0-9]\b/i, // pb-10 ~ pb-29
  /\bpy-[12][0-9]\b/i, // py-10 ~ py-29
  // Min height
  /\bmin-h-screen\b/i,
  /\bmin-h-\[.+\]\b/i,
  /\bh-screen\b/i,
  // Hero gradient backgrounds
  /\bbg-gradient-to-[trblxy]+\b/i,
  // Responsive padding
  /\bsm:pt-[0-9]+\b/i,
  /\bmd:pt-[0-9]+\b/i,
  /\blg:pt-[0-9]+\b/i,
];

/**
 * 統合パターン辞書 - セクションタイプごとの関連パターン
 * 検出信頼度の計算に使用
 */
const TAILWIND_SECTION_PATTERNS: Record<string, RegExp[]> = {
  navigation: TAILWIND_NAV_PATTERNS,
  hero: [...TAILWIND_HERO_PATTERNS, ...TAILWIND_TEXT_PATTERNS.slice(0, 6)], // Large text patterns
  feature: [...TAILWIND_GRID_PATTERNS, ...TAILWIND_FLEX_PATTERNS],
  cta: [...TAILWIND_BG_PATTERNS, ...TAILWIND_TEXT_PATTERNS.slice(0, 3)], // Bold text + bg colors
  pricing: [...TAILWIND_GRID_PATTERNS, ...TAILWIND_FLEX_PATTERNS],
  testimonial: [...TAILWIND_FLEX_PATTERNS, ...TAILWIND_SPACING_PATTERNS],
  footer: [
    ...TAILWIND_BG_PATTERNS,
    ...TAILWIND_FLEX_PATTERNS,
    ...TAILWIND_TEXT_PATTERNS.slice(10, 14),
  ], // Text color patterns
};

/**
 * 要素の同一タグ兄弟内での 1-based 出現順 (`:nth-of-type(k)`) を算出する。
 * cheerio の per-tag sibling order (F-L-06): 直前の同一タグ兄弟数 + 1。
 *
 * Computes the 1-based same-tag sibling order (`:nth-of-type(k)`) via cheerio's
 * per-tag sibling order (F-L-06): number of preceding same-tag siblings + 1.
 */
function computeNthOfType($el: CheerioElement, tagName: string): number {
  if (!tagName) return 1;
  try {
    return $el.prevAll(tagName).length + 1;
  } catch {
    return 1;
  }
}

/**
 * 要素の安定 CSS セレクタを生成する (W6 Issue A PR-2 / F-M-04 拡張)。
 *
 * 優先順位 (段階的劣化):
 *   1. `${tag}#${escape(id)}`                     — id があり最も安定。
 *   2. `${tag}.${escape(class0)}:nth-of-type(k)`  — id 無し時、tag+class+出現順で曖昧性解消。
 *   3. `${tag}:nth-of-type(k)`                     — class も無い時の fallback。
 *   4. `${tag}`                                    — nth も解決不能な最終 fallback。
 *
 * id/class token は **必ず `@reftrixmcp/core` の escape SSOT を経由** する (F-M-01,
 * ADDENDUM B: id arm も escape)。`:nth-of-type` で同 tag/class 兄弟 section の
 * 曖昧性を解消し、bbox-resolve 側の `document.querySelector` が意図しない先頭要素を
 * 返すのを防ぐ (R-1)。`k` の source = cheerio per-tag sibling order (F-L-06)。
 * live-DOM での nth-of-type 等価性は仮定であり、乖離時は bbox-resolve 側の
 * population-parity honest-skip が silent-wrong を防ぐ。
 *
 * Generates a stable CSS selector (W6 Issue A PR-2 / F-M-04 extension). The id and
 * class tokens always go through the `@reftrixmcp/core` escape SSOT (F-M-01,
 * ADDENDUM B: the id arm is escaped too). `:nth-of-type(k)` (k = cheerio per-tag
 * sibling order, F-L-06) disambiguates same-tag/class sibling sections.
 */
function generateSelector(
  $el: CheerioElement,
  tagName: string,
  id?: string,
  classes: string[] = []
): string {
  if (id) {
    return `${tagName}#${escapeCssIdentifier(id)}`;
  }
  const nth = computeNthOfType($el, tagName);
  if (classes.length > 0 && classes[0]) {
    return `${tagName}.${escapeCssIdentifier(classes[0])}:nth-of-type(${nth})`;
  }
  if (tagName) {
    return `${tagName}:nth-of-type(${nth})`;
  }
  return tagName;
}

/**
 * 要素のHTMLスニペットを抽出
 * サイズ制限を超える場合は切り詰める
 *
 * @param $el - Cheerio要素
 * @param $ - Cheerio API
 * @returns サニタイズ済みHTMLスニペット（最大50KB）
 */
function extractHtmlSnippet($el: CheerioElement, $: CheerioAPI): string | undefined {
  try {
    // 要素のouterHTMLを取得
    let html = $.html($el);

    if (!html || html.trim().length === 0) {
      return undefined;
    }

    // サイズチェック（UTF-8バイト数で計算）
    const byteLength = Buffer.byteLength(html, "utf8");

    if (byteLength <= HTML_SNIPPET_MAX_SIZE) {
      return html;
    }

    // サイズ超過の場合、script/style/svg/noscriptを除去して再試行
    const $clone = $el.clone();
    $clone.find("script, style, svg, noscript, iframe").remove();
    html = $.html($clone);

    const reducedByteLength = Buffer.byteLength(html, "utf8");
    if (reducedByteLength <= HTML_SNIPPET_MAX_SIZE) {
      return html;
    }

    // それでもサイズを超える場合は、HTMLを切り詰める
    // バイト数ではなく文字数で切り詰め（マルチバイト文字対応）
    // おおよそ1文字 = 3バイトと仮定して安全マージンを取る
    const maxChars = Math.floor(HTML_SNIPPET_MAX_SIZE / 3);
    if (html.length > maxChars) {
      html = html.substring(0, maxChars) + "<!-- truncated -->";
    }

    return html;
  } catch {
    // エラーが発生した場合はundefinedを返す
    return undefined;
  }
}

/**
 * インラインスタイルからスタイル情報を抽出
 */
function extractStyles(styleAttr: string | undefined): SectionStyle {
  const style: SectionStyle = {};

  if (!styleAttr) {
    return style;
  }

  // Background color extraction
  const bgColorMatch = styleAttr.match(/background-color:\s*([^;]+)/i);
  if (bgColorMatch && bgColorMatch[1]) {
    style.backgroundColor = bgColorMatch[1].trim();
  }

  // Text color extraction
  const colorMatch = styleAttr.match(/(?:^|;)\s*color:\s*([^;]+)/i);
  if (colorMatch && colorMatch[1]) {
    style.textColor = colorMatch[1].trim();
  }

  // Gradient detection
  if (styleAttr.match(/gradient/i)) {
    style.hasGradient = true;
  }

  // Background image detection
  if (styleAttr.match(/background-image:\s*url/i) || styleAttr.match(/background:\s*[^;]*url/i)) {
    style.hasImage = true;
  }

  return style;
}

/**
 * ボタンタイプを分類
 */
function classifyButtonType($el: CheerioElement, _$: CheerioAPI): ButtonType {
  const classList = ($el.attr("class") || "").toLowerCase();
  const tagName = $el.prop("tagName")?.toLowerCase() || "";

  if (classList.includes("primary") || classList.includes("btn-primary")) {
    return "primary";
  }
  if (classList.includes("secondary") || classList.includes("btn-secondary")) {
    return "secondary";
  }
  if (classList.includes("link") || classList.includes("btn-link") || tagName === "a") {
    // Only classify as link if it's an anchor tag with button-like class
    if (tagName === "a" && classList.includes("btn")) {
      return "link";
    }
  }

  // Default to primary if it has prominent styling
  if (classList.includes("large") || classList.includes("main") || classList.includes("cta")) {
    return "primary";
  }

  return "primary";
}

/**
 * コンテンツ抽出
 */
function extractContent($el: CheerioElement, $: CheerioAPI): SectionContent {
  const headings: SectionContent["headings"] = [];
  const paragraphs: string[] = [];
  const links: SectionContent["links"] = [];
  const images: SectionContent["images"] = [];
  const buttons: SectionContent["buttons"] = [];

  // Extract headings
  $el.find("h1, h2, h3, h4, h5, h6").each((_, el) => {
    const $heading = $(el);
    const tagName = $heading.prop("tagName")?.toLowerCase() || "";
    const level = parseInt(tagName.charAt(1), 10);
    const text = $heading.text().trim();
    if (text) {
      headings.push({ level, text });
    }
  });

  // Extract paragraphs
  $el.find("p").each((_, el) => {
    const text = $(el).text().trim();
    if (text) {
      paragraphs.push(text);
    }
  });

  // Extract links (P1-1: ボタン風リンクも links に追加してCTA検出を強化)
  $el.find("a").each((_, el) => {
    const $link = $(el);
    const href = $link.attr("href") || "";
    const text = $link.text().trim();
    const classList = ($link.attr("class") || "").toLowerCase();

    // Always add to links array (P1-1: CTAのアクションリンク検出用)
    if (text || href) {
      links.push({ text, href });
    }

    // Additionally add to buttons if it's a button-style link
    if (classList.includes("btn") || classList.includes("button")) {
      buttons.push({
        text,
        type: classifyButtonType($link, $),
      });
    }
  });

  // Extract images
  $el.find("img").each((_, el) => {
    const $img = $(el);
    const src = $img.attr("src") || "";
    const alt = $img.attr("alt");
    if (src) {
      images.push({ src, alt: alt || undefined });
    }
  });

  // Extract buttons (button elements and input[type="submit"])
  $el.find('button, input[type="submit"]').each((_, el) => {
    const $btn = $(el);
    let text = $btn.text().trim();
    if (!text) {
      text = $btn.attr("value") || "";
    }
    if (text) {
      buttons.push({
        text,
        type: classifyButtonType($btn, $),
      });
    }
  });

  return { headings, paragraphs, links, images, buttons };
}

/**
 * セクションタイプを推定
 */
function classifySectionType(
  $el: CheerioElement,
  _$: CheerioAPI,
  content: SectionContent,
  position: PositionInfo,
  options: Required<SectionDetectorOptions>,
  allowed: (type: SectionType) => boolean,
  labelHeading: string
): { type: SectionType; confidence: number } {
  const tagName = ($el.prop("tagName") || "").toLowerCase();
  const id = $el.attr("id") || "";
  // 状態・振る舞いのクラス（`logo_change_trigger` など）は部分一致の規則にも使わない（Amendment 9）
  // Hook classes (e.g. `logo_change_trigger`) are not matched by the substring rules either (Amendment 9)
  const classList = withoutHookClasses($el.attr("class") || "");
  const role = $el.attr("role") || "";

  let bestType = "unknown" as SectionType;
  let bestConfidence = 0;
  // 許されない型（位置の条件を満たさない hero / footer / navigation など）は採らない
  // Disallowed types (hero / footer / navigation failing their position rules) are never taken
  const propose = (type: SectionType, confidence: number): void => {
    if (allowed(type)) {
      bestType = type;
      bestConfidence = confidence;
    }
  };

  // Special case: role="banner" + hero class patterns → hero (not navigation)
  // WAI-ARIA banner role is often used with hero sections in modern web design
  const heroClassPatterns = [/hero/i, /jumbotron/i, /masthead/i];
  const hasHeroClass = heroClassPatterns.some((p) => p.test(classList));
  const hasHeroId = /hero/i.test(id);

  if (role === "banner" && (hasHeroClass || hasHeroId)) {
    // Hero class + banner role = hero section with high confidence
    propose("hero", 0.92);
  } else if (options.detectLandmarks && role) {
    // Check ARIA landmarks (standard behavior)
    const mapping = SECTION_TYPE_MAPPINGS[role];
    if (mapping && mapping.confidence > bestConfidence) {
      propose(mapping.sectionType, mapping.confidence);
    }
  }

  // Check semantic tags
  if (options.detectSemanticTags) {
    const mapping = SECTION_TYPE_MAPPINGS[tagName];
    if (mapping && mapping.confidence > bestConfidence) {
      propose(mapping.sectionType, mapping.confidence);
    }
  }

  // Apply classification rules
  for (const rule of CLASSIFICATION_RULES) {
    let ruleMatches = false;
    let ruleConfidence = rule.baseConfidence;
    let matchCount = 0; // 複数指標マッチ時のブースト用

    // Check tag names
    if (rule.tagNames && rule.tagNames.includes(tagName)) {
      ruleMatches = true;
      matchCount++;
    }

    // Check ARIA roles
    if (rule.ariaRoles && rule.ariaRoles.includes(role)) {
      ruleMatches = true;
      matchCount++;
    }

    // Check class patterns
    if (rule.classPatterns) {
      for (const pattern of rule.classPatterns) {
        if (pattern.test(classList)) {
          ruleMatches = true;
          matchCount++;
          break;
        }
      }
    }

    // Check ID patterns
    if (rule.idPatterns) {
      for (const pattern of rule.idPatterns) {
        if (pattern.test(id)) {
          ruleMatches = true;
          matchCount++;
          break;
        }
      }
    }

    // 複数の指標がマッチした場合、信頼度をブースト（最大0.97）
    if (matchCount >= 2) {
      ruleConfidence = Math.min(0.97, ruleConfidence + 0.05 * (matchCount - 1));
    }

    // Check content conditions
    if (rule.contentConditions) {
      const cc = rule.contentConditions;
      let contentMatches = true;

      if (cc.requiresH1) {
        const hasH1 = content.headings.some((h) => h.level === 1);
        if (!hasH1) contentMatches = false;
      }

      if (cc.requiresButton) {
        if (content.buttons.length === 0) contentMatches = false;
      }

      if (cc.requiresImage) {
        if (content.images.length === 0) contentMatches = false;
      }

      if (cc.minHeadings !== undefined) {
        if (content.headings.length < cc.minHeadings) contentMatches = false;
      }

      if (cc.minImages !== undefined) {
        if (content.images.length < cc.minImages) contentMatches = false;
      }

      if (cc.minLinks !== undefined) {
        if (content.links.length < cc.minLinks) contentMatches = false;
      }

      if (contentMatches) {
        ruleMatches = true;
      }
    }

    // Check position conditions
    if (rule.positionConditions) {
      const pc = rule.positionConditions;
      let positionMatches = true;

      if (pc.isNearTop && position.startY > 100) {
        positionMatches = false;
      }

      if (pc.isNearBottom) {
        // This would need total page height, handle as best effort
        positionMatches = true;
      }

      if (positionMatches && ruleMatches) {
        ruleConfidence += 0.1;
      }
    }

    // Update best match
    if (ruleMatches && ruleConfidence > bestConfidence) {
      propose(rule.targetType, Math.min(ruleConfidence, 1));
    }
  }

  // Special case: Copyright text indicates footer (override other detections)
  const fullText = $el.text().toLowerCase();
  if (
    fullText.includes("copyright") ||
    fullText.includes("©") ||
    fullText.includes("all rights reserved")
  ) {
    // Copyright text is a strong indicator of footer, override other types
    if (bestType === "unknown" || bestConfidence < 0.8) {
      propose("footer", Math.max(bestConfidence, 0.75));
    }
  }

  // Special case: Form elements indicate contact
  // Form + email/textarea indicators strongly suggest contact, even if initially classified as cta
  if ($el.find("form").length > 0 && (bestType === "unknown" || bestType === "cta")) {
    const contactIndicators = $el.find(
      'input[type="email"], textarea, input[name*="email"], input[name*="message"]'
    ).length;
    if (contactIndicators > 0) {
      propose("contact", Math.max(bestConfidence, 0.75));
    }
  }

  // Special case: Blockquote indicates testimonial
  if ($el.find("blockquote").length > 0 && bestType === "unknown") {
    propose("testimonial", Math.max(bestConfidence, 0.7));
  }

  // =========================================
  // Tailwind CSS Support: Content-based pricing detection
  // =========================================
  // Check for pricing indicators BEFORE grid detection to prioritize price content
  // This is important because pricing sections often have multiple price cards
  const sectionText = $el.text();

  const hasPriceContent = PRICE_PATTERNS.some((p) => p.test(sectionText));
  const priceMatchCount = countPriceMentions(sectionText);

  // Pricing detection: Multiple price mentions + grid structure = pricing section
  if (hasPriceContent && priceMatchCount >= 2) {
    const hasChildGrid = hasChildMatchingClassPattern($el, _$, TAILWIND_GRID_PATTERNS, 3);
    const hasPricingClass = /pricing|price|plan|料金/i.test(classList + " " + id);

    if (hasChildGrid || hasPricingClass) {
      // Strong pricing indicators: price content + grid layout
      if (bestConfidence < 0.78) {
        propose("pricing", 0.78);
      }
    } else if (priceMatchCount >= 3) {
      // Multiple price mentions without grid = likely pricing
      if (bestConfidence < 0.72) {
        propose("pricing", 0.72);
      }
    }
  }

  // =========================================
  // Tailwind CSS Support: Child element grid pattern detection for feature
  // =========================================
  // When parent element doesn't have explicit section class names (Tailwind utility-first),
  // check child elements for grid patterns to detect feature sections
  if ((bestType === "unknown" || bestConfidence < 0.65) && bestType !== "pricing") {
    const hasChildGrid = hasChildMatchingClassPattern($el, _$, TAILWIND_GRID_PATTERNS, 3);

    if (hasChildGrid) {
      // Check for feature section indicators
      // Feature sections typically have multiple cards with heading + paragraph
      const childHeadings = $el.find("h2, h3, h4").length;
      const childParagraphs = $el.find("p").length;
      const hasFeaturePattern =
        /feature/i.test(classList) ||
        /feature/i.test(id) ||
        /service/i.test(classList) ||
        /benefit/i.test(classList);

      // 3+ heading+paragraph combinations suggest a feature section
      if (childHeadings >= 3 && childParagraphs >= 3) {
        if (bestConfidence < 0.7) {
          propose("feature", 0.7);
        }
      } else if (hasFeaturePattern && childHeadings >= 2) {
        if (bestConfidence < 0.7) {
          propose("feature", 0.7);
        }
      }
    }
  }

  // =========================================
  // Content-based detection fallback
  // =========================================
  // Additional content-based detection when type is still unknown
  if (bestType === "unknown" || bestConfidence < 0.5) {
    // Feature detection based on repeating content structure
    const h3Count = $el.find("h3").length;
    const h4Count = $el.find("h4").length;
    const pCount = $el.find("p").length;

    // Lowered threshold: 2+ h3/h4 with corresponding paragraphs = likely feature cards
    if ((h3Count >= 2 || h4Count >= 2) && pCount >= 2 && bestType === "unknown") {
      propose("feature", Math.max(bestConfidence, 0.6));
    }
  }

  // =========================================
  // Heading text analysis fallback
  // =========================================
  // When type is still unknown, analyze heading text for section type hints
  if (bestType === "unknown" || bestConfidence < 0.55) {
    // 題名として読める見出しだけを見る（全見出しの語を寄せ集めると記事の題名が当たる、Amendment 9）
    // Only the heading that names the section (pooling every heading hits article titles; Amendment 9)
    const allHeadingText = labelHeading.toLowerCase();

    // Map heading text keywords to section types
    const HEADING_TYPE_MAP: Array<{ patterns: RegExp; type: SectionType; confidence: number }> = [
      {
        patterns:
          /\b(features?|capabilities|what we offer|our solutions?|services?|why choose|our tools?)\b/i,
        type: "feature",
        confidence: 0.72,
      },
      {
        patterns: /\b(about|who we are|our story|our mission|our vision|company|背景|会社概要)\b/i,
        type: "about",
        confidence: 0.72,
      },
      {
        patterns: /\b(pricing|plans?|packages?|subscription|料金|プラン)\b/i,
        type: "pricing",
        confidence: 0.72,
      },
      {
        patterns: /\b(testimonials?|reviews?|what.*say|customer stories|お客様の声)\b/i,
        type: "testimonial",
        confidence: 0.7,
      },
      {
        patterns: /\b(contact|get in touch|reach out|talk to us|お問い合わせ|連絡)\b/i,
        type: "contact",
        confidence: 0.72,
      },
      {
        patterns: /\b(faq|frequently asked|questions?|よくある質問)\b/i,
        type: "faq",
        confidence: 0.75,
      },
      {
        patterns: /\b(team|our people|leadership|meet the|チーム|メンバー)\b/i,
        type: "team",
        confidence: 0.7,
      },
      {
        patterns: /\b(partners?|clients?|trusted by|brands?|パートナー)\b/i,
        type: "partners",
        confidence: 0.7,
      },
      {
        patterns: /\b(gallery|portfolio|our work|showcase|projects?|作品|実績)\b/i,
        type: "gallery",
        confidence: 0.7,
      },
      {
        patterns: /\b(case stud|success stories|stories|use cases?|事例)\b/i,
        type: "stories",
        confidence: 0.7,
      },
      {
        patterns: /\b(stats?|metrics?|by the numbers|achievements?|数字で見る|実績)\b/i,
        type: "stats",
        confidence: 0.7,
      },
      {
        patterns: /\b(subscribe|newsletter|stay updated|updates?|通知|ニュースレター)\b/i,
        type: "subscribe",
        confidence: 0.7,
      },
      {
        patterns: /\b(get started|try|sign up|start|join|begin|start free|始める|無料で始める)\b/i,
        type: "cta",
        confidence: 0.65,
      },
      {
        patterns: /\b(how it works|how to|steps?|process|workflow|使い方|仕組み)\b/i,
        type: "feature",
        confidence: 0.65,
      },
    ];

    for (const mapping of HEADING_TYPE_MAP) {
      if (mapping.patterns.test(allHeadingText) && mapping.confidence > bestConfidence) {
        propose(mapping.type, mapping.confidence);
        break;
      }
    }
  }

  // =========================================
  // Semantic keyword extraction from class/id names
  // =========================================
  // Parse hyphenated class names for semantic hints (e.g., "about-section", "team-grid")
  if (bestType === "unknown" || bestConfidence < 0.6) {
    // トークンは新しい語の表と同じ分け方にする（状態・振る舞いのクラスは語にしない。`logo_change_trigger`
    // を partners にしない、ADR-0056 Amendment 9）
    // Tokenised like the word table (state / behaviour hook classes are not words, so
    // `logo_change_trigger` is not partners; ADR-0056 Amendment 9)
    const tokens = classTokens(classList, id).filter((t) => t.length > 2);

    const SEMANTIC_TOKEN_MAP: Array<{ tokens: RegExp; type: SectionType; confidence: number }> = [
      { tokens: /^(hero|banner|masthead|jumbotron)$/i, type: "hero", confidence: 0.7 },
      {
        tokens: /^(features?|benefits?|services?|capabilities|solutions?)$/i,
        type: "feature",
        confidence: 0.68,
      },
      { tokens: /^(cta|calltoaction|action|signup)$/i, type: "cta", confidence: 0.68 },
      { tokens: /^(testimonials?|reviews?|quotes?)$/i, type: "testimonial", confidence: 0.68 },
      { tokens: /^(pricing|prices?|plans?|packages?)$/i, type: "pricing", confidence: 0.68 },
      { tokens: /^(footer|colophon)$/i, type: "footer", confidence: 0.68 },
      { tokens: /^(about|company|mission|vision|story)$/i, type: "about", confidence: 0.68 },
      { tokens: /^(contact|inquiry|reach)$/i, type: "contact", confidence: 0.68 },
      { tokens: /^(gallery|portfolio|showcase|works?)$/i, type: "gallery", confidence: 0.68 },
      { tokens: /^(partners?|clients?|sponsors?|logos?)$/i, type: "partners", confidence: 0.68 },
      { tokens: /^(team|members?|people|staff|leadership)$/i, type: "team", confidence: 0.68 },
      { tokens: /^(stories|cases?|studies)$/i, type: "stories", confidence: 0.68 },
      {
        tokens: /^(stats?|metrics?|numbers?|counter|achievements?)$/i,
        type: "stats",
        confidence: 0.68,
      },
      { tokens: /^(subscribe|newsletter|follow|updates?)$/i, type: "subscribe", confidence: 0.68 },
      { tokens: /^(faq|questions?|accordion|help)$/i, type: "faq", confidence: 0.68 },
      { tokens: /^(nav|navigation|menu|navbar)$/i, type: "navigation", confidence: 0.65 },
    ];

    for (const token of tokens) {
      for (const mapping of SEMANTIC_TOKEN_MAP) {
        if (mapping.tokens.test(token) && mapping.confidence > bestConfidence) {
          propose(mapping.type, mapping.confidence);
          break;
        }
      }
      if (bestType !== "unknown") break;
    }
  }

  // =========================================
  // List/link density heuristic
  // =========================================
  // Sections with many links but no other strong indicators → navigation or footer
  if (bestType === "unknown" && bestConfidence < 0.5) {
    const linkCount = content.links.length;
    const ulOlCount = $el.find("ul, ol").length;

    // Many links in list structure → likely navigation or footer
    if (linkCount >= 5 && ulOlCount >= 1) {
      propose("navigation", 0.55);
    }
  }

  // =========================================
  // P2 Enhancement: Tailwind Pattern Dictionary Confidence Boost
  // =========================================
  // When a section type is already detected, check for additional Tailwind patterns
  // to boost confidence if patterns match the detected type
  if (bestType !== "unknown" && bestConfidence < 0.9) {
    const sectionPatterns = TAILWIND_SECTION_PATTERNS[bestType];
    if (sectionPatterns) {
      let patternMatchCount = 0;

      // Check element's own classes
      for (const pattern of sectionPatterns) {
        if (pattern.test(classList)) {
          patternMatchCount++;
        }
      }

      // Check child elements for patterns (max depth 2)
      if (hasChildMatchingClassPattern($el, _$, sectionPatterns, 2)) {
        patternMatchCount += 2; // Child matches count more
      }

      // Boost confidence based on Tailwind pattern matches
      if (patternMatchCount >= 3) {
        bestConfidence = Math.min(0.95, bestConfidence + 0.08);
      } else if (patternMatchCount >= 2) {
        bestConfidence = Math.min(0.92, bestConfidence + 0.05);
      } else if (patternMatchCount >= 1) {
        bestConfidence = Math.min(0.88, bestConfidence + 0.03);
      }
    }
  }

  // =========================================
  // P2 Enhancement: Flex/Spacing Pattern Detection for Unknown Sections
  // =========================================
  // When section type is still unknown, use Tailwind flex/spacing patterns
  // to detect feature-like layouts
  if (bestType === "unknown" && bestConfidence < 0.6) {
    const hasFlexLayout = hasChildMatchingClassPattern($el, _$, TAILWIND_FLEX_PATTERNS, 3);
    const hasSpacingPattern = hasChildMatchingClassPattern($el, _$, TAILWIND_SPACING_PATTERNS, 3);
    const hasContainerPattern = TAILWIND_CONTAINER_PATTERNS.some((p) => p.test(classList));

    if (hasFlexLayout && hasSpacingPattern) {
      // Flex + spacing patterns suggest a structured content section
      const h3Count = $el.find("h3").length;
      const h4Count = $el.find("h4").length;

      if (h3Count >= 2 || h4Count >= 2) {
        propose("feature", 0.65);
      }
    }

    // Container with specific background colors may indicate CTA
    if (hasContainerPattern) {
      const hasCTABackground = TAILWIND_BG_PATTERNS.slice(0, 8).some((p) => p.test(classList));
      const hasButton = content.buttons.length > 0;

      if (hasCTABackground && hasButton) {
        propose("cta", 0.68);
      }
    }
  }

  return { type: bestType, confidence: bestConfidence };
}

// =========================================
// Measured geometry helpers
// =========================================

/**
 * 根要素の番号属性を読む（0 以上 7 桁以内の整数のみ）。
 * Reads the root element's number attribute (non-negative integer, at most 7 digits).
 */
function readElementPid(
  $el: CheerioAnyElement,
  measuredGeometry: SectionMeasuredGeometry | undefined
): number | undefined {
  if (!measuredGeometry) return undefined;
  const v = $el.attr(measuredGeometry.pidAttribute);
  if (v === undefined || !/^\d{1,7}$/.test(v)) return undefined;
  return Number(v);
}

/**
 * 要素数から見積もるセクションの高さ（実測が無いときだけ使う）。
 * Count-based section height estimate, used only without a measurement.
 */
function estimateSectionHeight(content: SectionContent): number {
  return Math.max(
    50,
    content.headings.length * 40 +
      content.paragraphs.length * 60 +
      content.images.length * 200 +
      content.buttons.length * 40
  );
}

/**
 * セクションの位置を決める。実測の矩形があればそれを使い、無ければ直前のセクションの
 * 終わり（`cursorY`）から推定の高さで並べる。実測を渡したときは `measured` を必ず付ける。
 * Resolves a section position: the measured rect when present, otherwise the estimate placed
 * after the previous section (`cursorY`). With measured geometry `measured` is always set.
 */
function resolveSectionPosition(
  content: SectionContent,
  cursorY: number,
  measuredGeometry: SectionMeasuredGeometry | undefined,
  pid: number | undefined
): PositionInfo {
  const rect = measuredGeometry && pid !== undefined ? measuredGeometry.rects.get(pid) : undefined;
  if (
    rect &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.height) &&
    rect.y >= 0 &&
    rect.height > 0
  ) {
    return { startY: rect.y, endY: rect.y + rect.height, height: rect.height, measured: true };
  }
  const height = estimateSectionHeight(content);
  const position: PositionInfo = { startY: cursorY, endY: cursorY + height, height };
  if (measuredGeometry) {
    position.measured = false;
  }
  return position;
}

/**
 * 要素情報を作る（番号は実測と結合できるときだけ）。
 * Builds the element info (the pid only when it can join a measurement).
 */
function buildElementInfo(
  tagName: string,
  selector: string,
  classes: string[],
  id: string | undefined,
  pid: number | undefined,
  band?: InnerBand
): ElementInfo {
  const element: ElementInfo = { tagName, selector, classes, id };
  if (pid !== undefined) {
    element.pid = pid;
  }
  if (band) {
    // 帯は根の番号を引き継ぎ、selector は根の selector + 帯の番号（ADR-0056 Amendment 6）
    // A band keeps the root pid; its selector is the root selector plus the band number
    element.selector = bandSelector(selector, band.index);
    element.band = { index: band.index, of: band.of };
  }
  return element;
}

/**
 * セクションを作る単位。通常は候補の要素 1 つで、帯に分けたブロックは帯ごとに 1 つ（根の要素＋帯）。
 * 内容・分類・snippet は `$content` から取る。通常は根の要素そのもので、帯は帯の子ノードの複製を
 * 入れた包み。要素の素性（タグ・id・クラス・番号・selector）は常に根のもの。
 * A unit to build one section from: normally one candidate element; a block split into bands
 * yields one unit per band (the root element plus the band). Content, classification and snippet
 * come from `$content`: the root element itself, or for a band a wrapper holding clones of the
 * band's child nodes. The element identity (tag, id, classes, pid, selector) is always the root's.
 */
interface SectionUnit {
  $root: CheerioAnyElement;
  $content: CheerioAnyElement;
  /** インラインスタイル（帯は持たない）/ Inline style (a band has none) */
  styleAttr: string | undefined;
  band?: InnerBand;
}

/**
 * 帯の子ノードの複製を 1 つの包み（属性なしの div）に入れる。元の DOM は動かさない（番号属性は
 * 複製に残る）。
 * Puts clones of a band's child nodes into one attribute-less div wrapper; the original DOM is
 * untouched (pid attributes stay on the clones).
 */
function wrapBandNodes($: CheerioAPI, nodes: readonly unknown[]): CheerioAnyElement {
  const $wrap = $("<div></div>");
  for (const node of nodes) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    $wrap.append($(node as any).clone());
  }
  return $wrap;
}

/**
 * 帯に分ける対象（視覚的なブロック、またはそれを含む最も近い生き残った候補）のうち、帯に分けられる
 * ものを帯の単位に展開する（実測があるときだけ）。
 * Expands the band-split targets (a visual block, or the nearest surviving candidate containing
 * it) that split into bands into one unit per band (measured geometry only).
 */
function expandBandUnits(
  elements: readonly CheerioAnyElement[],
  targetNodes: ReadonlySet<unknown>,
  $: CheerioAPI,
  geometry: SectionMeasuredGeometry | undefined
): SectionUnit[] {
  const units: SectionUnit[] = [];
  for (const $el of elements) {
    const node = $el.get(0);
    const bands =
      geometry && node !== undefined && targetNodes.has(node)
        ? splitInnerBands($el, $, geometry)
        : null;
    if (!bands) {
      units.push({ $root: $el, $content: $el, styleAttr: $el.attr("style") });
      continue;
    }
    for (const band of bands) {
      units.push({
        $root: $el,
        $content: wrapBandNodes($, band.nodes),
        styleAttr: undefined,
        band,
      });
    }
  }
  return units;
}

/**
 * 単位の位置: 帯は帯の実測、それ以外は根の実測か推定。
 * Position of a unit: a band's measurement; otherwise the root's measurement or the estimate.
 */
function unitPosition(
  unit: SectionUnit,
  content: SectionContent,
  cursorY: number,
  measuredGeometry: SectionMeasuredGeometry | undefined,
  pid: number | undefined
): PositionInfo {
  return unit.band
    ? bandPosition(unit.band)
    : resolveSectionPosition(content, cursorY, measuredGeometry, pid);
}

/** 帯の位置（実測の根の x・幅は帯の矩形に使う）/ Position of a band */
function bandPosition(info: InnerBand): PositionInfo {
  return {
    startY: info.startY,
    endY: info.endY,
    height: info.endY - info.startY,
    measured: true,
  };
}

/**
 * 実測があるときは見た目の順（y）に並べ替える（同じ y は DOM 順のまま、sort は安定）。
 * With measured geometry orders by rendered y (ties keep DOM order; the sort is stable).
 */
function orderByMeasuredY(
  sections: DetectedSection[],
  measuredGeometry: SectionMeasuredGeometry | undefined
): void {
  if (measuredGeometry) {
    sections.sort((a, b) => a.position.startY - b.position.startY);
  }
}

/**
 * estimatedTop の分母。実測があれば文書の高さ（セクションの終わりより短ければそちら）。
 * Denominator for estimatedTop: the measured document height (or the furthest section end).
 */
function pageHeightFor(
  measuredGeometry: SectionMeasuredGeometry | undefined,
  furthestEndY: number
): number {
  const documentHeight = measuredGeometry?.documentHeight;
  if (documentHeight !== undefined && Number.isFinite(documentHeight) && documentHeight > 0) {
    return Math.max(documentHeight, furthestEndY);
  }
  return furthestEndY > 0 ? furthestEndY : 1; // ゼロ除算防止 / avoid division by zero
}

// =========================================
// Candidate selection and classification in context (ADR-0056 Amendment 2)
// =========================================

/**
 * 候補にするクラス・id・data 属性のパターン。汎用の語（block / container / wrapper / module /
 * component、`[data-component]` / `[data-block]`）は ADR-0056 Amendment 2 で外した。
 * Class / id / data-attribute candidate patterns. Generic words (block / container / wrapper /
 * module / component, `[data-component]` / `[data-block]`) were removed in ADR-0056 Amendment 2.
 */
const SECTION_CLASS_PATTERNS: readonly string[] = [
  '[class*="section"]',
  '[class*="hero"]',
  '[class*="feature"]',
  '[class*="cta"]',
  '[class*="call-to-action"]',
  '[class*="testimonial"]',
  '[class*="pricing"]',
  '[class*="about"]',
  '[class*="contact"]',
  '[class*="gallery"]',
  '[class*="footer"]',
  '[class*="bottom"]',
  '[class*="banner"]',
  '[class*="nav"]',
  '[class*="review"]',
  '[class*="portfolio"]',
  '[id*="hero"]',
  '[id*="feature"]',
  '[id*="pricing"]',
  '[id*="contact"]',
  '[id*="about"]',
  '[id*="gallery"]',
  "[data-section]",
  'div[class*="-section"]',
  'div[class*="_section"]',
];

/** header を navigation とみなすリンク数の下限 / Min links for a header to be navigation */
export const NAV_MIN_LINKS = 3;

/** hero の最小の高さ（ビューポートの高さの割合）/ Min hero height (share of viewport height) */
export const HERO_MIN_HEIGHT_RATIO = 0.4;

/**
 * カルーセル（スライダー）の hero の最小の高さ（ビューポートの高さの割合）。key visual を低い
 * カルーセルで見せるページ向け（ADR-0056 Amendment 4）。
 * Min height (share of viewport height) of a carousel hero, for pages whose key visual is a short
 * carousel (ADR-0056 Amendment 4).
 */
export const HERO_CAROUSEL_MIN_HEIGHT_RATIO = 0.2;

/** カルーセルを示すクラス語 / Class words marking a carousel */
const CAROUSEL_TOKENS = /^(carousel|slider|slideshow|swiper|slick|splide|glide|flickity)$/;

/** 子孫のカルーセルの印を数える高さ（セクションの高さの割合）/ Min descendant height share */
export const CAROUSEL_MIN_SECTION_SHARE = 0.8;

/** カルーセルの判定で見る子孫の数の上限 / Max descendants inspected for carousel markers */
const CAROUSEL_SCAN_LIMIT = 200;

/**
 * クラス語・著作権表示から footer とみなす帯の開始（文書の高さの割合）。`<footer>` は位置に依らない。
 * Start of the band (share of document height) where class words / copyright mean footer;
 * a `<footer>` element counts anywhere.
 */
export const FOOTER_ZONE_START_RATIO = 0.8;

/**
 * 最上端の帯とみなす開始位置・高さの上限（ビューポートの高さの割合）。
 * Max start and height (share of viewport height) of a top bar.
 */
export const NAV_TOP_BAR_MAX_START_RATIO = 0.05;
export const NAV_TOP_BAR_MAX_HEIGHT_RATIO = 0.25;

/** 同じ帯とみなす navigation の間隔（px）/ Gap (px) under which navigation bars are merged */
export const NAV_BAND_GAP_PX = 8;

/** オーバーレイを示す語（hero にしない）/ Overlay words (never hero) */
const OVERLAY_TOKENS = /^(cookie|cookies|consent|gdpr|modal|dialog|popup|overlay|drawer|loader)$/;

/** navigation を示す語 / Navigation words */
const NAVIGATION_TOKENS = /^(nav|navi|navigation|navbar|gnav|globalnav|menu|header)$/;

/** header / nav 要素・role・クラス語で navigation らしいか / Navigation-like by tag, role or words */
function isNavigationLike($el: CheerioAnyElement): boolean {
  const tag = String($el.prop("tagName") ?? "").toLowerCase();
  const role = String($el.attr("role") ?? "").toLowerCase();
  if (tag === "header" || tag === "nav" || role === "banner" || role === "navigation") return true;
  return classTokens($el.attr("class") ?? "", $el.attr("id") ?? "").some((t) =>
    NAVIGATION_TOKENS.test(t)
  );
}

/** 要素の中のリンク数 / Number of links in an element */
function countLinks($el: CheerioAnyElement, _$: CheerioAPI): number {
  return $el.find("a").length;
}

/** 文書順に並べる / Sorts by document order */
function sortByDocumentOrder(elements: CheerioAnyElement[], $: CheerioAPI): CheerioAnyElement[] {
  const set = new Map<DomElement, CheerioAnyElement>();
  for (const $el of elements) {
    const node = $el.get(0) as DomElement | undefined;
    if (node) set.set(node, $el);
  }
  const ordered: CheerioAnyElement[] = [];
  $("*").each((_, el) => {
    const $el = set.get(el as DomElement);
    if ($el) ordered.push($el);
  });
  return ordered;
}

/** 中身が無いか（見出し・段落・画像・リンク・ボタンが無い）/ Has no content */
function isEmptyContent(content: SectionContent): boolean {
  return (
    content.headings.length === 0 &&
    content.paragraphs.length === 0 &&
    content.images.length === 0 &&
    content.links.length === 0 &&
    content.buttons.length === 0
  );
}

/**
 * 実測のあるページで番号の無い候補を、文書順で前の実測の終わりから、次の実測の始まりまでの間に
 * 置く。中身が無い、または間に余地が無ければ null（捨てる）。
 * On a measured page, places an unnumbered candidate after the previous measured band in document
 * order and before the next one; null (dropped) when it is empty or there is no room.
 */
function placeBetweenMeasured(
  bands: ReadonlyArray<MeasuredRect | undefined>,
  index: number,
  content: SectionContent
): PositionInfo | null {
  if (isEmptyContent(content)) return null;
  let startY = 0;
  for (let i = index - 1; i >= 0; i--) {
    const b = bands[i];
    if (b) {
      startY = b.y + b.height;
      break;
    }
  }
  let limit = Number.POSITIVE_INFINITY;
  for (let i = index + 1; i < bands.length; i++) {
    const b = bands[i];
    if (b) {
      limit = b.y;
      break;
    }
  }
  const height = Math.min(estimateSectionHeight(content), limit - startY);
  if (!Number.isFinite(height) || height <= 0) return null;
  return { startY, endY: startY + height, height, measured: false };
}

/** 分類の文脈 / Classification context */
interface ClassificationContext {
  /** 実測があるか / Whether geometry was measured */
  measured: boolean;
  viewportHeight: number;
  /** 文書の高さ（実測が無ければ 0）/ Document height (0 without a measurement) */
  documentHeight: number;
  linkCount: number;
}

/**
 * セクションの型を決める。手掛かりの順は (1) タグ・role、(2) 位置（hero は呼び出し側が実測の
 * 位置で選ぶ）、(3) クラス・id の語、(4) 最初の見出しの語、(5) 内容の手掛かり（従来の規則）。
 * - header / role=banner は最上部のビューポート内でリンクが 3 つ以上（または中に nav がある）
 *   ときだけ navigation。他の navigation の語も最上部のビューポート内だけ。
 * - クラス語・著作権表示の footer は文書の下 20% だけ（`<footer>` は位置に依らない）。
 * - 実測のあるセクションは語で hero にならない（`selectMeasuredHeroAndFooter` が位置で選ぶ）。
 * `disallow` の型は使わない（hero / footer の単一化で次の型を得るのに使う）。
 *
 * Decides the section type. Cue order: (1) tag / role, (2) position (the caller picks the hero
 * from measured positions), (3) class / id words, (4) words of the first heading, (5) content
 * cues (the legacy rules). A header / role=banner is navigation only inside the top viewport with
 * at least three links (or a nav inside); other navigation words also need the top viewport.
 * Footer by class words or copyright only in the bottom 20% (a `<footer>` counts anywhere). A
 * measured section never becomes hero by words. Types in `disallow` are skipped (used to get the
 * next type for the single-hero / single-footer rules).
 */
type Classification = { type: SectionType; confidence: number };

/** 要素の属性を小文字の文字列で読む / Reads an attribute as a lower-case string */
function attrText($el: CheerioAnyElement, name: string): string {
  return String($el.attr(name) ?? "");
}

/** 分類に使う要素の事実 / Element facts used by the classifier */
interface ClassificationFacts {
  tagName: string;
  role: string;
  classList: string;
  id: string;
  tokens: string[];
  headerLike: boolean;
  inTopViewport: boolean;
  navigationAllowed: boolean;
  headerIsNavigation: boolean;
  inFooterZone: boolean;
}

/** 文書の下 20% で始まるか（実測が無ければ常に真）/ Starts in the bottom 20% (always without geometry) */
function startsInFooterZone(position: PositionInfo, context: ClassificationContext): boolean {
  if (!context.measured || context.documentHeight <= 0) return true;
  return position.startY >= context.documentHeight * FOOTER_ZONE_START_RATIO;
}

function gatherFacts(
  $el: CheerioAnyElement,
  position: PositionInfo,
  context: ClassificationContext
): ClassificationFacts {
  const tagName = String($el.prop("tagName") ?? "").toLowerCase();
  const role = attrText($el, "role").toLowerCase();
  const classList = attrText($el, "class");
  const id = attrText($el, "id");
  const tokens = classTokens(classList, id);
  const inTopViewport = position.startY < context.viewportHeight;
  // navigation は最上部のビューポート内でリンクがあるときだけ（header はさらに 3 つ以上か中に nav）
  // navigation only inside the top viewport with links (a header needs three or a nav inside)
  const navigationAllowed = inTopViewport && context.linkCount > 0;
  const holdsNav =
    context.linkCount >= NAV_MIN_LINKS || $el.find('nav, [role="navigation"]').length > 0;
  return {
    tagName,
    role,
    classList,
    id,
    tokens,
    headerLike: tagName === "header" || role === "banner" || tokens.includes("header"),
    inTopViewport,
    navigationAllowed,
    headerIsNavigation: navigationAllowed && holdsNav,
    inFooterZone: startsInFooterZone(position, context),
  };
}

/** 位置の条件で使える型か / Whether a type passes its position rule */
function makeAllowed(
  facts: ClassificationFacts,
  position: PositionInfo,
  disallow: ReadonlySet<SectionType>
): (type: SectionType) => boolean {
  return (type: SectionType): boolean => {
    if (disallow.has(type)) return false;
    // 実測のあるセクションの hero は位置で決める（語では決めない）
    // A measured section becomes hero by position only, never by words
    if (type === "hero") return position.measured !== true && facts.inTopViewport;
    if (type === "navigation") {
      return facts.headerLike ? facts.headerIsNavigation : facts.navigationAllowed;
    }
    if (type === "footer") return facts.inFooterZone;
    return true;
  };
}

/** (1) タグ・role / tag and role */
function classifyByTagOrRole(
  facts: ClassificationFacts,
  allowed: (type: SectionType) => boolean,
  disallow: ReadonlySet<SectionType>
): Classification | undefined {
  return classifyLandmark(facts, disallow) ?? classifyBannerOrHeader(facts, allowed, disallow);
}

/** footer / nav のタグ・role / footer and nav tags or roles */
function classifyLandmark(
  facts: ClassificationFacts,
  disallow: ReadonlySet<SectionType>
): Classification | undefined {
  const { tagName, role } = facts;
  if (!disallow.has("footer") && (tagName === "footer" || role === "contentinfo")) {
    return { type: "footer", confidence: 0.95 };
  }
  if (!disallow.has("navigation") && (tagName === "nav" || role === "navigation")) {
    return { type: "navigation", confidence: 0.95 };
  }
  return undefined;
}

/** role=banner の hero と header の navigation / role=banner hero and header navigation */
function classifyBannerOrHeader(
  facts: ClassificationFacts,
  allowed: (type: SectionType) => boolean,
  disallow: ReadonlySet<SectionType>
): Classification | undefined {
  const heroWords = /hero|jumbotron|masthead/i.test(facts.classList) || /hero/i.test(facts.id);
  if (facts.role === "banner" && heroWords && allowed("hero")) {
    return { type: "hero", confidence: 0.92 };
  }
  if (facts.headerLike && !disallow.has("navigation") && facts.headerIsNavigation) {
    // header は最上部でリンクが 3 つ以上、または中に nav があるときだけ navigation
    // A header is navigation only at the top with three or more links, or a nav inside
    return { type: "navigation", confidence: facts.tagName === "header" ? 0.9 : 0.8 };
  }
  return undefined;
}

/**
 * (2) 実測の位置: ページ最上端の低い帯でリンクが 3 つ以上なら navigation（hero は呼び出し側）。
 * Measured position: a short band at the very top with three or more links is navigation.
 */
function classifyTopBar(
  position: PositionInfo,
  context: ClassificationContext,
  allowed: (type: SectionType) => boolean
): Classification | undefined {
  if (!context.measured || position.measured !== true || !allowed("navigation")) return undefined;
  const atTop = position.startY <= context.viewportHeight * NAV_TOP_BAR_MAX_START_RATIO;
  const short = position.height <= context.viewportHeight * NAV_TOP_BAR_MAX_HEIGHT_RATIO;
  return atTop && short && context.linkCount >= NAV_MIN_LINKS
    ? { type: "navigation", confidence: 0.8 }
    : undefined;
}

/** 価格の表記（$, ¥, 円, /月, /mo など）/ Price notations ($, ¥, 円, /月, /mo, ...) */
const PRICE_PATTERNS: readonly RegExp[] = [
  /\$[\d,]+/, // $99, $1,000
  /¥[\d,]+/, // ¥9,800
  /￥[\d,]+/, // ￥9,800 (fullwidth)
  /[\d,]+円/, // 9,800円
  /\/月/, // /月 (Japanese monthly)
  /\/mo(nth)?/i, // /mo, /month
  /\/年/, // /年 (Japanese yearly)
  /\/year/i, // /year
  /per\s*(月|month|年|year)/i, // per month, per 月
  /月額/, // 月額 (monthly fee)
  /年額/, // 年額 (yearly fee)
];

/** 価格の表記の数 / Number of price mentions */
function countPriceMentions(text: string): number {
  return PRICE_PATTERNS.reduce((count, p) => {
    const matches = text.match(new RegExp(p.source, "gi"));
    return count + (matches ? matches.length : 0);
  }, 0);
}

/** 日付の一覧の規則を当てない価格の表記の数 / Price mentions that rule out a dated list */
const DATED_LIST_MAX_PRICE_MENTIONS = 1;

/** 一覧とみなす日付付きの項目の下限 / Min dated items for a list to be stories */
export const DATED_LIST_MIN_ITEMS = 3;

/** 年月日の日付（2026.11.01、2026/11/1、2026-11-01、2026年11月1日）/ Year-month-day dates */
const DATE_PATTERN = /(?:19|20)\d{2}\s*[./年-]\s*\d{1,2}\s*[./月-]\s*\d{1,2}/g;

/** 年月日の `<time datetime>`（2026-11-01 で始まる）/ A year-month-day `<time datetime>` */
const DATETIME_DATE_PATTERN = /^\s*\d{4}-\d{2}-\d{2}/;

/** 年月日を含むか（g なしの判定用）/ Whether a string holds a year-month-day date */
const HAS_DATE = new RegExp(DATE_PATTERN.source);

/** 日付を数える文字数の上限 / Max text length scanned for dates */
const DATE_SCAN_MAX_CHARS = 50_000;

/**
 * (4.5) 日付付きの一覧: 語で決まらず、日付（年月日の文字列か、`datetime` 属性か中の文字列が年月日の
 * `<time>`）とリンクがそれぞれ 3 つ以上あれば stories（ニュース・記事・イベントの一覧。ADR-0056
 * Amendment 4）。価格の表記が 2 つ以上ある要素（発売日付きの商品一覧など）には当てない。
 * (4.5) Dated list: when no word decides, three or more dates (year-month-day text, or `<time>`
 * whose `datetime` or text is year-month-day) and three or more links make stories (news, article
 * and event lists; ADR-0056 Amendment 4). Not applied with two or more price mentions (product
 * lists with release dates).
 */
function classifyDatedList(
  $el: CheerioAnyElement,
  content: SectionContent,
  allowed: (type: SectionType) => boolean
): Classification | undefined {
  if (!allowed("stories") || content.links.length < DATED_LIST_MIN_ITEMS) return undefined;
  const text = $el.text().slice(0, DATE_SCAN_MAX_CHARS);
  if (countPriceMentions(text) > DATED_LIST_MAX_PRICE_MENTIONS) return undefined;
  const timeEls = $el.find("time");
  let times = 0;
  for (let i = 0; i < timeEls.length; i += 1) {
    const $time = timeEls.eq(i);
    if (DATETIME_DATE_PATTERN.test(attrText($time, "datetime")) || HAS_DATE.test($time.text())) {
      times += 1;
    }
  }
  const dates = text.match(DATE_PATTERN)?.length ?? 0;
  return Math.max(times, dates) >= DATED_LIST_MIN_ITEMS
    ? { type: "stories", confidence: 0.7 }
    : undefined;
}

/**
 * (3)(4) クラス・id の語、セクションの題名として読める最初の見出しの語（記事の題名・カードの見出し・
 * 文の形の見出しは使わない、ADR-0056 Amendment 9）
 * Class and id words, then the words of the first heading when it reads as the section title (not an
 * article title, card heading or sentence; ADR-0056 Amendment 9)
 */
function classifyByWords(
  facts: ClassificationFacts,
  labelHeading: string | undefined,
  allowed: (type: SectionType) => boolean
): Classification | undefined {
  const tokenType = lookupTokens(facts.tokens, allowed);
  if (tokenType) return { type: tokenType, confidence: 0.85 };
  const headingType = lookupHeading(labelHeading, allowed);
  if (headingType) return { type: headingType, confidence: 0.75 };
  return undefined;
}

/** 画像の数だけで決めた gallery を feature とみなすときの信頼度 / Confidence of a count-only gallery read as feature */
const COUNTED_GALLERY_FEATURE_CONFIDENCE = 0.7;

/**
 * 画像の数だけで決めた gallery（語・クラスで名乗っていない弱い gallery）は feature にする。画像が
 * 多いことは gallery の根拠にならない（development の 20 サイトで、画像の数だけの gallery 13 件の
 * うちラベルが gallery だったのは 1 件。残りはサービスの紹介・連携先のロゴ・UI の見本・受賞の
 * バッジ・資料の一覧など。ADR-0056 Amendment 10。Amendment 9 の「画像ごとに文字のラベルがある
 * ときだけ」という条件は外した）。
 * A gallery decided by the image count alone (not named by words or classes) becomes feature: many
 * images are no evidence of a gallery (on the 20 development sites one of 13 count-only galleries
 * was labelled gallery; the rest were service blocks, integration logos, UI mock-ups, award badges,
 * document lists and the like; ADR-0056 Amendment 10 drops Amendment 9's "only when each image
 * carries a text label").
 */
function reviseCountedGallery(
  decided: Classification,
  facts: ClassificationFacts,
  labelHeading: string | undefined,
  allowed: (type: SectionType) => boolean
): Classification {
  if (decided.type !== "gallery" || decided.confidence >= GALLERY_NAMED_MIN_CONFIDENCE) {
    return decided;
  }
  if (!allowed("feature") || namesGallery(facts.tokens, labelHeading)) return decided;
  return { type: "feature", confidence: COUNTED_GALLERY_FEATURE_CONFIDENCE };
}

function classifyInContext(
  $el: CheerioAnyElement,
  $: CheerioAPI,
  content: SectionContent,
  position: PositionInfo,
  options: Required<SectionDetectorOptions>,
  context: ClassificationContext,
  disallow: ReadonlySet<SectionType>
): Classification {
  const facts = gatherFacts($el, position, context);
  const allowed = makeAllowed(facts, position, disallow);
  const labelHeading = sectionLabelHeading($, $el);
  const decided =
    classifyByTagOrRole(facts, allowed, disallow) ??
    classifyTopBar(position, context, allowed) ??
    classifyByWords(facts, labelHeading, allowed) ??
    classifyDatedList($el, content, allowed) ??
    // (5) 内容の手掛かり / content cues
    classifySectionType($el, $, content, position, options, allowed, labelHeading ?? "");
  return reviseCountedGallery(decided, facts, labelHeading, allowed);
}

/**
 * 実測で hero になれるか: 上端が最初のビューポート内、高さがビューポートの 40% 以上（カルーセルは
 * 20% 以上）、固定配置
 * （fixed）でなく（sticky は文書の流れに残るので可）、ダイアログ・cookie などのオーバーレイでない。
 * Hero-eligible on measured geometry: starts inside the first viewport, at least 40% of the
 * viewport tall (20% for a carousel), not fixed (sticky is allowed: it stays in the flow), and not an overlay
 * (dialog, cookie consent, ...).
 */
function isHeroEligible(
  $el: CheerioAnyElement,
  position: PositionInfo,
  viewportHeight: number,
  measuredGeometry: SectionMeasuredGeometry
): boolean {
  if (position.measured !== true) return false;
  if (position.startY >= viewportHeight) return false;
  const tallEnough =
    position.height >= viewportHeight * HERO_MIN_HEIGHT_RATIO ||
    (position.height >= viewportHeight * HERO_CAROUSEL_MIN_HEIGHT_RATIO &&
      isCarousel($el, position.height, measuredGeometry));
  if (!tallEnough) return false;
  return rectOf($el, measuredGeometry)?.positioning !== "fixed" && !isOverlay($el);
}

/**
 * カルーセルか: 自身か子孫（先頭から 200 要素まで）に `aria-roledescription="carousel"` か
 * カルーセルのクラス語（carousel / slider / swiper など）がある。子孫の印は、その子孫の実測の高さが
 * セクションの 8 割以上のときだけ数える（セクションの中の小さなロゴのスライダーは数えない）。
 * Whether the element is a carousel: it or one of its first 200 descendants carries
 * `aria-roledescription="carousel"` or a carousel class word (carousel, slider, swiper, ...). A
 * descendant counts only when its measured height is at least 80% of the section (a small logo
 * slider inside a section does not).
 */
function isCarousel(
  $el: CheerioAnyElement,
  sectionHeight: number,
  measuredGeometry: SectionMeasuredGeometry
): boolean {
  const marks = ($node: CheerioAnyElement): boolean =>
    attrText($node, "aria-roledescription").toLowerCase() === "carousel" ||
    classTokens(attrText($node, "class"), attrText($node, "id")).some((t) =>
      CAROUSEL_TOKENS.test(t)
    );
  if (marks($el)) return true;
  const descendants = $el.find("*").slice(0, CAROUSEL_SCAN_LIMIT);
  for (let i = 0; i < descendants.length; i += 1) {
    const $node = descendants.eq(i);
    if (!marks($node)) continue;
    const height = rectOf($node, measuredGeometry)?.height ?? 0;
    if (height >= sectionHeight * CAROUSEL_MIN_SECTION_SHARE) return true;
  }
  return false;
}

/** ダイアログ・cookie などのオーバーレイか / Whether the element is an overlay */
function isOverlay($el: CheerioAnyElement): boolean {
  const role = attrText($el, "role").toLowerCase();
  if (role === "dialog" || role === "alertdialog") return true;
  if (attrText($el, "aria-modal").toLowerCase() === "true") return true;
  return classTokens(attrText($el, "class"), attrText($el, "id")).some((t) =>
    OVERLAY_TOKENS.test(t)
  );
}

/**
 * 実測の位置で hero と footer を 1 つに決める。hero は hero になれるセクション（navigation・
 * footer を除く）のうち最も上のもの。footer が複数あれば `<footer>`（role=contentinfo）を、
 * 無ければ最も下のものを残し、他は次の型にする。
 * Picks the single hero and footer from measured positions. The hero is the topmost
 * hero-eligible section (not navigation / footer). With several footers the `<footer>` (role
 * contentinfo), otherwise the lowest one, is kept; the others get their next type.
 */
function selectMeasuredHeroAndFooter(
  sections: DetectedSection[],
  heroEligibility: ReadonlyMap<DetectedSection, boolean>,
  alternatives: ReadonlyMap<DetectedSection, () => SectionType>
): DetectedSection[] {
  // 位置で決まらなければ、測れなかったセクションの語による hero のうち最も上のもの
  // Without a positional hero, the topmost word-based hero of an unmeasured section
  const hero =
    pickPositionalHero(sections, heroEligibility) ?? sections.find((s) => s.type === "hero");
  const footer = pickFooter(sections);

  return sections.map((s) => {
    if (s === hero) {
      return { ...s, type: "hero", confidence: Math.max(s.confidence, 0.9) };
    }
    if ((s.type === "hero" || s.type === "footer") && s !== footer) {
      const next = alternatives.get(s)?.() ?? "unknown";
      return { ...s, type: next, confidence: Math.max(0.1, s.confidence - 0.1) };
    }
    return s;
  });
}

/** hero になれるセクションのうち最も上（同じなら高い方）/ Topmost hero-eligible section */
function pickPositionalHero(
  sections: readonly DetectedSection[],
  heroEligibility: ReadonlyMap<DetectedSection, boolean>
): DetectedSection | undefined {
  const eligible = sections.filter(
    (s) => heroEligibility.get(s) === true && s.type !== "navigation" && s.type !== "footer"
  );
  return eligible.reduce<DetectedSection | undefined>((best, s) => {
    if (!best) return s;
    const higher = s.position.startY < best.position.startY;
    const sameTopTaller =
      s.position.startY === best.position.startY && s.position.height > best.position.height;
    return higher || sameTopTaller ? s : best;
  }, undefined);
}

/** 残す footer: `<footer>` を優先し、その中で最も下 / The footer to keep */
function pickFooter(sections: readonly DetectedSection[]): DetectedSection | undefined {
  const footers = sections.filter((s) => s.type === "footer");
  const tagFooters = footers.filter((s) => s.element.tagName === "footer");
  const pool = tagFooters.length > 0 ? tagFooters : footers;
  return pool.reduce<DetectedSection | undefined>(
    (best, s) => (!best || s.position.startY > best.position.startY ? s : best),
    undefined
  );
}

/**
 * 同じ帯（重なる、または 8px 以内で接する）に続く navigation を 1 つにまとめる（位置は和）。
 * Merges consecutive navigation sections in the same band (overlapping or within 8px).
 */
function mergeNavigationBands(sections: DetectedSection[]): DetectedSection[] {
  const out: DetectedSection[] = [];
  for (const s of sections) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.type === "navigation" &&
      s.type === "navigation" &&
      s.position.startY <= prev.position.endY + NAV_BAND_GAP_PX
    ) {
      const endY = Math.max(prev.position.endY, s.position.endY);
      out[out.length - 1] = {
        ...prev,
        position: { ...prev.position, endY, height: endY - prev.position.startY },
      };
      continue;
    }
    out.push(s);
  }
  return out;
}

/**
 * 実測のあるページの仕上げ: hero・footer を 1 つに決め、同じ帯の navigation をまとめ、footer の隣の
 * 帯を footer にまとめる（ADR-0056 Amendment 2 / 11）。
 * Finishing a measured page: pick the single hero and footer, merge navigation in one band, and
 * join the bands next to the footer into it (ADR-0056 Amendments 2 and 11).
 */
function finishMeasuredSections(
  sections: DetectedSection[],
  heroEligibility: ReadonlyMap<DetectedSection, boolean>,
  alternatives: ReadonlyMap<DetectedSection, () => SectionType>,
  viewportHeight: number
): DetectedSection[] {
  const picked = selectMeasuredHeroAndFooter(sections, heroEligibility, alternatives);
  return joinFooterNeighbours(mergeNavigationBands(picked), viewportHeight);
}

/** DOM 要素で重複を除き、セクションにならないタグを外す / De-duplicates and drops non-section tags */
function uniqueSectionElements(elements: CheerioAnyElement[]): CheerioAnyElement[] {
  const seen = new Set<DomElement>();
  const unique: CheerioAnyElement[] = [];
  for (const $el of elements) {
    const el = $el.get(0) as DomElement | undefined;
    const tagName = String($el.prop("tagName") ?? "").toLowerCase();
    if (el && !seen.has(el) && !NON_SECTION_TAGS.has(tagName)) {
      seen.add(el);
      unique.push($el);
    }
  }
  return unique;
}

/**
 * DigitalSilk / dst-* のブロックが 2 つ以上あれば、それと header / nav / footer だけを候補にする。
 * With two or more DigitalSilk dst-* blocks, only those plus header / nav / footer are candidates.
 */
function preferDstBlocks(uniqueElements: CheerioAnyElement[]): CheerioAnyElement[] {
  // DigitalSilk / dst-* blocks heuristic:
  // If the page contains multiple dst-wrapper/banner blocks, prefer them as section candidates
  const dstCandidates = uniqueElements.filter(($el) => {
    const classes = ($el.attr("class") || "").toLowerCase();
    return (
      classes.includes("dst-wrapper") ||
      classes.includes("dst-banner") ||
      classes.includes("ds-blocks-dst-wrapper")
    );
  });

  if (dstCandidates.length >= 2) {
    const structural = uniqueElements.filter(($el) => {
      const tagName = ($el.prop("tagName") || "").toLowerCase();
      return tagName === "header" || tagName === "nav" || tagName === "footer";
    });

    // Merge and de-duplicate by element reference
    const dstSeen = new Set<DomElement>();
    const merged: CheerioAnyElement[] = [];
    for (const $el of [...dstCandidates, ...structural]) {
      const el = $el.get(0);
      if (el && !dstSeen.has(el)) {
        dstSeen.add(el);
        merged.push($el);
      }
    }
    return merged;
  }
  return uniqueElements;
}

// =========================================
// SectionDetector Class
// =========================================

/**
 * SectionDetector クラス
 *
 * HTMLからセクションを検出し、タイプを分類する
 *
 * @security 入力HTMLは事前にサニタイズ済みであることを前提とする。
 *           layout.ingest または page.analyze 経由で使用すること。
 *           直接使用する場合は sanitizeHtml() でサニタイズすること。
 */
export class SectionDetector {
  private options: Required<SectionDetectorOptions>;

  constructor(options: Partial<SectionDetectorOptions> = {}) {
    this.options = {
      // Phase 2: minSectionHeight を 100px → 50px に緩和
      minSectionHeight: options.minSectionHeight ?? 50,
      detectLandmarks: options.detectLandmarks ?? true,
      detectSemanticTags: options.detectSemanticTags ?? true,
      detectVisualSections: options.detectVisualSections ?? true,
      // Phase 4: ネスト除外オプション（デフォルトtrue）
      removeNestedSections: options.removeNestedSections ?? true,
      // Phase 4: 同一タイプの最大セクション数（デフォルトundefined=無制限）
      maxSectionsPerType: options.maxSectionsPerType,
      // Phase 4: hero/footer単一検出強制（デフォルトtrue）
      enforceSingleHeroFooter: options.enforceSingleHeroFooter ?? true,
      // Phase 4: heroセクション検出の上限位置（デフォルト20%）
      heroTopThreshold: options.heroTopThreshold ?? 20,
      // Phase 4: footerセクション検出の下限位置（デフォルト80%）
      footerBottomThreshold: options.footerBottomThreshold ?? 80,
    };
  }

  /**
   * 候補を集める（ランドマーク・セマンティックタグ・意味のあるクラス語、実測があれば視覚的な
   * ブロック）。汎用のクラス語（block / container / wrapper / module / component）は使わない
   * （ADR-0056 Amendment 2）。
   * Collects candidates: landmarks, semantic tags, meaningful class words and, with measured
   * geometry, visual blocks. Generic class words are not used (ADR-0056 Amendment 2).
   */
  private collectCandidates(
    $: CheerioAPI,
    measuredGeometry: SectionMeasuredGeometry | undefined
  ): { elements: CheerioAnyElement[]; blockNodes: Set<unknown> } {
    const selectors: string[] = [
      ...(this.options.detectLandmarks ? ARIA_LANDMARK_ROLES.map((r) => `[role="${r}"]`) : []),
      ...(this.options.detectSemanticTags ? [...SEMANTIC_TAGS] : []),
      ...(this.options.detectVisualSections ? SECTION_CLASS_PATTERNS : []),
    ];
    const sectionElements: CheerioAnyElement[] = [];
    for (const selector of selectors) {
      $(selector).each((_, el) => {
        sectionElements.push($(el));
      });
    }
    // 実測の視覚的なブロック / measured visual blocks
    const blockNodes = new Set<unknown>();
    if (this.options.detectVisualSections && measuredGeometry) {
      const blocks = collectVisualBlocks($, measuredGeometry);
      for (const block of blocks) blockNodes.add(block.get(0));
      sectionElements.push(...blocks);
    }
    return { elements: uniqueSectionElements(sectionElements), blockNodes };
  }

  /**
   * 実測があるとき、描画されていない候補（大きさ 0）・小さい候補・固定配置の候補（上端の
   * navigation を除く）を外す。測れなかった候補（番号・実測なし）は残し、後で文書順に置く。
   * With measured geometry, drops candidates that are not rendered (zero size), too small, or
   * fixed (except a top navigation bar). Unmeasured candidates stay and are placed later.
   */
  private filterMeasuredCandidates(
    candidates: CheerioAnyElement[],
    $: CheerioAPI,
    measuredGeometry: SectionMeasuredGeometry | undefined
  ): CheerioAnyElement[] {
    if (!measuredGeometry) return candidates;
    const viewport = measuredViewport(measuredGeometry);
    return candidates.filter(($el) => {
      const rect = rectOf($el, measuredGeometry);
      if (rect === undefined) return true; // 測れなかった: 文書順で置く / not measured: placed later
      if (rect === null) return false; // 描画されていない / not rendered
      if (!isSectionSized(rect, viewport.width)) return false;
      if (rect.positioning === "fixed") {
        // 上端の低い帯（ビューポートの 25% 以下）のナビゲーションだけ。全画面のメニューは外す
        // Only a short top bar (≤ 25% of the viewport) survives; full-screen menus are dropped
        const shortBar = rect.height <= viewport.height * NAV_TOP_BAR_MAX_HEIGHT_RATIO;
        return (
          shortBar &&
          rect.y < viewport.height &&
          isNavigationLike($el) &&
          countLinks($el, $) >= NAV_MIN_LINKS
        );
      }
      return true;
    });
  }

  /**
   * HTMLからセクションを検出
   */
  async detect(html: string, detectOptions: SectionDetectOptions = {}): Promise<DetectedSection[]> {
    const measuredGeometry = detectOptions.measuredGeometry;
    const viewport = measuredGeometry
      ? measuredViewport(measuredGeometry)
      : { ...DEFAULT_MEASURED_VIEWPORT };
    const $ = cheerio.load(html);
    const sections: DetectedSection[] = [];
    let positionY = 0;

    const collected = this.collectCandidates($, measuredGeometry);
    let uniqueElements = this.filterMeasuredCandidates(collected.elements, $, measuredGeometry);

    uniqueElements = preferDstBlocks(uniqueElements);

    // ADR-0056 Amendment 2: 他の候補を 2 つ以上含む要素は落とし、それ以外は外側を残す
    // Drop an element containing two or more other candidates; otherwise keep the outer one
    const topLevelElements =
      this.options.removeNestedSections !== false
        ? resolveNestedCandidates(uniqueElements, $, measuredGeometry)
        : sortByDocumentOrder(uniqueElements, $);

    // ADR-0056 Amendment 6: 1.5 ビューポート以上の視覚的なブロックは、背景色の変化か見出し行で帯に分ける
    // Blocks at least 1.5 viewports tall split into bands at background changes or heading rows
    const units = expandBandUnits(
      topLevelElements,
      bandSplitTargets(topLevelElements, collected.blockNodes),
      $,
      measuredGeometry
    );

    // 実測のある候補の帯（文書順）。番号の無い候補はこの間に置く
    // Measured bands in document order; unnumbered candidates are placed between them
    const measuredBands: Array<MeasuredRect | undefined> = measuredGeometry
      ? units.map((unit) => {
          const rect = rectOf(unit.$root, measuredGeometry) ?? undefined;
          if (!unit.band || !rect) return rect;
          const { startY, endY } = unit.band;
          return { ...rect, y: startY, height: endY - startY };
        })
      : [];

    const alternatives = new Map<DetectedSection, () => SectionType>();
    const heroEligibility = new Map<DetectedSection, boolean>();

    // Process each section element
    for (const [index, unit] of units.entries()) {
      const { $root, styleAttr } = unit;
      // 帯は内容・分類・snippet を、帯の子ノードの包みから取る（要素の素性は根のもの）
      // A band takes content, classification and snippet from its wrapper (identity stays the root's)
      const $el = unit.$content;
      const tagName = ($root.prop("tagName") || "").toLowerCase();
      const id = $root.attr("id") || undefined;
      const classList = ($root.attr("class") || "").split(/\s+/).filter(Boolean);

      // Extract content
      const content = extractContent($el, $);

      // 位置: 実測（Phase 0）があればそれ、無ければ要素数からの推定
      // Position: the measured rect (Phase 0) when present, otherwise the count-based estimate
      const pid = readElementPid($root, measuredGeometry);
      let position: PositionInfo;
      if (measuredGeometry && measuredBands[index] === undefined) {
        // ADR-0056 Amendment 2: 番号の無い候補は文書順で前後の実測の間に置く（空なら捨てる）
        // Unnumbered candidates go between their measured neighbours in document order
        const placed = placeBetweenMeasured(measuredBands, index, content);
        if (!placed) continue;
        position = placed;
        // 続く番号の無い候補が同じ位置に重ならないよう、置いた帯を記録する（TDA L-1）
        // Record the placed band so the next unnumbered candidate goes after it (TDA L-1)
        measuredBands[index] = { x: 0, y: placed.startY, width: 0, height: placed.height };
      } else {
        position = unitPosition(unit, content, positionY, measuredGeometry, pid);
      }
      positionY = Math.max(positionY, position.endY);

      // Extract styles
      const style = extractStyles(styleAttr);

      // Classify section
      const context: ClassificationContext = {
        measured: measuredGeometry !== undefined,
        viewportHeight: viewport.height,
        documentHeight: measuredGeometry?.documentHeight ?? 0,
        linkCount: content.links.length,
      };
      const { type, confidence } = classifyInContext(
        $el,
        $,
        content,
        position,
        this.options,
        context,
        new Set()
      );

      // Phase 2: フィルター条件を緩和
      // ビジュアル要素（画像、背景色、ボタン、リンク）がある場合は保存
      const hasVisualContent =
        content.images.length > 0 ||
        content.buttons.length > 0 ||
        content.links.length > 0 ||
        content.paragraphs.length > 0 ||
        style.backgroundColor !== undefined ||
        style.hasGradient ||
        style.hasImage;

      // Skip only elements that are truly empty/generic
      // unknown + 低信頼度 + 見出しなし + ビジュアル要素なし の場合のみスキップ
      // (measured blocks are visible boxes: kept even when they hold only a background)
      if (
        type === "unknown" &&
        confidence < 0.2 &&
        content.headings.length === 0 &&
        !hasVisualContent &&
        !(measuredGeometry && position.measured === true)
      ) {
        continue;
      }

      // Create element info
      const element = buildElementInfo(
        tagName,
        generateSelector($root, tagName, id, classList),
        classList,
        id,
        pid,
        unit.band
      );

      // Extract HTML snippet
      const htmlSnippet = extractHtmlSnippet($el, $);

      // Create detected section
      const section: DetectedSection = {
        id: uuidv4(),
        type,
        confidence,
        element,
        position,
        content,
        style,
      };

      // htmlSnippetが存在する場合のみ追加（exactOptionalPropertyTypes対応）
      if (htmlSnippet !== undefined) {
        section.htmlSnippet = htmlSnippet;
      }

      // hero / footer / navigation に使えないときの次の型（単一化・統合で使う）
      // The next type when hero / footer / navigation cannot be used (single-hero/footer rules)
      alternatives.set(
        section,
        () =>
          classifyInContext(
            $el,
            $,
            content,
            position,
            this.options,
            context,
            new Set<SectionType>(["hero", "footer", "navigation"])
          ).type
      );

      if (measuredGeometry) {
        heroEligibility.set(
          section,
          isHeroEligible($el, position, viewport.height, measuredGeometry)
        );
      }

      sections.push(section);
    }

    orderByMeasuredY(sections, measuredGeometry);

    // Phase 4: 全セクションのestimatedTopを計算（ページ内相対位置 0-100%）
    const totalHeight = pageHeightFor(measuredGeometry, positionY);
    for (const section of sections) {
      section.position.estimatedTop = Math.min(100, (section.position.startY / totalHeight) * 100);
    }

    let result = sections;
    if (measuredGeometry) {
      // ADR-0056 Amendment 2: 実測の位置で hero・footer を 1 つに決め、同じ帯の navigation をまとめる
      // Measured positions pick the single hero and footer; navigation in one band is merged
      result = finishMeasuredSections(result, heroEligibility, alternatives, viewport.height);
    } else if (this.options.enforceSingleHeroFooter) {
      // Phase 4: hero/footer単一検出強制
      result = this.enforceSingleHeroFooterRule(result);
    }

    // Phase 4: maxSectionsPerType フィルタリング
    if (this.options.maxSectionsPerType !== undefined) {
      return this.applyMaxSectionsPerType(result, this.options.maxSectionsPerType);
    }

    return result;
  }

  /**
   * hero/footerのDOM順序考慮による単一検出を強制
   *
   * - hero: DOM最上部20%内の最高信頼度セクションのみ採用（1ページ最大1つ）
   * - footer: DOM最下部20%内の最高信頼度セクションのみ採用（1ページ最大1つ）
   * - 位置条件外のhero→feature、footer→contentに再分類
   *
   * @param sections - 検出されたセクション配列
   * @returns 制限後のセクション配列
   */
  private enforceSingleHeroFooterRule(sections: DetectedSection[]): DetectedSection[] {
    const heroThreshold = this.options.heroTopThreshold;
    const footerThreshold = this.options.footerBottomThreshold;

    // Step 1: heroセクションを処理
    const heroSections = sections.filter(
      (s) => s.type === "hero" && s.position.estimatedTop !== undefined
    );

    // 位置条件を満たすheroセクション
    const validHeroSections = heroSections.filter(
      (s) => s.position.estimatedTop !== undefined && s.position.estimatedTop <= heroThreshold
    );

    // 最高信頼度のheroを選択
    let selectedHero: DetectedSection | undefined;
    if (validHeroSections.length > 0) {
      selectedHero = validHeroSections.reduce((best, current) =>
        current.confidence > best.confidence ? current : best
      );
    }

    // Step 2: footerセクションを処理
    const footerSections = sections.filter(
      (s) => s.type === "footer" && s.position.estimatedTop !== undefined
    );

    // 位置条件を満たすfooterセクション
    // <footer>タグを持つものは優先的に採用
    const validFooterSections = footerSections.filter((s) => {
      const estimatedTop = s.position.estimatedTop;
      if (estimatedTop === undefined) return false;
      // 位置条件を満たす、または<footer>タグを持つ
      return estimatedTop >= footerThreshold || s.element.tagName === "footer";
    });

    // 最高信頼度のfooterを選択（<footer>タグ優先）
    let selectedFooter: DetectedSection | undefined;
    if (validFooterSections.length > 0) {
      // <footer>タグを持つセクションを優先
      const footerTagSections = validFooterSections.filter((s) => s.element.tagName === "footer");
      if (footerTagSections.length > 0) {
        selectedFooter = footerTagSections.reduce((best, current) =>
          current.confidence > best.confidence ? current : best
        );
      } else {
        selectedFooter = validFooterSections.reduce((best, current) =>
          current.confidence > best.confidence ? current : best
        );
      }
    }

    // Step 3: セクションを再分類
    const result: DetectedSection[] = [];
    for (const section of sections) {
      if (section.type === "hero") {
        if (section === selectedHero) {
          // 選択されたheroはそのまま
          result.push(section);
        } else {
          // 選択されなかったheroはfeatureに再分類
          result.push({
            ...section,
            type: "feature",
            // 信頼度を少し下げる（再分類されたことを示す）
            confidence: Math.max(0.1, section.confidence - 0.1),
          });
        }
      } else if (section.type === "footer") {
        if (section === selectedFooter) {
          // 選択されたfooterはそのまま
          result.push(section);
        } else {
          // 選択されなかったfooterはunknownに再分類
          result.push({
            ...section,
            type: "unknown",
            // 信頼度を少し下げる（再分類されたことを示す）
            confidence: Math.max(0.1, section.confidence - 0.1),
          });
        }
      } else {
        // hero/footer以外はそのまま
        result.push(section);
      }
    }

    return result;
  }

  /**
   * 同一タイプのセクション数を制限
   * 信頼度順でソートし、上位N件のみを返す
   */
  private applyMaxSectionsPerType(
    sections: DetectedSection[],
    maxPerType: number
  ): DetectedSection[] {
    const typeCount = new Map<SectionType, number>();
    const result: DetectedSection[] = [];

    // 信頼度降順でソート（同一タイプ内で信頼度の高いものを優先）
    const sortedSections = [...sections].sort((a, b) => b.confidence - a.confidence);

    for (const section of sortedSections) {
      const count = typeCount.get(section.type) ?? 0;
      if (count < maxPerType) {
        result.push(section);
        typeCount.set(section.type, count + 1);
      }
    }

    // 元の順序（ページ順）に戻す
    return result.sort((a, b) => a.position.startY - b.position.startY);
  }

  /**
   * セクションタイプを推定
   */
  classifySection(section: DetectedSection): SectionType {
    // Re-evaluate based on section content
    const { content, element, position } = section;

    // Check class/ID patterns
    const classList = element.classes.join(" ");
    const id = element.id || "";

    for (const rule of CLASSIFICATION_RULES) {
      let matches = false;

      // Check class patterns
      if (rule.classPatterns) {
        for (const pattern of rule.classPatterns) {
          if (pattern.test(classList) || pattern.test(id)) {
            matches = true;
            break;
          }
        }
      }

      // Check tag names
      if (rule.tagNames && rule.tagNames.includes(element.tagName)) {
        matches = true;
      }

      // Check content conditions
      if (rule.contentConditions && !matches) {
        const cc = rule.contentConditions;
        let contentMatches = true;

        if (cc.requiresH1 && !content.headings.some((h) => h.level === 1)) {
          contentMatches = false;
        }

        if (cc.requiresButton && content.buttons.length === 0) {
          contentMatches = false;
        }

        // Only use content matching if no class/id hints
        if (contentMatches && !classList && !id) {
          matches = true;
        }
      }

      // Position-based classification for hero
      if (
        rule.positionConditions?.isNearTop &&
        position.startY <= 100 &&
        content.headings.some((h) => h.level === 1) &&
        content.buttons.length > 0
      ) {
        return "hero";
      }

      if (matches) {
        return rule.targetType;
      }
    }

    return section.type;
  }

  /**
   * 特定タイプのセクションを抽出
   */
  findByType(sections: DetectedSection[], type: SectionType): DetectedSection[] {
    return sections.filter((section) => section.type === type);
  }
}
