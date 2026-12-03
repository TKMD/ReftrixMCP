// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * LayoutToCodeService
 * layout.to_code ツール用のサービス実装
 *
 * 機能:
 * - セクションパターンをIDで取得
 * - React/Vue/HTMLコードを生成
 * - TypeScript/JavaScript選択
 * - Tailwind CSS/Vanilla CSS選択
 *
 * @module services/layout-to-code.service
 */

import { isDevelopment, logger } from "../utils/logger";
import type {
  ILayoutToCodeService,
  SectionPattern,
  GeneratedCode,
  CodeGeneratorOptions,
  ComponentInfo,
  SubComponentInfo,
} from "../tools/layout/to-code.tool";
import type { Framework } from "../tools/layout/schemas";
import { convertHtmlToJsx } from "./layout/html-to-jsx-converter";
import { splitIntoComponents } from "./layout/component-splitter";
import { JSDOM } from "jsdom";
import { convertToSemanticHtml } from "./layout/semantic-html-converter";
import { escapeHtmlText, escapeTemplateMarkup, safeHeadingLevel } from "./layout/code-text-escape";
import {
  buildSectionSkeleton,
  toReactStyleAttr,
  toStyleAttr,
  type SectionSkeleton,
} from "./section/section-skeleton";

// =====================================================
// インターフェース
// =====================================================

/**
 * PrismaClientインターフェース（部分的）
 */
export interface IPrismaClient {
  sectionPattern: {
    findUnique: (args: {
      where: { id: string };
      include?: Record<string, boolean | Record<string, boolean>>;
    }) => Promise<SectionPatternRecord | null>;
  };
}

/**
 * DBから取得するSectionPatternレコード
 */
interface SectionPatternRecord {
  id: string;
  webPageId: string;
  sectionType: string;
  sectionName: string | null;
  positionIndex: number;
  layoutInfo: unknown;
  visualFeatures: unknown;
  components: unknown; // コンポーネント情報（配列）
  htmlSnippet: string | null;
  /** CSSスニペット（style/link/inline styles） */
  cssSnippet: string | null;
  /** 外部CSSコンテンツ（<link rel="stylesheet">の実コンテンツ） */
  externalCssContent: string | null;
  /** CSSフレームワーク（tailwind, bootstrap, css_modules, styled_components, vanilla, unknown） */
  cssFramework: string | null;
  /** CSSフレームワーク検出メタデータ */
  cssFrameworkMeta: unknown | null;
  textRepresentation: string | null;
  webPage: {
    id: string;
    url: string;
    title: string | null;
    sourceType: string;
    usageScope: string;
  };
}

// =====================================================
// サービスファクトリ（DI用）
// =====================================================

let prismaClientFactory: (() => IPrismaClient) | null = null;

/**
 * PrismaClientファクトリを設定
 */
export function setLayoutToCodePrismaClientFactory(factory: () => IPrismaClient): void {
  prismaClientFactory = factory;
}

/**
 * PrismaClientファクトリをリセット
 */
export function resetLayoutToCodePrismaClientFactory(): void {
  prismaClientFactory = null;
}

// =====================================================
// ヘルパー関数
// =====================================================

/** HTML 骨格の実測の style（ADR-0056 Amendment 3）/ Measured styles for the HTML skeleton */
interface HtmlSkeletonView {
  section: string;
  body: string;
  level: number;
  hasGrid: boolean;
  heading: (level: number) => string;
}

function htmlSkeletonView(pattern: SectionPattern): HtmlSkeletonView {
  const sk = buildSectionSkeleton(pattern.layoutInfo);
  return {
    section: toStyleAttr(sk?.section ?? []),
    body: toStyleAttr(sk?.body ?? []),
    level: sk?.headingLevel ?? 2,
    // 実測の grid / flex（display の宣言）があるときだけ旧来の grid クラスを外す / drop the legacy grid class only with a measured grid / flex
    hasGrid: sk?.section.some(([prop]) => prop === "display") === true,
    heading: (level) => toStyleAttr(sk?.headings[level] ?? []),
  };
}

/** gap（"24px" など）→ Tailwind の gap クラス / gap text -> Tailwind gap class */
function tailwindGapClass(gap: string): string {
  if (gap.includes("32")) return "gap-8";
  if (gap.includes("16")) return gap.includes("24") ? "gap-6" : "gap-4";
  return "gap-6";
}

/** 列数 -> Tailwind の列クラス / column count -> Tailwind column class */
function tailwindColumnClass(columns: number): string {
  const classes: Record<number, string> = {
    1: "",
    2: "md:grid-cols-2",
    3: "md:grid-cols-3",
    4: "md:grid-cols-4",
  };
  return classes[columns] ?? "md:grid-cols-2";
}

/**
 * HTML スニペットを持たないセクションの骨格（見出し + 説明）。実測のレイアウトがあれば
 * セクション・見出し・本文に実測の style を付ける（ADR-0056 Amendment 3）。無ければ従来どおり。
 * Skeleton (heading + description) of a section without an HTML snippet. With a measured layout,
 * the section, heading and body get the measured styles (ADR-0056 Amendment 3); otherwise unchanged.
 */
function skeletonAttrs(
  pattern: SectionPattern,
  syntax: "css" | "react"
): { section: string; heading: string; body: string; level: number } {
  const sk: SectionSkeleton | null = buildSectionSkeleton(pattern.layoutInfo);
  if (!sk) return { section: "", heading: "", body: "", level: 2 };
  const attr = syntax === "react" ? toReactStyleAttr : toStyleAttr;
  return {
    // HTML スニペットを持つセクションは従来どおり（骨格ではない）/ unchanged for sections with an HTML snippet
    section: pattern.htmlSnippet ? "" : attr(sk.section),
    heading: attr(sk.headings[sk.headingLevel] ?? []),
    body: attr(sk.body),
    level: sk.headingLevel,
  };
}

/**
 * 実測のレイアウトの key を写す（実測の行だけ。検証は buildSectionSkeleton）。
 * Copies the measured-layout keys (measured rows only; validated in buildSectionSkeleton).
 */
