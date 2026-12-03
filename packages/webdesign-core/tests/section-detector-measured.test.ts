// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 実測した位置（Phase 0）を使う経路のテスト。
 * SectionDetector with measured geometry from Phase 0: positions, ordering, hero/footer.
 */
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import type { SectionMeasuredGeometry, MeasuredRect } from "../src/types";

const ATTR = "data-reftrix-pid";

function geometry(
  rects: Array<[number, MeasuredRect]>,
  documentHeight: number
): SectionMeasuredGeometry {
  return { pidAttribute: ATTR, rects: new Map(rects), documentHeight };
}

function rect(y: number, height: number): MeasuredRect {
  return { x: 0, y, width: 1440, height };
}

// DOM 順: A(hero 風) → B → C。CSS の order で見た目は C が一番上という想定。
// DOM order A (hero-like) → B → C; CSS order puts C on top in the rendered page.
const HTML = `<!doctype html><html><body>
  <section class="hero" ${ATTR}="1"><h1>Big title</h1><p>Lead copy for the page.</p><a href="#a">Start</a></section>
  <section class="features" ${ATTR}="2"><h2>Features</h2><p>One</p><p>Two</p></section>
  <section class="hero" ${ATTR}="3"><h1>Another title</h1><p>More copy here.</p><a href="#b">Go</a></section>
</body></html>`;

