// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 見出しの語は、セクションの題名として読める見出しにだけ当てる（ADR-0056 Amendment 9、
 * tracked-issues testing.md §51 (e)(f)）。記事の題名・カードの見出し・文の形の見出しの中の語は、
 * セクションの型を表さない。
 *
 * Heading words apply only to a heading that reads as the section's own title (ADR-0056
 * Amendment 9, tracked-issues testing.md §51 (e)(f)). Words inside an article title, a card heading or a
 * sentence-shaped heading do not name the section type.
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import {
  isItemHeading,
  readsAsSectionLabel,
  sectionLabelHeading,
} from "../src/section-detector/section-label";
import {
  classTokens,
  lookupHeading,
  lookupTokens,
  withoutHookClasses,
} from "../src/section-detector/vocabulary";

const any = (): boolean => true;
const detector = new SectionDetector({ enforceSingleHeroFooter: true });

/** 先頭に hero を置き、class="target" のセクションの型を返す / Type of the `.target` section after a hero */
async function typeOf(section: string): Promise<string | undefined> {
  const html = `<!doctype html><html><body>
    <section class="hero"><h1>Welcome</h1><p>Lead copy for the page.</p></section>
    ${section}
  </body></html>`;
  const sections = await detector.detect(html);
  return sections.find((s) => s.element.classes.includes("target"))?.type;
}

/** 断片を読み、最初の要素を根にして題名の見出しを返す / Label heading of the first element in a fragment */
function labelOf(fragment: string): string | undefined {
  const $ = cheerio.load(`<body>${fragment}</body>`);
  return sectionLabelHeading($, $("body").children().first());
}

describe("readsAsSectionLabel", () => {
  it.each([
    "Customer reviews",
    "Frequently asked questions",
    "What our customers say",
    "お客様の声",
    "選ばれる理由",
    "FAQよくあるご質問",
    // 日本語＋英語の見出しを 1 つの要素に並べた形（長めでも題名）/ bilingual heading in one element
    "STAY WORKERの応募者・支援者属性Applicant/supporter",
    "Products, services",
  ])("reads %s as a label", (text) => {
    expect(readsAsSectionLabel(text)).toBe(true);
  });

  it.each([
    // 英語の題名: 句読点で区切った動詞の並び / verbs listed with commas
    "Build, review, and ship",
    // 文・見出しの題名: 句点・疑問符・括弧・引用符 / sentence marks and quotes
    "理由は3つあります。",
    "なぜ今、選ばれるのか？",
    "サイバー防御「サボる企業」が得をする",
    "Why did we ship it?",
    "We shipped it.",
    // 長い題名 / long titles
    "The quick brown fox jumps over the lazy dog while the reviewers keep reviewing the long article",
    "あ".repeat(60),
  ])("does not read %s as a label", (text) => {
    expect(readsAsSectionLabel(text)).toBe(false);
  });

  // 数の 3 桁区切りは節の区切りではない（ADR-0056 Amendment 10）
  // A thousands separator is not a clause separator (ADR-0056 Amendment 10)
  it.each([
    "TRUSTED BY 311,000+ CUSTOMERS WORLDWIDE",
    "導入社数 12，000 社の実績",
    "1,000,000 users",
  ])("reads %s as a label (thousands separators are not clause separators)", (text) => {
    expect(readsAsSectionLabel(text)).toBe(true);
  });

  it.each(["Plan, build, ship 3 apps", "Fast, 1,000 ways, and more"])(
    "still reads %s as a list of clauses (commas that do not group digits)",
    (text) => {
      expect(readsAsSectionLabel(text)).toBe(false);
    }
  );
});

