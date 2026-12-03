// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 画像の数だけで決めた gallery は、クラス・id か題名の見出しが gallery・portfolio
 * などを名乗るときだけ gallery のまま、ほかは feature にする（ADR-0056 Amendment 10、Amendment 9 の
 * 「画像ごとに文字のラベルがあるときだけ」を外した。tracked-issues testing.md §51）。
 *
 * A gallery decided by the image count alone stays gallery only when a class / id token or the title
 * heading names a gallery or portfolio; otherwise it is feature (ADR-0056 Amendment 10, dropping
 * Amendment 9's "only when each image carries a text label"; tracked-issues testing.md §51).
 */
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import { namesGallery } from "../src/section-detector/gallery-name";

const detector = new SectionDetector({ enforceSingleHeroFooter: true });

async function typeOf(section: string): Promise<string | undefined> {
  const html = `<!doctype html><html><body>
    <section class="hero"><h1>Welcome</h1><p>Lead copy for the page.</p></section>
    ${section}
  </body></html>`;
  const sections = await detector.detect(html);
  return sections.find((s) => s.element.classes.includes("target"))?.type;
}

const img = (n: number): string => `<img src="/i${n}.png" alt="">`;
const bare = (count: number): string =>
  Array.from({ length: count }, (_, i) => `<a href="/g${i}">${img(i)}</a>`).join("");
const labelled = (count: number): string =>
  Array.from(
    { length: count },
    (_, i) => `<div><a href="/c${i}">${img(i)}<span>Item ${i}</span></a></div>`
  ).join("");

describe("namesGallery", () => {
  it("is true for gallery, portfolio, showcase, works and projects words", () => {
    expect(namesGallery(["photo", "gallery"], undefined)).toBe(true);
    expect(namesGallery([], "Our portfolio")).toBe(true);
    expect(namesGallery(["works"], undefined)).toBe(true);
    expect(namesGallery([], "プロジェクト実績")).toBe(true);
    expect(namesGallery([], "作品集")).toBe(true);
  });

  it("is false for other words and for a word inside a longer one", () => {
    expect(namesGallery(["network", "framework"], "Lineup")).toBe(false);
    expect(namesGallery([], undefined)).toBe(false);
  });
});

describe("the detector does not read many images as a gallery", () => {
  it("makes a grid of images with text labels a feature", async () => {
    const section = `<section class="target"><h2>Lineup</h2><div>${labelled(6)}</div></section>`;
    expect(await typeOf(section)).toBe("feature");
  });

  it("makes a bare run of images a feature when nothing names it a gallery (Amendment 10)", async () => {
    // Amendment 9 では gallery のまま。実サイトではロゴ・UI の見本・バッジの並びがこの形だった
    // Gallery under Amendment 9; on real sites this shape was logo strips, UI mock-ups and badges
    const section = `<section class="target"><h2>Moments</h2><div>${bare(6)}</div></section>`;
    expect(await typeOf(section)).toBe("feature");
  });

  it("makes four images with only two text labels a feature", async () => {
    const section = `<section class="target"><h2>Moments</h2><div>${labelled(2)}${bare(
      2
    )}</div></section>`;
    expect(await typeOf(section)).toBe("feature");
  });

  it("keeps a grid as a gallery when the section names itself one (class)", async () => {
    expect(
      await typeOf(`<section class="target photo-gallery"><div>${labelled(6)}</div></section>`)
    ).toBe("gallery");
    expect(
      await typeOf(`<section class="target photo-gallery"><div>${bare(6)}</div></section>`)
    ).toBe("gallery");
  });

  it("keeps a grid as a gallery when the heading names it a portfolio or works", async () => {
    expect(
      await typeOf(`<section class="target"><h2>Portfolio</h2><div>${labelled(6)}</div></section>`)
    ).toBe("gallery");
    expect(
      await typeOf(`<section class="target"><h2>Our works</h2><div>${bare(6)}</div></section>`)
    ).toBe("gallery");
  });

  it("does not turn a section with fewer than four images into a gallery or a feature by count", async () => {
    // 画像 3 つは画像の数の規則に当たらない（型は他の手掛かりで決まる）
    // Three images do not hit the count rule (the type comes from other cues)
    const section = `<section class="target"><div>${bare(3)}</div></section>`;
    expect(await typeOf(section)).not.toBe("gallery");
  });
});