describe("SectionDetector with measured geometry", () => {
  const detector = new SectionDetector({ enforceSingleHeroFooter: true });

  it("uses measured rects for positions and marks them measured", async () => {
    const g = geometry(
      [
        [1, rect(0, 700)],
        [2, rect(700, 900)],
        [3, rect(1600, 800)],
      ],
      2400
    );
    const sections = await detector.detect(HTML, { measuredGeometry: g });
    expect(sections.map((s) => s.position.startY)).toEqual([0, 700, 1600]);
    expect(sections.map((s) => s.position.height)).toEqual([700, 900, 800]);
    expect(sections.map((s) => s.position.endY)).toEqual([700, 1600, 2400]);
    expect(sections.every((s) => s.position.measured === true)).toBe(true);
    expect(sections.map((s) => s.element.pid)).toEqual([1, 2, 3]);
    // estimatedTop は実測の文書高さに対する割合 / estimatedTop is relative to the measured height
    expect(sections[2]?.position.estimatedTop).toBeCloseTo((1600 / 2400) * 100, 5);
  });

  it("orders sections by measured y, not DOM order", async () => {
    const g = geometry(
      [
        [1, rect(1500, 700)],
        [2, rect(800, 700)],
        [3, rect(0, 800)],
      ],
      2200
    );
    const sections = await detector.detect(HTML, { measuredGeometry: g });
    expect(sections.map((s) => s.element.pid)).toEqual([3, 2, 1]);
  });

  it("keeps the hero that is near the top by measured y", async () => {
    // DOM 先頭の hero は実測で下の方（68%）。上にある pid 3 が hero として残る。
    // The DOM-first hero renders low (68%); pid 3 at the top stays the hero.
    const g = geometry(
      [
        [1, rect(1500, 700)],
        [2, rect(800, 700)],
        [3, rect(0, 800)],
      ],
      2200
    );
    const sections = await detector.detect(HTML, { measuredGeometry: g });
    const byPid = new Map(sections.map((s) => [s.element.pid, s]));
    expect(byPid.get(3)?.type).toBe("hero");
    expect(byPid.get(1)?.type).not.toBe("hero");
    expect(sections.filter((s) => s.type === "hero")).toHaveLength(1);
  });

  it("keeps only the footer-class section in the bottom 20% by measured y", async () => {
    const html = `<!doctype html><html><body>
      <div class="footer-links" ${ATTR}="1"><p>Links</p><a href="#1">A</a><a href="#2">B</a></div>
      <section class="features" ${ATTR}="2"><h2>Features</h2><p>One</p></section>
      <div class="footer-main" ${ATTR}="3"><p>Company</p><a href="#3">C</a></div>
    </body></html>`;
    // DOM 先頭の footer 風要素は実測で最下部、DOM 最後の要素は上部
    // The DOM-first footer-like element renders at the bottom, the DOM-last one near the top
    const g = geometry(
      [
        [1, rect(2700, 300)],
        [2, rect(400, 2300)],
        [3, rect(0, 400)],
      ],
      3000
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const byPid = new Map(sections.map((s) => [s.element.pid, s]));
    expect(byPid.get(1)?.type).toBe("footer");
    expect(byPid.get(3)?.type).not.toBe("footer");
    // 最後に並ぶのは実測で最下部の要素 / The bottom-most section is last
    expect(sections[sections.length - 1]?.element.pid).toBe(1);
  });

  it("places a numbered section without a measurement between its measured neighbours", async () => {
    // ADR-0056 Amendment 2: 測れなかった要素（重複・測る前に消えた）は文書順で前後の実測の間に置く。
    // 旧版は推定の高さで最後のセクションの後ろに並べ、footer の後ろに続くことがあった（挙動の変更）。
    // An element without a measurement (duplicated or removed before measuring) goes between its
    // measured neighbours in document order; it used to be stacked after the furthest section
    // (behaviour change).
    const g = geometry(
      [
        [1, rect(0, 700)],
        [3, rect(1600, 800)],
      ],
      2400
    );
    const sections = await detector.detect(HTML, { measuredGeometry: g });
    const unmeasured = sections.find((s) => s.element.pid === 2);
    expect(unmeasured?.position.measured).toBe(false);
    expect(unmeasured?.position.startY).toBe(700);
    expect(unmeasured!.position.endY).toBeLessThanOrEqual(1600);
    expect(sections.find((s) => s.element.pid === 1)?.position.measured).toBe(true);
  });

  it("drops a section that is not rendered (zero size, listed in hiddenPids)", async () => {
    const g: SectionMeasuredGeometry = {
      ...geometry(
        [
          [1, rect(0, 700)],
          [3, rect(1600, 800)],
        ],
        2400
      ),
      hiddenPids: new Set([2]),
    };
    const sections = await detector.detect(HTML, { measuredGeometry: g });
    expect(sections.find((s) => s.element.pid === 2)).toBeUndefined();
    expect(sections.map((s) => s.element.pid)).toEqual([1, 3]);
  });

  it("places an unnumbered section between its measured neighbours in document order", async () => {
    const html = `<!doctype html><html><body>
      <section class="hero" ${ATTR}="1"><h1>Big title</h1><p>Lead copy.</p></section>
      <section class="features"><h2>Features</h2><p>One</p><p>Two</p></section>
      <footer ${ATTR}="3"><p>&copy; 2026 Example</p></footer>
    </body></html>`;
    const g = geometry(
      [
        [1, rect(0, 700)],
        [3, rect(2000, 300)],
      ],
      2300
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const unnumbered = sections.find((s) => s.element.pid === undefined);
    expect(unnumbered?.position.measured).toBe(false);
    expect(unnumbered?.position.startY).toBe(700);
    expect(unnumbered!.position.endY).toBeLessThanOrEqual(2000);
    // footer が最後のまま / the footer stays last
    expect(sections[sections.length - 1]?.type).toBe("footer");
  });

  it("drops an empty unnumbered section", async () => {
    const html = `<!doctype html><html><body>
      <section class="hero" ${ATTR}="1"><h1>Big title</h1><p>Lead copy.</p></section>
      <section class="features"></section>
    </body></html>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry([[1, rect(0, 700)]], 700),
    });
    expect(sections.map((s) => s.element.pid)).toEqual([1]);
  });

  it("ignores pids that are not plain non-negative integers", async () => {
    const html = `<!doctype html><html><body>
      <section class="features" ${ATTR}="x1"><h2>Features</h2><p>One</p></section>
    </body></html>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry([[1, rect(0, 500)]], 500),
    });
    expect(sections[0]?.element.pid).toBeUndefined();
    expect(sections[0]?.position.measured).toBe(false);
  });

  it("keeps the estimate and no measured flag without geometry", async () => {
    const sections = await detector.detect(HTML);
    expect(sections.map((s) => s.element.pid)).toEqual([undefined, undefined, undefined]);
    expect(sections.every((s) => s.position.measured === undefined)).toBe(true);
    expect(sections[0]?.position.startY).toBe(0);
  });
});

