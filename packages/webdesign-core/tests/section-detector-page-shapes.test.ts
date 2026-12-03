// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: development の集合に無かったページの形での分割（ADR-0056 Amendment 11、
 * tracked-issues testing.md §59）。透明なヘッダーの下の hero、header と footer に挟まれた短い本文の
 * 包み、footer の外に置いたサイトマップと著作権の行。どれも正例と負例を置く。
 * SectionDetector: segmentation on page shapes missing from the development set (ADR-0056
 * Amendment 11, tracked-issues testing.md §59): a hero under a transparent header, a short main area
 * framed by header and footer, and a sitemap and copyright row placed outside the footer. Each has
 * positive and negative cases.
 */
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import {
  FOOTER_DIRECTORY_MIN_LINKS,
  FOOTER_JOIN_MAX_GAP_PX,
} from "../src/section-detector/footer-join";
import type { MeasuredRect, SectionMeasuredGeometry } from "../src/types";

const ATTR = "data-reftrix-pid";
const VIEWPORT = { width: 1440, height: 1080 };

interface Box {
  pid: number;
  y: number;
  height: number;
  x?: number;
  width?: number;
}

function geometryOf(boxes: Box[], documentHeight: number): SectionMeasuredGeometry {
  const rects = new Map<number, MeasuredRect>();
  for (const b of boxes) {
    rects.set(b.pid, { x: b.x ?? 0, y: b.y, width: b.width ?? VIEWPORT.width, height: b.height });
  }
  return { pidAttribute: ATTR, rects, documentHeight, viewport: { ...VIEWPORT } };
}

const detector = new SectionDetector({ enforceSingleHeroFooter: true });

async function detectBands(html: string, boxes: Box[], documentHeight: number) {
  const sections = await detector.detect(html, {
    measuredGeometry: geometryOf(boxes, documentHeight),
  });
  return sections.map((s) => ({ type: s.type, band: [s.position.startY, s.position.endY] }));
}

const links = (n: number, withImage = false): string =>
  Array.from(
    { length: n },
    (_, i) => `<a href="/l${i}">${withImage ? `<img src="/i${i}.png" alt="">` : ""}Link ${i}</a>`
  ).join("");

// =========================================================================
// 透明なヘッダーの下の hero / A hero under a transparent header
// =========================================================================

