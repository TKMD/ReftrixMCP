// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクションの題名として読める見出し（ADR-0056 Amendment 9、tracked-issues testing.md §51 (e)）。
 *
 * 見出しの語（`vocabulary.ts` の `HEADING_VOCABULARY`）は、セクション全体を名づける見出しにだけ
 * 当てる。記事の題名（リンクや一覧の項目・`article` の中）、カードの見出し（同じ形の兄弟が 3 つ以上
 * 並ぶ）、文の形の見出し（句点・疑問符・括弧・読点で区切った並び、長い題名）は、題名の中に型の語が
 * あっても（「理由は 3 つあります」「Build, review, and ship」）セクションの型を表さない。サイトごとの
 * 語・クラス名は使わず、構造と文字の形だけで決める。
 *
 * The heading that names a section (ADR-0056 Amendment 9, tracked-issues testing.md §51 (e)).
 *
 * Heading words (`HEADING_VOCABULARY` in `vocabulary.ts`) apply only to a heading that names the whole
 * section. An article title (inside a link, a list item or an `article`), a card heading (three or more
 * same-shaped siblings in a row) and a sentence-shaped heading (sentence marks, quotes, a comma-separated
 * list of verbs, a long title) do not name the type even when they contain a type word ("理由は 3 つ
 * あります", "Build, review, and ship"). No site-specific word or class name is used: only structure
 * and the shape of the text.
 *
 * @module @reftrixmcp/webdesign-core/section-detector/section-label
 */

import type * as cheerio from "cheerio";
import type { Element } from "domhandler";

type CheerioAnyElement = cheerio.Cheerio<Element>;
type CheerioAPI = cheerio.CheerioAPI;

/**
 * 題名として読める見出しの上限: 日本語の文字数と英単語の数を別々に数える（日本語と英語の副題を 1 つの
 * 要素に並べた見出しは、合計の文字数だけでは長く見えるため）。
 * Caps for a title: Japanese characters and English words are counted separately (a Japanese heading
 * with an English subtitle in one element looks long by total length alone).
 */
export const LABEL_MAX_CJK_CHARS = 32;
export const LABEL_MAX_LATIN_WORDS = 8;

/** 日本語の文字（かな・漢字・半角カナ）/ Japanese characters */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/g;

/** 英数字の語 / Latin words */
const LATIN_WORD = /[A-Za-z0-9][A-Za-z0-9'’/&.+-]*/g;

/** 読点・コンマで区切った見出しを文とみなす区切りの数（2 以上は並び）/ Separators that make a list of clauses */
const LABEL_MAX_SEPARATORS = 1;

/** 区切りが 1 つのとき、文とみなす語数（英語）/ Words that make a one-separator heading a sentence */
const LABEL_SENTENCE_WORDS = 6;

/** 区切りが 1 つのとき、文とみなす文字数（日本語）/ Characters that make a one-separator heading a sentence */
const LABEL_SENTENCE_CHARS = 24;

/** 文の終わり・引用の記号 / Sentence-final and quotation marks */
const SENTENCE_MARKS = /[。！？!?…「」『』]|\.\s*$/;

/** 節の区切り / Clause separators */
const CLAUSE_SEPARATOR = /[、，,;]/g;

/**
 * 数の 3 桁区切りのコンマ（`311,000`）。節の区切りではないので数えない（ADR-0056 Amendment 10）。
 * A thousands separator in a number (`311,000`): not a clause separator, so not counted
 * (ADR-0056 Amendment 10).
 */
const DIGIT_GROUP_COMMA = /(?<=\d)[,，](?=\d{3}(?!\d))/g;

/** 項目（記事・カード）の入れ物になる要素 / Elements that hold an item (a post, a card) */
const ITEM_CONTAINERS = "a, li, article, figure";

/** 同じ形の兄弟が何個並んだら 1 続きとみなすか / Same-shaped siblings that make a run */
export const RUN_MIN_ITEMS = 3;

/** 見出しから数える、続きの項目を探す祖先の段数 / Ancestor levels searched for a run of items */
const RUN_LOOKUP_DEPTH = 3;

const HEADINGS = "h1, h2, h3, h4, h5, h6";

/** 空白をそろえる / Collapses whitespace */
function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 日本語の文字数か英単語の数が上限を超えるか / Whether the Japanese or English length is over the cap */
function isTooLong(value: string): boolean {
  const cjk = value.match(CJK_CHAR)?.length ?? 0;
  const latin = value.match(LATIN_WORD)?.length ?? 0;
  return cjk > LABEL_MAX_CJK_CHARS || latin > LABEL_MAX_LATIN_WORDS;
}

/**
 * 読点・コンマで区切った並び（文）か: 区切りが 2 つ以上、または 1 つで語数・文字数が多い。
 * Whether the text is a comma-separated run (a sentence): two or more separators, or one separator
 * with many words or characters.
 */
function isClauseRun(value: string): boolean {
  const separators = value.replace(DIGIT_GROUP_COMMA, "").match(CLAUSE_SEPARATOR)?.length ?? 0;
  if (separators === 0) return false;
  if (separators > LABEL_MAX_SEPARATORS) return true;
  return value.split(" ").length >= LABEL_SENTENCE_WORDS || value.length >= LABEL_SENTENCE_CHARS;
}

/**
 * 題名として読めるか: 文の記号が無く、区切りの多い並びでなく、長すぎない。
 * Whether the text reads as a title: no sentence marks, not a list of clauses, not too long.
 */
export function readsAsSectionLabel(text: string): boolean {
  const value = normalize(text);
  if (value.length === 0 || isTooLong(value)) return false;
  return !SENTENCE_MARKS.test(value) && !isClauseRun(value);
}

/** 要素の形（タグと最初のクラス）/ Shape of an element (tag and first class) */
function shapeOf($node: CheerioAnyElement): string {
  const tag = ($node.prop("tagName") ?? "").toString().toLowerCase();
  const first = ($node.attr("class") ?? "").trim().split(/\s+/)[0] ?? "";
  return `${tag}|${first}`;
}

/** 見出しがリンクの中、または同じ文字だけのリンクを包むか / Inside a link, or wrapping a link of the same text */
function isLinkedHeading($heading: CheerioAnyElement): boolean {
  const $links = $heading.find("a");
  if ($links.length !== 1) return false;
  return normalize($links.text()) === normalize($heading.text());
}

/**
 * 項目の見出しか: 記事・一覧の項目・リンクの中にある、リンクで包まれている、同じ形のカードが 3 つ以上
 * 並ぶ続きの一員である、のどれか。
 * Whether the heading belongs to an item: inside a link, list item or article; wrapped in a link; or a
 * member of a run of three or more same-shaped cards.
 */
export function isItemHeading(
  $: CheerioAPI,
  $heading: CheerioAnyElement,
  $root: CheerioAnyElement
): boolean {
  if ($heading.parentsUntil($root).filter(ITEM_CONTAINERS).length > 0) return true;
  if (isLinkedHeading($heading)) return true;
  return isInRun($, $heading, $root);
}

/** 見出しから根の手前まで、数段の祖先に続きの一員がいるか / Whether an ancestor within a few levels is a run member */
function isInRun($: CheerioAPI, $heading: CheerioAnyElement, $root: CheerioAnyElement): boolean {
  let node: CheerioAnyElement = $heading;
  for (let depth = 0; depth <= RUN_LOOKUP_DEPTH; depth += 1) {
    if (node.length === 0 || node.get(0) === $root.get(0)) return false;
    if (isRunMemberOf($, node)) return true;
    node = node.parent();
  }
  return false;
}

/**
 * 要素の最初の見出しのレベル（要素自身が見出しならそのレベル、見出しが無ければ undefined）。
 * Level of the element's first heading (its own level when it is a heading; undefined without one).
 */
function firstHeadingLevel($node: CheerioAnyElement): number | undefined {
  const $heading = $node.is(HEADINGS) ? $node : $node.find(HEADINGS).first();
  const tag = ($heading.prop("tagName") ?? "").toString().toLowerCase();
  return /^h[1-6]$/.test(tag) ? Number(tag.charAt(1)) : undefined;
}

/**
 * 同じ形（タグと最初のクラス）で `accepts` を満たす兄弟が 3 つ以上並ぶ 1 続きの一員か。
 * Whether the node is one of three or more same-shaped siblings (tag and first class) that satisfy
 * `accepts`.
 */
export function isSameShapeRunMember(
  $: CheerioAPI,
  $node: CheerioAnyElement,
  accepts: ($sibling: CheerioAnyElement) => boolean = () => true
): boolean {
  const shape = shapeOf($node);
  let count = 0;
  $node
    .parent()
    .children()
    .each((_, el) => {
      const $sibling = $(el);
      if (shapeOf($sibling) === shape && accepts($sibling)) count += 1;
    });
  return count >= RUN_MIN_ITEMS;
}

/**
 * 同じ形の兄弟が 3 つ以上並び、そのどれもが同じレベルの最初の見出しを持つ 1 続きの一員か。題名を包む
 * 要素（h2）と、そのあとに続く見出しのレベルが低いカード（h3）は、同じ形でも続きにしない。
 * Whether the node is one of three or more same-shaped siblings that all start with a heading of the
 * same level. A wrapper holding the title (h2) and the lower-level cards (h3) after it are not a run
 * even when they share a shape.
 */
function isRunMemberOf($: CheerioAPI, $node: CheerioAnyElement): boolean {
  const level = firstHeadingLevel($node);
  if (level === undefined) return false;
  return isSameShapeRunMember($, $node, ($sibling) => firstHeadingLevel($sibling) === level);
}

/**
 * 根の最初の空でない見出し。
 * The first non-empty heading under the root.
 */
function firstHeading($root: CheerioAnyElement): CheerioAnyElement | undefined {
  const $all = $root.find(HEADINGS);
  for (let i = 0; i < $all.length; i += 1) {
    if (normalize($all.eq(i).text()).length > 0) return $all.eq(i);
  }
  return undefined;
}

/**
 * セクションを名づける見出しの文字。最初の見出しが項目の見出しか文の形なら undefined（見出しの語は
 * 当てない）。
 * Text of the heading that names the section; undefined when the first heading is an item heading or
 * sentence-shaped (heading words do not apply).
 */
export function sectionLabelHeading($: CheerioAPI, $root: CheerioAnyElement): string | undefined {
  const $first = firstHeading($root);
  if (!$first) return undefined;
  const text = normalize($first.text());
  if (!readsAsSectionLabel(text) || isItemHeading($, $first, $root)) return undefined;
  return text;
}
