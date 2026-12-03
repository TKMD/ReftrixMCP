// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionDetector: 帯への分割を、視覚的なブロックを包む候補（`main` など）にも適用し、ページの題名の
 * h1 を 1 つだけ持つページでは次のレベルの見出し行で分ける（ADR-0056 Amendment 7、tracked-issues
 * testing.md §51 (g)）。
 * SectionDetector: the band split also applies to a candidate that wraps a visual block (`main`
 * etc.), and on a page with a single title h1 the next heading level makes the rows (ADR-0056
 * Amendment 7, tracked-issues testing.md §51 (g)).
 */
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import type { MeasuredRect, SectionMeasuredGeometry } from "../src/types";

const ATTR = "data-reftrix-pid";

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
    rects.set(b.pid, { x: b.x ?? 0, y: b.y, width: b.width ?? 1440, height: b.height });
  }
  return { pidAttribute: ATTR, rects, documentHeight, viewport: { width: 1440, height: 1080 } };
}

const detector = new SectionDetector({ enforceSingleHeroFooter: true });
const bands = (sections: Awaited<ReturnType<SectionDetector["detect"]>>): Array<[number, number]> =>
  sections.map((s) => [s.position.startY, s.position.endY]);

describe("flat heading rows inside a wrapper candidate", () => {
  // main > div > div: 見出しと中身が同じ階層に並ぶ（見出しは子の外にある）。内側の div が視覚的な
  // ブロックで、外側の main が候補として残る
  // main > div > div: headings and their content are siblings (the headings are outside the
  // kids). The inner div is the visual block and the outer main stays the candidate.
  const FLAT = `<!doctype html><html><body>
    <main ${ATTR}="1"><div ${ATTR}="2"><div class="inner" ${ATTR}="3">
      <h2 ${ATTR}="10">Products</h2><ul ${ATTR}="11"><li>Sensors</li><li>Meters</li></ul>
      <h2 ${ATTR}="12">News</h2><ul ${ATTR}="13"><li>One</li><li>Two</li></ul>
      <h2 ${ATTR}="14">Topics</h2><div ${ATTR}="15"><p>Topic copy.</p></div>
      <h2 ${ATTR}="16">Support</h2><div ${ATTR}="17"><p>Support copy.</p></div>
    </div></div></main>
  </body></html>`;
  const FLAT_BOXES: Box[] = [
    { pid: 1, y: 0, height: 3600 },
    { pid: 2, y: 0, height: 3600 },
    { pid: 3, y: 0, height: 3600 },
    { pid: 10, y: 0, height: 80 },
    { pid: 11, y: 120, height: 700 },
    { pid: 12, y: 900, height: 80 },
    { pid: 13, y: 1020, height: 700 },
    { pid: 14, y: 1800, height: 80 },
    { pid: 15, y: 1920, height: 700 },
    { pid: 16, y: 2700, height: 80 },
    { pid: 17, y: 2820, height: 780 },
  ];

  it("splits a wrapper candidate at each heading row", async () => {
    const sections = await detector.detect(FLAT, {
      measuredGeometry: geometryOf(FLAT_BOXES, 6000),
    });
    expect(bands(sections)).toEqual([
      [0, 860],
      [860, 1760],
      [1760, 2660],
      [2660, 3600],
    ]);
    expect(sections.map((s) => s.content.headings.map((h) => h.text))).toEqual([
      ["Products"],
      ["News"],
      ["Topics"],
      ["Support"],
    ]);
  });

  it("does not split when the gap before the headings is under the minimum", async () => {
    // 見出しの直前の余白が 48px 未満なら分けない（余白は確認条件）
    const tight = FLAT_BOXES.map((b) => {
      if (b.pid === 12) return { ...b, y: 830 };
      if (b.pid === 14) return { ...b, y: 1660 };
      if (b.pid === 16) return { ...b, y: 2490 };
      return b;
    });
    const sections = await detector.detect(FLAT, { measuredGeometry: geometryOf(tight, 6000) });
    expect(sections).toHaveLength(1);
  });
});