describe("a header over the top of the main area", () => {
  // div#wrap > [div.site-header（h1 のロゴ、main の上端に重なる）, div.main, div.site-footer]
  // div#wrap > [div.site-header (an h1 logo, over the top of main), div.main, div.site-footer]
  const page = (extraLayer = ""): string => `<!doctype html><html><body>
    <div id="wrap" ${ATTR}="1">
      <div class="site-header" ${ATTR}="2"><h1 ${ATTR}="20">Brand</h1>${links(4)}</div>
      ${extraLayer}
      <div class="main" ${ATTR}="3">
        <div class="kv" ${ATTR}="4"><p>Key visual copy for the first view.</p></div>
        <div class="news" ${ATTR}="5"><h2 ${ATTR}="21">News</h2><p>News copy.</p></div>
        <div class="events" ${ATTR}="6"><h2 ${ATTR}="22">Events</h2><p>Event copy.</p></div>
        <div class="spots" ${ATTR}="7"><h2 ${ATTR}="23">Spots</h2><p>Spot copy.</p></div>
      </div>
      <div class="site-footer" ${ATTR}="8"><p>Copyright 2026 Example</p></div>
    </div>
  </body></html>`;
  const BOXES: Box[] = [
    { pid: 1, y: 0, height: 3800 },
    { pid: 2, y: 0, height: 120 },
    { pid: 20, y: 20, height: 60, width: 300 },
    { pid: 3, y: 0, height: 3500 },
    { pid: 4, y: 0, height: 800 },
    { pid: 5, y: 800, height: 900 },
    { pid: 21, y: 840, height: 50, width: 400 },
    { pid: 6, y: 1700, height: 900 },
    { pid: 22, y: 1740, height: 50, width: 400 },
    { pid: 7, y: 2600, height: 900 },
    { pid: 23, y: 2640, height: 50, width: 400 },
    { pid: 8, y: 3500, height: 300 },
  ];

  it("keeps the header as the navigation band and splits the main area below it", async () => {
    const bands = await detectBands(page(), BOXES, 3800);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 120],
      [0, 800],
      [800, 1700],
      [1700, 2600],
      [2600, 3500],
      [3500, 3800],
    ]);
    expect(bands[0]!.type).toBe("navigation");
    expect(bands[1]!.type).toBe("hero");
    expect(bands[5]!.type).toBe("footer");
  });

  it("still drops a decorative layer over the top of the main area (not a header)", async () => {
    const layer = `<div class="deco" ${ATTR}="9"><p>Pattern</p></div>`;
    const bands = await detectBands(page(layer), [...BOXES, { pid: 9, y: 0, height: 120 }], 3800);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 120],
      [0, 800],
      [800, 1700],
      [1700, 2600],
      [2600, 3500],
      [3500, 3800],
    ]);
  });

  it("still drops a full-screen menu overlay over the top of the main area (not a short header)", async () => {
    // 見えない全画面のメニュー（absolute、top 0、ビューポートの高さ）は landmark の語を持っていても
    // 高さが上限以上なので外す。navigation の帯にしない
    // An invisible full-screen menu (absolute, top 0, one viewport tall) carries a landmark word but
    // is at least the height cap, so it is dropped and never becomes a navigation band
    const overlay = `<div class="global-menu" ${ATTR}="9">${links(6)}</div>`;
    const bands = await detectBands(
      page(overlay),
      [...BOXES, { pid: 9, y: 0, height: VIEWPORT.height }],
      3800
    );
    expect(bands.map((b) => b.band)).toEqual([
      [0, 120],
      [0, 800],
      [800, 1700],
      [1700, 2600],
      [2600, 3500],
      [3500, 3800],
    ]);
  });

  it("keeps a wrapper whole when it has its own visible heading outside every block", async () => {
    // wrapper の直下の h2（どの子孫のブロックにも入らない）は自分の見出し
    // An h2 directly under the wrapper (in no descendant block) is its own heading
    const html = `<!doctype html><html><body>
      <div id="list" ${ATTR}="1"><h2 ${ATTR}="10">All products</h2>
        <div class="row" ${ATTR}="2"><p>Row one.</p></div>
        <div class="row" ${ATTR}="3"><p>Row two.</p></div>
      </div>
      <footer ${ATTR}="4"><p>Copyright</p></footer>
    </body></html>`;
    const bands = await detectBands(
      html,
      [
        { pid: 1, y: 0, height: 2600 },
        { pid: 10, y: 20, height: 60, width: 400 },
        { pid: 2, y: 100, height: 1200 },
        { pid: 3, y: 1300, height: 1300 },
        { pid: 4, y: 2600, height: 200 },
      ],
      2800
    );
    expect(bands.map((b) => b.band)).toEqual([
      [0, 2600],
      [2600, 2800],
    ]);
  });
});

// =========================================================================
// header と footer に挟まれた短い本文の包み / A short main area framed by header and footer
// =========================================================================

