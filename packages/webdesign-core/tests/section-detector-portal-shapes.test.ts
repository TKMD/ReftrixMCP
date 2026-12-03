// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: v6 の分割の判定で崩れたページの形（ADR-0056 Amendment 12、tracked-issues
 * testing.md §59）。上端に固定した div のヘッダー、ページの footer を含む短い包み、横に並ぶ子の行で
 * 組んだポータルの本文。どれも正例と負例を置き、正例は変更前の検出器で失敗する。
 * SectionDetector: page shapes that broke segmentation in the v6 judgement (ADR-0056 Amendment 12,
 * tracked-issues testing.md §59): a header div fixed to the top, a short wrapper that holds the page
 * footer, and a portal body built from rows of side-by-side children. Each has positive and
 * negative cases; the positive ones fail on the detector before the change.
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import {
  INNER_BAND_MIN_GAP_PX,
  collectVisualBlocks,
  rectOf,
  splitInnerBands,
} from "../src/section-detector/candidates";
import type { MeasuredRect, SectionMeasuredGeometry } from "../src/types";

const ATTR = "data-reftrix-pid";
const VIEWPORT = { width: 1440, height: 1080 };

interface Box {
  pid: number;
  y: number;
  height: number;
  x?: number;
  width?: number;
  fixed?: boolean;
}

function geometryOf(boxes: Box[], documentHeight: number): SectionMeasuredGeometry {
  const rects = new Map<number, MeasuredRect>();
  for (const b of boxes) {
    rects.set(b.pid, {
      x: b.x ?? 0,
      y: b.y,
      width: b.width ?? VIEWPORT.width,
      height: b.height,
      ...(b.fixed === true && { positioning: "fixed" as const }),
    });
  }
  return { pidAttribute: ATTR, rects, documentHeight, viewport: { ...VIEWPORT } };
}

const detector = new SectionDetector({ enforceSingleHeroFooter: true });

async function detectBands(
  html: string,
  boxes: Box[],
  documentHeight: number
): Promise<Array<{ type: string; band: [number, number] }>> {
  const sections = await detector.detect(html, {
    measuredGeometry: geometryOf(boxes, documentHeight),
  });
  return sections.map((s) => ({ type: s.type, band: [s.position.startY, s.position.endY] }));
}

/** 視覚的なブロックの y の範囲 / The y-ranges of the visual blocks */
function blockBands(html: string, boxes: Box[], documentHeight: number): Array<[number, number]> {
  const $ = cheerio.load(html);
  const geometry = geometryOf(boxes, documentHeight);
  return collectVisualBlocks($, geometry).map(($el) => {
    const r = rectOf($el, geometry)!;
    return [r.y, r.y + r.height];
  });
}

const links = (n: number): string =>
  Array.from({ length: n }, (_, i) => `<a href="/l${i}">Link ${i}</a>`).join("");

// =========================================================================
// 上端に固定した div のヘッダー / A header div fixed to the top
// =========================================================================