describe("spacers before a heading", () => {
  const spacerPage = (spacerBody: string): string => `<!doctype html><html><body>
    <section class="rows" ${ATTR}="1">
      <h2 ${ATTR}="2">Row one</h2><div ${ATTR}="3"><p>Row one copy.</p></div>
      <div ${ATTR}="4">${spacerBody}</div>
      <h2 ${ATTR}="5">Row two</h2><div ${ATTR}="6"><p>Row two copy.</p></div>
    </section>
  </body></html>`;
  const BOXES_SP: Box[] = [
    { pid: 1, y: 0, height: 2000 },
    { pid: 2, y: 0, height: 100 },
    { pid: 3, y: 100, height: 700 },
    { pid: 4, y: 899, height: 1 },
    { pid: 5, y: 900, height: 100 },
    { pid: 6, y: 1000, height: 1000 },
  ];

  it("measures the whitespace past an empty 1px spacer", async () => {
    const sections = await detector.detect(spacerPage(""), {
      measuredGeometry: geometryOf(BOXES_SP, 6000),
    });
    expect(sections).toHaveLength(2);
  });

  it("counts a 1px child that holds text as content, not as a spacer", async () => {
    const sections = await detector.detect(spacerPage("note"), {
      measuredGeometry: geometryOf(BOXES_SP, 6000),
    });
    expect(sections).toHaveLength(1);
  });
});

