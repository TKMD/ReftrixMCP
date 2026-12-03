// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 敵対的なページでのセクション実測（実 Chromium、ADR-0056、tracked-issues testing.md §49）。
 * - ページが `getBoundingClientRect` / `getComputedStyle` / ビューポートの値を書き換えても、Node 側の
 *   検証が値を拒否・制限し、例外を外に出さない（throw するなら実測なしで続行）。
 * - `page.content()` から測定までの間に番号付き要素が削除・複製されても落ちず、重複した番号は使わない。
 * - scrollY が 0 でない状態で固定ヘッダーがあっても、文書座標の y はスクリーンショットと一致する。
 * 外部ネットワークは使わない（合成 HTML を setContent で読み込む）。
 *
 * Section geometry on hostile pages (real Chromium, ADR-0056, tracked-issues testing.md §49):
 * overridden getBoundingClientRect / getComputedStyle / viewport values are rejected or bounded by
 * the Node-side validation and never throw out (a throwing override yields no geometry); numbered
 * elements removed or duplicated between `page.content()` and measuring do not crash and
 * duplicated pids are dropped; with a fixed header and a non-zero scrollY the document-space y
 * matches the full-page screenshot. No external network (synthetic HTML via setContent).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import type { Browser, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import { SectionGeometryCapture } from "../../../src/services/section/section-geometry-capture";
import {
  SECTION_GEOMETRY_MAX_COORD,
  SECTION_STYLE_MAX_CHARS,
  buildSectionLayoutInfoKeys,
  type SectionGeometry,
} from "../../../src/services/section/section-geometry";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";
import { defaultAnalyzeLayout } from "../../../src/tools/page/handlers/layout-handler";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

const PAGE = `<!doctype html><html><head><style>
  body { margin: 0; font: 16px/1.5 sans-serif; }
  header { height: 80px; display: flex; gap: 16px; align-items: center; padding: 0 32px; }
  .hero { height: 600px; padding: 40px 32px; box-sizing: border-box; }
  .features { display: grid; grid-template-columns: repeat(3, 1fr); column-gap: 24px; padding: 48px 32px; }
  .features div { height: 180px; }
  footer { height: 200px; padding: 24px 32px; box-sizing: border-box; }
</style></head><body>
  <header id="h"><a href="#a">Home</a><a href="#b">Work</a><a href="#c">About</a><a href="#d">Contact</a></header>
  <section id="hero" class="hero"><h1>Big title</h1><p id="lead">Lead copy for the page.</p><a href="#s">Start</a></section>
  <section id="features" class="features"><div><h3>One</h3><p>First</p></div><div><h3>Two</h3><p>Second</p></div><div><h3>Three</h3><p>Third</p></div></section>
  <footer id="f"><p>Company</p><p>&copy; 2026 Example</p></footer>
  <div id="bad-nan" style="height:10px">a</div><div id="bad-huge" style="height:10px">b</div>
  <div id="bad-neg" style="height:10px">c</div><div id="bad-inf" style="height:10px">d</div>
</body></html>`;

async function pidOf(page: Page, id: string): Promise<number> {
  const v = await page.evaluate(
    (args: { id: string; attr: string }) =>
      document.getElementById(args.id)?.getAttribute(args.attr) ?? null,
    { id, attr: PART_PID_ATTR }
  );
  expect(v, id).not.toBeNull();
  return Number(v);
}

/** 文書座標の矩形（実際の値）/ Real document-space rect */
async function docRect(
  page: Page,
  id: string
): Promise<{ x: number; y: number; w: number; h: number }> {
  return page.evaluate((elId: string) => {
    const r = document.getElementById(elId)!.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
  }, id);
}

/** 実測が全体として検証済みの範囲に収まる / The whole measurement is within validated bounds */
function expectBounded(geometry: SectionGeometry): void {
  for (const [pid, g] of geometry.elements) {
    for (const v of [g.x, g.y, g.width, g.height]) {
      expect(Number.isFinite(v), `pid ${pid}`).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(SECTION_GEOMETRY_MAX_COORD);
    }
    expect(g.y).toBeGreaterThanOrEqual(0);
    expect(g.width).toBeGreaterThan(0);
    expect(g.height).toBeGreaterThan(0);
    for (const s of [g.grid?.display, g.grid?.template, g.grid?.direction]) {
      if (s !== undefined) {
        expect(s.length).toBeLessThanOrEqual(SECTION_STYLE_MAX_CHARS);
        expect(s).not.toMatch(/[<>"'`\\:;]/);
      }
    }
    for (const v of Object.values(g.spacing ?? {})) {
      expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(SECTION_GEOMETRY_MAX_COORD);
    }
  }
}

async function analyze(
  html: string,
  geometry: SectionGeometry | null
): ReturnType<typeof defaultAnalyzeLayout> {
  return defaultAnalyzeLayout(
    html,
    { useVision: false } as Parameters<typeof defaultAnalyzeLayout>[1],
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    geometry
  );
}

describe("section geometry on hostile pages (real Chromium, testing.md §49)", () => {
  it("rejects or bounds values from overridden getBoundingClientRect and getComputedStyle", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      // Arrange
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      capture.noteSerializedHtml(await page.content());
      const pids = {
        nan: await pidOf(page, "bad-nan"),
        huge: await pidOf(page, "bad-huge"),
        neg: await pidOf(page, "bad-neg"),
        inf: await pidOf(page, "bad-inf"),
        hero: await pidOf(page, "hero"),
        features: await pidOf(page, "features"),
      };
      const realFeatures = await docRect(page, "features");
      await page.evaluate(() => {
        const realRect = Element.prototype.getBoundingClientRect;
        const realStyle = window.getComputedStyle;
        const fake: Record<string, [number, number, number, number]> = {
          "bad-nan": [Number.NaN, 0, 100, 100],
          "bad-huge": [0, 1e12, 100, 100],
          "bad-neg": [0, 10, 100, -50],
          "bad-inf": [0, 10, Number.POSITIVE_INFINITY, 100],
        };
        Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
          const f = fake[this.id];
          if (f) return { left: f[0], top: f[1], width: f[2], height: f[3] } as DOMRect;
          return realRect.call(this);
        };
        window.getComputedStyle = function (el: Element): CSSStyleDeclaration {
          if (el.id !== "hero") return realStyle(el);
          return {
            display: "grid</style><script>alert(1)</script>",
            gridTemplateColumns: "url(javascript:alert(1)) 1fr",
            columnGap: "1e9px",
            flexDirection: "evil",
            paddingTop: "-5px",
            paddingRight: "99999999999px",
            paddingBottom: "x".repeat(100_000),
            paddingLeft: "12px",
            marginTop: { toString: () => "10px" },
            marginBottom: "\u0000 7px",
          } as unknown as CSSStyleDeclaration;
        } as typeof window.getComputedStyle;
      });

      // Act
      const geometry = await capture.measure(page);

      // Assert — 不正な矩形は捨て、他は使う / invalid rects dropped, the rest kept
      expect(geometry).not.toBeNull();
      expectBounded(geometry!);
      for (const pid of [pids.nan, pids.huge, pids.neg, pids.inf]) {
        expect(geometry!.elements.has(pid), `pid ${pid}`).toBe(false);
      }
      const features = geometry!.elements.get(pids.features)!;
      expect(features).toMatchObject({ y: realFeatures.y, height: realFeatures.h });
      expect(features.grid).toMatchObject({ display: "grid", columns: 3, gap: 24 });
      // hero の style は display が許可外なので grid 無し、余白は検証を通るものだけ
      // hero: the display is not allow-listed so no grid; only valid spacing survives
      const hero = geometry!.elements.get(pids.hero)!;
      expect(hero.grid).toBeUndefined();
      expect(hero.spacing).toEqual({ paddingLeft: 12, marginBottom: 7 });
    } finally {
      await page.close();
    }
  });

  it("returns no geometry (fail-open) when an override throws, and the page stays usable", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const html = await page.content();
      capture.noteSerializedHtml(html);
      await page.evaluate(() => {
        Element.prototype.getBoundingClientRect = () => {
          throw new Error("hostile");
        };
      });

      await expect(capture.measure(page)).resolves.toBeNull();
      expect(await page.content()).toContain(PART_PID_ATTR);
      const result = await analyze(html, null);
      expect(result.success).toBe(true);
      for (const s of result.sections ?? []) {
        expect(buildSectionLayoutInfoKeys(s.position, s.layoutGeometry)).toEqual({
          measured: false,
        });
      }
    } finally {
      await page.close();
    }
  });

  it("rejects the whole measurement when the page fakes the viewport", async () => {
    for (const script of [
      "Object.defineProperty(window, 'innerWidth', { get: () => Number.POSITIVE_INFINITY })",
      "Object.defineProperty(window, 'innerHeight', { get: () => -1 })",
    ]) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      try {
        await page.setContent(PAGE);
        const capture = new SectionGeometryCapture();
        await capture.start(page, false);
        capture.noteSerializedHtml(await page.content());
        await page.evaluate(script);
        expect(await capture.measure(page), script).toBeNull();
      } finally {
        await page.close();
      }
    }
  });

  // スクロール量は scrollingElement から読むので、window.scrollY の偽の値は効かない（以前は全体を
  // 拒否していた。tracked part-live-geometry.md §21、TDA M-1）
  // Scroll offsets come from scrollingElement, so a fake window.scrollY has no effect (it used to
  // reject the whole measurement; tracked part-live-geometry.md §21, TDA M-1)
  it("ignores a faked window.scrollY and measures with the real scroll offset", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      capture.noteSerializedHtml(await page.content());
      await page.evaluate(() => document.scrollingElement!.scrollTo(0, 300));
      await page.evaluate("Object.defineProperty(window, 'scrollY', { get: () => 1e12 })");
      const geometry = await capture.measure(page);
      expect(geometry).not.toBeNull();
      expectBounded(geometry!);
      const want = await page.evaluate(() => {
        const r = document.getElementById("features")!.getBoundingClientRect();
        return r.top + document.scrollingElement!.scrollTop;
      });
      expect(geometry!.elements.get(await pidOf(page, "features"))!.y).toBeCloseTo(want, 0);
    } finally {
      await page.close();
    }
  });

  it("drops duplicated pids and tolerates removed elements between page.content() and measuring", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      // Arrange — content() の前に複製（直列化した HTML に重複）/ duplicated before content()
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const pids = {
        nav: await pidOf(page, "h"),
        hero: await pidOf(page, "hero"),
        lead: await pidOf(page, "lead"),
        features: await pidOf(page, "features"),
        footer: await pidOf(page, "f"),
      };
      await page.evaluate(() => {
        const lead = document.getElementById("lead")!;
        lead.after(lead.cloneNode(true));
      });
      const html = await page.content();
      capture.noteSerializedHtml(html);
      // content() の後: footer を削除し、hero を複製 / after content(): remove footer, clone hero
      await page.evaluate(() => {
        document.getElementById("f")!.remove();
        const hero = document.getElementById("hero")!;
        document.body.appendChild(hero.cloneNode(true));
      });

      // Act
      const geometry = await capture.measure(page);

      // Assert
      expect(geometry).not.toBeNull();
      expectBounded(geometry!);
      expect(geometry!.elements.has(pids.lead)).toBe(false);
      expect(geometry!.elements.has(pids.hero)).toBe(false);
      expect(geometry!.elements.has(pids.footer)).toBe(false);
      expect(geometry!.elements.has(pids.nav)).toBe(true);
      expect(geometry!.elements.has(pids.features)).toBe(true);

      const result = await analyze(html, geometry);
      expect(result.success).toBe(true);
      const measuredOf = (type: string): boolean | undefined => {
        const s = (result.sections ?? []).find((x) => x.type === type);
        return s ? buildSectionLayoutInfoKeys(s.position, s.layoutGeometry).measured : undefined;
      };
      expect(measuredOf("hero")).toBe(false);
      expect(measuredOf("footer")).toBe(false);
      expect(measuredOf("navigation")).toBe(true);
      expect(measuredOf("feature")).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("gives document-space y that matches the full-page screenshot with a fixed header and scrollY > 0", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      // Arrange
      await page.setContent(`<!doctype html><html><head><style>
        body { margin: 0; background: #fff; }
        header { position: fixed; top: 0; left: 0; right: 0; height: 80px; background: #000; }
        section { height: 900px; }
        h1, h2 { margin: 0; }
      </style></head><body>
        <header id="h"><a href="#a">Home</a><a href="#b">Work</a></header>
        <section id="a" style="margin-top:80px"><h1>A</h1></section>
        <section id="b"><h2>B</h2></section><section id="c"><h2>C</h2></section>
      </body></html>`);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      capture.noteSerializedHtml(await page.content());
      const pids = {
        header: await pidOf(page, "h"),
        a: await pidOf(page, "a"),
        b: await pidOf(page, "b"),
      };
      const scrollY = await page.evaluate(() => {
        window.scrollTo(0, 500);
        return window.scrollY;
      });
      expect(scrollY).toBe(500);
      const shot = await page.screenshot({ fullPage: true, type: "png" });

      // Act
      const geometry = await capture.measure(page);

      // Assert — 流れる要素の y はスクロールに依らない / in-flow y independent of the scroll
      expect(geometry).not.toBeNull();
      expect(geometry!.elements.get(pids.a)).toMatchObject({ y: 80, height: 900 });
      expect(geometry!.elements.get(pids.b)).toMatchObject({ y: 980, height: 900 });
      // 固定ヘッダーは測定時のスクロール位置に描かれ、スクリーンショットでも同じ位置にある
      // the fixed header is at the measuring-time scroll offset, the same place as in the screenshot
      const header = geometry!.elements.get(pids.header)!;
      expect(header).toMatchObject({ y: 500, height: 80 });
      const { data, info } = await sharp(shot).raw().toBuffer({ resolveWithObject: true });
      const luminanceAt = (y: number): number => data[(y * info.width + 640) * info.channels]!;
      expect(info.height).toBe(Math.round(geometry!.documentHeight));
      expect(luminanceAt(Math.round(header.y) + 40)).toBeLessThan(32);
      expect(luminanceAt(Math.round(header.y) - 40)).toBeGreaterThan(224);
      expect(luminanceAt(Math.round(header.y + header.height) + 40)).toBeGreaterThan(224);
      expect(luminanceAt(40)).toBeGreaterThan(224);
    } finally {
      await page.close();
    }
  });
});
