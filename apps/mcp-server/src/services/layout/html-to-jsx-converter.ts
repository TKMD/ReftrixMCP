// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/* global Attr */
/**
 * HTML to JSX Converter
 *
 * HTMLスニペットをReact JSXコンポーネントに変換する機能を提供します。
 *
 * 機能:
 * - HTML要素 → React JSX要素（自己閉じタグ対応）
 * - class属性 → className
 * - for属性 → htmlFor
 * - style属性（文字列） → styleオブジェクト
 * - style属性 → TailwindCSSクラス（useTailwindオプション）
 * - イベントハンドラ属性（onclick等）→ 除去（セキュリティ）
 * - scriptタグの除去
 *
 * @module services/layout/html-to-jsx-converter
 */

import { JSDOM } from "jsdom";
import { mapStyleToTailwind } from "./style-to-tailwind-mapper";
import {
  escapeTemplateMarkup,
  escapeRawTextStyle,
  escapeTemplateTextNode,
  toSafeStringLiteral,
} from "./code-text-escape";

// ==========================================================
// 型定義
// ==========================================================

/**
 * HTML to JSX 変換オプション
 */
export interface HtmlToJsxOptions {
  /** コメントを保持するか（デフォルト: false） */
  preserveComments?: boolean;
  /** 空の属性を除去するか（デフォルト: false） */
  removeEmptyAttributes?: boolean;
  /** 整形して出力するか（デフォルト: false） */
  pretty?: boolean;
  /** 複数ルート要素をフラグメントでラップするか（デフォルト: false） */
  wrapInFragment?: boolean;
  /** インラインスタイルをTailwindCSSクラスに変換するか（デフォルト: false） */
  useTailwind?: boolean;
  /** 独自クラス名（dwg-*, webflow-*, etc.）を除去するか（デフォルト: false） */
  removeProprietaryClasses?: boolean;
  /** 除去する独自クラス名のプレフィックスリスト（カスタム指定時） */
  proprietaryClassPrefixes?: string[];
  /**
   * 出力先（デフォルト: "jsx"）。"vue" / "svelte" / "astro" では `<style>` の本文を raw text として
   * 出力する（JSX は本文の実体参照を復号するので "jsx" は実体参照のまま）。
   * Output target (default "jsx"). For "vue" / "svelte" / "astro" the body of `<style>` is written as
   * raw text (JSX decodes entities in text, so "jsx" keeps them).
   */
  templateTarget?: "jsx" | "vue" | "svelte" | "astro";
}

// ==========================================================
// 定数
// ==========================================================

/**
 * 自己閉じタグ（void elements）
 * これらの要素は終了タグを持たない
 */
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * HTMLからJSXへの属性名マッピング
 */
const ATTRIBUTE_MAP: Record<string, string> = {
  // React DOM属性
  class: "className",
  for: "htmlFor",

  // キャメルケース変換が必要な属性
  tabindex: "tabIndex",
  colspan: "colSpan",
  rowspan: "rowSpan",
  maxlength: "maxLength",
  minlength: "minLength",
  readonly: "readOnly",
  contenteditable: "contentEditable",
  autocomplete: "autoComplete",
  autofocus: "autoFocus",
  autoplay: "autoPlay",
  spellcheck: "spellCheck",
  cellpadding: "cellPadding",
  cellspacing: "cellSpacing",
  frameborder: "frameBorder",
  allowfullscreen: "allowFullScreen",
  usemap: "useMap",
  crossorigin: "crossOrigin",
  datetime: "dateTime",
  enctype: "encType",
  formaction: "formAction",
  formenctype: "formEncType",
  formmethod: "formMethod",
  formnovalidate: "formNoValidate",
  formtarget: "formTarget",
  hreflang: "hrefLang",
  inputmode: "inputMode",
  novalidate: "noValidate",
  srcset: "srcSet",
  srcdoc: "srcDoc",
  srclang: "srcLang",

  // ハイフン付き属性
  "accept-charset": "acceptCharset",
  "http-equiv": "httpEquiv",
};

