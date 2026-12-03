// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクションの型を表す語（ADR-0056 Amendment 2）。
 *
 * クラス名・id の語（トークン単位で完全一致）と、セクションの最初の見出しの語（英語は単語境界、
 * 日本語は部分一致）から型を引く。語の対応はラベル付けの規則（ニュース・ブログ・事例の一覧は
 * stories、お客様の声は testimonial、採用への誘導は cta など）と同じで、特定のサイトの語は入れない。
 * 先に書いたものが優先される。hero / footer / navigation は位置の条件（呼び出し側）を満たすときだけ
 * 使われる。
 *
 * Words that name a section type (ADR-0056 Amendment 2). Types are looked up from class / id
 * words (whole-token match) and from the section's first heading (English on word boundaries,
 * Japanese by substring). The mapping follows the labelling rules (news, blog and case lists are
 * `stories`, customer voices `testimonial`, recruit bands `cta`, ...) and holds no site-specific
 * words. Earlier entries win; hero / footer / navigation apply only when the caller's position
 * rules allow them.
 *
 * @module @reftrixmcp/webdesign-core/section-detector/vocabulary
 */

import type { SectionType } from "../types/section.types";

export interface VocabularyEntry {
  type: SectionType;
  pattern: RegExp;
}

/**
 * クラス名・id のトークン（小文字、`-` `_` 空白・camelCase で分割）に対する語。
 * Class / id tokens (lower case; split on `-`, `_`, whitespace and camelCase).
 */
export const CLASS_TOKEN_VOCABULARY: readonly VocabularyEntry[] = [
  // "header" はここに入れない（最上部でリンクが 3 つ以上のときだけ、呼び出し側が判定する）
  // "header" is not here: the caller accepts it only at the top with three or more links
  { type: "navigation", pattern: /^(nav|navi|navigation|navbar|gnav|globalnav|menu)$/ },
  { type: "footer", pattern: /^(footer|colophon|copyright)$/ },
  {
    type: "hero",
    // "banner" は hero の語にしない（実測が無くてもリンク枠の帯を hero にしない、TDA L-2）
    // "banner" is not a hero word (link-tile bands are never heroes, TDA L-2)
    pattern: /^(hero|mainvisual|keyvisual|visual|mv|kv|fv|firstview|jumbotron|masthead)$/,
  },
  { type: "faq", pattern: /^(faq|faqs|qa|questions?)$/ },
  { type: "testimonial", pattern: /^(testimonials?|voices?|reviews?|feedback|quotes?)$/ },
  { type: "contact", pattern: /^(contact|contacts|inquiry|inquiries|enquiry)$/ },
  { type: "pricing", pattern: /^(pricing|prices?|plans?)$/ },
  { type: "partners", pattern: /^(partners?|clients?|sponsors?|logos?)$/ },
  // "agent(s)" は語にしない（AI エージェントの紹介を team にしない、ADR-0056 Amendment 4）
  // "agent(s)" is not a word (AI-agent blocks are not team, ADR-0056 Amendment 4)
  { type: "team", pattern: /^(team|members?|staffs?|people|crew)$/ },
  {
    type: "stats",
    // "graph(s)" / "chart(s)" は語にしない（図表の部品の名前で、どのセクションにも入る。ADR-0056 Amendment 9）
    // "graph(s)" / "chart(s)" are not words (widget names that sit in any section; ADR-0056 Amendment 9)
    pattern: /^(stats?|statistics|metrics?|numbers?|figures?|awards?|counter)$/,
  },
  {
    type: "stories",
    pattern:
      // "info" は語にしない（アクセス・会社・商品の情報にも使う、ADR-0056 Amendment 4）
      // "info" is not a word (also used for access, company and product details)
      /^(news|blogs?|cases?|interviews?|stories|story|articles?|topics|information|release|press|journal|magazine)$/,
  },
  {
    type: "cta",
    // "cv" は語にしない（履歴書にも使い、どのサイトの根にも現れなかった。ADR-0056 Amendment 9）。
    // "conversion" は残す（development の 1 サイトで、根のクラスが誘導の帯を指した）
    // "cv" is not a word (also a résumé, and it appeared on no site's root; ADR-0056 Amendment 9);
    // "conversion" stays (on one development site a root class named a call-to-action band)
    pattern:
      /^(cta|recruit|recruitment|recruiting|careers?|entry|join|conversion|signup|apply|banner)$/,
  },
  {
    type: "about",
    pattern:
      /^(about|company|corporate|vision|mission|message|philosophy|policy|concept|profile|greeting)$/,
  },
  {
    type: "feature",
    pattern:
      // "strong" は語にしない（ボタンや文字の強調の修飾にも使う、ADR-0056 Amendment 4）。"issue(s)" も語に
      // しない（課題管理の項目・雑誌の号にも使う。「課題」「悩み」は見出しの語に残す、Amendment 9）
      // "strong" is not a word (also a button / emphasis modifier, ADR-0056 Amendment 4); neither is
      // "issue(s)" (issue trackers, magazine issues; the Japanese 課題 / 悩み stay as heading words)
      /^(features?|services?|strengths?|merits?|benefits?|reasons?|points?|solutions?|problems?|flow|steps?|howto|how|support)$/,
  },
  { type: "gallery", pattern: /^(gallery|portfolio|showcase|works?)$/ },
  { type: "subscribe", pattern: /^(subscribe|newsletter)$/ },
];