function copyMeasuredLayoutInfo(
  source: Record<string, unknown>,
  target: NonNullable<SectionPattern["layoutInfo"]>
): void {
  if (source.measured !== true) return;
  target.measured = true;
  for (const key of ["measuredGrid", "spacing", "typeScale"] as const) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

/**
 * DBレコードをSectionPatternに変換
 */
function recordToSectionPattern(record: SectionPatternRecord): SectionPattern {
  const layoutInfo =
    typeof record.layoutInfo === "object" && record.layoutInfo !== null
      ? (record.layoutInfo as Record<string, unknown>)
      : {};

  const visualFeatures =
    typeof record.visualFeatures === "object" && record.visualFeatures !== null
      ? (record.visualFeatures as Record<string, unknown>)
      : {};

  // components を配列として取得（デフォルトは空配列）
  // 型アサーションでComponentInfo[]に変換（DBからの生データは型が不完全な可能性がある）
  const rawComponents = Array.isArray(record.components)
    ? (record.components as Array<{ type?: string; [key: string]: unknown }>)
    : [];

  // 有効なcomponents（type必須）のみをフィルタリングしてComponentInfo型に変換
  const components: ComponentInfo[] = rawComponents
    .filter((c): c is { type: string; [key: string]: unknown } => typeof c.type === "string")
    .map((c) => {
      const result: ComponentInfo = {
        type: c.type,
      };
      if (typeof c.level === "number") {
        result.level = c.level;
      }
      if (typeof c.text === "string") {
        result.text = c.text;
      }
      if (typeof c.variant === "string") {
        result.variant = c.variant;
      }
      if (typeof c.src === "string") {
        result.src = c.src;
      }
      if (typeof c.alt === "string") {
        result.alt = c.alt;
      }
      return result;
    });

  // 開発環境でのデバッグログ
  if (isDevelopment()) {
    logger.debug("[recordToSectionPattern] Converting record", {
      id: record.id,
      sectionType: record.sectionType,
      hasLayoutInfo: Object.keys(layoutInfo).length > 0,
      layoutInfoKeys: Object.keys(layoutInfo),
      componentsCount: components.length,
      hasHtmlSnippet: !!record.htmlSnippet,
    });
  }

  // layoutInfo オブジェクトを構築（undefinedプロパティを除外）
  const layoutInfoResult: SectionPattern["layoutInfo"] = {};
  if (typeof layoutInfo.type === "string") {
    layoutInfoResult.type = layoutInfo.type;
  }
  if (typeof layoutInfo.heading === "string") {
    layoutInfoResult.heading = layoutInfo.heading;
  }
  if (typeof layoutInfo.description === "string") {
    layoutInfoResult.description = layoutInfo.description;
  }
  if (layoutInfo.grid !== undefined) {
    layoutInfoResult.grid = layoutInfo.grid as { columns?: number; gap?: string };
  }
  if (typeof layoutInfo.alignment === "string") {
    layoutInfoResult.alignment = layoutInfo.alignment;
  }
  // ADR-0056 Amendment 3: 実測のレイアウト（骨格の元。検証は buildSectionSkeleton）
  // ADR-0056 Amendment 3: measured layout (source of the skeleton; validated in buildSectionSkeleton)
  copyMeasuredLayoutInfo(layoutInfo, layoutInfoResult);

  // visualFeatures オブジェクトを構築（undefinedプロパティを除外）
  const visualFeaturesResult: SectionPattern["visualFeatures"] = {};
  if (visualFeatures.colors !== undefined) {
    visualFeaturesResult.colors = visualFeatures.colors as {
      dominant?: string;
      background?: string;
    };
  }

  // webPage オブジェクトを構築（undefinedプロパティを除外）
  const webPageResult: SectionPattern["webPage"] = {
    id: record.webPage.id,
    url: record.webPage.url,
    sourceType: record.webPage.sourceType,
    usageScope: record.webPage.usageScope,
  };
  if (record.webPage.title) {
    webPageResult.title = record.webPage.title;
  }

  // 結果オブジェクトを構築（undefinedプロパティを除外）
  const result: SectionPattern = {
    id: record.id,
    webPageId: record.webPageId,
    sectionType: record.sectionType,
    positionIndex: record.positionIndex,
    webPage: webPageResult,
  };

  // オプショナルプロパティは値がある場合のみ設定
  if (record.sectionName) {
    result.sectionName = record.sectionName;
  }
  if (Object.keys(layoutInfoResult).length > 0) {
    result.layoutInfo = layoutInfoResult;
  }
  if (Object.keys(visualFeaturesResult).length > 0) {
    result.visualFeatures = visualFeaturesResult;
  }
  // components を設定（空でも設定する - コード生成で使用するため）
  result.components = components;
  if (record.htmlSnippet) {
    result.htmlSnippet = record.htmlSnippet;
  }
  // cssSnippetを設定（コード生成でスタイル適用に使用）
  if (record.cssSnippet) {
    result.cssSnippet = record.cssSnippet;

    if (isDevelopment()) {
      logger.debug("[recordToSectionPattern] CSS snippet found", {
        id: record.id,
        cssSnippetLength: record.cssSnippet.length,
      });
    }
  }
  // externalCssContentを設定（外部CSSファイルの実コンテンツ、CSS Modules等で必要）
  if (record.externalCssContent) {
    result.externalCssContent = record.externalCssContent;

    if (isDevelopment()) {
      logger.debug("[recordToSectionPattern] External CSS content found", {
        id: record.id,
        externalCssContentLength: record.externalCssContent.length,
      });
    }
  }
  // cssFrameworkを設定（コード生成でフレームワーク別処理に使用）
  if (record.cssFramework) {
    result.cssFramework = record.cssFramework;

    if (isDevelopment()) {
      logger.debug("[recordToSectionPattern] CSS framework detected", {
        id: record.id,
        cssFramework: record.cssFramework,
      });
    }
  }
  // cssFrameworkMetaを設定（exactOptionalPropertyTypes対応: undefinedを代入せずプロパティを省略）
  if (record.cssFrameworkMeta && typeof record.cssFrameworkMeta === "object") {
    const meta = record.cssFrameworkMeta as Record<string, unknown>;
    const cssFrameworkMeta: { confidence?: number; evidence?: string[] } = {};
    if (typeof meta.confidence === "number") {
      cssFrameworkMeta.confidence = meta.confidence;
    }
    if (Array.isArray(meta.evidence)) {
      cssFrameworkMeta.evidence = meta.evidence.filter((e): e is string => typeof e === "string");
    }
    // 空オブジェクトでない場合のみ設定
    if (Object.keys(cssFrameworkMeta).length > 0) {
      result.cssFrameworkMeta = cssFrameworkMeta;
    }
  }
  if (record.textRepresentation) {
    result.textRepresentation = record.textRepresentation;
  }

  return result;
}

/**
 * セクションタイプからコンポーネント名を生成
 */
function generateComponentName(sectionType: string, customName?: string): string {
  if (customName) {
    return customName;
  }

  // セクションタイプをPascalCaseに変換
  const pascalCase = sectionType
    .split(/[-_]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join("")
    // 識別子・コメントに入るので英数字以外は除く（sectionType は DB の文字列）
    // It lands in identifiers and comments, so drop non-alphanumerics (sectionType is a DB string)
    .replace(/[^A-Za-z0-9]/g, "");

  return `${pascalCase}Section`;
}

/**
 * フレームワークに応じたファイル名を生成
 */
function generateFilename(
  componentName: string,
  framework: Framework,
  typescript: boolean
): string {
  // フレームワーク固有の拡張子
  switch (framework) {
    case "vue":
      return `${componentName}.vue`;
    case "svelte":
      return `${componentName}.svelte`;
    case "astro":
      return `${componentName}.astro`;
    case "html":
      return `${componentName}.html`;
    case "react":
    default: {
      const extension = typescript ? "tsx" : "jsx";
      return `${componentName}.${extension}`;
    }
  }
}

/**
 * フレームワークに応じた依存関係を取得
 */
function getDependencies(framework: Framework, tailwind: boolean): string[] {
  const deps: string[] = [];

  switch (framework) {
    case "react":
      deps.push("react");
      break;
    case "vue":
      deps.push("vue");
      break;
    case "svelte":
      deps.push("svelte");
      break;
    case "astro":
      deps.push("astro");
      break;
    // html has no framework dependency
  }

  if (tailwind) {
    deps.push("tailwindcss");
  }

  return deps;
}

// =====================================================
// コード生成関数
// =====================================================

/**
 * Reactコンポーネントを生成
 *
 * HTML→JSX変換を使用してセキュアなコンポーネントを生成します。
 * dangerouslySetInnerHTMLは使用しません。
 */
function generateReactCode(pattern: SectionPattern, options: CodeGeneratorOptions): string {
  const componentName = generateComponentName(pattern.sectionType, options.componentName);
  const { typescript, tailwind } = options;

  // プロップスの型定義（TypeScript用）
  const propsType = typescript
    ? `
interface ${componentName}Props {
  className?: string;
}
`
    : "";

  // プロップスの引数
  const propsArg = typescript ? `{ className }: ${componentName}Props` : "{ className }";

  // スタイルクラス
  const containerClass = tailwind ? "w-full max-w-7xl mx-auto px-4 py-8" : "";

  // 見出しテキスト
  const heading = escapeTemplateMarkup(
    pattern.layoutInfo?.heading || `${pattern.sectionType} Section`
  );
  const description = escapeTemplateMarkup(
    pattern.layoutInfo?.description || "Section content goes here."
  );

  // コンテンツの生成
  const sk = skeletonAttrs(pattern, "react");
  let content: string;
  if (pattern.htmlSnippet) {
    // REFTRIX-CODEGEN-02: セマンティックHTML変換
    // sectionTypeに基づいてセマンティック要素に変換し、aria-labelを追加
    const sectionName = pattern.sectionName || pattern.layoutInfo?.heading;
    const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
      sectionType: pattern.sectionType,
      ...(sectionName ? { sectionName } : {}),
      addAriaLabel: true,
    });

    // REFTRIX-CODEGEN-01: HTML→JSX変換（Tailwindクラス変換オプション付き）
    // REFTRIX-CODEGEN-03: 独自クラス名の除去（dwg-*, webflow-*, framer-*, wix-*, etc.）
    const jsxContent = convertHtmlToJsx(semanticHtml, {
      removeEmptyAttributes: true,
      useTailwind: tailwind, // Tailwind変換を有効化
      removeProprietaryClasses: true, // 独自クラス名を除去
    });

    if (isDevelopment()) {
      logger.debug("[generateReactCode] HTML to JSX conversion completed", {
        originalLength: pattern.htmlSnippet.length,
        semanticLength: semanticHtml.length,
        jsxLength: jsxContent.length,
        useTailwind: tailwind,
      });
    }

    content = `{/* Converted from original HTML structure */}
      ${jsxContent}`;
  } else {
    content = `<h${sk.level}${tailwind ? ' className="text-3xl font-bold mb-4"' : ""}${sk.heading}>${heading}</h${sk.level}>
      <p${tailwind ? ' className="text-gray-600"' : ""}${sk.body}>${description}</p>`;
  }
  const sectionStyle = sk.section;

  return `${typescript ? "" : "// @ts-nocheck"}
import React from 'react';
${propsType}
export const ${componentName}${typescript ? `: React.FC<${componentName}Props>` : ""} = (${propsArg}) => {
  return (
    <section className={\`${containerClass} \${className || ''}\`}${sectionStyle}>
      ${content}
    </section>
  );
};

export default ${componentName};
`.trim();
}