describe("a short navigation bar fixed to the top", () => {
  // div#wrap > [div#site_header（fixed、h1 のロゴ）, div.kv, div.news, div.about, div.site-foot]
  // div#wrap > [div#site_header (fixed, an h1 logo), div.kv, div.news, div.about, div.site-foot]
  const page = (bar: string): string => `<!doctype html><html><body>
    <div id="wrap" ${ATTR}="1">
      ${bar}
      <div class="kv" ${ATTR}="3"><p>Key visual copy for the first view.</p></div>
      <div class="news" ${ATTR}="4"><h2 ${ATTR}="21">News</h2><p>News copy.</p></div>
      <div class="about" ${ATTR}="5"><h2 ${ATTR}="22">About us</h2><p>About copy.</p></div>
      <div class="site-foot" ${ATTR}="6"><p>Copyright 2026 Example</p></div>
    </div>
  </body></html>`;
  const header = `<div id="site_header" ${ATTR}="2"><h1 ${ATTR}="20">Brand</h1>${links(5)}</div>`;
  const BASE: Box[] = [
    { pid: 1, y: 0, height: 3100 },
    { pid: 3, y: 100, height: 800 },
    { pid: 4, y: 1100, height: 900 },
    { pid: 21, y: 1140, height: 50, width: 400 },
    { pid: 5, y: 2000, height: 800 },
    { pid: 22, y: 2040, height: 50, width: 400 },
    { pid: 6, y: 2800, height: 300 },
  ];
  const HEADER: Box[] = [
    { pid: 2, y: 0, height: 100, fixed: true },
    { pid: 20, y: 20, height: 60, width: 300, fixed: true },
  ];

  it("collects the fixed header as a block, so its h1 is no own heading of the wrapper", () => {
    // 変更前は固定のヘッダーを飛ばし、その h1 が包みの自分の見出しになって包みが 1 つに残った
    // Before, the fixed header was skipped and its h1 kept the wrapper whole as its own heading
    expect(blockBands(page(header), [...BASE, ...HEADER], 3100)).toEqual([
      [0, 100],
      [100, 900],
      [1100, 2000],
      [2000, 2800],
      [2800, 3100],
    ]);
  });

  it("emits the fixed header div as the navigation band", async () => {
    const bands = await detectBands(page(header), [...BASE, ...HEADER], 3100);
    expect(bands[0]).toEqual({ type: "navigation", band: [0, 100] });
    expect(bands.map((b) => b.band)).toContainEqual([1100, 2000]);
  });

  it("does not collect a fixed full-screen menu (at least a quarter of the viewport tall)", () => {
    const menu = `<div class="global-menu" ${ATTR}="2">${links(8)}</div>`;
    const boxes = [...BASE, { pid: 2, y: 0, height: VIEWPORT.height, fixed: true }];
    expect(blockBands(page(menu), boxes, 3100)).toEqual([
      [100, 900],
      [1100, 2000],
      [2000, 2800],
      [2800, 3100],
    ]);
  });

  it("does not collect a fixed navigation bar at the bottom of the first view", () => {
    // 1 画面目の下端に固定した帯（余白 900-1100 の上）は上端の帯ではない
    // A bar fixed at the bottom of the first view (over the 900-1100 gap) is no top bar
    const bottomBar = `<div class="nav-bar" ${ATTR}="2">${links(4)}</div>`;
    const boxes = [...BASE, { pid: 2, y: 1000, height: 80, fixed: true }];
    expect(blockBands(page(bottomBar), boxes, 3100)).toEqual([
      [100, 900],
      [1100, 2000],
      [2000, 2800],
      [2800, 3100],
    ]);
  });

  it("does not collect a fixed top strip without navigation words", () => {
    const strip = `<div class="promo-strip" ${ATTR}="2"><p>Free shipping this week</p></div>`;
    const boxes = [...BASE, { pid: 2, y: 0, height: 60, fixed: true }];
    expect(blockBands(page(strip), boxes, 3100)).toEqual([
      [100, 900],
      [1100, 2000],
      [2000, 2800],
      [2800, 3100],
    ]);
  });
});

// =========================================================================
// ページの footer を含む短い包み / A short wrapper holding the page footer
// =========================================================================

describe("a wrapper that closes with the page footer", () => {
  // body > [header, div.kv, div.container > [div.news, div.products, div#<last>]]
  const page = (lastId: string, lastClass = ""): string => `<!doctype html><html><body>
    <header ${ATTR}="1">${links(4)}</header>
    <div class="kv" ${ATTR}="2"><p>Key visual copy for the first view.</p></div>
    <div class="container" ${ATTR}="3">
      <div class="news" ${ATTR}="4"><h2 ${ATTR}="20">News</h2><p>News copy.</p></div>
      <div class="products" ${ATTR}="5"><h2 ${ATTR}="21">Products</h2><p>Product copy.</p></div>
      <div id="${lastId}" class="${lastClass}" ${ATTR}="6"><p>Copyright 2026 Example</p>${links(5)}</div>
    </div>
  </body></html>`;
  // 包みは 1,500px（ビューポートの 2 倍 2,160px にも文書の 90% 1,890px にも届かない）
  // The wrapper is 1,500px (under two viewports, 2,160px, and under 90% of the document, 1,890px)
  const BOXES: Box[] = [
    { pid: 1, y: 0, height: 100 },
    { pid: 2, y: 100, height: 500 },
    { pid: 3, y: 600, height: 1500 },
    { pid: 4, y: 600, height: 600 },
    { pid: 20, y: 620, height: 40, width: 400 },
    { pid: 5, y: 1250, height: 650 },
    { pid: 21, y: 1270, height: 40, width: 400 },
    { pid: 6, y: 1900, height: 200 },
  ];

  it("splits the wrapper when its lowest child is the footer at the document bottom", async () => {
    const bands = await detectBands(page("footer"), BOXES, 2100);
    expect(bands.map((b) => b.band)).toEqual([
      [0, 100],
      [100, 600],
      [600, 1200],
      [1250, 1900],
      [1900, 2100],
    ]);
    expect(bands[4]!.type).toBe("footer");
  });

  it("keeps a block whole when its footer-named row is not at the document bottom", async () => {
    // 一覧の「もっと見る」の行（news-footer）は文書の下端に無いので、ページの footer ではない
    // A "more" row (news-footer) away from the document bottom is not the page footer
    const html = page("more", "news-footer");
    const boxes = [...BOXES.filter((b) => b.pid < 7)];
    const bands = await detectBands(html, boxes, 2600);
    expect(bands.map((b) => b.band)).toContainEqual([600, 2100]);
  });

  it("keeps a block whole when its lowest child at the document bottom is not a footer", async () => {
    const bands = await detectBands(page("closing", "banner-area"), BOXES, 2100);
    expect(bands.map((b) => b.band)).toContainEqual([600, 2100]);
  });
});