// =========================================
// ADR-0056 Amendment 2: candidates and classification on measured geometry
// =========================================

const VIEWPORT = { width: 1920, height: 1080 };

function wide(y: number, height: number, extra: Partial<MeasuredRect> = {}): MeasuredRect {
  return { x: 0, y, width: 1920, height, ...extra };
}

function measuredAt(
  rects: Array<[number, MeasuredRect]>,
  documentHeight: number,
  hidden: number[] = []
): SectionMeasuredGeometry {
  return {
    pidAttribute: ATTR,
    rects: new Map(rects),
    documentHeight,
    viewport: VIEWPORT,
    hiddenPids: new Set(hidden),
  };
}

const p = (n: number): string => `${ATTR}="${n}"`;

describe("SectionDetector candidates and classification (ADR-0056 Amendment 2)", () => {
  const detector = new SectionDetector();

  it("splits a page-scale generic wrapper into its wide children and drops the wrapper", async () => {
    const html = `<!doctype html><html><body>
      <div class="l-wrapper" ${p(1)}>
        <div class="top-bar" ${p(2)}><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></div>
        <div class="kv" ${p(3)}><h1>Make hiring simple</h1></div>
        <div class="service-container" ${p(4)}><h2>Our services</h2><p>Three things.</p></div>
        <div class="news-container" ${p(5)}><h2>News</h2><p>2026.11.01 Opened.</p></div>
        <div class="site-bottom" ${p(6)}><p>&copy; 2026 Example</p></div>
      </div>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 3300)],
        [2, wide(0, 80)],
        [3, wide(80, 820)],
        [4, wide(900, 1000)],
        [5, wide(1900, 1100)],
        [6, wide(3000, 300)],
      ],
      3300
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    expect(sections.map((s) => s.element.pid)).toEqual([2, 3, 4, 5, 6]);
    expect(sections.map((s) => s.type)).toEqual([
      "navigation",
      "hero",
      "feature",
      "stories",
      "footer",
    ]);
  });

  it("does not split a tall section made of a heading row and a body", async () => {
    const html = `<!doctype html><html><body>
      <section class="works" ${p(1)}>
        <div class="head" ${p(2)}><h2>Works</h2></div>
        <div class="body" ${p(3)}><p>Many cards.</p></div>
      </section>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 2600)],
        [2, wide(0, 120)],
        [3, wide(120, 2480)],
      ],
      2600
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    expect(sections.map((s) => s.element.pid)).toEqual([1]);
  });

  it("keeps a scroll-pinned composition (sticky children) as one section", async () => {
    const html = `<!doctype html><html><body>
      <section class="hero" ${p(9)}><h1>Title</h1></section>
      <div class="pinned" ${p(1)}>
        <section class="scroll-section" ${p(2)}><h2>Service one</h2></section>
        <section class="scroll-section" ${p(3)}><h2>Service two</h2></section>
        <div class="spacer" ${p(4)}></div>
      </div>
    </body></html>`;
    const g = measuredAt(
      [
        [9, wide(0, 1000)],
        [1, wide(1000, 4000)],
        [2, wide(1000, 1080, { positioning: "sticky" })],
        [3, wide(1000, 1080, { positioning: "sticky" })],
        [4, wide(1000, 4000)],
      ],
      5000
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    expect(sections.map((s) => s.element.pid)).toEqual([9, 1]);
    expect(sections[1]?.type).toBe("feature");
  });

  it("drops fixed overlays and unrendered or narrow candidates but keeps a fixed top header", async () => {
    const html = `<!doctype html><html><body>
      <header ${p(1)}><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></header>
      <div class="cookie-banner" ${p(2)}><p>We use cookies.</p><button>OK</button></div>
      <section class="hero" ${p(3)}><h1>Title</h1></section>
      <section class="pricing" ${p(4)}><h2>Plans</h2></section>
      <section class="feature-card" ${p(5)}><h3>Card</h3></section>
      <footer ${p(6)}><p>&copy; 2026</p></footer>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 100, { positioning: "fixed" })],
        [2, wide(900, 150, { positioning: "fixed" })],
        [3, wide(0, 1000)],
        [5, { x: 0, y: 1000, width: 400, height: 300 }],
        [6, wide(1300, 300)],
      ],
      1600,
      [4]
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    expect(sections.map((s) => s.element.pid)).toEqual([1, 3, 6]);
    expect(sections.map((s) => s.type)).toEqual(["navigation", "hero", "footer"]);
  });

  it("picks the hero by position: first viewport, at least 40% of it tall, not a dialog", async () => {
    const html = `<!doctype html><html><body>
      <div class="promo" role="dialog" ${p(1)}><p>Sign up for our newsletter</p></div>
      <div class="intro" ${p(2)}><p>Lead copy without a hero word.</p></div>
      <section class="hero" ${p(3)}><h1>Second hero-like block</h1></section>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 600)],
        [2, wide(600, 500)],
        [3, wide(1100, 900)],
      ],
      2000
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const byPid = new Map(sections.map((s) => [s.element.pid, s.type]));
    expect(byPid.get(2)).toBe("hero");
    expect(byPid.get(1)).not.toBe("hero");
    // 最初のビューポートより下の hero 語は hero にならない / a hero word below the first viewport
    expect(byPid.get(3)).not.toBe("hero");
    expect(sections.filter((s) => s.type === "hero")).toHaveLength(1);
  });

  it("lets a short first-view carousel (>= 20% of the viewport) be the hero, but not a short plain block", async () => {
    // Arrange: 1080 の 30% = 324px。カルーセルのクラス語は子孫にあり、子孫はセクションの 93% の高さ
    // Arrange: 30% of 1080 = 324px; the carousel class word sits on a descendant 93% as tall
    const html = `<!doctype html><html><body>
      <header ${p(1)}><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></header>
      <div class="kv" ${p(2)}><div class="swiper-wrapper" ${p(4)}><div class="item"><p>Slide</p></div></div></div>
      <section class="updates" ${p(3)}><h2>Updates</h2><p>One</p></section>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 100)],
        [2, wide(100, 324)],
        [4, { x: 400, y: 100, width: 1000, height: 300 }],
        [3, wide(424, 900)],
      ],
      1324
    );
    // Act
    const carousel = await detector.detect(html, { measuredGeometry: g });
    const plain = await detector.detect(html.replace("swiper-wrapper", "track"), {
      measuredGeometry: g,
    });
    // Assert
    const typeOf = (sections: typeof carousel, pid: number): string | undefined =>
      sections.find((s) => s.element.pid === pid)?.type;
    expect(typeOf(carousel, 2)).toBe("hero");
    expect(typeOf(carousel, 3)).not.toBe("hero");
    // カルーセルでなければ 40% の下限のまま / a plain block keeps the 40% floor
    expect(typeOf(plain, 2)).not.toBe("hero");
    expect(typeOf(plain, 3)).toBe("hero");
  });

  it("ignores a carousel marker on a descendant shorter than 80% of the section, or unmeasured", async () => {
    // Arrange: 324px のセクションの中の 100px のロゴのスライダー（31%）/ a 100px logo slider in a 324px section
    const html = `<!doctype html><html><body>
      <header ${p(1)}><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></header>
      <div class="intro" ${p(2)}><p>Lead copy.</p><div class="logo-slider" ${p(4)}><span>Logo</span></div></div>
      <section class="updates" ${p(3)}><h2>Updates</h2><p>One</p></section>
    </body></html>`;
    const rects: Array<[number, MeasuredRect]> = [
      [1, wide(0, 100)],
      [2, wide(100, 324)],
      [3, wide(424, 900)],
    ];
    const short = measuredAt([...rects, [4, { x: 400, y: 324, width: 1000, height: 100 }]], 1324);
    const unmeasured = measuredAt(rects, 1324);
    // Act
    const typeOf = async (g: SectionMeasuredGeometry, pid: number): Promise<string | undefined> =>
      (await detector.detect(html, { measuredGeometry: g })).find((s) => s.element.pid === pid)
        ?.type;
    // Assert: 40% の下限のまま、下の高いセクションが hero / the 40% floor applies
    expect(await typeOf(short, 2)).not.toBe("hero");
    expect(await typeOf(short, 3)).toBe("hero");
    expect(await typeOf(unmeasured, 2)).not.toBe("hero");
    expect(await typeOf(unmeasured, 3)).toBe("hero");
  });

  it("does not let a carousel below 20% of the viewport be the hero", async () => {
    const html = `<!doctype html><html><body>
      <div class="logos" aria-roledescription="carousel" ${p(1)}><p>Logo strip</p></div>
      <section class="intro" ${p(2)}><h2>Intro</h2><p>Lead copy.</p></section>
    </body></html>`;
    // 1080 の 20% = 216px。215px は届かない / 20% of 1080 = 216px; 215px falls short
    const g = measuredAt(
      [
        [1, wide(0, 215)],
        [2, wide(215, 800)],
      ],
      1015
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const byPid = new Map(sections.map((s) => [s.element.pid, s.type]));
    expect(byPid.get(1)).not.toBe("hero");
    expect(byPid.get(2)).toBe("hero");
  });

  it("makes a header navigation only at the top with three links or a nav inside", async () => {
    const html = `<!doctype html><html><body>
      <header ${p(1)}><a href="/">Logo</a><a href="/a">A</a></header>
      <section class="intro" ${p(2)}>
        <h2>Intro</h2><p>Body</p>
      </section>
      <header class="article-header" ${p(3)}><h2>Article</h2><a href="/1">1</a><a href="/2">2</a><a href="/3">3</a></header>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 90)],
        [2, wide(90, 300)],
        [3, wide(1500, 200)],
      ],
      1800
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const byPid = new Map(sections.map((s) => [s.element.pid, s.type]));
    expect(byPid.get(1)).not.toBe("navigation");
    expect(byPid.get(3)).not.toBe("navigation");
  });

  it("merges navigation bars in the same band", async () => {
    const html = `<!doctype html><html><body>
      <div class="top-nav" ${p(1)}><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></div>
      <nav class="sub-nav" ${p(2)}><a href="/d">D</a><a href="/e">E</a></nav>
      <section class="about" ${p(3)}><h2>About</h2><p>Body</p></section>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 60)],
        [2, wide(60, 40)],
        [3, wide(100, 900)],
      ],
      1000
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    const navigation = sections.filter((s) => s.type === "navigation");
    expect(navigation).toHaveLength(1);
    expect(navigation[0]?.position.startY).toBe(0);
    expect(navigation[0]?.position.endY).toBe(100);
  });

  it("uses footer words only in the bottom 20% and gives the other footer-worded block its next type", async () => {
    const html = `<!doctype html><html><body>
      <section class="hero" ${p(1)}><h1>Title</h1></section>
      <section class="footer-recruit" ${p(2)}><h2>Join us</h2><p>&copy; 2026</p></section>
      <div class="footer-banner" ${p(3)}><a href="/r">Recruit</a></div>
      <footer ${p(4)}><p>&copy; 2026 Example</p></footer>
    </body></html>`;
    const g = measuredAt(
      [
        [1, wide(0, 1000)],
        [2, wide(1000, 1500)],
        [3, wide(2500, 200)],
        [4, wide(2700, 300)],
      ],
      3000
    );
    const sections = await detector.detect(html, { measuredGeometry: g });
    expect(sections.map((s) => s.type)).toEqual(["hero", "cta", "cta", "footer"]);
  });
});
