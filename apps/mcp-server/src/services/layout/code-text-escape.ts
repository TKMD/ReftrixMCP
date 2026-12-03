// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Escapes for page-derived text that `layout.generate_code` puts into generated code
 * ページ由来の文字列を生成コードへ入れるときのエスケープ
 *
 * The heading, description and component texts come from a crawled page, so they are untrusted.
 * Entities are used (never backslashes) because every target (HTML, JSX, Vue, Svelte, Astro)
 * decodes them in markup text and in quoted attribute values, so the rendered text is unchanged.
 * Braces are entities too: `{` opens an expression in JSX / Svelte / Astro and `{{` an
 * interpolation in Vue (an entity is decoded after the template is parsed, so it is never an
 * expression delimiter; no `v-pre` is needed).
 *
 * 見出し・説明・component の文言はクロールしたページ由来で信頼できない。どの出力先（HTML / JSX /
 * Vue / Svelte / Astro）も、本文と引用符つき属性値で実体参照を復号するので、描画される文字は変わらない。
 * `{` は JSX / Svelte / Astro で式、Vue で `{{` が補間になるため、波括弧も実体参照にする（実体参照は
 * テンプレートを構文解析した後に復号されるので式の区切りにならない。`v-pre` は不要）。
 *
 * @module services/layout/code-text-escape
 */

/** HTML text / attribute escape: `& < > " '` */
export function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Markup text or quoted attribute value for a template language (JSX / Vue / Svelte / Astro):
 * HTML escape plus `{` `}`.
 * テンプレート言語向けの本文・引用符つき属性値: HTML のエスケープに加えて `{` `}`。
 */
export function escapeTemplateMarkup(text: string): string {
  return escapeHtmlText(text).replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
}

/**
 * Text node for a template language: `& < > { }` only (quotes need no escape in text).
 * テンプレート言語の本文（text node）: `& < > { }` のみ（本文に引用符のエスケープは要らない）。
 */
export function escapeTemplateTextNode(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");
}

/**
 * Text inside a `<style>` of a Vue / Svelte / Astro template. A `<style>` body is raw text in
 * those parsers (no entity decoding, no `{ }` expression or `{{ }}` interpolation), so entities
 * would be written out literally and break the CSS (`a &gt; b`). The only thing that can leave the
 * raw text is a closing tag, so every `</` is written `<\/` (a backslash escape that CSS and the HTML
 * tokenizer both leave alone). Every closing tag, not only `</style`: where an enclosing element is
 * itself raw text (`<noscript>` with scripting on, or an x/net/html based parser) its own closing tag
 * would end it first (SEC re-audit L-1).
 * Vue / Svelte / Astro の `<style>` の中身。どのパーサーでも raw text（実体参照は復号されず、式 `{ }` や
 * 補間 `{{ }}` にもならない）なので、実体参照にすると CSS が壊れる（`a &gt; b`）。raw text から出られるのは
 * 閉じタグだけなので、`</` をすべて `<\/` にする。`</style` だけでなくすべての閉じタグを対象にするのは、
 * 外側の要素自体が raw text の場合（scripting 有効時の `<noscript>`、x/net/html 系のパーサー）、その閉じタグで
 * 先に抜けられるため（SEC 再監査 L-1）。
 */
export function escapeRawTextStyle(text: string): string {
  return text.replace(/<\//g, "<\\/");
}

/**
 * A heading level that is safe to put in a tag name: an integer 1 to 6, else the fallback.
 * タグ名に入れても安全な見出しレベル（1〜6 の整数、なければ fallback）。
 */
export function safeHeadingLevel(value: unknown, fallback: number = 2): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? n : fallback;
}

/**
 * A JavaScript string literal that is also safe to sit in a Vue / Svelte / Astro attribute:
 * `JSON.stringify`, then `< > & { }` and every space as \\uXXXX (so a value can never start a new
 * attribute).
 * JS の文字列リテラル（JSON.stringify）。Vue / Svelte / Astro の属性の中でも安全にするため、
 * `< > & { }` と空白はすべて \\uXXXX にする（値から新しい属性が始まらないように）。
 */
export function toSafeStringLiteral(value: string): string {
  const literal = JSON.stringify(value).replace(
    /[<>&{}]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
  // 空白は常に \u0020 にする。Vue は `style={{...}}` を引用符なしの静的属性として読むので、
  // 値の中の生の空白で次の属性名（例: 動的引数つきの `@[...]`）が始まる（SEC 再監査 M-1）。
  // Always escape spaces: Vue reads `style={{...}}` as an unquoted static attribute, so a raw space
  // inside a value starts a new attribute name such as a dynamic `@[...]` v-on (SEC re-audit M-1).
  return literal.replace(/ /g, "\\u0020");
}
