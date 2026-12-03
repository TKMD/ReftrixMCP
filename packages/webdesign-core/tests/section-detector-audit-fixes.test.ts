// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * PR-3 の TDA 監査で見つかった誤り（ADR-0056 Amendment 2）の再現テスト。
 * Regression tests for the PR-3 TDA findings (ADR-0056 Amendment 2).
 */
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { SectionDetector } from "../src/section-detector";
import { measuredViewport, resolveNestedCandidates } from "../src/section-detector/candidates";
import type { MeasuredRect, SectionMeasuredGeometry } from "../src/types";

const ATTR = "data-reftrix-pid";
const VIEWPORT = { width: 1920, height: 1080 };
const p = (n: number): string => `${ATTR}="${n}"`;

function r(y: number, height: number, extra: Partial<MeasuredRect> = {}): MeasuredRect {
  return { x: 0, y, width: 1920, height, ...extra };
}

function geometry(
  rects: Array<[number, MeasuredRect]>,
  documentHeight: number,
  viewport: { width: number; height: number } | null = VIEWPORT
): SectionMeasuredGeometry {
  return {
    pidAttribute: ATTR,
    rects: new Map(rects),
    documentHeight,
    ...(viewport ? { viewport } : {}),
  };
}

const detector = new SectionDetector();