/**
 * Vueコンポーネントを生成
 *
 * HTML→テンプレート変換を使用してセキュアなコンポーネントを生成します。
 * v-htmlは使用しません。
 */
function generateVueCode(pattern: SectionPattern, options: CodeGeneratorOptions): string {
  const componentName = generateComponentName(pattern.sectionType, options.componentName);
  const { typescript, tailwind } = options;

  // スタイルクラス
  const containerClass = tailwind ? "w-full max-w-7xl mx-auto px-4 py-8" : "";

  // 見出しテキスト
  const heading = escapeTemplateMarkup(
    pattern.layoutInfo?.heading || `${pattern.sectionType} Section`
  );
  const description = escapeTemplateMarkup(
    pattern.layoutInfo?.description || "Section content goes here."
  );

  // スクリプトセクション
  const scriptSection = typescript
    ? `<script setup lang="ts">
defineProps<{
  class?: string;
}>();
</script>`
    : `<script setup>
defineProps({
  class: String,
});
</script>`;

  // コンテンツの生成
  const sk = skeletonAttrs(pattern, "css");
  let content: string;
  if (pattern.htmlSnippet) {
    // REFTRIX-CODEGEN-02: セマンティックHTML変換
    const vueSectionName = pattern.sectionName || pattern.layoutInfo?.heading;
    const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
      sectionType: pattern.sectionType,
      ...(vueSectionName ? { sectionName: vueSectionName } : {}),
      addAriaLabel: true,
    });

    // HTML→JSX変換を使用（VueテンプレートもJSX変換結果を活用可能）
    // REFTRIX-CODEGEN-01: Tailwind変換オプション付き
    // REFTRIX-CODEGEN-03: 独自クラス名の除去
    // ただしVueではclassName→class、htmlFor→forに戻す必要がある
    const jsxContent = convertHtmlToJsx(semanticHtml, {
      removeEmptyAttributes: true,
      useTailwind: tailwind, // Tailwind変換を有効化
      removeProprietaryClasses: true, // 独自クラス名を除去
      templateTarget: "vue", // <style> の本文は raw text（L-1）
    });

    // JSXからVueテンプレートへの変換（className→class）
    const vueContent = jsxContent.replace(/className=/g, "class=").replace(/htmlFor=/g, "for=");

    if (isDevelopment()) {
      logger.debug("[generateVueCode] HTML to Vue template conversion completed", {
        originalLength: pattern.htmlSnippet.length,
        semanticLength: semanticHtml.length,
        vueLength: vueContent.length,
        useTailwind: tailwind,
      });
    }

    content = `<!-- Converted from original HTML structure -->
    ${vueContent}`;
  } else {
    content = `<h${sk.level}${tailwind ? ' class="text-3xl font-bold mb-4"' : ""}${sk.heading}>${heading}</h${sk.level}>
    <p${tailwind ? ' class="text-gray-600"' : ""}${sk.body}>${description}</p>`;
  }
  const sectionStyle = sk.section;

  return `${scriptSection}

<template>
  <section :class="['${containerClass}', $props.class]"${sectionStyle}>
    ${content}
  </section>
</template>

<style scoped>
/* ${componentName} styles */
</style>
`.trim();
}

/**
 * Svelteコンポーネントを生成
 *
 * HTML→テンプレート変換を使用してセキュアなコンポーネントを生成します。
 * {@html ...}は使用しません。
 */
function generateSvelteCode(pattern: SectionPattern, options: CodeGeneratorOptions): string {
  const componentName = generateComponentName(pattern.sectionType, options.componentName);
  const { typescript, tailwind } = options;

  // スタイルクラス
  const containerClass = tailwind ? "w-full max-w-7xl mx-auto px-4 py-8" : "";

  // 見出しテキスト（エスケープ）
  const heading = escapeTemplateMarkup(
    pattern.layoutInfo?.heading || `${pattern.sectionType} Section`
  );
  const description = escapeTemplateMarkup(
    pattern.layoutInfo?.description || "Section content goes here."
  );

  // スクリプトセクション
  const scriptTag = typescript ? '<script lang="ts">' : "<script>";
  const propsDecl = typescript
    ? `  /** コンポーネントのクラス名 */
  export let className: string = "";`
    : `  /** @type {string} */
  export let className = "";`;

  // コンテンツの生成
  const sk = skeletonAttrs(pattern, "css");
  let content: string;
  if (pattern.htmlSnippet) {
    // REFTRIX-CODEGEN-02: セマンティックHTML変換
    const svelteSectionName = pattern.sectionName || pattern.layoutInfo?.heading;
    const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
      sectionType: pattern.sectionType,
      ...(svelteSectionName ? { sectionName: svelteSectionName } : {}),
      addAriaLabel: true,
    });

    // HTML→JSX変換を使用（SvelteテンプレートはHTML互換なのでJSX変換結果を活用）
    // REFTRIX-CODEGEN-01: Tailwind変換オプション付き
    // REFTRIX-CODEGEN-03: 独自クラス名の除去
    // Svelteでは className→class に戻す
    const jsxContent = convertHtmlToJsx(semanticHtml, {
      removeEmptyAttributes: true,
      useTailwind: tailwind,
      removeProprietaryClasses: true,
      templateTarget: "svelte", // <style> の本文は raw text（L-1）
    });

    // JSXからSvelteテンプレートへの変換（className→class）
    const svelteContent = jsxContent.replace(/className=/g, "class=").replace(/htmlFor=/g, "for=");

    if (isDevelopment()) {
      logger.debug("[generateSvelteCode] HTML to Svelte template conversion completed", {
        originalLength: pattern.htmlSnippet.length,
        semanticLength: semanticHtml.length,
        svelteLength: svelteContent.length,
        useTailwind: tailwind,
      });
    }

    content = `<!-- Converted from original HTML structure -->
    ${svelteContent}`;
  } else {
    content = `<h${sk.level}${tailwind ? ' class="text-3xl font-bold mb-4"' : ""}${sk.heading}>${heading}</h${sk.level}>
    <p${tailwind ? ' class="text-gray-600"' : ""}${sk.body}>${description}</p>`;
  }
  const sectionStyle = sk.section;

  // Svelteコンポーネントのスタイルセクション
  const styleSection = tailwind
    ? ""
    : `
<style>
  /* ${componentName} styles */
  section {
    width: 100%;
    max-width: 80rem;
    margin: 0 auto;
    padding: 2rem 1rem;
  }
</style>`;

  return `${scriptTag}
${propsDecl}
</script>

<section class="${containerClass} {className}"${sectionStyle}>
  ${content}
</section>${styleSection}
`.trim();
}

/**
 * Astroコンポーネントを生成
 *
 * フロントマター（---）内にTypeScript/JavaScriptロジックを配置し、
 * テンプレート部分にHTMLを配置するAstroコンポーネントを生成します。
 */
