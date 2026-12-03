// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium でのセクション実測（ADR-0056）: 番号付け → HTML 取得 → スクリーンショット → 測定 →
 * レイアウト解析（SectionDetector が実測を位置に使う）→ layout_info の key。
 * 外部ネットワークは使わない（合成 HTML を setContent で読み込む）。
 *
 * Real-Chromium check of section geometry (ADR-0056): numbering, page.content(), screenshot,
 * measurement, layout analysis using measured positions, and the layout_info keys. No external
 * network (synthetic HTML via setContent).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  SectionGeometryCapture,
  measureSectionGeometryRaw,
} from "../../../src/services/section/section-geometry-capture";
import { buildSectionLayoutInfoKeys } from "../../../src/services/section/section-geometry";
import { PART_PID_ATTR, stripPartPids } from "../../../src/utils/part-pid";
import { defaultAnalyzeLayout } from "../../../src/tools/page/handlers/layout-handler";

/** 許容誤差（px）。パーツ実測の安定判定と同じ / Tolerance (px), same as part geometry */
const TOLERANCE_PX = 2;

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
  .hero { height: 600px; padding: 40px 32px; box-sizing: border-box; background: #123; color: #fff; }
  .features { display: grid; grid-template-columns: repeat(3, 1fr); column-gap: 24px;
    padding: 48px 32px 64px; margin-top: 20px; }
  .features div { height: 180px; background: #eee; }
  footer { height: 200px; padding: 24px 32px; box-sizing: border-box; background: #222; color: #fff; }
</style></head><body>
  <header id="h"><a href="#a">Home</a><a href="#b">Work</a><a href="#c">About</a><a href="#d">Contact</a></header>
  <section id="hero" class="hero"><h1>Big title</h1><p>Lead copy for the page.</p><a href="#s">Start</a></section>
  <section id="features" class="features"><div><h3>One</h3><p>First</p></div><div><h3>Two</h3><p>Second</p></div><div><h3>Three</h3><p>Third</p></div></section>
  <footer id="f"><p>Company</p><p>&copy; 2026 Example</p></footer>
</body></html>`;

async function rectOf(
  page: Page,
  id: string
): Promise<{ x: number; y: number; width: number; height: number }> {
  return page.evaluate((elId: string) => {
    const r = document.getElementById(elId)!.getBoundingClientRect();
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      width: r.width,
      height: r.height,
    };
  }, id);
}

describe("SectionGeometryCapture + layout analysis (real Chromium, ADR-0056)", () => {
  it("uses measured positions and writes bbox within 2px with position.startY == bbox.y", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const html = await page.content();
      expect(html).toContain(PART_PID_ATTR);
      capture.noteSerializedHtml(html);
      await page.screenshot({ fullPage: true, type: "png" });
      const geometry = await capture.measure(page);
      expect(geometry).not.toBeNull();
      expect(geometry!.viewport).toEqual({ width: 1280, height: 800 });

      const expected = {
        navigation: await rectOf(page, "h"),
        hero: await rectOf(page, "hero"),
        feature: await rectOf(page, "features"),
        footer: await rectOf(page, "f"),
      };
      expect(geometry!.documentHeight).toBeCloseTo(expected.footer.y + expected.footer.height, 0);

      const result = await defaultAnalyzeLayout(
        html,
        { useVision: false } as Parameters<typeof defaultAnalyzeLayout>[1],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        geometry!
      );
      expect(result.success).toBe(true);
      const sections = result.sections ?? [];
      expect(sections.map((s) => s.type)).toEqual(["navigation", "hero", "feature", "footer"]);

      for (const section of sections) {
        const want = expected[section.type as keyof typeof expected];
        const keys = buildSectionLayoutInfoKeys(section.position, section.layoutGeometry);
        expect(keys.measured, section.type).toBe(true);
        expect(keys.bbox!.y).toBe(section.position!.startY);
        expect(Math.abs(keys.bbox!.x - want.x)).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(Math.abs(keys.bbox!.y - want.y)).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(Math.abs(keys.bbox!.width - want.width)).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(Math.abs(keys.bbox!.height - want.height)).toBeLessThanOrEqual(TOLERANCE_PX);
        expect(keys.viewport).toEqual({ width: 1280, height: 800 });
      }
      // 既知の CSS 値 / known CSS values
      expect(sections[1]?.position).toEqual({ startY: 80, endY: 680, height: 600 });

      const features = sections.find((s) => s.type === "feature")!;
      expect(features.layoutGeometry?.grid).toMatchObject({ display: "grid", columns: 3, gap: 24 });
      expect(features.layoutGeometry?.spacing).toEqual({
        paddingTop: 48,
        paddingRight: 32,
        paddingBottom: 64,
        paddingLeft: 32,
        marginTop: 20,
        marginBottom: 0,
      });
      const nav = sections.find((s) => s.type === "navigation")!;
      expect(nav.layoutGeometry?.grid).toMatchObject({
        display: "flex",
        gap: 16,
        direction: "row",
      });

      // 保存する断片からは番号が外せる / pids strip from snippets before persisting
      for (const section of sections) {
        expect(stripPartPids(section.htmlSnippet ?? "")).not.toContain(PART_PID_ATTR);
      }
    } finally {
      await page.close();
    }
  });

  it("returns no geometry (fail-open) when numbering was not possible", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      // 番号を振らずに測る（start を呼ばない）/ Measure without numbering
      expect(capture.isNumbered).toBe(false);
      expect(await capture.measure(page)).toBeNull();
    } finally {
      await page.close();
    }
  });

  it("stops the in-page work when the budget is used up (TDA L-3) and leaves the page usable", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      // 予算を使い切った状態から始めると最初の確認で打ち切る / an exhausted budget stops at once
      expect(await measureSectionGeometryRaw(page, -1)).toBeNull();
      expect(await page.content()).toContain(PART_PID_ATTR);
    } finally {
      await page.close();
    }
  });

  // TDA M-2: 根に実測の矩形が無いセクション（描画されない）は残すが実測ではない
  // TDA M-2: a section whose root has no measured rect (not rendered) stays, marked unmeasured
  it("drops a section whose root is not rendered (display:none) and keeps the rendered ones measured", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(
        PAGE.replace(
          "<footer",
          '<section id="hidden" class="pricing" style="display:none"><h2>Plans</h2><p>Hidden plans</p></section><footer'
        )
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const html = await page.content();
      capture.noteSerializedHtml(html);
      const geometry = await capture.measure(page);
      const result = await defaultAnalyzeLayout(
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
      const sections = result.sections ?? [];
      // ADR-0056 Amendment 2: 描画されない根（大きさ 0）は hiddenPids に入り、セクションにしない。
      // 旧版は推定の位置（measured:false）で残していた（挙動の変更）。
      // An unrendered root (zero size) is in hiddenPids and is not a section; it used to be kept
      // with an estimated position (behaviour change).
      expect(geometry?.hiddenPids?.size ?? 0).toBeGreaterThan(0);
      expect(sections.find((s) => s.type === "pricing")).toBeUndefined();
      // 描画されるセクションは実測のまま / rendered sections stay measured
      const hero = sections.find((s) => s.type === "hero");
      expect(buildSectionLayoutInfoKeys(hero!.position, hero!.layoutGeometry).measured).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("records fixed / sticky positioning of large elements and the numbers of unrendered ones", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(
        PAGE.replace("<header", '<header style="position:fixed;top:0;left:0;right:0"')
          .replace('class="hero"', 'class="hero" style="position:sticky;top:0"')
          .replace(
            "<footer",
            '<section id="gone" style="display:none"><h2>Hidden</h2><p>Hidden copy</p></section><footer'
          )
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      capture.noteSerializedHtml(await page.content());
      const geometry = await capture.measure(page);
      const pidOf = (id: string): Promise<number> =>
        page.evaluate(
          (args: { id: string; attr: string }) =>
            Number(document.getElementById(args.id)?.getAttribute(args.attr)),
          { id, attr: PART_PID_ATTR }
        );
      expect(geometry?.elements.get(await pidOf("h"))?.positioning).toBe("fixed");
      expect(geometry?.elements.get(await pidOf("hero"))?.positioning).toBe("sticky");
      expect(geometry?.elements.get(await pidOf("features"))?.positioning).toBeUndefined();
      expect(geometry?.hiddenPids?.has(await pidOf("gone"))).toBe(true);
    } finally {
      await page.close();
    }
  });
  it("records the computed background colour of large elements (13th style item)", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(
        PAGE.replace('class="hero"', 'class="hero" style="background:rgb(10, 20, 30)"')
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      capture.noteSerializedHtml(await page.content());
      const geometry = await capture.measure(page);
      const pidOf = (id: string): Promise<number> =>
        page.evaluate(
          (args: { id: string; attr: string }) =>
            Number(document.getElementById(args.id)?.getAttribute(args.attr)),
          { id, attr: PART_PID_ATTR }
        );
      expect(geometry?.elements.get(await pidOf("hero"))?.backgroundColor).toBe("rgb(10, 20, 30)");
      // 透明な背景は rgba(0, 0, 0, 0) のまま記録される（検出器が透明として扱う）
      expect(geometry?.elements.get(await pidOf("features"))?.backgroundColor).toBe(
        "rgba(0, 0, 0, 0)"
      );
    } finally {
      await page.close();
    }
  });
  it("carries a band's own position, the root x / width and no root layout through the analysis (ADR-0056 Amendment 6)", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      // 1 つの要素の中に、背景色の違う 3 つの帯（450px × 3 = 1350px は 1.5 ビューポート（1200px）以上で、
      // ページの wrapper（2 ビューポート = 1600px 超）ではない）
      // One element with three bands of different backgrounds (3 x 450px: at least 1.5 viewports
      // (1200px) and not a page wrapper (over 2 viewports = 1600px))
      await page.setContent(
        `<!doctype html><html><head><style>
          body { margin: 0; font: 16px/1.5 sans-serif; }
          .story { display: grid; grid-template-columns: 1fr; padding: 0; }
          .story > div { height: 450px; box-sizing: border-box; padding: 40px 32px; }
        </style></head><body>
          <section class="story">
            <div style="background:rgb(255, 255, 255)"><h2>About us</h2><p>We build small tools.</p></div>
            <div style="background:rgb(18, 38, 63);color:#fff"><h2>Pricing</h2><p>Simple plans.</p></div>
            <div style="background:rgb(233, 241, 251)"><h2>Contact</h2><p>Write to us.</p></div>
          </section>
          <footer style="height:400px"><p>&copy; 2026 Example</p></footer>
        </body></html>`
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const html = await page.content();
      capture.noteSerializedHtml(html);
      const geometry = await capture.measure(page);
      expect(geometry).not.toBeNull();
      const result = await defaultAnalyzeLayout(
        html,
        { useVision: false } as Parameters<typeof defaultAnalyzeLayout>[1],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        geometry!
      );
      const bands = (result.sections ?? []).filter((s) => s.type !== "footer");
      expect(bands.map((s) => [s.position!.startY, s.position!.endY])).toEqual([
        [0, 450],
        [450, 900],
        [900, 1350],
      ]);
      expect(bands.map((s) => s.layoutGeometry?.band)).toEqual([
        { index: 1, of: 3 },
        { index: 2, of: 3 },
        { index: 3, of: 3 },
      ]);
      expect(
        bands.map((s) => s.sectionSelector?.endsWith(`::band(${bands.indexOf(s) + 1})`))
      ).toEqual([true, true, true]);
      // 帯の selector は querySelector で解決されない（根の全体の矩形を帯と取り違えない。再取得の経路は
      // 保存した帯の位置に戻る）/ a band selector never resolves, so re-query paths cannot mistake the
      // whole root for the band and fall back to the stored band position
      for (const band of bands) {
        const outcome = await page.evaluate((sel: string) => {
          try {
            return document.querySelector(sel) ? "resolved" : "null";
          } catch {
            return "throws";
          }
        }, band.sectionSelector ?? "");
        expect(outcome).not.toBe("resolved");
      }
      for (const band of bands) {
        // 根の grid / spacing は帯に当てはまらないので持たない / the root's layout does not apply
        expect(band.layoutGeometry?.grid).toBeUndefined();
        expect(band.layoutGeometry?.spacing).toBeUndefined();
        expect(band.layoutGeometry?.bbox.y).toBe(band.position!.startY);
        expect(band.layoutGeometry?.bbox.height).toBe(band.position!.height);
        // layout_info には band も backgroundColor も書かない / neither is written to layout_info
        const keys = buildSectionLayoutInfoKeys(band.position, band.layoutGeometry);
        expect(keys.measured).toBe(true);
        expect(Object.keys(keys)).not.toContain("band");
        expect(JSON.stringify(keys)).not.toContain("rgb(");
      }
    } finally {
      await page.close();
    }
  });
});