/**
 * ブール属性（値なしで使用可能）
 */
const BOOLEAN_ATTRIBUTES = new Set([
  "disabled",
  "checked",
  "selected",
  "readonly",
  "required",
  "multiple",
  "autofocus",
  "autoplay",
  "controls",
  "loop",
  "muted",
  "open",
  "hidden",
  "novalidate",
  "async",
  "defer",
]);

/**
 * controlled componentでdefaultValueに変換すべき要素
 */
const DEFAULT_VALUE_ELEMENTS = new Set(["input", "textarea", "select"]);

/**
 * デフォルトで除去する独自クラス名のプレフィックス
 *
 * 各Webビルダー/CMSの独自クラス名パターン:
 * - dwg-*: 不明なビルダー
 * - webflow-*: Webflow
 * - w-*: Webflow（短縮形、w-container, w-nav-menu等）
 * - framer-*: Framer
 * - wix-*: Wix
 * - squarespace-*: Squarespace
 * - shopify-*: Shopify
 * - wp-*: WordPress
 * - elementor-*: Elementor (WordPress plugin)
 * - divi-*: Divi (WordPress theme)
 * - beaver-*: Beaver Builder
 * - et-*: Elegant Themes
 * - vc-*: Visual Composer
 * - js-*: 一般的なJS制御用クラス
 * - is-*: 状態クラス（is-active, is-visible等）
 * - has-*: 状態クラス（has-dropdown等）
 */

const DEFAULT_PROPRIETARY_CLASS_PREFIXES = [
  "dwg-",
  "webflow-",
  "w-",
  "framer-",
  "wix-",
  "squarespace-",
  "shopify-",
  "wp-",
  "elementor-",
  "divi-",
  "beaver-",
  "et-",
  "vc-",
  "js-",
  "is-",
  "has-",
];

/**
 * 属性名の allowlist（多重防御。取り込み時の DOMPurify に頼らない）
 * Attribute-name allowlist (defence in depth; not relying on the DOMPurify run at ingest)
 */
const SAFE_ATTRIBUTE_NAME = /^[a-zA-Z][a-zA-Z0-9-]*$/;

/**
 * テンプレート言語の指令・イベント・生 HTML 注入になる属性名の接頭辞 / 名前
 * Prefixes and names that are template directives, event handlers or raw-HTML injection
 * (`:` `@` `set:` `client:` are already refused by the name pattern; listed in the tests)
 */
const BLOCKED_ATTRIBUTE_PREFIXES = ["on", "v-", "dangerously"];
const BLOCKED_ATTRIBUTE_NAMES = new Set(["srcdoc"]);

/** URL を持つ属性 / Attributes that hold a URL */
const URL_ATTRIBUTES = new Set([
  "href",
  "src",
  "srcset",
  "action",
  "formaction",
  "poster",
  "cite",
  "background",
  "ping",
  "longdesc",
  "manifest",
  "codebase",
  "icon",
]);

/** 許す URL スキーム / Allowed URL schemes (no scheme = relative, `#`, `?`, `//`) */
const ALLOWED_URL_SCHEMES = new Set(["http", "https", "mailto", "tel"]);

// ==========================================================
// ヘルパー関数
// ==========================================================

/**
 * 属性名が allowlist に合うか / Whether an attribute name passes the allowlist
 */
function isAllowedAttributeName(lowerName: string): boolean {
  if (!SAFE_ATTRIBUTE_NAME.test(lowerName)) return false;
  if (BLOCKED_ATTRIBUTE_NAMES.has(lowerName)) return false;
  return !BLOCKED_ATTRIBUTE_PREFIXES.some((prefix) => lowerName.startsWith(prefix));
}