function generateAstroCode(pattern: SectionPattern, options: CodeGeneratorOptions): string {
  const componentName = generateComponentName(pattern.sectionType, options.componentName);
  const { typescript, tailwind } = options;

  // スタイルクラス
  const containerClass = tailwind ? "w-full max-w-7xl mx-auto px-4 py-8" : "";

  // 見出しテキスト（エスケープ）
  const heading = escapeTemplateMarkup(
    pattern.layoutInfo?.heading || `${pattern.sectionType} Section`
  );
  const description = escapeTemplateMarkup(
    pattern.layoutInfo?.description || "Section content goes here."
  );

  // フロントマター（Props定義）
  const frontmatter = typescript
    ? `---
/**
 * ${componentName} Props
 */
interface Props {
  className?: string;
}

const { className = "" } = Astro.props;
---`
    : `---
/**
 * @typedef {{ className?: string }} Props
 */

/** @type {Props} */
const { className = "" } = Astro.props;
---`;

  // コンテンツの生成
  const sk = skeletonAttrs(pattern, "css");
  let content: string;
  if (pattern.htmlSnippet) {
    // REFTRIX-CODEGEN-02: セマンティックHTML変換
    const astroSectionName = pattern.sectionName || pattern.layoutInfo?.heading;
    const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
      sectionType: pattern.sectionType,
      ...(astroSectionName ? { sectionName: astroSectionName } : {}),
      addAriaLabel: true,
    });

    // HTML→JSX変換を使用（AstroテンプレートはJSXライクなのでそのまま活用）
    // REFTRIX-CODEGEN-01: Tailwind変換オプション付き
    // REFTRIX-CODEGEN-03: 独自クラス名の除去
    // Astroでは class→class:list や class={} を使用可能だが、
    // シンプルなHTML属性として class= を使用する
    const jsxContent = convertHtmlToJsx(semanticHtml, {
      removeEmptyAttributes: true,
      useTailwind: tailwind,
      removeProprietaryClasses: true,
      templateTarget: "astro", // <style> の本文は raw text（L-1）
    });

    // JSXからAstroテンプレートへの変換（className→class）
    const astroContent = jsxContent.replace(/className=/g, "class=").replace(/htmlFor=/g, "for=");

    if (isDevelopment()) {
      logger.debug("[generateAstroCode] HTML to Astro template conversion completed", {
        originalLength: pattern.htmlSnippet.length,
        semanticLength: semanticHtml.length,
        astroLength: astroContent.length,
        useTailwind: tailwind,
      });
    }

    content = `<!-- Converted from original HTML structure -->
  ${astroContent}`;
  } else {
    content = `<h${sk.level}${tailwind ? ' class="text-3xl font-bold mb-4"' : ""}${sk.heading}>${heading}</h${sk.level}>
  <p${tailwind ? ' class="text-gray-600"' : ""}${sk.body}>${description}</p>`;
  }
  const sectionStyle = sk.section;

  // Astroコンポーネントのスタイルセクション
  const styleSection = tailwind
    ? ""
    : `

<style>
  /* ${componentName} styles */
  section {
    width: 100%;
    max-width: 80rem;
    margin: 0 auto;
    padding: 2rem 1rem;
  }
</style>`;

  return `${frontmatter}

<section class={\`${containerClass} \${className}\`}${sectionStyle}>
  ${content}
</section>${styleSection}
`.trim();
}

/**
 * CSSスニペットをサニタイズ
 *
 * 古いフォーマットで保存されたcssSnippetには、セレクタなしのインラインスタイル宣言が
 * 含まれている場合があり、これは無効なCSSとしてブラウザに無視される。
 * この関数は以下のパターンを除去・正規化する:
 * - "Inline Styles (X elements)" コメントの後に続くセレクタなしの宣言ブロック
 * - セレクタなしの単発CSS宣言（例: word-wrap: break-word;）
 * - 無効な@importの後の孤立した宣言
 *
 * @param css - 元のCSSスニペット
 * @returns サニタイズされたCSSスニペット
 */
function sanitizeCssSnippet(css: string): string {
  if (!css) return "";

  let sanitized = css;

  // パターン1: /* Inline Styles (X elements) */ に続くセレクタなしの宣言を除去
  // 例: /* Inline Styles (60 elements) */\nword-wrap: break-word;\nfont-size: 14px;...
  // このパターンは次のコメントブロックまで、または文字列末尾まで続く
  const inlineStylesPattern =
    /\/\*\s*Inline Styles\s*\(\d+\s*elements?\)\s*\*\/[\s\S]*?(?=\/\*|$)/gi;

  sanitized = sanitized.replace(inlineStylesPattern, (match) => {
    // 新形式（Reference付き）はコメント内なので保持
    if (match.includes("Inline Styles Reference")) {
      return match;
    }
    // 古形式は除去（ログ出力）
    if (isDevelopment()) {
      logger.debug("[sanitizeCssSnippet] Removing invalid inline styles block", {
        removedLength: match.length,
      });
    }
    return "";
  });

  // パターン2: セレクタなしの単発CSS宣言を除去
  // 有効なCSS: selector { property: value; }
  // 無効なCSS: property: value; （セレクタなし）
  // 行頭から始まる「property: value;」形式を検出して除去
  // ただし、{} 内の宣言は除外する
  const lines = sanitized.split("\n");
  const validLines: string[] = [];
  let insideBlock = 0; // {} のネスト深度をトラック

  for (const line of lines) {
    const trimmedLine = line.trim();

    // 空行やコメント行は保持
    if (
      trimmedLine === "" ||
      trimmedLine.startsWith("/*") ||
      trimmedLine.startsWith("*") ||
      trimmedLine.endsWith("*/")
    ) {
      validLines.push(line);
      continue;
    }

    // @import, @media, @keyframes などの@ルールは保持
    if (trimmedLine.startsWith("@")) {
      validLines.push(line);
      // @media や @keyframes は { を開く
      if (trimmedLine.includes("{")) {
        insideBlock++;
      }
      continue;
    }

    // ブロック開始/終了のトラッキング
    const openBraces = (trimmedLine.match(/{/g) || []).length;
    const closeBraces = (trimmedLine.match(/}/g) || []).length;

    // ブロック内（{} の中）にいる場合はすべて保持
    if (insideBlock > 0) {
      validLines.push(line);
      insideBlock += openBraces - closeBraces;
      continue;
    }

    // セレクタ行（{ を含む）は保持
    if (trimmedLine.includes("{")) {
      validLines.push(line);
      insideBlock += openBraces - closeBraces;
      continue;
    }

    // ブロック終了行は保持
    if (trimmedLine === "}") {
      validLines.push(line);
      continue;
    }

    // ブロック外でセレクタなしの宣言（property: value; 形式）を検出
    // これらは無効なCSSなので除去
    // パターン1: 単一宣言 (e.g., "word-wrap: break-word;")
    // パターン2: 複数宣言 (e.g., "z-index: 1000; position: absolute; width: 100%;")
    // パターン3: CSS変数宣言 (e.g., "--Spacer-size:114px")

    // 有効なCSSセレクタは { を含むか、:hover などの擬似クラスを持つ
    // ブロック外で { } を含まない行で、: を含む場合は宣言のみの行
    const hasColon = trimmedLine.includes(":");
    const hasBlockMarker = /[{}]/.test(trimmedLine);

    // 擬似クラス/擬似要素を持つセレクタかどうかをチェック
    // 例: a:hover, input:focus, ::before
    // これらは : の後にアルファベットが続く (プロパティ値は通常スペースや数字)
    const isPseudoSelector = /:[a-z-]+(?:\(|{|\s|$)/i.test(trimmedLine);

    // セレクタなしの宣言行の判定:
    // - : を含む (プロパティ: 値 の形式)
    // - { } を含まない (ブロック開始/終了なし)
    // - 擬似セレクタではない
    // - @ ルールでもない (既に上でチェック済み)
    const isDeclarationsOnly = hasColon && !hasBlockMarker && !isPseudoSelector;

    if (isDeclarationsOnly) {
      if (isDevelopment()) {
        logger.debug("[sanitizeCssSnippet] Removing selector-less declaration", {
          line: trimmedLine,
        });
      }
      continue; // この行を除去
    }

    // その他の行は保持（セレクタ行など）
    validLines.push(line);
  }

  sanitized = validLines.join("\n");

  // 連続する空行を1行に圧縮
  sanitized = sanitized.replace(/\n{3,}/g, "\n\n");

  return sanitized.trim();
}

/**
 * CSS内のURLを絶対URL化する
 *
 * 対象:
 * - url(./path) → url(https://base/path)
 * - url(../path) → url(https://base/../path) → 正規化
 * - url(//example.com/path) → url(https://example.com/path)
 * - url(/path) → url(https://base/path)
 *
 * CSPで外部CSSがブロックされる前提のため、@importは除去
 *
 * @param css - 元のCSS
 * @param baseUrl - ベースURL（相対URL解決用）
 * @returns URL正規化されたCSS
 */
function normalizeCssUrls(css: string, baseUrl?: string): string {
  if (!css) return "";

  let result = css;

  // @import文を除去（CSPでブロックされるため）
  // @import url("..."); または @import "..."; の形式
  result = result.replace(
    /@import\s+(?:url\s*\(\s*)?["']?[^"');\s]+["']?\s*\)?[^;]*;/gi,
    (match) => {
      if (isDevelopment()) {
        logger.debug("[normalizeCssUrls] Removing @import (blocked by CSP)", {
          import: match.trim(),
        });
      }
      return "/* @import removed (CSP) */";
    }
  );

  // ベースURLがない場合は相対URLをそのまま返す（変換不可）
  if (!baseUrl) {
    return result;
  }

  // ベースURLをパース
  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(baseUrl);
  } catch {
    logger.warn("[normalizeCssUrls] Invalid base URL", { baseUrl });
    return result;
  }

  // url() 内のURLを正規化
  // パターン: url("..."), url('...'), url(...)
  result = result.replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi,
    (match, _quote: string, url: string) => {
      const trimmedUrl = url.trim();

      // data: URL, blob: URL はそのまま
      if (trimmedUrl.startsWith("data:") || trimmedUrl.startsWith("blob:")) {
        return match;
      }

      // 空のURL, # のみ はそのまま
      if (trimmedUrl === "" || trimmedUrl === "#") {
        return match;
      }

      // 既に絶対URLの場合はそのまま
      if (trimmedUrl.startsWith("http://") || trimmedUrl.startsWith("https://")) {
        return match;
      }

      try {
        let absoluteUrl: string;

        // プロトコル相対URL（//example.com/path）
        if (trimmedUrl.startsWith("//")) {
          absoluteUrl = `${parsedBaseUrl.protocol}${trimmedUrl}`;
        }
        // ルート相対URL（/path）
        else if (trimmedUrl.startsWith("/")) {
          absoluteUrl = `${parsedBaseUrl.origin}${trimmedUrl}`;
        }
        // 相対URL（./path, ../path, path）
        else {
          absoluteUrl = new URL(trimmedUrl, baseUrl).href;
        }

        if (isDevelopment()) {
          logger.debug("[normalizeCssUrls] URL normalized", {
            original: trimmedUrl,
            normalized: absoluteUrl,
          });
        }

        return `url("${absoluteUrl}")`;
      } catch {
        // URL解決に失敗した場合はそのまま
        logger.warn("[normalizeCssUrls] Failed to resolve URL", {
          url: trimmedUrl,
          baseUrl,
        });
        return match;
      }
    }
  );

  return result;
}