describe("isItemHeading", () => {
  const item = (fragment: string): boolean => {
    const $ = cheerio.load(`<body>${fragment}</body>`);
    const $root = $("body").children().first();
    return isItemHeading($, $root.find("h1, h2, h3, h4, h5, h6").first(), $root);
  };

  it("is true for a heading inside a link", () => {
    expect(item(`<section><ul><li><a href="/a"><h3>Post</h3></a></li></ul></section>`)).toBe(true);
  });

  it("is true for a heading that wraps a link of the same text", () => {
    expect(item(`<section><h3><a href="/a">Post</a></h3><p>Body</p></section>`)).toBe(true);
  });

  it("is true for a heading inside a list item, an article or a figure", () => {
    expect(item(`<section><ul><li><h3>Post</h3></li></ul></section>`)).toBe(true);
    expect(item(`<section><article><h3>Post</h3></article></section>`)).toBe(true);
    expect(item(`<section><figure><h3>Post</h3></figure></section>`)).toBe(true);
  });

  it("is true for a heading of a run of three or more same-shaped sibling cards", () => {
    const cards = [1, 2, 3]
      .map((n) => `<div class="card"><h3>Card ${n}</h3><p>Text</p></div>`)
      .join("");
    expect(item(`<section><div class="grid">${cards}</div></section>`)).toBe(true);
  });

  it("is false for two same-shaped cards (a pair is not a run)", () => {
    const cards = [1, 2]
      .map((n) => `<div class="card"><h3>Card ${n}</h3><p>Text</p></div>`)
      .join("");
    expect(item(`<section><div class="grid">${cards}</div></section>`)).toBe(false);
  });

  it("is false for a plain heading above its content", () => {
    expect(item(`<section><h2>Services</h2><p>Body</p></section>`)).toBe(false);
  });

  it("is false for a heading that wraps a link with other text", () => {
    expect(item(`<section><h2>Our <a href="/x">services</a> for you</h2></section>`)).toBe(false);
  });
});

describe("sectionLabelHeading", () => {
  it("returns the first heading when it is the section's own plain title", () => {
    expect(labelOf(`<section><h2>Customer reviews</h2><p>…</p></section>`)).toBe(
      "Customer reviews"
    );
  });

  it("skips empty headings", () => {
    expect(labelOf(`<section><h2>  </h2><h3>Pricing</h3></section>`)).toBe("Pricing");
  });

  it("returns undefined when the first heading is an article title in a link", () => {
    expect(
      labelOf(`<section><h3><a href="/a">理由は3つあります</a></h3><p>Body</p></section>`)
    ).toBeUndefined();
  });

  it("returns undefined when the first heading is a card heading of a run", () => {
    const cards = ["理由を考える", "二つ目", "三つ目"]
      .map((t) => `<div class="card"><h3>${t}</h3><p>Text</p></div>`)
      .join("");
    expect(labelOf(`<section>${cards}</section>`)).toBeUndefined();
  });

  it("keeps a title above the cards even when the cards are a run", () => {
    const cards = [1, 2, 3].map((n) => `<div class="card"><h3>Card ${n}</h3></div>`).join("");
    expect(labelOf(`<section><h2>Services</h2><div>${cards}</div></section>`)).toBe("Services");
  });

  it("keeps a div-wrapped title when the cards after it have a lower heading level", () => {
    // 題名を包む div と、見出しのレベルが低いカードの div は同じ形でも続きにしない
    // The title wrapper and the lower-level card divs share a shape but are not a run
    const wrapped = `<section><div><h2>Services</h2></div><div><h3>A</h3></div><div><h3>B</h3></div></section>`;
    expect(labelOf(wrapped)).toBe("Services");
    const three = `<section><div><h2>Services</h2></div><div><h3>A</h3></div><div><h3>B</h3></div><div><h3>C</h3></div></section>`;
    expect(labelOf(three)).toBe("Services");
  });

  it("still reads the first card as an item when three same-level cards come first", () => {
    const cards = `<section><div><h3>A</h3></div><div><h3>B</h3></div><div><h3>C</h3></div></section>`;
    expect(labelOf(cards)).toBeUndefined();
  });

  it("returns undefined for a sentence-shaped title", () => {
    expect(labelOf(`<section><h2>Build, review, and ship</h2></section>`)).toBeUndefined();
  });

  it("returns undefined when there is no heading", () => {
    expect(labelOf(`<section><p>Body</p></section>`)).toBeUndefined();
  });
});

describe("heading words that came from article titles (§51 (e))", () => {
  it("does not make the bare Japanese word 理由 a feature heading", () => {
    expect(lookupHeading("理由は3つあります", any)).toBeUndefined();
  });

  it("keeps 選ばれる理由 as a feature heading", () => {
    expect(lookupHeading("選ばれる理由", any)).toBe("feature");
  });

  it("does not make an English 'issues' heading a feature (bug trackers, magazine issues)", () => {
    expect(lookupHeading("Open issues", any)).toBeUndefined();
  });
});