// =========================================================================
// 横に並ぶ子の行で組んだポータル / A portal body built from rows of side-by-side children
// =========================================================================

describe("rows of side-by-side children", () => {
  // 帯の間の余白は 20px（INNER_BAND_MIN_GAP_PX 未満）。見出しの行は行の区切りで確かめる
  // Bands are 20px apart (under INNER_BAND_MIN_GAP_PX); the row break confirms the heading rows
  const portal = `<!doctype html><html><body>
    <div class="portal" ${ATTR}="1">
      <div class="what" ${ATTR}="2"><h2 ${ATTR}="30">When you need</h2>${links(6)}</div>
      <div class="notice" ${ATTR}="3"><h2 ${ATTR}="31">Notices</h2><p>Notice copy.</p></div>
      <div class="dam" ${ATTR}="4"><h2 ${ATTR}="32">Dam level</h2><p>46.5%</p></div>
      <div class="service" ${ATTR}="5"><h2 ${ATTR}="33">Services</h2><p>Apply online.</p></div>
      <div class="living" ${ATTR}="6"><h2 ${ATTR}="34">Living</h2><p>Safety and transport.</p></div>
      <a class="more" href="/new" ${ATTR}="7">All updates</a>
      <h2 class="tl-info" ${ATTR}="8">What's new</h2>
      <div class="card" ${ATTR}="9"><h3 ${ATTR}="35">Procedures</h3><p>Card copy.</p></div>
      <div class="card" ${ATTR}="10"><h3 ${ATTR}="36">Education</h3><p>Card copy.</p></div>
      <div class="card" ${ATTR}="11"><h3 ${ATTR}="37">Health</h3><p>Card copy.</p></div>
    </div>
  </body></html>`;
  const BOXES: Box[] = [
    { pid: 1, y: 0, height: 1800 },
    { pid: 2, y: 0, height: 320 },
    { pid: 30, y: 0, height: 30, width: 400 },
    { pid: 3, y: 340, height: 360, width: 940 },
    { pid: 31, y: 340, height: 30, width: 400 },
    { pid: 4, y: 340, height: 300, x: 980, width: 460 },
    { pid: 32, y: 340, height: 30, x: 980, width: 400 },
    { pid: 5, y: 720, height: 320, width: 700 },
    { pid: 33, y: 720, height: 30, width: 400 },
    { pid: 6, y: 720, height: 320, x: 740, width: 700 },
    { pid: 34, y: 720, height: 30, x: 740, width: 400 },
    { pid: 7, y: 1060, height: 30, x: 1240, width: 200 },
    { pid: 8, y: 1060, height: 30, width: 1200 },
    { pid: 9, y: 1110, height: 690, width: 460 },
    { pid: 35, y: 1130, height: 30, width: 400 },
    { pid: 10, y: 1110, height: 690, x: 490, width: 460 },
    { pid: 36, y: 1130, height: 30, x: 490, width: 400 },
    { pid: 11, y: 1110, height: 690, x: 980, width: 460 },
    { pid: 37, y: 1130, height: 30, x: 980, width: 400 },
  ];

  const split = (html: string, boxes: Box[]): ReturnType<typeof splitInnerBands> => {
    const $ = cheerio.load(html);
    return splitInnerBands($(".portal").first(), $, geometryOf(boxes, 1800));
  };

  it("cuts at the row of each top-level heading, even with under 48px between rows", () => {
    expect(INNER_BAND_MIN_GAP_PX).toBeGreaterThan(20);
    const bands = split(portal, BOXES);
    expect(bands?.map((b) => [b.startY, b.endY])).toEqual([
      [0, 330],
      [330, 710],
      [710, 1050],
      [1050, 1800],
    ]);
    // 行の帯は行の子をすべて持つ（横に並ぶ 2 つ）/ A row band holds every member (two side by side)
    const classes = bands![1]!.nodes.map((n) =>
      cheerio
        .load("")(n as never)
        .attr("class")
    );
    expect(classes).toEqual(["notice", "dam"]);
  });

  it("does not split a grid of card titles without a full-width titled row", () => {
    // どの行もカードが横に並ぶ（h3 だけ）。行ごとの見出しはカードの題名で、セクションの題名ではない
    // Every row is cards side by side (h3 only): the row headings are card titles, not section titles
    const grid = `<!doctype html><html><body>
      <div class="portal" ${ATTR}="1">
        ${[2, 3, 4, 5, 6, 7]
          .map(
            (p) => `<div class="card" ${ATTR}="${p}"><h3 ${ATTR}="${p + 30}">Card ${p}</h3></div>`
          )
          .join("")}
      </div>
    </body></html>`;
    const boxes: Box[] = [{ pid: 1, y: 0, height: 1800 }];
    [2, 3, 4, 5, 6, 7].forEach((p, i) => {
      const y = i < 3 ? 0 : 900;
      const x = (i % 3) * 490;
      boxes.push({ pid: p, y, height: 880, x, width: 460 });
      boxes.push({ pid: p + 30, y: y + 20, height: 30, x, width: 400 });
    });
    expect(split(grid, boxes)).toBeNull();
  });

  it("does not split rows when the only full-width row has no heading", () => {
    // 幅いっぱいの行（画像の帯）に見出しが無い / The full-width row (an image strip) has no heading
    const html = portal.replace(
      `<h2 ${ATTR}="30">When you need</h2>${links(6)}`,
      `<img src="/strip.png" alt="">`
    );
    expect(
      split(
        html,
        BOXES.filter((b) => b.pid !== 30)
      )
    ).toBeNull();
  });

  it("still groups cells whose edges overlap by 1px (measurement rounding)", () => {
    // ダムの状況のセルがお知らせのセルに 1px 重なる（丸め）。重ねた層とみなさない
    // The reservoir cell overlaps the notice cell by 1px (rounding); not a layer
    const boxes = BOXES.map((b) => (b.pid === 4 ? { ...b, x: 939, width: 501 } : b));
    expect(split(portal, boxes)?.map((b) => [b.startY, b.endY])).toEqual([
      [0, 330],
      [330, 710],
      [710, 1050],
      [1050, 1800],
    ]);
  });
});