/**
 * HTMLコードを生成
 * layoutInfoとcomponentsから適切なTailwind HTMLを生成
 * htmlSnippetがある場合はそれを優先使用
 *
 * CSS適用優先順位:
 * 1. pattern.cssSnippet（DBに保存されたCSS） - 最優先
 * 2. Tailwind CDN（tailwind=trueかつcssSnippetがない場合）
 * 3. 基本スタイルのみ（上記どちらもない場合）
 */
function generateHtmlCode(pattern: SectionPattern, options: CodeGeneratorOptions): string {
  const { tailwind } = options;

  // cssSnippetをサニタイズ（古いフォーマットの無効なインラインスタイルブロックを除去）
  const sanitizedCssSnippet = pattern.cssSnippet ? sanitizeCssSnippet(pattern.cssSnippet) : "";

  // cssSnippetの有無を確認（サニタイズ後）
  const hasCssSnippet = sanitizedCssSnippet.length > 0;
  const externalCssContent = pattern.externalCssContent?.trim() ?? "";
  const hasExternalCssContent = externalCssContent.length > 0;
  // cssFrameworkの取得（null/undefined → 'unknown'として扱う）
  const cssFramework = pattern.cssFramework || "unknown";
  // ベースURL（CSS内URL正規化用）
  const baseUrl = pattern.webPage?.url;

  const externalCssComment = `External CSS${cssFramework ? ` (${cssFramework})` : ""}`;
  const snippetCssComment = `CSS from database${cssFramework ? ` (${cssFramework})` : ""}`;

  // CSS内のURLを絶対URL化し、@importを除去
  // `</style` で <style> を閉じて抜けられないよう `<\/style` にする（CSS の中では同じ意味）
  // Neutralise `</style` so the CSS cannot close the <style> element (`<\/style` is the same in CSS)
  const closeStyleGuard = (css: string): string => css.replace(/<\/(style)/gi, "<\\/$1");
  const normalizedExternalCss = hasExternalCssContent
    ? closeStyleGuard(normalizeCssUrls(externalCssContent, baseUrl))
    : "";
  const normalizedCssSnippet = hasCssSnippet
    ? closeStyleGuard(normalizeCssUrls(sanitizedCssSnippet, baseUrl))
    : "";

  const combinedCssBlocks = [
    normalizedExternalCss ? `/* ${externalCssComment} */\n    ${normalizedExternalCss}` : "",
    normalizedCssSnippet ? `/* ${snippetCssComment} */\n    ${normalizedCssSnippet}` : "",
  ]
    .filter(Boolean)
    .join("\n\n    ");

  // 開発環境でのデバッグログ
  if (isDevelopment()) {
    logger.debug("[generateHtmlCode] Processing", {
      patternId: pattern.id,
      sectionType: pattern.sectionType,
      hasHtmlSnippet: !!pattern.htmlSnippet,
      htmlSnippetLength: pattern.htmlSnippet?.length || 0,
      hasCssSnippet,
      originalCssSnippetLength: pattern.cssSnippet?.length || 0,
      sanitizedCssSnippetLength: sanitizedCssSnippet.length,
      cssFramework,
      framework: options.framework,
      tailwindRequested: tailwind,
    });
  }

  // スタイル要素の生成
  // 優先順位:
  // 1) cssFrameworkがtailwind → Tailwind CDN + cssSnippet（あれば）
  // 2) cssFrameworkがbootstrap → Bootstrap CDN + cssSnippet（あれば）
  // 3) cssFrameworkがcss_modules/styled_components/vanilla → cssSnippetをインライン
  // 4) cssFrameworkがunknownでcssSnippetあり → cssSnippetをインライン
  // 5) cssFrameworkがunknownでcssSnippetなし → オプションに従いTailwind CDNまたは基本スタイル
  const generateStyleSection = (): string => {
    const baseStyles = `
    body { font-family: system-ui, -apple-system, sans-serif; line-height: 1.6; margin: 0; padding: 0; }
    img { max-width: 100%; height: auto; }`;

    // cssFrameworkに基づく分岐
    switch (cssFramework) {
      case "tailwind":
        // Tailwind CDNを使用（cssSnippetがあれば追加）
        if (isDevelopment()) {
          logger.info("[generateHtmlCode] Using Tailwind CDN (cssFramework: tailwind)", {
            patternId: pattern.id,
            hasCssSnippet,
            hasExternalCssContent,
          });
        }
        return `<script src="https://cdn.tailwindcss.com"></script>
  <style>
    ${baseStyles}
    ${combinedCssBlocks ? `${combinedCssBlocks}` : ""}
  </style>`;

      case "bootstrap":
        // Bootstrap CDNを使用（cssSnippetがあれば追加）
        if (isDevelopment()) {
          logger.info("[generateHtmlCode] Using Bootstrap CDN (cssFramework: bootstrap)", {
            patternId: pattern.id,
            hasCssSnippet,
            hasExternalCssContent,
          });
        }
        return `<link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet">
  <script src="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/js/bootstrap.bundle.min.js"></script>
  <style>
    ${baseStyles}
    ${combinedCssBlocks ? `${combinedCssBlocks}` : ""}
  </style>`;

      case "css_modules":
      case "styled_components":
      case "vanilla": {
        // cssSnippet + externalCssContentをインラインで使用（CDNなし）
        if (isDevelopment()) {
          logger.info(`[generateHtmlCode] Using inline CSS (cssFramework: ${cssFramework})`, {
            patternId: pattern.id,
            hasCssSnippet,
            hasExternalCssContent,
            externalCssLength: hasExternalCssContent ? externalCssContent.length : 0,
          });
        }
        return `<style>
    ${baseStyles}
    ${combinedCssBlocks ? `${combinedCssBlocks}` : ""}
  </style>`;
      }

      case "unknown":
      default: {
        // cssFrameworkがunknownの場合はレガシーロジック
        if (hasExternalCssContent || hasCssSnippet) {
          // DBに保存されたCSSがある場合はそれを使用（Tailwindは追加しない）
          if (isDevelopment()) {
            logger.info("[generateHtmlCode] Using DB CSS (cssFramework: unknown)", {
              patternId: pattern.id,
              hasExternalCss: hasExternalCssContent,
              hasCssSnippet,
            });
          }
          return `<style>
    ${baseStyles}
    ${combinedCssBlocks ? `${combinedCssBlocks}` : ""}
  </style>`;
        } else if (tailwind) {
          // cssSnippetがない場合のみTailwind CDNを使用（フォールバック）
          if (isDevelopment()) {
            logger.debug("[generateHtmlCode] No cssSnippet found, using Tailwind CDN as fallback", {
              patternId: pattern.id,
            });
          }
          return `<script src="https://cdn.tailwindcss.com"></script>
  <style>
    ${baseStyles}
  </style>`;
        } else {
          // Tailwindも不要の場合は基本スタイルのみ
          return `<style>
    ${baseStyles}
  </style>`;
        }
      }
    }
  };

  // htmlSnippetがある場合はそれを使用
  if (pattern.htmlSnippet && pattern.htmlSnippet.trim().length > 0) {
    if (isDevelopment()) {
      logger.debug("[generateHtmlCode] Using htmlSnippet", {
        patternId: pattern.id,
        snippetLength: pattern.htmlSnippet.length,
        hasCssSnippet,
      });
    }

    const rawHeading = (pattern.layoutInfo?.heading as string) || `${pattern.sectionType} Section`;
    const heading = escapeHtmlText(rawHeading);

    // REFTRIX-CODEGEN-02: セマンティックHTML変換
    // sectionTypeに基づいてセマンティック要素に変換し、aria-labelを追加
    const htmlSectionName = pattern.sectionName || rawHeading;
    const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
      sectionType: pattern.sectionType,
      ...(htmlSectionName ? { sectionName: htmlSectionName } : {}),
      addAriaLabel: true,
    });

    // 外部画像URLをプレースホルダーに置き換え（CSP対応）
    const sanitizedHtmlSnippet = replaceExternalImageUrls(semanticHtml);

    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${heading}</title>
  ${generateStyleSection()}