describe("a single title h1 and h2 sections", () => {
  // 題名の h1 は 1 つだけ（ヒーローの中）。見出しは h2 の行が続く
  // One title h1 (in the hero); the headings are a run of h2 rows
  const TITLED = `<!doctype html><html><body>
    <main ${ATTR}="1"><div class="root" ${ATTR}="2">
      <div class="hero" ${ATTR}="3"><h1 ${ATTR}="30">Product title</h1><p>Lead copy.</p></div>
      <h2 ${ATTR}="4">A new species of tool</h2>
      <div class="benefits" ${ATTR}="5"><p>Benefits copy.</p></div>
      <section ${ATTR}="6"><div ${ATTR}="60"><h2 ${ATTR}="61">Intake</h2><p>Intake copy.</p></div></section>
      <section ${ATTR}="7"><div ${ATTR}="70"><h2 ${ATTR}="71">Planning</h2><p>Planning copy.</p></div></section>
    </div></main>
  </body></html>`;
  const BOXES: Box[] = [
    { pid: 1, y: 0, height: 4600 },
    { pid: 2, y: 0, height: 4600 },
    { pid: 3, y: 0, height: 900 },
    { pid: 30, y: 200, height: 120 },
    { pid: 4, y: 1000, height: 100 },
    { pid: 5, y: 1100, height: 800 },
    { pid: 6, y: 2000, height: 1200 },
    { pid: 60, y: 2000, height: 252 },
    { pid: 61, y: 2100, height: 80 },
    { pid: 7, y: 3300, height: 1300 },
    { pid: 70, y: 3300, height: 252 },
    { pid: 71, y: 3400, height: 80 },
  ];

  it("splits the hero off and then at each h2 row", async () => {
    const sections = await detector.detect(TITLED, {
      measuredGeometry: geometryOf(BOXES, 6000),
    });
    expect(bands(sections)).toEqual([
      [0, 950],
      [950, 1950],
      [1950, 3250],
      [3250, 4600],
    ]);
    expect(sections.map((s) => s.content.headings.map((h) => h.text))).toEqual([
      ["Product title"],
      ["A new species of tool"],
      ["Intake"],
      ["Planning"],
    ]);
  });

  it("does not split a list with the title h1, its own h2 and h3 items", async () => {
    const list = `<!doctype html><html><body>
      <main ${ATTR}="1"><div ${ATTR}="2">
        <h1 ${ATTR}="10">Our services</h1>
        <h2 ${ATTR}="11">What we do</h2>
        <div ${ATTR}="3"><h3 ${ATTR}="13">Service one</h3><p>Copy one.</p></div>
        <div ${ATTR}="4"><h3 ${ATTR}="14">Service two</h3><p>Copy two.</p></div>
        <div ${ATTR}="5"><h3 ${ATTR}="15">Service three</h3><p>Copy three.</p></div>
      </div></main>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 2800 },
        { pid: 2, y: 0, height: 2800 },
        { pid: 10, y: 0, height: 100 },
        { pid: 11, y: 160, height: 80 },
        { pid: 3, y: 300, height: 700 },
        { pid: 13, y: 300, height: 60 },
        { pid: 4, y: 1100, height: 700 },
        { pid: 14, y: 1100, height: 60 },
        { pid: 5, y: 1900, height: 900 },
        { pid: 15, y: 1900, height: 60 },
      ],
      6000
    );
    const sections = await detector.detect(list, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.element.band).toBeUndefined();
  });

  it("does not cut a list of short article cards under the title h1", async () => {
    // h1 の下に、h2 の見出しを持つ 300px のカードが並ぶ一覧は、カードごとの帯に刻まない
    const cards = `<!doctype html><html><body>
      <main ${ATTR}="1"><div ${ATTR}="2">
        <h1 ${ATTR}="10">Blog</h1>
        <article ${ATTR}="3"><h2 ${ATTR}="13">Post one</h2><p>Summary one.</p></article>
        <article ${ATTR}="4"><h2 ${ATTR}="14">Post two</h2><p>Summary two.</p></article>
        <article ${ATTR}="5"><h2 ${ATTR}="15">Post three</h2><p>Summary three.</p></article>
        <article ${ATTR}="6"><h2 ${ATTR}="16">Post four</h2><p>Summary four.</p></article>
        <article ${ATTR}="7"><h2 ${ATTR}="17">Post five</h2><p>Summary five.</p></article>
        <article ${ATTR}="8"><h2 ${ATTR}="18">Post six</h2><p>Summary six.</p></article>
        <article ${ATTR}="9"><h2 ${ATTR}="19">Post seven</h2><p>Summary seven.</p></article>
      </div></main>
    </body></html>`;
    const boxes: Box[] = [
      { pid: 1, y: 0, height: 2800 },
      { pid: 2, y: 0, height: 2800 },
      { pid: 10, y: 0, height: 100 },
    ];
    for (let i = 0; i < 7; i += 1) {
      boxes.push({ pid: 3 + i, y: 200 + i * 380, height: 300 });
      boxes.push({ pid: 13 + i, y: 220 + i * 380, height: 60 });
    }
    const sections = await detector.detect(cards, { measuredGeometry: geometryOf(boxes, 6000) });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.element.band).toBeUndefined();
  });

  // 下限の境界（ビューポート 1080px の 0.4 = 432px）: 0.38 倍（410px）の刻みは 1 つのまま、
  // 0.42 倍（454px）の刻みは分ける
  // Boundary of the floor (0.4 of the 1080px viewport = 432px): cards at a 0.38 pitch (410px) stay
  // one section, cards at a 0.42 pitch (454px) split
  const cardsAt = (pitch: number): { html: string; geometry: SectionMeasuredGeometry } => {
    const html = `<!doctype html><html><body>
      <main ${ATTR}="1"><div ${ATTR}="2">
        <h1 ${ATTR}="10">Blog</h1>
        ${Array.from(
          { length: 7 },
          (_, i) =>
            `<article class="post" ${ATTR}="${3 + i}"><h2 ${ATTR}="${13 + i}">Post ${i}</h2><p>Summary ${i}.</p></article>`
        ).join("")}
      </div></main>
    </body></html>`;
    const boxes: Box[] = [
      { pid: 1, y: 0, height: 300 + 7 * pitch },
      { pid: 2, y: 0, height: 300 + 7 * pitch },
      { pid: 10, y: 0, height: 100 },
    ];
    for (let i = 0; i < 7; i += 1) {
      boxes.push({ pid: 3 + i, y: 200 + i * pitch, height: 300 });
      boxes.push({ pid: 13 + i, y: 220 + i * pitch, height: 60 });
    }
    return { html, geometry: geometryOf(boxes, 9000) };
  };

  it("keeps cards at 0.38 of the viewport as one section", async () => {
    const { html, geometry } = cardsAt(410);
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(1);
  });

  it("splits cards at 0.42 of the viewport into one band per card", async () => {
    const { html, geometry } = cardsAt(454);
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections).toHaveLength(7);
    expect(sections.every((s) => s.element.band !== undefined)).toBe(true);
  });

  it("still splits when one short call-to-action band follows the sections", async () => {
    // 最後の帯が 300px（ビューポートの 0.28）でも、全体を 1 つに戻さない。短い帯は隣に付く
    // A last band of 300px (0.28 of the viewport) does not undo the whole split; it joins its neighbour
    const boxes = BOXES.map((b) => {
      if (b.pid === 1 || b.pid === 2) return { ...b, height: 3600 };
      if (b.pid === 7) return { ...b, height: 300 };
      return b;
    });
    const sections = await detector.detect(TITLED, {
      measuredGeometry: geometryOf(boxes, 6000),
    });
    expect(bands(sections)).toEqual([
      [0, 950],
      [950, 1950],
      [1950, 3600],
    ]);
    expect(sections.map((s) => s.content.headings.map((h) => h.text))).toEqual([
      ["Product title"],
      ["A new species of tool"],
      ["Intake", "Planning"],
    ]);
  });

  it("does not cut a long-form article with a title h1 and h2 subheads", async () => {
    const article = `<!doctype html><html><body>
      <main ${ATTR}="1"><article ${ATTR}="2">
        <h1 ${ATTR}="10">A long essay</h1>
        <div ${ATTR}="3"><h2 ${ATTR}="13">First part</h2><p>Text of the first part.</p></div>
        <div ${ATTR}="4"><h2 ${ATTR}="14">Second part</h2><p>Text of the second part.</p></div>
        <div ${ATTR}="5"><h2 ${ATTR}="15">Third part</h2><p>Text of the third part.</p></div>
      </article></main>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 4000 },
        { pid: 2, y: 0, height: 4000 },
        { pid: 10, y: 0, height: 120 },
        { pid: 3, y: 200, height: 1200 },
        { pid: 13, y: 200, height: 80 },
        { pid: 4, y: 1500, height: 1200 },
        { pid: 14, y: 1500, height: 80 },
        { pid: 5, y: 2800, height: 1200 },
        { pid: 15, y: 2800, height: 80 },
      ],
      6000
    );
    const sections = await detector.detect(article, { measuredGeometry: geometry });
    expect(sections.every((s) => s.element.band === undefined)).toBe(true);
  });

  it("splits an unwrapped hero with uneven h2 rows and mixed h3 headings", async () => {
    // main の無い構造: 非セマンティックな div の中に、h1 のヒーロー、自分の h2、h3 のカードを持つ
    // サービス、価格、短い声、問い合わせの帯が、不揃いな高さで続く
    // No main: inside a non-semantic div, an h1 hero, an own h2, services with h3 cards, pricing,
    // a short voices band and a contact band of uneven heights
    const html = `<!doctype html><html><body>
      <div class="page" ${ATTR}="1">
        <div class="top" ${ATTR}="2"><h1 ${ATTR}="20">Studio</h1><h3 ${ATTR}="21">Since 2012</h3></div>
        <h2 ${ATTR}="3">What we do</h2>
        <div class="cards" ${ATTR}="4"><h3 ${ATTR}="41">Design</h3><h3 ${ATTR}="42">Build</h3></div>
        <section ${ATTR}="5"><h2 ${ATTR}="51">Plans</h2><h3 ${ATTR}="52">Basic</h3><h3 ${ATTR}="53">Pro</h3></section>
        <section ${ATTR}="6"><h2 ${ATTR}="61">Customer voices</h2><p>Quote.</p></section>
        <section ${ATTR}="7"><h2 ${ATTR}="71">Contact us</h2><p>Write to us.</p></section>
      </div>
    </body></html>`;
    const geometry = geometryOf(
      [
        { pid: 1, y: 0, height: 5200 },
        { pid: 2, y: 0, height: 760 },
        { pid: 20, y: 200, height: 100 },
        { pid: 21, y: 320, height: 40 },
        { pid: 3, y: 900, height: 100 },
        { pid: 4, y: 1000, height: 700 },
        { pid: 41, y: 1050, height: 40 },
        { pid: 42, y: 1050, height: 40, x: 700 },
        { pid: 5, y: 1800, height: 1500 },
        { pid: 51, y: 1900, height: 80 },
        { pid: 52, y: 2200, height: 40 },
        { pid: 53, y: 2200, height: 40, x: 700 },
        { pid: 6, y: 3400, height: 470 },
        { pid: 61, y: 3450, height: 80 },
        { pid: 7, y: 3970, height: 1230 },
        { pid: 71, y: 4020, height: 80 },
      ],
      6000
    );
    const sections = await detector.detect(html, { measuredGeometry: geometry });
    expect(sections.map((s) => s.content.headings[0]?.text)).toEqual([
      "Studio",
      "What we do",
      "Plans",
      "Customer voices",
      "Contact us",
    ]);
    expect(sections.every((s) => s.element.band !== undefined)).toBe(true);
  });

  it("keeps the old rule when the title h1 occurs twice (no skipped level)", async () => {
    // h1 が 2 つあるとき、最も高いレベルは h1 の 2 行（従来どおり 2 行目から分ける）
    const twice = TITLED.replace('<h2 data-reftrix-pid="4">A new species of tool</h2>', "").replace(
      '<div class="benefits"',
      '<h1 data-reftrix-pid="4">Second title</h1><div class="benefits"'
    );
    const geometry = geometryOf(BOXES, 6000);
    const sections = await detector.detect(twice, { measuredGeometry: geometry });
    // h1 が 2 行: 2 行目（Second title）から新しい帯。h2 の行では分けない
    expect(sections.map((s) => s.content.headings[0]?.text)).toEqual([
      "Product title",
      "Second title",
    ]);
  });
});