describe("class words without a verified section meaning (§51 (f))", () => {
  it.each(["graphs", "graph", "charts", "chart", "issues", "issue", "cv"])(
    "does not type a section from the class word %s",
    (word) => {
      expect(lookupTokens(classTokens(`section-${word}`, ""), any)).toBeUndefined();
    }
  );

  it("keeps conversion (a conversion band names a call-to-action) and the neighbouring words", () => {
    expect(lookupTokens(classTokens("conversion-container", ""), any)).toBe("cta");
    expect(lookupTokens(classTokens("stats", ""), any)).toBe("stats");
    expect(lookupTokens(classTokens("awards", ""), any)).toBe("stats");
    expect(lookupTokens(classTokens("problems", ""), any)).toBe("feature");
  });

  it("still lets a Japanese attribute-chart heading say stats", () => {
    expect(lookupHeading("応募者・支援者属性", any)).toBe("stats");
  });
});

describe("the detector applies heading words only to a section title", () => {
  it("makes a plain 'Customer reviews' title a testimonial", async () => {
    const section = `<section class="target"><h2>Customer reviews</h2><p>Loved by teams.</p></section>`;
    expect(await typeOf(section)).toBe("testimonial");
  });

  it("lets a title with a grouped number keep its words (a logo strip says partners)", async () => {
    // 3 桁区切りのコンマで文と読み、語を当てなかった（Amendment 10 で直した）
    // The thousands comma used to make it a sentence, so no word applied (fixed in Amendment 10)
    const logos = Array.from({ length: 8 }, (_, i) => `<img src="/l${i}.png" alt="">`).join("");
    const section = `<section class="target"><h3>TRUSTED BY 311,000+ CUSTOMERS WORLDWIDE</h3><div>${logos}</div></section>`;
    expect(await typeOf(section)).toBe("partners");
  });

  it("does not make a sentence that holds the word review a testimonial", async () => {
    const section = `<section class="target"><h2>Build, review, and ship</h2><p>One tool.</p>
      <img src="/a.png" alt=""><img src="/b.png" alt=""><h3>Plan</h3></section>`;
    expect(await typeOf(section)).not.toBe("testimonial");
  });

  it("does not make an article-title list a feature because a title holds 理由", async () => {
    // 見出しは記事の題名（リンク内）で、日付付きの一覧 / article titles in links with dates
    const items = [1, 2, 3]
      .map(
        (i) =>
          `<li><span>2026.10.0${i}</span><h3><a href="/a${i}">${i === 1 ? "移行を決めた理由" : "記事"} ${i}</a></h3></li>`
      )
      .join("");
    const section = `<section class="target"><ul>${items}</ul></section>`;
    expect(await typeOf(section)).toBe("stories");
  });

  it("lets a plain 選ばれる理由 title still say feature", async () => {
    const section = `<section class="target"><h2>選ばれる理由</h2><p>ご覧ください。</p></section>`;
    expect(await typeOf(section)).toBe("feature");
  });

  it("does not take the fallback heading words from article titles either", async () => {
    // 全見出しの語を寄せ集める旧い補助も、題名の見出しだけを見る / the legacy fallback reads the title only
    const cards = ["Start here", "Join the list", "Try it"]
      .map((t) => `<div class="card"><h3>${t}</h3></div>`)
      .join("");
    const section = `<section class="target">${cards}</section>`;
    expect(await typeOf(section)).not.toBe("cta");
  });
});

describe("hook classes are not matched by the content-cue rules either (§51 (e))", () => {
  it("removes js- / is- / has- / -trigger / -toggle classes and keeps the rest", () => {
    expect(
      withoutHookClasses("js-slider is-open has-nav logo_change_trigger menu-toggle hero")
    ).toBe("hero");
  });

  it("does not make a logo-colour-switch hook class a partners section", async () => {
    // 見出しの語が無いので、内容の手掛かりの規則（クラス名の部分一致）まで進む
    // No heading word decides, so the content-cue rules (substring match on class names) run
    const cards = [1, 2, 3]
      .map((n) => `<div class="card"><h3>Service ${n}</h3><p>Body text ${n}.</p></div>`)
      .join("");
    const section = `<section class="target logo_change_trigger">${cards}</section>`;
    expect(await typeOf(section)).not.toBe("partners");
  });

  it("still lets a real logo class say partners", async () => {
    const logos = [1, 2, 3, 4].map((n) => `<img src="/l${n}.png" alt="">`).join("");
    const section = `<section class="target logo-wall">${logos}</section>`;
    expect(await typeOf(section)).toBe("partners");
  });
});