</head>
<body>
  ${sanitizedHtmlSnippet}
</body>
</html>`.trim();
  }

  // layoutInfoとcomponentsを取得
  const layoutInfo = pattern.layoutInfo as unknown as Record<string, unknown>;
  // SectionPatternにcomponentsが定義されているので直接アクセス
  const components = (pattern.components || []) as Array<Record<string, unknown>>;

  // 見出しテキスト
  const heading = escapeHtmlText(
    String((layoutInfo?.heading as string) || `${pattern.sectionType} Section`)
  );
  const description = escapeHtmlText(String((layoutInfo?.description as string) || ""));

  // 開発環境でのデバッグログ
  if (isDevelopment()) {
    logger.debug("[generateHtmlCode] Generating from layoutInfo/components", {
      patternId: pattern.id,
      sectionType: pattern.sectionType,
      hasLayoutInfo: !!layoutInfo && Object.keys(layoutInfo).length > 0,
      layoutInfoKeys: layoutInfo ? Object.keys(layoutInfo) : [],
      componentsCount: components.length,
      heading,
      hasDescription: !!description,
    });
  }

  // セクションタイプに応じたコンテナクラス
  const getContainerClass = (): string => {
    if (!tailwind) return "";

    const baseClass = "w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8";
    const paddingClass = "py-12 sm:py-16 lg:py-20";

    switch (pattern.sectionType) {
      case "hero":
        return `${baseClass} ${paddingClass} min-h-screen flex items-center`;
      case "feature":
      case "cta":
        return `${baseClass} ${paddingClass}`;
      case "footer":
        return `${baseClass} py-8 sm:py-12`;
      default:
        return `${baseClass} ${paddingClass}`;
    }
  };

  // 実測のレイアウト（ADR-0056 Amendment 3）。あれば従来の grid クラスの代わりに根の style に出す
  // Measured layout (ADR-0056 Amendment 3): when present it replaces the legacy grid class
  const view = htmlSkeletonView(pattern);
  const skeletonLevel = view.level;
  const headingStyle = view.heading;
  const bodyStyle = view.body;

  // グリッドレイアウトクラス
  const getGridClass = (): string => {
    if (!tailwind || view.hasGrid) return "";

    const grid = layoutInfo?.grid as Record<string, unknown> | undefined;
    if (!grid) return "";

    const columns = (typeof grid.columns === "number" ? grid.columns : 1) as number;
    const gap = (typeof grid.gap === "string" ? grid.gap : "24px") as string;

    const gapClass = tailwindGapClass(gap);
    const columnClass = tailwindColumnClass(columns);

    return columns > 1 ? `grid ${columnClass} ${gapClass}` : "";
  };

  // コンポーネントからHTMLを生成
  const generateComponentHtml = (comp: Record<string, unknown>): string => {
    if (!tailwind) {
      // Tailwindなしの場合はシンプルなHTML
      if (comp.type === "heading") {
        const lvl = safeHeadingLevel(comp.level);
        return `<h${lvl}${headingStyle(lvl)}>${escapeHtmlText(String(comp.text || ""))}</h${lvl}>`;
      }
      if (comp.type === "text" || comp.type === "paragraph") {
        return `<p${bodyStyle}>${escapeHtmlText(String(comp.text || ""))}</p>`;
      }
      if (comp.type === "button") {
        return `<button>${escapeHtmlText(String(comp.text || "Button"))}</button>`;
      }
      return "";
    }

    // Tailwindありの場合
    switch (comp.type) {
      case "heading": {
        const level = safeHeadingLevel(comp.level);
        const headingClasses =
          level === 1
            ? "text-4xl sm:text-5xl lg:text-6xl font-bold tracking-tight"
            : level === 2
              ? "text-3xl sm:text-4xl lg:text-5xl font-bold"
              : level === 3
                ? "text-2xl sm:text-3xl font-semibold"
                : "text-xl sm:text-2xl font-semibold";
        return `<h${level} class="${headingClasses} text-gray-900 mb-4"${headingStyle(level)}>${escapeHtmlText(String(comp.text || ""))}</h${level}>`;
      }

      case "text":
      case "paragraph":
        return `<p class="text-base sm:text-lg text-gray-600 leading-relaxed mb-4"${bodyStyle}>${escapeHtmlText(String(comp.text || ""))}</p>`;

      case "button": {
        const variant = comp.variant || "primary";
        const buttonClasses =
          variant === "primary"
            ? "bg-blue-600 hover:bg-blue-700 text-white"
            : "bg-gray-200 hover:bg-gray-300 text-gray-900";
        return `<button class="${buttonClasses} px-6 py-3 rounded-lg font-medium transition-colors duration-200">${escapeHtmlText(String(comp.text || "Button"))}</button>`;
      }

      case "image":
        return `<img src="${escapeHtmlText(String(comp.src || "/placeholder.jpg"))}" alt="${escapeHtmlText(String(comp.alt || ""))}" class="w-full h-auto rounded-lg shadow-lg" />`;

      default:
        return "";
    }
  };

  // コンテンツの生成
  const content =
    components.length > 0
      ? components.map(generateComponentHtml).join("\n    ")
      : tailwind
        ? `<h${skeletonLevel} class="text-3xl sm:text-4xl font-bold text-gray-900 mb-4"${headingStyle(skeletonLevel)}>${heading}</h${skeletonLevel}>
    ${description ? `<p class="text-lg text-gray-600 leading-relaxed"${bodyStyle}>${description}</p>` : ""}`
        : `<h${skeletonLevel}${headingStyle(skeletonLevel)}>${heading}</h${skeletonLevel}>
    ${description ? `<p${bodyStyle}>${description}</p>` : ""}`;

  const containerClass = getContainerClass();
  const gridClass = getGridClass();
  const contentWrapper = gridClass
    ? `<div class="${gridClass}">\n    ${content}\n  </div>`
    : content;

  const rawHtml = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${heading}</title>
  ${generateStyleSection()}
</head>
<body>
  <section class="${containerClass}"${view.section}>
    ${contentWrapper}
  </section>
</body>
</html>
`.trim();

  // 外部画像URLをプレースホルダーに置き換え（CSP対応）
  return replaceExternalImageUrls(rawHtml);
}

