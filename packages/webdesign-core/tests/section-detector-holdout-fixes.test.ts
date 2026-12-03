// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 規則づくりに使っていないサイトで見つかった誤分類の修正（ADR-0056 Amendment 4）。
 * SectionDetector fixes for misclassifications found on sites not used to write the rules
 * (ADR-0056 Amendment 4).
 */
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import { classTokens, lookupHeading, lookupTokens } from "../src/section-detector/vocabulary";

const any = (): boolean => true;
const detector = new SectionDetector({ enforceSingleHeroFooter: true });

/** 先頭に hero と 1 つ目のセクションを置き、2 つ目のセクションの型を返す / Type of the section after a hero */
async function typeOf(section: string): Promise<string | undefined> {
  const html = `<!doctype html><html><body>
    <section class="hero"><h1>Welcome</h1><p>Lead copy for the page.</p></section>
    ${section}
  </body></html>`;
  const sections = await detector.detect(html);
  return sections.find((s) => s.element.classes.includes("target"))?.type;
}

describe("class words backed by a single site are no longer type words", () => {
  it.each(["agents", "agent", "info", "strong"])("does not type a section from %s", (word) => {
    expect(lookupTokens(classTokens(`section-${word}`, ""), any)).toBeUndefined();
  });

  it("keeps the general words next to them (team, information, strengths)", () => {
    expect(lookupTokens(classTokens("team", ""), any)).toBe("team");
    expect(lookupTokens(classTokens("information", ""), any)).toBe("stories");
    expect(lookupTokens(classTokens("strengths", ""), any)).toBe("feature");
  });
});

describe("heading words", () => {
  it("does not make an English 'Agents' heading a team (AI agents are not members)", () => {
    expect(lookupHeading("AI Agents", any)).toBeUndefined();
  });

  it("makes a company history heading about", () => {
    expect(lookupHeading("沿革", any)).toBe("about");
    expect(lookupHeading("Our History", any)).toBe("about");
  });

  it("keeps the Japanese agent and member words for team", () => {
    expect(lookupHeading("エージェント紹介", any)).toBe("team");
    expect(lookupHeading("メンバー", any)).toBe("team");
  });

  it.each(["新着情報", "更新情報", "What's new", "What’s New"])(
    "makes %s a stories heading",
    (h) => {
      expect(lookupHeading(h, any)).toBe("stories");
    }
  );
});

describe("dated lists", () => {
  const items = (dates: string[]): string =>
    dates.map((d, i) => `<li><a href="/a${i}">Item ${i}</a><span>${d}</span></li>`).join("");

  it("makes a list of three or more dated links stories when no word decides", async () => {
    // Arrange: 見出しにも class にも型の語が無い / no type word in the heading or classes
    const section = `<section class="target picks"><h2>Picks</h2><ul>${items([
      "2026.11.01",
      "2026/10/28",
      "2026年10月20日",
    ])}</ul></section>`;
    // Act / Assert
    expect(await typeOf(section)).toBe("stories");
  });

  it("counts <time> elements as dates", async () => {
    const list = [1, 2, 3]
      .map(
        (i) =>
          `<li><a href="/v${i}">Video ${i}</a><time datetime="2026-10-0${i}">Oct ${i}</time></li>`
      )
      .join("");
    const section = `<section class="target picks"><h2>Videos</h2><ul>${list}</ul></section>`;
    expect(await typeOf(section)).toBe("stories");
  });

  it("does not make a list with only two dates stories", async () => {
    const section = `<section class="target picks"><h2>Picks</h2><ul>${items([
      "2026.11.01",
      "2026.10.28",
    ])}<li><a href="/x">Undated</a></li></ul></section>`;
    expect(await typeOf(section)).not.toBe("stories");
  });

  it("keeps a company history (沿革) list as about, not stories", async () => {
    // TDA M-1: 沿革の一覧（年月日とリンク × 3）/ a history list with dates and three links
    const section = `<section class="target"><h2>沿革</h2><ul>
      <li>1991年4月1日 設立 <a href="/h1">詳細</a></li>
      <li>2001年4月1日 本社移転 <a href="/h2">詳細</a></li>
      <li>2011年4月1日 上場 <a href="/h3">詳細</a></li>
    </ul></section>`;
    expect(await typeOf(section)).toBe("about");
  });

  it("does not apply the dated-list rule to a product list with prices", async () => {
    // TDA M-1: 発売日と ¥ の価格を持つ商品一覧 / products with release dates and yen prices
    const products = [1, 2, 3]
      .map(
        (i) =>
          `<li class="card"><a href="/p${i}">Item ${i}</a><span>¥${i}9,800</span><span>発売日 2026.01.0${i}</span></li>`
      )
      .join("");
    const section = `<section class="target lineup"><h2>Lineup</h2><ul class="grid grid-cols-3">${products}</ul></section>`;
    expect(await typeOf(section)).not.toBe("stories");
  });

  it("does not count <time> elements that hold only a time of day", async () => {
    // TDA M-1: 営業時間の <time> は日付ではない / opening hours are not dates
    const shops = [1, 2, 3]
      .map((i) => `<li><a href="/s${i}">Shop ${i}</a><time>10:00</time></li>`)
      .join("");
    const section = `<section class="target shops"><h2>Shops</h2><ul>${shops}</ul></section>`;
    expect(await typeOf(section)).not.toBe("stories");
  });

  it("counts a <time> whose text is a date even without a datetime attribute", async () => {
    const list = [1, 2, 3]
      .map((i) => `<li><a href="/n${i}">Note ${i}</a><time>2026.10.0${i}</time></li>`)
      .join("");
    const section = `<section class="target picks"><h2>Picks</h2><ul>${list}</ul></section>`;
    expect(await typeOf(section)).toBe("stories");
  });

  it("lets a type word win over the dates", async () => {
    const section = `<section class="target faq"><h2>Questions</h2><ul>${items([
      "2026.11.01",
      "2026.10.28",
      "2026.10.20",
    ])}</ul></section>`;
    expect(await typeOf(section)).toBe("faq");
  });
});