/**
 * URL 1 つが許されるか。ブラウザと同じく空白・制御文字を無視してスキームを判定する
 * （`java\tscript:` も `javascript:` と見なす）。スキームなしは相対 URL として許す。
 * Whether one URL is allowed. Whitespace and control characters are ignored when reading the
 * scheme, as browsers do (`java<TAB>script:` counts as `javascript:`); no scheme = relative.
 */
function compactUrl(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0020\u007f-\u009f]/g, "");
}

function isAllowedUrl(value: string): boolean {
  const compact = compactUrl(value);
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  if (!match) return true;
  return ALLOWED_URL_SCHEMES.has((match[1] as string).toLowerCase());
}

/**
 * URL 属性の値が許されるか（srcset は候補ごとに検査する）
 * Whether a URL attribute value is allowed (each srcset candidate is checked)
 */
function isAllowedUrlAttributeValue(lowerName: string, value: string): boolean {
  // フォームの送信先はページの外に出さない（スキームなし、`//` や `/\` で始まらない相対 URL だけ）
  // A form target must stay on the page (only a relative URL: no scheme, no `//` or `/\` start)
  if (lowerName === "action" || lowerName === "formaction") {
    return !/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|[\\/]{2})/.test(compactUrl(value));
  }
  if (lowerName === "srcset") {
    return value
      .split(",")
      .map((candidate) => candidate.trim().split(/\s+/)[0] ?? "")
      .filter((url) => url !== "")
      .every(isAllowedUrl);
  }
  return isAllowedUrl(value);
}

/**
 * 独自クラス名を除去する
 *
 * @param classString - スペース区切りのクラス名文字列
 * @param prefixes - 除去するプレフィックスリスト
 * @returns 独自クラス名を除去した後のクラス名配列
 */
function removeProprietaryClasses(classString: string, prefixes: string[]): string[] {
  if (!classString || classString.trim() === "") {
    return [];
  }

  const classes = classString.split(/\s+/).filter(Boolean);

  return classes.filter((cls) => {
    // プレフィックスリストに一致するクラスを除去
    return !prefixes.some((prefix) => cls.startsWith(prefix));
  });
}

/**
 * CSSプロパティ名をキャメルケースに変換
 */
