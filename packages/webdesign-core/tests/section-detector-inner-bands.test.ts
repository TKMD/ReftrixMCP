// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 区切りの要素が無い大きなブロックを、背景色の変化か見出し行で帯に分ける
 * （ADR-0056 Amendment 6、tracked-issues testing.md §51 (c)）。
 * SectionDetector: splits a large block that has no divider elements into bands at background
 * changes or heading rows (ADR-0056 Amendment 6, tracked-issues testing.md §51 (c)).
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import {
  INNER_BAND_MAX,
  INNER_BAND_MIN_GAP_PX,
  INNER_SPLIT_MIN_HEIGHT_RATIO,
  bandSelector,
  parseOpaqueBackground,
  splitInnerBands,
} from "../src/section-detector/candidates";
import type { MeasuredRect, SectionMeasuredGeometry } from "../src/types";

const ATTR = "data-reftrix-pid";
const WHITE = "rgb(255, 255, 255)";
const DARK = "rgb(10, 20, 30)";
const BLUE = "rgb(30, 60, 200)";

interface Box {
  pid: number;
  y: number;
  height: number;
  bg?: string;
  x?: number;
  width?: number;
  positioning?: "fixed" | "sticky";
}

function geometryOf(boxes: Box[], documentHeight: number): SectionMeasuredGeometry {
  const rects = new Map<number, MeasuredRect>();
  for (const b of boxes) {
    rects.set(b.pid, {
      x: b.x ?? 0,
      y: b.y,
      width: b.width ?? 1440,
      height: b.height,
      ...(b.bg !== undefined && { backgroundColor: b.bg }),
      ...(b.positioning !== undefined && { positioning: b.positioning }),
    });
  }
  return { pidAttribute: ATTR, rects, documentHeight, viewport: { width: 1440, height: 1080 } };
}

const detector = new SectionDetector({ enforceSingleHeroFooter: true });

/** 1 つの大きなブロック（子が積まれる）。高さ 2100 は 1080 の 1.5 倍（1620）を超える */
function stackedPage(): { html: string; geometry: SectionMeasuredGeometry } {
  const html = `<!doctype html><html><body>
    <section class="stack" ${ATTR}="1">
      <div ${ATTR}="2"><h2>First band title</h2><p>First band copy for the page.</p></div>
      <div ${ATTR}="3"><h2>Second band title</h2><p>Second band copy for the page.</p></div>
      <div ${ATTR}="4"><h2>Third band title</h2><p>Third band copy for the page.</p></div>
    </section>
  </body></html>`;
  const geometry = geometryOf(
    [
      { pid: 1, y: 0, height: 2100 },
      { pid: 2, y: 0, height: 700, bg: WHITE },
      { pid: 3, y: 700, height: 700, bg: DARK },
      { pid: 4, y: 1400, height: 700, bg: WHITE },
    ],
    6000
  );
  return { html, geometry };
}

describe("constants", () => {
  it("fixes the guard values of the plan", () => {
    expect(INNER_SPLIT_MIN_HEIGHT_RATIO).toBe(1.5);
    expect(INNER_BAND_MAX).toBe(10);
    expect(INNER_BAND_MIN_GAP_PX).toBe(48);
  });
});

describe("parseOpaqueBackground", () => {
  it("returns a normalised colour only for opaque rgb / rgba values", () => {
    expect(parseOpaqueBackground("rgb(255, 255, 255)")).toBe("255,255,255");
    expect(parseOpaqueBackground("rgba(10, 20, 30, 1)")).toBe("10,20,30");
    expect(parseOpaqueBackground("rgba(10, 20, 30, 0.97)")).toBe("10,20,30");
  });

  it("returns undefined for a non-string value instead of throwing (public API)", () => {
    for (const bad of [123, null, {}, ["rgb(1, 2, 3)"], true]) {
      expect(parseOpaqueBackground(bad as unknown as string)).toBeUndefined();
    }
  });

  it("treats transparent and translucent values as no background", () => {
    expect(parseOpaqueBackground("rgba(0, 0, 0, 0)")).toBeUndefined();
    expect(parseOpaqueBackground("rgba(10, 20, 30, 0.4)")).toBeUndefined();
    expect(parseOpaqueBackground(undefined)).toBeUndefined();
    expect(parseOpaqueBackground("transparent")).toBeUndefined();
    expect(parseOpaqueBackground("rgb(1, 2)")).toBeUndefined();
  });
});