describe("a short main area framed by header and footer", () => {
  it("splits the only body child between header and footer into its stacked blocks", async () => {
    const html = `<!doctype html><html><body>
      <div id="page" ${ATTR}="1">
        <header ${ATTR}="2">${links(4)}</header>
        <div class="wrapper" ${ATTR}="3">
          <div class="slider" ${ATTR}="4"><p>Slides</p></div>
          <div class="news" ${ATTR}="5"><h2 ${ATTR}="20">World news</h2><p>News.</p></div>
          <div class="info" ${ATTR}="6"><h3 ${ATTR}="21">About us</h3><p>Info.</p></div>
          <div class="other" ${ATTR}="7"><h3 ${ATTR}="22">Finance</h3><p>Other.</p></div>
        </div>
        <footer ${ATTR}="8"><p>Copyright</p></footer>
      </div>
    </body></html>`;
    const bands = await detectBands(
      html,
      [
        { pid: 1, y: 0, height: 2600 },
        { pid: 2, y: 0, height: 150 },
        { pid: 3, y: 150, height: 1850, x: 230, width: 980 },
        { pid: 4, y: 170, height: 650, x: 230, width: 980 },
        { pid: 5, y: 870, height: 300, x: 230, width: 980 },
        { pid: 20, y: 870, height: 40, x: 230, width: 300 },
        { pid: 6, y: 1200, height: 360, x: 230, width: 980 },
        { pid: 21, y: 1205, height: 26, x: 230, width: 200 },
        { pid: 7, y: 1560, height: 390, x: 230, width: 980 },
        { pid: 22, y: 1590, height: 26, x: 230, width: 200 },
        { pid: 8, y: 2000, height: 600 },
      ],
      2600
    );
    expect(bands.map((b) => b.band)).toEqual([
      [0, 150],
      [170, 820],
      [870, 1170],
      [1200, 1560],
      [1560, 1950],
      [2000, 2600],
    ]);
  });

  it("does not descend into body children when two of them sit between header and footer", async () => {
    // 本文の子が 2 つなら本文の包みではない（短いカルーセルの kv が中へ分けられて印を失わない）
    // Two body children are not one main area (a short carousel kv is not taken apart)
    const html = `<!doctype html><html><body>
      <div id="page" ${ATTR}="1">
        <header ${ATTR}="2">${links(4)}</header>
        <div class="kv" ${ATTR}="3"><div class="track" ${ATTR}="30"><p>Slide</p></div></div>
        <div class="content" ${ATTR}="4">
          <div class="a" ${ATTR}="5"><p>Block A.</p></div>
          <div class="b" ${ATTR}="6"><p>Block B.</p></div>
        </div>
        <footer ${ATTR}="7"><p>Copyright</p></footer>
      </div>
    </body></html>`;
    const bands = await detectBands(
      html,
      [
        { pid: 1, y: 0, height: 2400 },
        { pid: 2, y: 0, height: 100 },
        { pid: 3, y: 100, height: 500 },
        { pid: 30, y: 100, height: 500 },
        { pid: 4, y: 600, height: 1300 },
        { pid: 5, y: 600, height: 650 },
        { pid: 6, y: 1250, height: 650 },
        { pid: 7, y: 1900, height: 500 },
      ],
      2400
    );
    expect(bands.map((b) => b.band)).toEqual([
      [0, 100],
      [100, 600],
      [600, 1900],
      [1900, 2400],
    ]);
  });

  it("keeps a short main area whole when it has its own heading outside its blocks", async () => {
    const html = `<!doctype html><html><body>
      <div id="page" ${ATTR}="1">
        <header ${ATTR}="2">${links(4)}</header>
        <div class="wrapper" ${ATTR}="3"><h2 ${ATTR}="20">Our services</h2>
          <div class="a" ${ATTR}="4"><p>Service A.</p></div>
          <div class="b" ${ATTR}="5"><p>Service B.</p></div>
        </div>
        <footer ${ATTR}="6"><p>Copyright</p></footer>
      </div>
    </body></html>`;
    const bands = await detectBands(
      html,
      [
        { pid: 1, y: 0, height: 2400 },
        { pid: 2, y: 0, height: 100 },
        { pid: 3, y: 100, height: 1300 },
        { pid: 20, y: 120, height: 50, width: 400 },
        { pid: 4, y: 200, height: 600 },
        { pid: 5, y: 800, height: 600 },
        { pid: 6, y: 1400, height: 1000 },
      ],
      2400
    );
    expect(bands.map((b) => b.band)).toEqual([
      [0, 100],
      [100, 1400],
      [1400, 2400],
    ]);
  });
});

// =========================================================================
// footer の外のサイトマップと著作権の行 / Sitemap and copyright outside the footer
// =========================================================================