describe("PR-3 audit fixes (ADR-0056 Amendment 2)", () => {
  it("M-1: a full-screen fixed menu is not kept as navigation over the hero", async () => {
    const links = Array.from({ length: 8 }, (_, i) => `<a href="/${i}">L${i}</a>`).join("");
    const html = `<body><header ${p(1)}><a href="/">a</a><a href="/b">b</a><a href="/c">c</a></header>
      <nav class="global-menu" ${p(2)}>${links}</nav>
      <section class="hero" ${p(3)}><h1>Hero</h1><p>x</p></section>
      <section class="about" ${p(4)}><h2>About</h2><p>x</p></section>
      <footer ${p(5)}><p>&copy; 2026</p></footer></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 90, { positioning: "fixed" })],
          [2, r(0, 1080, { positioning: "fixed" })],
          [3, r(0, 900)],
          [4, r(900, 900)],
          [5, r(1800, 300)],
        ],
        2100
      ),
    });
    expect(sections.find((s) => s.element.pid === 2)).toBeUndefined();
    const navigation = sections.filter((s) => s.type === "navigation");
    expect(navigation.map((s) => s.position.endY)).toEqual([90]);
    expect(sections.find((s) => s.element.pid === 3)?.type).toBe("hero");
  });

  it("M-2: a sticky in-page link bar does not stop a page wrapper from being split", async () => {
    const html = `<body><header ${p(1)}><a href="/">a</a><a href="/b">b</a><a href="/c">c</a></header>
      <main ${p(2)}>
        <div class="relative h-screen" ${p(3)}><h1>Welcome</h1><p>x</p></div>
        <div class="sticky top-0 flex" ${p(4)}><a href="#a">A</a><a href="#b">B</a></div>
        <div class="py-24" ${p(5)}><h2>Pricing</h2><p>a</p></div>
        <div class="py-24" ${p(6)}><h2>FAQ</h2><p>a</p></div>
        <div class="py-24" ${p(7)}><h2>Our team</h2><p>a</p></div>
      </main>
      <footer ${p(8)}><p>&copy; 2026</p></footer></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 90)],
          [2, r(90, 4000)],
          [3, r(90, 1000)],
          [4, r(1090, 60, { positioning: "sticky" })],
          [5, r(1150, 980)],
          [6, r(2130, 980)],
          [7, r(3110, 980)],
          [8, r(4090, 300)],
        ],
        4390
      ),
    });
    expect(sections.find((s) => s.element.pid === 2)).toBeUndefined();
    expect(sections.find((s) => s.element.pid === 3)?.type).toBe("hero");
    expect(sections.find((s) => s.element.pid === 5)?.type).toBe("pricing");
    expect(sections.find((s) => s.element.pid === 6)?.type).toBe("faq");
    expect(sections.find((s) => s.element.pid === 7)?.type).toBe("team");
  });

  it("M-3: a tall section with its own heading is not split into rows", async () => {
    const rows = ["One", "Two", "Three", "Four"]
      .map((h, i) => `<div class="flex gap-8" ${p(4 + i)}><h3>${h}</h3><p>a</p></div>`)
      .join("");
    const html = `<body><header ${p(1)}><a href="/">a</a><a href="/b">b</a><a href="/c">c</a></header>
      <section class="hero" ${p(2)}><h1>Hero</h1><p>x</p></section>
      <section class="features" ${p(3)}><h2 ${p(9)}>Our Features</h2>${rows}</section>
      <footer ${p(8)}><p>&copy; 2026</p></footer></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 90)],
          [2, r(90, 900)],
          [3, r(990, 2400)],
          [9, r(1030, 60, { width: 800 })],
          [4, r(1110, 560)],
          [5, r(1670, 560)],
          [6, r(2230, 560)],
          [7, r(2790, 560)],
          [8, r(3390, 300)],
        ],
        3690
      ),
    });
    const features = sections.find((s) => s.element.pid === 3);
    expect(features?.type).toBe("feature");
    expect(features?.content.headings[0]?.text).toBe("Our Features");
    expect(sections.filter((s) => [4, 5, 6, 7].includes(s.element.pid ?? -1))).toHaveLength(0);
  });

  it("M-3: a visually hidden heading does not keep a page wrapper whole", async () => {
    const html = `<body><main ${p(1)}><h1 class="sr-only" ${p(9)}>Site</h1>
      <section class="hero" ${p(2)}><h2>Hero</h2><p>x</p></section>
      <section class="about" ${p(3)}><h2>About</h2><p>x</p></section>
      <section class="faq" ${p(4)}><h2>FAQ</h2><p>x</p></section></main></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 3000)],
          [9, r(0, 1, { width: 1 })],
          [2, r(0, 1000)],
          [3, r(1000, 1000)],
          [4, r(2000, 1000)],
        ],
        3000
      ),
    });
    expect(sections.map((s) => s.element.pid)).toEqual([2, 3, 4]);
  });

  it("L-1: consecutive unnumbered sections do not overlap", async () => {
    const html = `<body><section class="hero" ${p(1)}><h1>T</h1><p>x</p></section>
      <section class="pricing"><h2>Pricing</h2><p>a</p><p>b</p></section>
      <section class="faq"><h2>FAQ</h2><p>a</p><p>b</p></section>
      <footer ${p(3)}><p>&copy; 2026</p></footer></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 700)],
          [3, r(3000, 300)],
        ],
        3300
      ),
    });
    const pricing = sections.find((s) => s.type === "pricing")!;
    const faq = sections.find((s) => s.type === "faq")!;
    expect(pricing.position.startY).toBe(700);
    expect(faq.position.startY).toBeGreaterThanOrEqual(pricing.position.endY);
    expect(faq.position.endY).toBeLessThanOrEqual(3000);
  });

  it("L-2: without geometry a banner of link tiles is not the hero", async () => {
    const html = `<body><div class="banner-area"><a href="/1"><img src="a.png"></a><a href="/2"><img src="b.png"></a></div>
      <section class="hero"><h1>T</h1><p>x</p></section></body>`;
    const sections = await detector.detect(html);
    const banner = sections.find((s) => s.element.classes.includes("banner-area"));
    expect(banner?.type).not.toBe("hero");
  });

  it("L-3: without a viewport, a narrow (mobile) measurement keeps its sections", async () => {
    const html = `<body><section class="hero" ${p(1)}><h1>T</h1><p>x</p></section>
      <section class="about" ${p(2)}><h2>About</h2><p>x</p></section></body>`;
    const sections = await detector.detect(html, {
      measuredGeometry: geometry(
        [
          [1, r(0, 700, { width: 390 })],
          [2, r(700, 800, { width: 390 })],
        ],
        1500,
        null
      ),
    });
    expect(sections.map((s) => s.element.pid)).toEqual([1, 2]);
    expect(sections.every((s) => s.position.measured === true)).toBe(true);
  });

  it("L-3: the fallback viewport width is the widest measured element", () => {
    const g = geometry(
      [
        [1, r(0, 700, { width: 390 })],
        [2, r(700, 800, { width: 375 })],
      ],
      1500,
      null
    );
    expect(measuredViewport(g).width).toBe(390);
  });

  it("L-6: overlapping inner candidates keep the outer element; stacked ones replace it", () => {
    const html = `<body><div class="pinned" ${p(1)}>
      <section class="a-section" ${p(2)}><h2>One</h2></section>
      <section class="b-section" ${p(3)}><h2>Two</h2></section></div></body>`;
    const $ = cheerio.load(html);
    const candidates = [$(".pinned"), $(".a-section"), $(".b-section")];
    const overlapping = geometry(
      [
        [1, r(0, 2000)],
        [2, r(0, 1080)],
        [3, r(100, 1080)],
      ],
      2000
    );
    const kept = resolveNestedCandidates(candidates, $, overlapping);
    expect(kept.map(($el) => $el.attr(ATTR))).toEqual(["1"]);
    const stacked = geometry(
      [
        [1, r(0, 2000)],
        [2, r(0, 1000)],
        [3, r(1000, 1000)],
      ],
      2000
    );
    const split = resolveNestedCandidates(candidates, $, stacked);
    expect(split.map(($el) => $el.attr(ATTR))).toEqual(["2", "3"]);
  });
});