describe("bandSelector", () => {
  it("adds a 1-based band number that is not a valid CSS selector", () => {
    expect(bandSelector("section.stack:nth-of-type(1)", 2)).toBe(
      "section.stack:nth-of-type(1)::band(2)"
    );
  });
});

describe("inner band split at background changes", () => {
  it("splits a tall block into one band per background run", async () => {
    const { html, geometry } = stackedPage();
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => [s.position.startY, s.position.endY])).toEqual([
      [0, 700],
      [700, 1400],
      [1400, 2100],
    ]);
    expect(sections.every((s) => s.position.measured === true)).toBe(true);
    expect(sections.map((s) => s.element.band)).toEqual([
      { index: 1, of: 3 },
      { index: 2, of: 3 },
      { index: 3, of: 3 },
    ]);
    // 根の番号を引き継ぐ（x / 幅は根の実測から取る）/ bands keep the root pid
    expect(sections.map((s) => s.element.pid)).toEqual([1, 1, 1]);
    expect(sections.map((s) => s.element.selector)).toEqual([
      "section.stack:nth-of-type(1)::band(1)",
      "section.stack:nth-of-type(1)::band(2)",
      "section.stack:nth-of-type(1)::band(3)",
    ]);
  });

  it("builds each band from its own child nodes only", async () => {
    const { html, geometry } = stackedPage();
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => s.content.headings.map((h) => h.text))).toEqual([
      ["First band title"],
      ["Second band title"],
      ["Third band title"],
    ]);
    expect(sections[1]?.htmlSnippet).toContain("Second band copy");
    expect(sections[1]?.htmlSnippet).not.toContain("First band copy");
    expect(sections[1]?.htmlSnippet).not.toContain("Third band copy");
  });

  it("classifies each band on its own content", async () => {
    const html = `<!doctype html><html><body>
      <section class="stack" ${ATTR}="1">
        <div ${ATTR}="2"><h2>Pricing</h2><p>Our plans start here.</p></div>
        <div ${ATTR}="3"><h2>Contact us</h2><p>Write to the team.</p></div>
      </section>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 1200, height: 1800 },
        { pid: 2, y: 1200, height: 900, bg: WHITE },
        { pid: 3, y: 2100, height: 900, bg: DARK },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => s.type)).toEqual(["pricing", "contact"]);
  });

  it("descends through a single wrapping child to the level that holds the bands", async () => {
    const html = `<!doctype html><html><body>
      <section class="stack" ${ATTR}="1"><div class="inner" ${ATTR}="5">
        <div ${ATTR}="2"><h2>Alpha</h2><p>Alpha copy for the band.</p></div>
        <div ${ATTR}="3"><h2>Beta</h2><p>Beta copy for the band.</p></div>
      </div></section>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2000 },
        { pid: 5, y: 0, height: 2000 },
        { pid: 2, y: 0, height: 1000, bg: WHITE },
        { pid: 3, y: 1000, height: 1000, bg: BLUE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => s.position.startY)).toEqual([0, 1000]);
    expect(sections.map((s) => s.content.headings[0]?.text)).toEqual(["Alpha", "Beta"]);
  });

  it("places a boundary in the middle of the gap between two bands", async () => {
    const html = `<!doctype html><html><body>
      <section class="stack" ${ATTR}="1">
        <div ${ATTR}="2"><h2>Alpha</h2><p>Alpha copy for the band.</p></div>
        <div ${ATTR}="3"><h2>Beta</h2><p>Beta copy for the band.</p></div>
      </section>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 1000, bg: WHITE },
        { pid: 3, y: 1100, height: 1000, bg: BLUE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => [s.position.startY, s.position.endY])).toEqual([
      [0, 1050],
      [1050, 2100],
    ]);
  });

  it("attaches a band shorter than a quarter of the viewport to the next band", async () => {
    const html = `<!doctype html><html><body>
      <section class="stack" ${ATTR}="1">
        <div ${ATTR}="2"><h2>Strip</h2></div>
        <div ${ATTR}="3"><h2>Beta</h2><p>Beta copy for the band.</p></div>
        <div ${ATTR}="4"><h2>Gamma</h2><p>Gamma copy for the band.</p></div>
      </section>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2000 },
        { pid: 2, y: 0, height: 200, bg: WHITE },
        { pid: 3, y: 200, height: 900, bg: DARK },
        { pid: 4, y: 1100, height: 900, bg: WHITE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => [s.position.startY, s.position.endY])).toEqual([
      [0, 1100],
      [1100, 2000],
    ]);
  });

  it("ignores translucent and transparent background differences", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 700, bg: "rgba(0, 0, 0, 0)" },
        { pid: 3, y: 700, height: 700, bg: "rgba(10, 20, 30, 0.4)" },
        { pid: 4, y: 1400, height: 700, bg: "rgba(0, 0, 0, 0)" },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.element.band).toBeUndefined();
  });

  it("does not split at a narrow coloured box inside the band", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 700, bg: "rgba(0, 0, 0, 0)" },
        { pid: 3, y: 700, height: 700, bg: DARK, width: 600, x: 420 },
        { pid: 4, y: 1400, height: 700, bg: "rgba(0, 0, 0, 0)" },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });
});