describe("bands next to the footer", () => {
  const page = (above: string, below = ""): string => `<!doctype html><html><body>
    <section class="hero" ${ATTR}="1"><h1>Welcome</h1><p>Lead.</p></section>
    <section class="feature" ${ATTR}="2"><h2>Features</h2><p>Copy.</p></section>
    ${above}
    <footer ${ATTR}="4"><p>Copyright 2026 Example Inc.</p></footer>
    ${below}
  </body></html>`;
  const base = (aboveY: number, aboveH: number): Box[] => [
    { pid: 1, y: 0, height: 900 },
    { pid: 2, y: 900, height: 900 },
    { pid: 3, y: aboveY, height: aboveH },
    { pid: 4, y: 2400, height: 150 },
  ];
  const sitemap = `<div class="links" ${ATTR}="3">${links(FOOTER_DIRECTORY_MIN_LINKS + 4)}</div>`;
  const copyright = `<div class="copy" ${ATTR}="5"><p>(c) 2026 Example Inc. All rights reserved.</p></div>`;

  it("joins a link directory directly above the footer and a copyright row after it", async () => {
    const bands = await detectBands(
      page(sitemap, copyright),
      [...base(1800, 600), { pid: 5, y: 2560, height: 40 }],
      2600
    );
    expect(bands).toEqual([
      { type: "hero", band: [0, 900] },
      { type: "feature", band: [900, 1800] },
      { type: "footer", band: [1800, 2600] },
    ]);
  });

  it("joins a sitemap whose columns carry headings of the same level", async () => {
    const column = (title: string, from: number): string =>
      `<div><h3>${title}</h3>${links(8).replace(/\/l(\d)/g, `/c${from}-$1`)}</div>`;
    const columns = `<div class="links" ${ATTR}="3">${column("Products", 1)}${column("Company", 2)}${column("Support", 3)}</div>`;
    const bands = await detectBands(page(columns), base(1800, 600), 2550);
    expect(bands).toEqual([
      { type: "hero", band: [0, 900] },
      { type: "feature", band: [900, 1800] },
      { type: "footer", band: [1800, 2550] },
    ]);
  });

  it("keeps a titled band of many text links above the footer (news, related links)", async () => {
    const news = `<div class="links" ${ATTR}="3"><h2>Popular articles</h2>${links(FOOTER_DIRECTORY_MIN_LINKS + 4)}</div>`;
    const bands = await detectBands(page(news), base(1800, 600), 2550);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 900],
      [900, 1800],
      [1800, 2400],
      [2400, 2550],
    ]);
  });

  it("keeps a call-to-action band with few links above the footer", async () => {
    const cta = `<div class="links" ${ATTR}="3"><h2>Contact us</h2>${links(2)}</div>`;
    const bands = await detectBands(page(cta), base(1800, 600), 2550);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 900],
      [900, 1800],
      [1800, 2400],
      [2400, 2550],
    ]);
  });

  it("keeps an image link grid above the footer (images, not a directory)", async () => {
    const grid = `<div class="links" ${ATTR}="3">${links(FOOTER_DIRECTORY_MIN_LINKS + 4, true)}</div>`;
    const bands = await detectBands(page(grid), base(1800, 600), 2550);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 900],
      [900, 1800],
      [1800, 2400],
      [2400, 2550],
    ]);
  });

  it("keeps a link directory separated from the footer by more than the join gap", async () => {
    const gapTop = 2400 - FOOTER_JOIN_MAX_GAP_PX - 1 - 500;
    const bands = await detectBands(page(sitemap), base(gapTop, 500), 2550);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 900],
      [900, 1800],
      [gapTop, gapTop + 500],
      [2400, 2550],
    ]);
  });

  it("keeps a short band that sits far below the footer", async () => {
    const cta = `<div class="links" ${ATTR}="3"><h2>Contact us</h2>${links(2)}</div>`;
    const farTop = 2550 + FOOTER_JOIN_MAX_GAP_PX + 1;
    const bands = await detectBands(
      page(cta, copyright),
      [...base(1800, 600), { pid: 5, y: farTop, height: 40 }],
      farTop + 40
    );
    expect(bands.map((b) => b.band)).toContainEqual([2400, 2550]);
    expect(bands.map((b) => b.band)).toContainEqual([farTop, farTop + 40]);
  });

  it("keeps a band after the footer that has a heading or is tall", async () => {
    const cta = `<div class="links" ${ATTR}="3"><h2>Contact us</h2>${links(2)}</div>`;
    const titled = `<div class="after" ${ATTR}="5"><h2>Newsletter</h2><p>Sign up.</p></div>`;
    const titledBands = await detectBands(
      page(cta, titled),
      [...base(1800, 600), { pid: 5, y: 2550, height: 100 }],
      2650
    );
    expect(titledBands.map((b) => b.band)).toContainEqual([2550, 2650]);
    const tall = `<div class="after" ${ATTR}="5"><p>Large closing banner copy.</p></div>`;
    const tallBands = await detectBands(
      page(cta, tall),
      [...base(1800, 600), { pid: 5, y: 2550, height: 400 }],
      2950
    );
    expect(tallBands.map((b) => b.band)).toContainEqual([2550, 2950]);
  });
});