// =====================================================
// 画像URL置換（CSP対応）
// =====================================================

/**
 * SVGプレースホルダー画像のdata URI
 * CSP設定 `img-src 'self' data: blob:` に準拠
 */
function createPlaceholderSvg(width = 400, height = 300): string {
  // SVGをURIエンコード（data URIとして使用可能な形式）
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'>` +
    `<rect width='${width}' height='${height}' fill='%23e5e7eb'/>` +
    `<text x='50%25' y='50%25' dominant-baseline='middle' text-anchor='middle' ` +
    `font-family='system-ui, -apple-system, sans-serif' font-size='14' fill='%236b7280'>` +
    `Image Placeholder</text></svg>`;

  return `data:image/svg+xml,${svg}`;
}

/**
 * URLを置き換えるべきかどうかを判定
 * data: URL と blob: URL 以外はすべて置き換え対象（相対パス、外部URLを含む）
 *
 * @param url - 判定対象のURL
 * @returns 置き換えるべき場合はtrue
 */
function isExternalUrl(url: string): boolean {
  const trimmedUrl = url.trim().toLowerCase();

  // data: URLとblob: URLは除外（既にCSP準拠のため置き換え不要）
  if (trimmedUrl.startsWith("data:") || trimmedUrl.startsWith("blob:")) {
    return false;
  }

  // 空のURLやハッシュのみも除外
  if (trimmedUrl === "" || trimmedUrl === "#") {
    return false;
  }

  // それ以外はすべて置き換え対象（外部URL、相対パス、ルート相対パスを含む）
  // 理由: iframeにはベースURLが設定されていないため、相対パスは404エラーになる
  return true;
}

/**
 * HTML内の画像URLをSVGプレースホルダーに置き換える
 * CSP設定 `img-src 'self' data: blob:` に準拠するため
 *
 * 置き換え対象:
 * - 外部URL（http://, https://）
 * - 相対パス（例: type-linear.svg, ./image.png, ../assets/icon.png）
 * - ルート相対パス（例: /images/logo.png）
 *
 * 置き換え対象外:
 * - data: URL（既にCSP準拠）
 * - blob: URL（既にCSP準拠）
 * - 空のURL、ハッシュのみ（#）
 *
 * 理由: iframeにはベースURLが設定されていないため、相対パスは404エラーになる
 *
 * 対応パターン:
 * 1. <img src="..."> タグ（属性順序に依存しない）
 * 2. CSS background-image: url(...)
 * 3. srcset属性内のURL
 * 4. <source src="..."> タグ（picture要素内）
 *
 * @param html - 変換対象のHTML文字列
 * @returns 画像URLが置き換えられたHTML文字列
 */