describe("rows of side-by-side children: grids and gaps (TDA M-1 / M-2)", () => {
  /** 子の並び（見出しは子の上端の h2）を作る / Children, each with an h2 at its top */
  interface Cell {
    pid: number;
    y: number;
    height: number;
    x?: number;
    width?: number;
  }
  const build = (cells: Cell[], height: number): { html: string; boxes: Box[] } => {
    const html = `<!doctype html><html><body><div class="level" ${ATTR}="1">${cells
      .map(
        (c) =>
          `<div class="c${c.pid}" ${ATTR}="${c.pid}"><h2 ${ATTR}="${c.pid + 100}">Title ${c.pid}</h2><p>Copy.</p></div>`
      )
      .join("")}</div></body></html>`;
    const boxes: Box[] = [{ pid: 1, y: 0, height }];
    for (const c of cells) {
      boxes.push({ ...c });
      boxes.push({ pid: c.pid + 100, y: c.y, height: 30, x: c.x ?? 0, width: 300 });
    }
    return { html, boxes };
  };
  const split = (cells: Cell[], height: number): Array<[number, number]> | null => {
    const { html, boxes } = build(cells, height);
    const $ = cheerio.load(html);
    const bands = splitInnerBands($(".level").first(), $, geometryOf(boxes, height));
    return bands ? bands.map((b) => [b.startY, b.endY]) : null;
  };
  const cardRow = (firstPid: number, y: number, count: number, width: number): Cell[] =>
    Array.from({ length: count }, (_, i) => ({
      pid: firstPid + i,
      y,
      height: 600,
      x: i * (width + 30),
      width,
    }));

  it("never cuts a grid of card titles between its rows (same-shape rows)", () => {
    // 幅いっぱいの h2「Products」、h2 の題名のカード 3 つの行が 2 つ（間 20px）、幅いっぱいの h2「News」。
    // 格子の行の間では分けない（Products の題名と格子は 1 つの帯、News は別の帯）
    // Full-width h2 "Products", two rows of three h2-titled cards 20px apart, full-width h2 "News".
    // The grid is never cut between its rows (Products title and grid are one band, News another)
    const cells: Cell[] = [
      { pid: 2, y: 0, height: 100 },
      ...cardRow(3, 120, 3, 460),
      ...cardRow(6, 740, 3, 460),
      { pid: 9, y: 1360, height: 840 },
    ];
    expect(split(cells, 2200)).toEqual([
      [0, 1350],
      [1350, 2200],
    ]);
  });

  it("keeps the 48px floor between two plain children next to no row", () => {
    // 幅いっぱいの題名・2 つ並ぶ行・幅いっぱいの子 X・20px 後の幅いっぱいの子 Y。
    // X と Y の間は行の区切りではないので、余白 20px では分けない
    // Full-width title, a row of two, full-width X, then full-width Y 20px later. X / Y is no row
    // break, so 20px of whitespace does not cut
    const cells: Cell[] = [
      { pid: 2, y: 0, height: 320 },
      { pid: 3, y: 340, height: 340, width: 700 },
      { pid: 4, y: 340, height: 340, x: 740, width: 700 },
      { pid: 5, y: 700, height: 400 },
      { pid: 6, y: 1120, height: 580 },
    ];
    expect(split(cells, 1700)).toEqual([
      [0, 330],
      [330, 690],
      [690, 1700],
    ]);
  });

  it("does not split rows titled only by a centred narrow block (not full width)", () => {
    // 幅 600px の中央寄せの題名の後に、2 つと 3 つのカードの行。幅いっぱいの題名の行は無い
    // A centred 600px title block, then rows of two and three cards; no full-width titled row
    const cells: Cell[] = [
      { pid: 2, y: 0, height: 100, x: 420, width: 600 },
      ...cardRow(3, 120, 2, 700),
      ...cardRow(5, 740, 3, 460),
    ];
    expect(split(cells, 1700)).toBeNull();
  });
});