describe("inner band split at heading rows", () => {
  const FLAT = `<!doctype html><html><body>
    <section class="rows" ${ATTR}="1">
      <h2 ${ATTR}="2">Row one</h2><div ${ATTR}="3"><p>Row one copy.</p></div>
      <h2 ${ATTR}="4">Row two</h2><div ${ATTR}="5"><p>Row two copy.</p></div>
      <h2 ${ATTR}="6">Row three</h2><div ${ATTR}="7"><p>Row three copy.</p></div>
    </section>
  </body></html>`;

  it("splits at each highest-level heading that sits alone in its row", async () => {
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2600 },
        { pid: 2, y: 0, height: 100 },
        { pid: 3, y: 100, height: 700 },
        { pid: 4, y: 900, height: 100 },
        { pid: 5, y: 1000, height: 700 },
        { pid: 6, y: 1800, height: 100 },
        { pid: 7, y: 1900, height: 700 },
      ],
      6000
    );
    const sections = await detector.detect(FLAT, { measuredGeometry: geometry });
    // 境界は見出しの直前の余白（800-900 と 1700-1800）の中点 / boundaries mid-gap before headings
    expect(sections.map((s) => [s.position.startY, s.position.endY])).toEqual([
      [0, 850],
      [850, 1750],
      [1750, 2600],
    ]);
    expect(sections.map((s) => s.content.headings.map((h) => h.text))).toEqual([
      ["Row one"],
      ["Row two"],
      ["Row three"],
    ]);
  });

  it("does not split when the gap before a heading is under the minimum", async () => {
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 100 },
        { pid: 3, y: 100, height: 700 },
        { pid: 4, y: 830, height: 100 },
        { pid: 5, y: 930, height: 700 },
        { pid: 6, y: 1660, height: 100 },
        { pid: 7, y: 1760, height: 340 },
      ],
      6000
    );
    const sections = await detector.detect(FLAT, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not split a card grid whose headings sit side by side", async () => {
    const html = `<!doctype html><html><body>
      <section class="grid" ${ATTR}="1">
        <div ${ATTR}="2">
          <div ${ATTR}="10"><h3 ${ATTR}="20">Card A</h3><p>Copy.</p></div>
          <div ${ATTR}="11"><h3 ${ATTR}="21">Card B</h3><p>Copy.</p></div>
          <div ${ATTR}="12"><h3 ${ATTR}="22">Card C</h3><p>Copy.</p></div>
        </div>
        <div ${ATTR}="3">
          <div ${ATTR}="13"><h3 ${ATTR}="23">Card D</h3><p>Copy.</p></div>
          <div ${ATTR}="14"><h3 ${ATTR}="24">Card E</h3><p>Copy.</p></div>
          <div ${ATTR}="15"><h3 ${ATTR}="25">Card F</h3><p>Copy.</p></div>
        </div>
      </section>
    </body></html>`;
    const card = (pid: number, x: number, y: number): Box => ({
      pid,
      x,
      y,
      width: 460,
      height: 900,
    });
    const heading = (pid: number, x: number, y: number): Box => ({
      pid,
      x,
      y,
      width: 400,
      height: 60,
    });
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2000 },
        { pid: 2, y: 0, height: 1000 },
        { pid: 3, y: 1000, height: 1000 },
        card(10, 0, 0),
        card(11, 480, 0),
        card(12, 960, 0),
        card(13, 0, 1000),
        card(14, 480, 1000),
        card(15, 960, 1000),
        heading(20, 20, 100),
        heading(21, 500, 100),
        heading(22, 980, 100),
        heading(23, 20, 1100),
        heading(24, 500, 1100),
        heading(25, 980, 1100),
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.element.band).toBeUndefined();
  });

  it("does not split a block with its own h2 and a list of h3 items", async () => {
    const html = `<!doctype html><html><body>
      <section class="list" ${ATTR}="1">
        <h2 ${ATTR}="2">Our services</h2>
        <div ${ATTR}="3"><h3 ${ATTR}="13">Service one</h3><p>Copy one.</p></div>
        <div ${ATTR}="4"><h3 ${ATTR}="14">Service two</h3><p>Copy two.</p></div>
        <div ${ATTR}="5"><h3 ${ATTR}="15">Service three</h3><p>Copy three.</p></div>
      </section>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2400 },
        { pid: 2, y: 0, height: 120 },
        { pid: 3, y: 200, height: 600 },
        { pid: 13, y: 200, height: 60 },
        { pid: 4, y: 900, height: 600 },
        { pid: 14, y: 900, height: 60 },
        { pid: 5, y: 1600, height: 800 },
        { pid: 15, y: 1600, height: 60 },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.element.band).toBeUndefined();
  });
});

describe("inner band split guards", () => {
  it("does not split a block shorter than 1.5 viewports even at a background change", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 1500 },
        { pid: 2, y: 0, height: 500, bg: WHITE },
        { pid: 3, y: 500, height: 500, bg: DARK },
        { pid: 4, y: 1000, height: 500, bg: WHITE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not throw when a rect carries a non-string backgroundColor", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 700, bg: 7 as unknown as string },
        { pid: 3, y: 700, height: 700, bg: {} as unknown as string },
        { pid: 4, y: 1400, height: 700, bg: null as unknown as string },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not split without a measurement", async () => {
    const { html } = stackedPage();
    const sections = await detector.detect(html);
    expect(sections.every((s) => s.element.band === undefined)).toBe(true);
  });

  it("does not split when only one band results", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 700, bg: WHITE },
        { pid: 3, y: 700, height: 700, bg: WHITE },
        { pid: 4, y: 1400, height: 700, bg: WHITE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not split into more than ten bands, and splits exactly ten", () => {
    // 帯が 10 を超えるときは全体を分けない（先頭 10 だけを切り出さない）。`detect` では 2 ビューポート
    // を超えるブロックはページの wrapper として先に子へ分かれるので、関数を直接呼んで確かめる。
    // Over ten bands nothing is split (not just the first ten). `detect` splits blocks over two
    // viewports as page wrappers first, so the function is called directly.
    const stacked = (
      count: number
    ): { $: cheerio.CheerioAPI; geometry: SectionMeasuredGeometry } => {
      const kids = Array.from(
        { length: count },
        (_, i) => `<div ${ATTR}="${i + 2}"><h2>Band ${i}</h2><p>Copy ${i}.</p></div>`
      ).join("");
      // ビューポートの高さ 1080 の 25% は 270px。帯は 300px で下限を満たす
      const boxes: Box[] = [{ pid: 1, y: 0, height: count * 300 }];
      for (let i = 0; i < count; i += 1) {
        boxes.push({ pid: i + 2, y: i * 300, height: 300, bg: i % 2 === 0 ? WHITE : DARK });
      }
      return {
        $: cheerio.load(`<section class="stack" ${ATTR}="1">${kids}</section>`),
        geometry: geometryOf(boxes, 9000),
      };
    };
    const over = stacked(INNER_BAND_MAX + 1);
    expect(splitInnerBands(over.$("section"), over.$, over.geometry)).toBeNull();
    const exact = stacked(INNER_BAND_MAX);
    expect(splitInnerBands(exact.$("section"), exact.$, exact.geometry)).toHaveLength(
      INNER_BAND_MAX
    );
  });

  it("does not split side-by-side children", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 2100, bg: WHITE, width: 700 },
        { pid: 3, y: 0, height: 2100, bg: DARK, width: 700, x: 700 },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not split a block with layered sticky children", async () => {
    const { html } = stackedPage();
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2100 },
        { pid: 2, y: 0, height: 1400, bg: WHITE, positioning: "sticky" },
        { pid: 3, y: 400, height: 1400, bg: DARK },
        { pid: 4, y: 1400, height: 700, bg: WHITE },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("does not split a landmark", async () => {
    const html = `<!doctype html><html><body>
      <footer ${ATTR}="1">
        <div ${ATTR}="2"><h2>One</h2><p>First column copy.</p></div>
        <div ${ATTR}="3"><h2>Two</h2><p>Second column copy.</p></div>
      </footer>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 4000, height: 2000 },
        { pid: 2, y: 4000, height: 1000, bg: WHITE },
        { pid: 3, y: 5000, height: 1000, bg: DARK },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.type).toBe("footer");
  });
});