/**
 * 見出しの語。英語は単語境界、日本語は部分一致。
 * Heading words: English on word boundaries, Japanese by substring.
 */
export const HEADING_VOCABULARY: readonly VocabularyEntry[] = [
  { type: "faq", pattern: /よくある(ご)?質問|\bfaqs?\b|\bq\s?&\s?a\b|frequently asked/i },
  {
    type: "testimonial",
    pattern: /の声|\bvoices?\b|\btestimonials?\b|\breviews?\b|\bfeedback\b|what .* say/i,
  },
  { type: "contact", pattern: /お問い?合わ?せ|問い合わせ|\bcontact\b|\binquir(y|ies)\b/i },
  { type: "pricing", pattern: /料金|価格|\bpricing\b|\bprices?\b|\bplans\b/i },
  {
    type: "stats",
    pattern: /受賞|アワード|数字で見る|属性|\bawards?\b|by the numbers|\bstatistics\b/i,
  },
  {
    type: "stories",
    pattern:
      /ニュース|お知らせ|新着|更新情報|ブログ|コラム|インタビュー|事例|実績|記事|トピックス|リリース|what['’]?s new|\bnews\b|\bblogs?\b|\bcolumns?\b|\binterviews?\b|case stud|\bstories\b|\btopics\b|\bpress\b|\binformation\b|\barticles\b/i,
  },
  {
    type: "team",
    pattern:
      /メンバー|社員紹介|スタッフ|エージェント|チーム|\bmembers?\b|\bteam\b|\bstaff\b|our people/i,
  },
  {
    type: "partners",
    pattern: /取引先|導入企業|パートナー|クライアント|\bpartners?\b|\bclients\b|trusted by/i,
  },
  {
    type: "cta",
    pattern:
      /採用|求人|エントリー|無料相談|ご相談|会員登録|お申し?込み|\brecruit(ing|ment)?\b|\bcareers?\b|join us|work with us|get started/i,
  },
  {
    type: "about",
    pattern:
      /会社|企業情報|私たち|ビジョン|ミッション|メッセージ|理念|代表|について|ポリシー|方針|沿革|\babout\b|\bcompany\b|\bvision\b|\bmission\b|\bmessage\b|\bphilosophy\b|\bpolicy\b|\bhistory\b|who we are|our story/i,
  },
  {
    type: "feature",
    // 「理由」だけは語にしない（記事の題名にも出る。「選ばれる理由」は残す）。"issues" も語にしない
    // （ADR-0056 Amendment 9）
    // The bare 理由 is not a word (it appears in article titles; 選ばれる理由 stays), nor is "issues"
    // (ADR-0056 Amendment 9)
    pattern:
      /サービス|強み|特徴|できること|選ばれる理由|悩み|課題|流れ|ステップ|ご利用|使い方|サポート|\bservices?\b|\bfeatures?\b|\bstrengths?\b|\bbenefits?\b|how to|how it works|what we (do|offer)|\bsupport\b|\bsolutions?\b/i,
  },
  { type: "gallery", pattern: /\bgallery\b|\bportfolio\b|\bshowcase\b|作品/i },
  { type: "subscribe", pattern: /\bsubscribe\b|\bnewsletter\b|ニュースレター/i },
];

/** 状態・振る舞いのためのクラス名 / State and behaviour hook class names */
const HOOK_CLASS = /^(js|is|has)[-_]|[-_](trigger|toggle|js)$/i;

/**
 * 状態・振る舞いのためのクラス（js- / is- / has- / -trigger / -toggle）を除いたクラス名。
 * 型を表さないので、語の表も内容の手掛かりの規則（クラス名の部分一致）もこちらを使う。
 * Class names without the state / behaviour hook classes (js- / is- / has- / -trigger / -toggle).
 * They name no type, so both the word table and the content-cue rules (substring match on class names)
 * read this.
 */
export function withoutHookClasses(classList: string): string {
  return classList
    .split(/\s+/)
    .filter((name) => !HOOK_CLASS.test(name))
    .join(" ");
}

/**
 * クラス名・id をトークンに分ける。/ Splits class names and the id into tokens.
 */
export function classTokens(classList: string, id: string): string[] {
  return `${withoutHookClasses(classList)} ${id}`
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s\-_./:]+/)
    .filter((t) => t.length > 1);
}

/**
 * 語から型を引く（許されない型は飛ばす）。/ Looks up a type, skipping disallowed types.
 */
export function lookupTokens(
  tokens: readonly string[],
  allowed: (type: SectionType) => boolean
): SectionType | undefined {
  for (const token of tokens) {
    for (const entry of CLASS_TOKEN_VOCABULARY) {
      if (allowed(entry.type) && entry.pattern.test(token)) return entry.type;
    }
  }
  return undefined;
}

/** 見出しから型を引く / Looks up a type from a heading */
export function lookupHeading(
  heading: string | undefined,
  allowed: (type: SectionType) => boolean
): SectionType | undefined {
  if (!heading) return undefined;
  const text = heading.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  for (const entry of HEADING_VOCABULARY) {
    if (allowed(entry.type) && entry.pattern.test(text)) return entry.type;
  }
  return undefined;
}