// =========================================================================
// 背景の装飾の層 / A decorative background layer
// =========================================================================

describe("a content-less layer over a band", () => {
  // 3 つの帯（余白 60px、h2）の 2 つ目に、中身の無い背景の層（幅いっぱい）が重なる
  // A content-less full-width background layer lies over the second of three bands (60px apart, h2)
  const page = (layer: string): string => `<!doctype html><html><body>
    <div class="main" ${ATTR}="1">
      <div class="news" ${ATTR}="2"><h2 ${ATTR}="20">News</h2><p>News copy.</p></div>
      ${layer}
      <div class="products" ${ATTR}="4"><h2 ${ATTR}="21">Products</h2><p>Product copy.</p></div>
      <div class="picks" ${ATTR}="5"><h2 ${ATTR}="22">Recommended</h2><p>Pick copy.</p></div>
    </div>
  </body></html>`;
  const BOXES: Box[] = [
    { pid: 1, y: 0, height: 1800 },
    { pid: 2, y: 0, height: 540 },
    { pid: 20, y: 0, height: 40, width: 400 },
    { pid: 3, y: 620, height: 600 },
    { pid: 4, y: 600, height: 560, x: 200, width: 1040 },
    { pid: 21, y: 600, height: 40, x: 200, width: 400 },
    { pid: 5, y: 1220, height: 580 },
    { pid: 22, y: 1220, height: 40, width: 400 },
  ];
  const split = (html: string): ReturnType<typeof splitInnerBands> => {
    const $ = cheerio.load(html);
    return splitInnerBands($(".main").first(), $, geometryOf(BOXES, 1800));
  };

  it("drops the empty layer, so the bands still split at the heading rows", () => {
    const bands = split(page(`<div class="product-bg" ${ATTR}="3"></div>`));
    expect(bands?.map((b) => [b.startY, b.endY])).toEqual([
      [0, 570],
      [570, 1190],
      [1190, 1800],
    ]);
  });

  it("keeps a layer that has content, so the layered block is not split", () => {
    // 文字のある重なり（重ねて見せる構成）は層として外さず、行にもまとめない
    // An overlapping child with text (a layered composition) is neither dropped nor grouped
    expect(split(page(`<div class="overlay" ${ATTR}="3"><p>Overlay copy</p></div>`))).toBeNull();
  });
});