function replaceExternalImageUrls(html: string): string {
  const placeholder = createPlaceholderSvg();

  // 文字列の置換ではなく DOM で書き換える。属性値の中の `<img src=…>` のような文字列を
  // タグと取り違えて属性値を途中で閉じてしまうため（H-2）。
  // Rewrite through the DOM, not string replacement: a string such as `<img src=…>` inside an
  // attribute value was taken for a tag and closed the attribute early (H-2).
  const isDocument = /^\s*(?:<!doctype\b|<html\b)/i.test(html);
  const dom = new JSDOM(html);
  const document = dom.window.document;

  let replacedCount = rewriteImageSources(document, placeholder);
  replacedCount += rewriteCssUrls(document, placeholder);
  replacedCount += rewriteSrcsetUrls(document, placeholder);

  // 属性値の `<` `>` は jsdom の serializer がそのまま出す（引用符の中なので解釈はされないが、
  // 文字列で処理する側が誤認しうる）。実体参照にして出す。入力に使わない私用領域の文字を
  // 目印にして、serialize の後で実体参照に置き換える（入力に目印があるときはしない）。
  // jsdom's serializer writes `<` `>` in attribute values as they are (inert inside quotes, but easy
  // for string-based consumers to misread). Mark them with private-use characters before
  // serialising and turn the marks into entities afterwards (skipped when the input has a mark).
  const canMark = !html.includes("") && !html.includes("");
  if (canMark) markAttributeBrackets(document);

  let result = isDocument ? dom.serialize() : document.body.innerHTML;
  if (canMark) {
    result = result.replace(//g, "&lt;").replace(//g, "&gt;");
  }

  // 開発環境でのデバッグログ（結果出力）
  if (isDevelopment()) {
    logger.debug("[replaceExternalImageUrls] 処理完了", {
      入力HTML長: html.length,
      出力HTML長: result.length,
      置き換え数: replacedCount,
    });
  }

  return result;
}

/** <img src> と <source src> を置き換える（置き換えた数を返す） */
function rewriteImageSources(document: Document, placeholder: string): number {
  let count = 0;
  for (const el of Array.from(document.querySelectorAll("img[src], source[src]"))) {
    const src = el.getAttribute("src") ?? "";
    if (src && isExternalUrl(src)) {
      count++;
      el.setAttribute("src", placeholder);
    }
  }
  return count;
}

/** CSS の background(-image): url(...)（style 属性と style タグ）を置き換える */
function rewriteCssUrls(document: Document, placeholder: string): number {
  let count = 0;
  const cssUrlPattern = /background(?:-image)?\s*:\s*url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  const rewrite = (css: string): string =>
    css.replace(cssUrlPattern, (match, _quote: string, url: string) => {
      if (!isExternalUrl(url)) return match;
      count++;
      return match.replace(url, placeholder);
    });
  for (const el of Array.from(document.querySelectorAll("[style]"))) {
    const style = el.getAttribute("style") ?? "";
    const rewritten = rewrite(style);
    if (rewritten !== style) el.setAttribute("style", rewritten);
  }
  for (const el of Array.from(document.querySelectorAll("style"))) {
    const css = el.textContent ?? "";
    const rewritten = rewrite(css);
    if (rewritten !== css) el.textContent = rewritten;
  }
  return count;
}

/** srcset 内の URL を置き換える */
function rewriteSrcsetUrls(document: Document, placeholder: string): number {
  let count = 0;
  for (const el of Array.from(document.querySelectorAll("[srcset]"))) {
    const value = el.getAttribute("srcset") ?? "";
    const next = value.replace(/(https?:\/\/[^\s,]+)/gi, (srcUrl: string) => {
      if (!isExternalUrl(srcUrl)) return srcUrl;
      count++;
      return placeholder;
    });
    if (next !== value) el.setAttribute("srcset", next);
  }
  return count;
}

/** 属性値の `<` `>` に目印の文字を付ける */
function markAttributeBrackets(document: Document): void {
  for (const el of Array.from(document.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      if (/[<>]/.test(attr.value)) {
        el.setAttribute(attr.name, attr.value.replace(/</g, "").replace(/>/g, ""));
      }
    }
  }
}

// =====================================================
// LayoutToCodeService
// =====================================================

/**
 * LayoutToCodeServiceクラス
 */
export class LayoutToCodeService implements ILayoutToCodeService {
  private prismaClient: IPrismaClient | null = null;

  /**
   * PrismaClientを取得
   */
  private getPrismaClient(): IPrismaClient {
    if (this.prismaClient) {
      return this.prismaClient;
    }

    if (prismaClientFactory) {
      this.prismaClient = prismaClientFactory();
      return this.prismaClient;
    }

    throw new Error("PrismaClient not initialized");
  }

  /**
   * セクションパターンをIDで取得
   * PrismaClientが利用できない場合はnullを返す
   */
  async getSectionPatternById(id: string): Promise<SectionPattern | null> {
    if (isDevelopment()) {
      logger.info("[LayoutToCodeService] Getting section pattern", { id });
    }

    // PrismaClientが利用できない場合はnullを返す
    if (!prismaClientFactory) {
      if (isDevelopment()) {
        logger.warn("[LayoutToCodeService] PrismaClient not available, returning null");
      }
      return null;
    }

    try {
      const prisma = this.getPrismaClient();

      const record = await prisma.sectionPattern.findUnique({
        where: { id },
        include: {
          webPage: true,
        },
      });

      if (!record) {
        if (isDevelopment()) {
          logger.warn("[LayoutToCodeService] Section pattern not found", { id });
        }
        return null;
      }

      // 開発環境でのデバッグログ - 取得したレコードの詳細を出力
      if (isDevelopment()) {
        logger.debug("[LayoutToCodeService] Raw record from DB", {
          id: record.id,
          sectionType: record.sectionType,
          hasLayoutInfo: !!record.layoutInfo,
          layoutInfoType: typeof record.layoutInfo,
          layoutInfoSample: record.layoutInfo
            ? JSON.stringify(record.layoutInfo).slice(0, 200)
            : null,
          hasComponents: !!record.components,
          componentsType: typeof record.components,
          componentsIsArray: Array.isArray(record.components),
          componentsLength: Array.isArray(record.components) ? record.components.length : 0,
          componentsSample: record.components
            ? JSON.stringify(record.components).slice(0, 200)
            : null,
          hasHtmlSnippet: !!record.htmlSnippet,
          htmlSnippetLength: record.htmlSnippet?.length || 0,
        });
      }

      return recordToSectionPattern(record);
    } catch (error) {
      logger.warn("[LayoutToCodeService] Error getting section pattern, returning null", {
        id,
        error: error instanceof Error ? error.message : "Unknown error",
      });
      // エラー時もnullを返す
      return null;
    }
  }

  /**
   * コードを生成
   */
  async generateCode(
    pattern: SectionPattern,
    options: CodeGeneratorOptions
  ): Promise<GeneratedCode> {
    const startTime = Date.now();

    if (isDevelopment()) {
      logger.info("[LayoutToCodeService] Generating code", {
        patternId: pattern.id,
        sectionType: pattern.sectionType,
        framework: options.framework,
        typescript: options.typescript,
        tailwind: options.tailwind,
        splitComponents: options.splitComponents,
      });
    }

    try {
      const componentName = generateComponentName(pattern.sectionType, options.componentName);
      const filename = generateFilename(componentName, options.framework, options.typescript);
      const dependencies = getDependencies(options.framework, options.tailwind);

      // フレームワークに応じてコードを生成
      let code: string;
      let subComponents: SubComponentInfo[] | undefined;

      // splitComponents=trueかつReactフレームワークの場合のみコンポーネント分割を実行
      if (options.splitComponents && options.framework === "react" && pattern.htmlSnippet) {
        // REFTRIX-CODEGEN-02: セマンティックHTML変換（コンポーネント分割前）
        const splitSectionName = pattern.sectionName || pattern.layoutInfo?.heading;
        const semanticHtml = convertToSemanticHtml(pattern.htmlSnippet, {
          sectionType: pattern.sectionType,
          ...(splitSectionName ? { sectionName: splitSectionName } : {}),
          addAriaLabel: true,
        });

        const splitResult = splitIntoComponents(semanticHtml, {
          mainComponentName: componentName,
          minElements: 3,
          maxNestLevel: 2,
        });

        if (isDevelopment()) {
          logger.debug("[LayoutToCodeService] Component split result", {
            patternId: pattern.id,
            mainComponentName: splitResult.mainComponent.name,
            subComponentsCount: splitResult.subComponents.length,
            imports: splitResult.mainComponent.imports.length,
          });
        }

        // サブコンポーネントが存在する場合
        if (splitResult.subComponents.length > 0) {
          // メインコンポーネントのコード生成（import文付き）
          code = generateReactCodeWithSplit(
            componentName,
            splitResult.mainComponent.jsx,
            splitResult.mainComponent.imports,
            options
          );

          // サブコンポーネントの情報を生成
          subComponents = splitResult.subComponents.map((sub) => ({
            name: sub.name,
            code: generateReactSubComponentCode(sub.name, sub.jsx, sub.props, options),
            filename: generateFilename(sub.name, "react", options.typescript),
            props: sub.props,
          }));
        } else {
          // サブコンポーネントがない場合は通常生成
          code = generateReactCode(pattern, options);
        }
      } else {
        // 通常のコード生成
        switch (options.framework) {
          case "react":
            code = generateReactCode(pattern, options);
            break;
          case "vue":
            code = generateVueCode(pattern, options);
            break;
          case "svelte":
            code = generateSvelteCode(pattern, options);
            break;
          case "astro":
            code = generateAstroCode(pattern, options);
            break;
          case "html":
            code = generateHtmlCode(pattern, options);
            break;
          default:
            code = generateReactCode(pattern, options);
        }
      }

      const processingTimeMs = Date.now() - startTime;

      if (isDevelopment()) {
        logger.info("[LayoutToCodeService] Code generation completed", {
          patternId: pattern.id,
          componentName,
          codeLength: code.length,
          subComponentsCount: subComponents?.length ?? 0,
          processingTimeMs,
        });
      }

      const result: GeneratedCode = {
        code,
        componentName,
        filename,
        dependencies,
      };

      // サブコンポーネントがある場合のみ追加
      if (subComponents && subComponents.length > 0) {
        result.subComponents = subComponents;
      }

      return result;
    } catch (error) {
      logger.warn("[LayoutToCodeService] Code generation error", {
        patternId: pattern.id,
        error: error instanceof Error ? error.message : "Unknown error",
      });
      throw error;
    }
  }
}

// =====================================================
// コンポーネント分割用コード生成関数
// =====================================================

/**
 * コンポーネント分割されたメインコンポーネントを生成
 */
function generateReactCodeWithSplit(
  componentName: string,
  mainJsx: string,
  imports: string[],
  options: CodeGeneratorOptions
): string {
  const { typescript, tailwind } = options;

  // プロップスの型定義（TypeScript用）
  const propsType = typescript
    ? `
interface ${componentName}Props {
  className?: string;
}
`
    : "";

  // プロップスの引数
  const propsArg = typescript ? `{ className }: ${componentName}Props` : "{ className }";

  // スタイルクラス
  const containerClass = tailwind ? "w-full max-w-7xl mx-auto px-4 py-8" : "";

  // import文の生成
  const importStatements = imports.length > 0 ? `\n${imports.join("\n")}\n` : "";

  return `${typescript ? "" : "// @ts-nocheck"}
import React from 'react';${importStatements}
${propsType}
export const ${componentName}${typescript ? `: React.FC<${componentName}Props>` : ""} = (${propsArg}) => {
  return (
    <div className={\`${containerClass} \${className || ''}\`}>
      {/* Main component with extracted sub-components */}
      ${mainJsx}
    </div>
  );
};

export default ${componentName};
`.trim();
}

/**
 * サブコンポーネントのReactコードを生成
 */
function generateReactSubComponentCode(
  name: string,
  jsx: string,
  props: Array<{ name: string; type: string }>,
  options: CodeGeneratorOptions
): string {
  const { typescript, tailwind } = options;

  // propsの型定義を生成
  const propsInterface =
    props.length > 0
      ? props.map((p) => `  ${p.name}?: ${p.type};`).join("\n")
      : "  className?: string;";

  const propsType = typescript
    ? `
interface ${name}Props {
${propsInterface}
}
`
    : "";

  // propsの引数（デストラクチャリング）
  const propsNames = props.length > 0 ? props.map((p) => p.name).join(", ") : "className";
  const propsArg = typescript ? `{ ${propsNames} }: ${name}Props` : `{ ${propsNames} }`;

  // スタイルクラス（tailwind対応）
  const baseClass = tailwind ? "relative" : "";

  return `${typescript ? "" : "// @ts-nocheck"}
import React from 'react';
${propsType}
export const ${name}${typescript ? `: React.FC<${name}Props>` : ""} = (${propsArg}) => {
  return (
    <div${baseClass ? ` className="${baseClass}"` : ""}>
      ${jsx}
    </div>
  );
};

export default ${name};
`.trim();
}

// =====================================================
// シングルトンインスタンス
// =====================================================

let layoutToCodeServiceInstance: LayoutToCodeService | null = null;

/**
 * LayoutToCodeServiceインスタンスを取得
 */
export function getLayoutToCodeService(): LayoutToCodeService {
  if (!layoutToCodeServiceInstance) {
    layoutToCodeServiceInstance = new LayoutToCodeService();
  }
  return layoutToCodeServiceInstance;
}

/**
 * LayoutToCodeServiceインスタンスをリセット
 */
export function resetLayoutToCodeService(): void {
  layoutToCodeServiceInstance = null;
}

/**
 * LayoutToCodeServiceファクトリを作成
 */
export function createLayoutToCodeServiceFactory(): () => ILayoutToCodeService {
  return () => getLayoutToCodeService();
}

export default LayoutToCodeService;