function cssPropertyToCamelCase(prop: string): string {
  // ベンダープレフィックス（-webkit-, -moz- など）の処理
  if (prop.startsWith("-")) {
    // -webkit-transform → WebkitTransform
    const withoutLeadingDash = prop.slice(1);
    const parts = withoutLeadingDash.split("-");
    return parts
      .map((part, index) =>
        index === 0
          ? part.charAt(0).toUpperCase() + part.slice(1)
          : part.charAt(0).toUpperCase() + part.slice(1)
      )
      .join("");
  }

  // 通常のハイフン付きプロパティ
  return prop.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

/**
 * style文字列をパースしてスタイルオブジェクトに変換
 */
function parseStyleString(styleString: string): Record<string, string> {
  if (!styleString || styleString.trim() === "") {
    return {};
  }

  const styles: Record<string, string> = {};
  const declarations = styleString.split(";").filter((s) => s.trim());

  for (const declaration of declarations) {
    const colonIndex = declaration.indexOf(":");
    if (colonIndex === -1) continue;

    const property = declaration.slice(0, colonIndex).trim();
    const value = declaration.slice(colonIndex + 1).trim();

    if (!property || !value) continue;

    // CSS のプロパティ名の形だけ受ける（式や属性に化ける文字を含むものは捨てる）
    // Accept only CSS property-name shapes (names with characters that become expressions or attributes are dropped)
    if (!/^-?[A-Za-z][A-Za-z0-9-]*$/.test(property)) continue;

    const camelCaseProperty = cssPropertyToCamelCase(property);
    styles[camelCaseProperty] = value;
  }

  return styles;
}

/**
 * スタイルオブジェクトをJSX形式の文字列に変換
 *
 * キーは CSS のプロパティ名の形のものだけ（それ以外は捨てる）、値は文字列リテラルにする。
 * 値の `<` `>` `&` `{` `}` と、引用符を含むときの空白は \u エスケープにして、react 以外の
 * テンプレート（Vue / Svelte / Astro）で属性やタグ・式に化けないようにする。
 * Keys must look like CSS property names (others are dropped) and values become string
 * literals; `< > & { }` and, when quotes are present, whitespace are \u-escaped so Vue / Svelte /
 * Astro templates cannot read them as attributes, tags or expressions.
 */
function stylesToJsxString(styles: Record<string, string>): string {
  const styleEntries = Object.entries(styles)
    .filter(([key]) => /^[A-Za-z][A-Za-z0-9]*$/.test(key))
    .map(([key, val]) => `${key}: ${toSafeStringLiteral(val)}`)
    .join(", ");

  return styleEntries === "" ? "" : `style={{${styleEntries}}}`;
}

/**
 * style文字列をJSXスタイルオブジェクト表現に変換
 */
function convertStyleToJsx(styleString: string): string {
  const styles = parseStyleString(styleString);
  return stylesToJsxString(styles);
}

/**
 * スタイル変換結果（TailwindCSS統合用）
 */
interface StyleConversionResult {
  /** 生成されたTailwindクラス */
  tailwindClasses: string[];
  /** 変換できなかったスタイルのJSX文字列（空の場合は''） */
  remainingStyleJsx: string;
}

/**
 * style文字列をTailwindクラスとremainingスタイルに変換
 */
function convertStyleToTailwind(styleString: string): StyleConversionResult {
  const styles = parseStyleString(styleString);

  if (Object.keys(styles).length === 0) {
    return { tailwindClasses: [], remainingStyleJsx: "" };
  }

  const result = mapStyleToTailwind(styles);

  return {
    tailwindClasses: result.tailwindClasses,
    remainingStyleJsx: stylesToJsxString(result.remainingStyles),
  };
}

/**
 * 属性名をJSX形式に変換
 */
function convertAttributeName(name: string, tagName: string): string | null {
  const lowerName = name.toLowerCase();

  // イベントハンドラは除去（セキュリティ）
  if (lowerName.startsWith("on")) {
    return null;
  }

  // マッピングがある場合はそれを使用
  if (ATTRIBUTE_MAP[lowerName]) {
    return ATTRIBUTE_MAP[lowerName];
  }

  // data-*, aria-*, role はそのまま
  if (lowerName.startsWith("data-") || lowerName.startsWith("aria-") || lowerName === "role") {
    return lowerName;
  }

  // value属性はcontrolled component要素ではdefaultValueに変換
  if (lowerName === "value" && DEFAULT_VALUE_ELEMENTS.has(tagName.toLowerCase())) {
    return "defaultValue";
  }

  // checked属性はdefaultCheckedに変換
  if (lowerName === "checked" && tagName.toLowerCase() === "input") {
    return "defaultChecked";
  }

  // selected属性はdefaultSelectedに変換
  if (lowerName === "selected" && tagName.toLowerCase() === "option") {
    return "defaultSelected";
  }

  return name;
}

/**
 * 要素ごと捨てるか。script に加え、SVG のアニメーション（href を javascript: に変える animate / set）、
 * base（相対 URL の基準を変える）、meta の http-equiv（refresh による遷移）。
 * Whether the whole element is dropped: script, SVG animation (animate / set rewrite href to
 * javascript:), base (changes what relative URLs resolve to) and meta http-equiv (refresh redirects).
 */
const DROPPED_ELEMENTS = new Set([
  "script",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
  "base",
]);

function isDroppedElement(element: Element, tagName: string): boolean {
  return (
    DROPPED_ELEMENTS.has(tagName) || (tagName === "meta" && element.hasAttribute("http-equiv"))
  );
}

/**
 * ページ由来の `<style>` の追加属性。Astro では `is:inline` を付け、hoist・scope・Vite の CSS 処理
 * （`@import` の解決、`lang` によるプリプロセッサ）を通さない。
 * Extra attributes for a page-derived `<style>`: in Astro `is:inline` keeps it out of hoisting,
 * scoping and Vite's CSS processing (`@import` resolution, `lang` preprocessors).
 */
function styleElementExtraAttrs(tagName: string, options: HtmlToJsxOptions): string[] {
  return tagName === "style" && options.templateTarget === "astro" ? ["is:inline"] : [];
}

/**
 * `<style>` の `lang` / `type` は CSS の処理系を選べてしまうので捨てる
 * `lang` / `type` on `<style>` can pick a CSS processor, so they are dropped
 */
function isDroppedStyleAttribute(lowerName: string, tagName: string): boolean {
  return tagName === "style" && (lowerName === "lang" || lowerName === "type");
}

/**
 * 属性が allowlist に合うか（名前、URL 属性は値も）
 * Whether an attribute passes the allowlist (the name, and the value for URL attributes)
 */
function isAttributeAllowed(lowerName: string, value: string, tagName: string): boolean {
  if (!isAllowedAttributeName(lowerName)) return false;
  if (isDroppedStyleAttribute(lowerName, tagName.toLowerCase())) return false;
  // URL 属性は http / https / 相対 / # / mailto / tel だけ（`object` の data も URL）
  const isUrlAttribute =
    URL_ATTRIBUTES.has(lowerName) || (lowerName === "data" && tagName.toLowerCase() === "object");
  return !isUrlAttribute || isAllowedUrlAttributeValue(lowerName, value);
}

/**
 * class 属性を className 属性に変換する（空文字なら属性なし）
 * Converts a class attribute to className (empty string = no attribute)
 */
function convertClassAttribute(value: string, options: HtmlToJsxOptions): string {
  // useTailwindの場合は後で処理するので空を返す
  if (options.useTailwind) {
    return "";
  }
  // 空の属性を除去するオプション
  if (options.removeEmptyAttributes && value === "") {
    return "";
  }
  // 独自クラス名の除去（removeProprietaryClasses オプションが有効な場合）
  // useTailwind=falseでも独自クラスを除去できるようにする
  if (options.removeProprietaryClasses) {
    const prefixes = options.proprietaryClassPrefixes ?? DEFAULT_PROPRIETARY_CLASS_PREFIXES;
    const filteredClasses = removeProprietaryClasses(value, prefixes);
    if (filteredClasses.length === 0) {
      // すべてのクラスが除去された場合、className属性自体を削除
      return "";
    }
    return `className="${escapeTemplateMarkup(filteredClasses.join(" "))}"`;
  }
  return `className="${escapeTemplateMarkup(value)}"`;
}

/**
 * 本文を raw text で出してよい `<style>` か。Vue / Svelte / Astro の出力で、次のすべてを満たすときだけ:
 * (a) XHTML 名前空間の要素、(b) 祖先に svg / math が無い（Vue は `<svg><foreignObject><style>` も
 * XML として読む）、(c) 子がすべて text node。それ以外（SVG / MathML の `<style>` は普通の要素で、
 * 実体参照が復号され子タグも解析される）は通常のエスケープにする。
 * Whether a `<style>` body may be written as raw text: only for Vue / Svelte / Astro output and
 * when (a) the element is in the XHTML namespace, (b) no ancestor is svg / math (Vue reads
 * `<svg><foreignObject><style>` as XML too) and (c) every child is a text node. Otherwise (an SVG /
 * MathML `<style>` is an ordinary element: entities are decoded and child tags parsed) the normal
 * escaping applies.
 */
function isRawTextStyle(element: Element, options: HtmlToJsxOptions): boolean {
  if (!options.templateTarget || options.templateTarget === "jsx") return false;
  if (element.tagName.toLowerCase() !== "style") return false;
  if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") return false;
  if (element.closest("svg, math")) return false;
  return Array.from(element.childNodes).every((child) => child.nodeType === 3);
}

/**
 * テキストノードを出力する。Vue / Svelte / Astro の `<style>` の本文は raw text で、実体参照にせず
 * `</style` だけ無害化する。それ以外は復号済みの `<` `{` が markup / 式にならないよう実体参照にする。
 * Text node output. The body of `<style>` is raw text in Vue / Svelte / Astro (no entities, only
 * `</style` is neutralised); other text is entity-escaped so a decoded `<` / `{` cannot become
 * markup or an expression.
 */
function textNodeToCode(node: Node, options: HtmlToJsxOptions): string {
  const parent = node.parentNode as Element | null;
  if (parent && isRawTextStyle(parent, options)) {
    // 子がすべて text node のときだけ。つないだ本文に対して 1 回だけ無害化する
    const body = parent.textContent || "";
    if (parent.firstChild !== node || (!options.pretty && body.trim() === "")) return "";
    return escapeRawTextStyle(body);
  }
  const text = node.textContent || "";
  // 空白のみのテキストノードは除去（prettyモードでない場合）
  if (!options.pretty && text.trim() === "") {
    return "";
  }
  return escapeTemplateTextNode(text);
}

/**
 * 属性をJSX形式に変換（style, class属性は除外）
 */
function convertAttributeToJsx(attr: Attr, tagName: string, options: HtmlToJsxOptions): string {
  const name = attr.name.toLowerCase();
  const value = attr.value;

  // 属性名と URL の allowlist（style / class も含めて通す）
  if (!isAttributeAllowed(name, value, tagName)) {
    return "";
  }

  // style属性は別処理（useTailwind対応のため）
  if (name === "style") {
    // useTailwindの場合は後で処理するので空を返す
    if (options.useTailwind) {
      return "";
    }
    const styleJsx = convertStyleToJsx(value);
    return styleJsx;
  }

  // class属性も別処理（useTailwind対応またはremoveProprietaryClasses対応のため）
  if (name === "class") {
    return convertClassAttribute(value, options);
  }

  // 属性名を変換
  const jsxName = convertAttributeName(name, tagName);
  if (jsxName === null) {
    // イベントハンドラなど、除去すべき属性
    return "";
  }

  // 空の属性を除去するオプション
  if (options.removeEmptyAttributes && value === "") {
    return "";
  }

  // ブール属性の処理
  if (BOOLEAN_ATTRIBUTES.has(name)) {
    // 値がない場合、またはtrue相当の場合
    if (value === "" || value === name || value === "true") {
      return jsxName;
    }
    // falseの場合は属性自体を除去
    if (value === "false") {
      return "";
    }
  }

  // 通常の属性
  return `${jsxName}="${escapeTemplateMarkup(value)}"`;
}

/**
 * ノードをJSXに変換
 */
function nodeToJsx(node: Node, options: HtmlToJsxOptions, indent: string = ""): string {
  const newLine = options.pretty ? "\n" : "";
  const childIndent = options.pretty ? indent + "  " : "";

  // テキストノード
  if (node.nodeType === 3) {
    // Node.TEXT_NODE
    return textNodeToCode(node, options);
  }

  // コメントノード
  if (node.nodeType === 8) {
    // Node.COMMENT_NODE
    if (options.preserveComments) {
      return `{/* ${node.textContent || ""} */}`;
    }
    return "";
  }

  // 要素ノード
  if (node.nodeType === 1) {
    // Node.ELEMENT_NODE
    const element = node as Element;
    const tagName = element.tagName.toLowerCase();

    // script などは要素ごと除去
    if (isDroppedElement(element, tagName)) {
      return "";
    }

    // 属性を変換
    const attrs: string[] = [];

    // useTailwindの場合、classとstyleを特別処理
    if (options.useTailwind) {
      const existingClass = element.getAttribute("class") || "";
      const styleAttr = element.getAttribute("style") || "";

      // Tailwind変換
      const { tailwindClasses, remainingStyleJsx } = convertStyleToTailwind(styleAttr);

      // 既存クラスを取得
      let existingClasses = existingClass.split(/\s+/).filter(Boolean);

      // 独自クラス名の除去（removeProprietaryClasses オプションが有効な場合）
      if (options.removeProprietaryClasses) {
        const prefixes = options.proprietaryClassPrefixes ?? DEFAULT_PROPRIETARY_CLASS_PREFIXES;
        existingClasses = removeProprietaryClasses(existingClass, prefixes);
      }

      // classNameをマージ
      const allClasses = [...existingClasses, ...tailwindClasses];

      if (allClasses.length > 0) {
        attrs.push(`className="${escapeTemplateMarkup(allClasses.join(" "))}"`);
      }

      // 残りのstyleがある場合のみ追加
      if (remainingStyleJsx) {
        attrs.push(remainingStyleJsx);
      }
    }

    // その他の属性を変換
    for (const attr of Array.from(element.attributes)) {
      const jsxAttr = convertAttributeToJsx(attr, tagName, options);
      if (jsxAttr) {
        attrs.push(jsxAttr);
      }
    }

    attrs.push(...styleElementExtraAttrs(tagName, options));

    const attrString = attrs.length > 0 ? " " + attrs.join(" ") : "";

    // 自己閉じタグ
    if (VOID_ELEMENTS.has(tagName)) {
      return `${indent}<${tagName}${attrString} />`;
    }

    // 子要素を変換
    const children = Array.from(element.childNodes)
      .map((child) => nodeToJsx(child, options, childIndent))
      .filter((s) => s !== "");

    if (children.length === 0) {
      return `${indent}<${tagName}${attrString}></${tagName}>`;
    }

    const childContent = options.pretty
      ? newLine + children.join(newLine) + newLine + indent
      : children.join("");

    return `${indent}<${tagName}${attrString}>${childContent}</${tagName}>`;
  }

  return "";
}

// ==========================================================
// メイン関数
// ==========================================================

/**
 * HTMLをJSXに変換する
 *
 * @param html - 変換するHTML文字列
 * @param options - 変換オプション
 * @returns 変換されたJSX文字列
 *
 * @example
 * ```typescript
 * const jsx = convertHtmlToJsx('<div class="container"><p>Hello</p></div>');
 * // '<div className="container"><p>Hello</p></div>'
 *
 * const jsx = convertHtmlToJsx('<img src="image.jpg" alt="Test">');
 * // '<img src="image.jpg" alt="Test" />'
 *
 * const jsx = convertHtmlToJsx('<div style="color: red; font-size: 16px;">Text</div>');
 * // '<div style={{color: 'red', fontSize: '16px'}}>Text</div>'
 * ```
 */
export function convertHtmlToJsx(html: string, options?: HtmlToJsxOptions): string {
  const opts: HtmlToJsxOptions = {
    preserveComments: false,
    removeEmptyAttributes: false,
    pretty: false,
    wrapInFragment: false,
    useTailwind: false,
    removeProprietaryClasses: false,
    ...options,
  };

  // 空の入力は空文字を返す
  if (!html || html.trim() === "") {
    return "";
  }

  // JSDOMでパース
  const dom = new JSDOM(html);
  const body = dom.window.document.body;

  // 子ノードを変換
  const children = Array.from(body.childNodes)
    .map((node) => nodeToJsx(node, opts, opts.pretty ? "" : ""))
    .filter((s) => s !== "");

  // 結果が空の場合
  if (children.length === 0) {
    return "";
  }

  // 単一のルート要素
  if (children.length === 1 && !opts.wrapInFragment) {
    // children[0]は必ず存在する（length === 1 のため）
    return children[0] as string;
  }

  // 複数のルート要素
  if (opts.wrapInFragment) {
    const content = opts.pretty ? "\n" + children.join("\n") + "\n" : children.join("");
    return `<>${content}</>`;
  }

  // フラグメントなしの場合は連結して返す
  return children.join(opts.pretty ? "\n" : "");
}
