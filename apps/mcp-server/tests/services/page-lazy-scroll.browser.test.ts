// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium での Phase 0 lazy scroll の順序（ADR-0056 Amendment 8、tracked-issues §51 (h)）。
 * スクロールで mount される要素（IntersectionObserver）が、スクロールの後に直列化・番号付け・実測した
 * HTML と実測に含まれること、スクロールの前に直列化した従来の順序では含まれないこと、静的なページでは
 * 出力が変わらないこと、上限（50 反復・先頭に戻す・無限スクロールを追わない・仮想化リスト）を確かめる。
 * 外部ネットワークは使わない（合成 HTML を setContent で読み込む）。
 *
 * Real-Chromium checks of the Phase 0 lazy-scroll ordering (ADR-0056 Amendment 8, §51 (h)):
 * elements mounted on scroll (IntersectionObserver) are in the HTML and measurement serialized,
 * numbered and measured after the scroll, are absent in the old order (serialize before scroll), a
 * static page's output is unchanged, and the bounds hold (50 iterations, return to top, infinite
 * scroll not followed, virtualised lists). No external network (synthetic HTML via setContent).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { launchChromium } from "../../src/utils/launch-chromium";
import { SectionGeometryCapture } from "../../src/services/section/section-geometry-capture";
import {
  LAZY_SCROLL_MAX_ITERATIONS,
  scrollThroughPageForLazyContent,
  shouldScrollForLazyContent,
} from "../../src/services/page-lazy-scroll";
import { getLazyScrollMaxIterations } from "../../src/services/page-ingest-adapter";
import type { SectionGeometry } from "../../src/services/section/section-geometry";
import { defaultAnalyzeLayout } from "../../src/tools/page/handlers/layout-handler";

const VIEWPORT = { width: 1280, height: 800 };
const FIXTURE_DIR = path.join(__dirname, "..", "fixtures", "section-eval");

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

/**
 * 各 slot は高さ 900px の空の予約領域。画面に近づくと IntersectionObserver が deck を mount する。
 * Each slot is an empty reserved 900px area; an IntersectionObserver mounts a deck when it nears.
 */
const MOUNT_ON_SCROLL = `<!doctype html><html><head><style>
  body { margin: 0; font: 16px/1.5 sans-serif; }
  header { height: 80px; background: #eee; }
  .hero { height: 900px; padding: 40px 32px; box-sizing: border-box; background: #123; color: #fff; }
  .slot { height: 900px; }
  .deck { height: 900px; box-sizing: border-box; padding: 48px 32px; background: #f6f6f6; }
  .deck h2 { margin: 0 0 16px; }
  footer { height: 200px; background: #222; color: #fff; padding: 24px 32px; box-sizing: border-box; }
</style></head><body>
  <header><a href="#a">Home</a></header>
  <section class="hero"><h1>Mount on scroll</h1><p>Lead copy.</p></section>
  <div class="slot" data-n="1"></div><div class="slot" data-n="2"></div><div class="slot" data-n="3"></div>
  <footer><p>Company</p></footer>
  <script>
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting || e.target.dataset.mounted) continue;
        e.target.dataset.mounted = "1";
        const n = e.target.dataset.n;
        e.target.innerHTML = '<section class="deck"><h2>Deck ' + n + '</h2><p>Mounted content ' + n + '</p></section>';
      }
    }, { rootMargin: "0px" });
    document.querySelectorAll(".slot").forEach((el) => io.observe(el));
  </script>
</body></html>`;

interface Captured {
  html: string;
  geometry: SectionGeometry | null;
}

/** 新しい順序（Phase 0）: スクロール → 番号付け → 直列化 → 実測 / New order: scroll first */
async function captureScrollFirst(page: Page, scroll = true): Promise<Captured> {
  if (scroll) await scrollThroughPageForLazyContent(page);
  const capture = new SectionGeometryCapture();
  await capture.start(page, false);
  const html = await page.content();
  capture.noteSerializedHtml(html);
  await page.screenshot({ fullPage: true, type: "png" });
  return { html, geometry: await capture.measure(page) };
}

/** 従来の順序: 番号付け → 直列化 → スクロール → スクリーンショット → 実測 / Old order */
async function captureSerializeFirst(page: Page): Promise<Captured> {
  const capture = new SectionGeometryCapture();
  await capture.start(page, false);
  const html = await page.content();
  capture.noteSerializedHtml(html);
  await scrollThroughPageForLazyContent(page);
  await page.screenshot({ fullPage: true, type: "png" });
  return { html, geometry: await capture.measure(page) };
}

async function withPage<T>(html: string, run: (page: Page) => Promise<T>): Promise<T> {
  const page = await browser.newPage({ viewport: VIEWPORT });
  try {
    await page.setContent(html);
    return await run(page);
  } finally {
    await page.close();
  }
}

/** Map を含む実測を比較できる形にする / Serialise a geometry (it holds Maps and Sets) */
function serialize(geometry: SectionGeometry | null): string {
  if (!geometry) return "null";
  return JSON.stringify({
    viewport: geometry.viewport,
    documentHeight: geometry.documentHeight,
    elements: [...geometry.elements.entries()],
    hiddenPids: [...(geometry.hiddenPids ?? [])],
  });
}

const deckCount = (html: string): number => (html.match(/Mounted content \d/g) ?? []).length;

describe("Phase 0 lazy scroll ordering (real Chromium, ADR-0056 Amendment 8)", () => {
  it("serialize-after-scroll: the HTML and the measurement contain the sections mounted on scroll", async () => {
    const captured = await withPage(MOUNT_ON_SCROLL, (page) => captureScrollFirst(page));
    expect(deckCount(captured.html)).toBe(3);
    for (const n of [1, 2, 3]) expect(captured.html).toContain(`Deck ${n}`);
    expect(captured.geometry).not.toBeNull();
    // 番号付きの deck 要素が実測に載る / numbered deck elements are in the measurement
    const decks = [...captured.geometry!.elements.values()].filter((el) => el.height === 900);
    expect(decks.length).toBeGreaterThanOrEqual(6); // 3 slots + 3 decks
    // 実測の文書の高さは HTML が描く状態と一致 / document height describes the same DOM
    expect(captured.geometry!.documentHeight).toBe(80 + 900 + 900 * 3 + 200);
  });

  it("the old order (serialize before scroll) lacks the mounted sections (control)", async () => {
    const captured = await withPage(MOUNT_ON_SCROLL, (page) => captureSerializeFirst(page));
    expect(deckCount(captured.html)).toBe(0);
  });

  it("the detector sees the mounted sections as separate bands", async () => {
    const captured = await withPage(MOUNT_ON_SCROLL, (page) => captureScrollFirst(page));
    const result = await defaultAnalyzeLayout(
      captured.html,
      { useVision: false } as Parameters<typeof defaultAnalyzeLayout>[1],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      captured.geometry!
    );
    expect(result.success).toBe(true);
    const starts = (result.sections ?? []).map((s) => s.position?.startY);
    // 各 deck の開始位置（980 / 1880 / 2780）に帯がある / a band starts at each mounted deck
    for (const y of [980, 1880, 2780]) expect(starts).toContain(y);
  });

  // 旧順序（直列化が先）と新順序（スクロールが先）が、静的な全 fixture で同じ HTML と実測になる（TDA L-2）
  // Old order (serialize first) and new order (scroll first) agree on every static fixture (TDA L-2)
  it.each(readdirSync(FIXTURE_DIR).filter((f) => f.endsWith(".html")))(
    "old and new order agree on %s",
    async (name) => {
      const fixture = readFileSync(path.join(FIXTURE_DIR, name), "utf8");
      const oldOrder = await withPage(fixture, (page) => captureSerializeFirst(page));
      const newOrder = await withPage(fixture, (page) => captureScrollFirst(page));
      expect(newOrder.html).toBe(oldOrder.html);
      expect(serialize(newOrder.geometry)).toBe(serialize(oldOrder.geometry));
    }
  );

  it("a static fixture gives the same HTML and geometry with and without the scroll", async () => {
    const fixture = readFileSync(path.join(FIXTURE_DIR, "banner-not-hero.html"), "utf8");
    const withScroll = await withPage(fixture, (page) => captureScrollFirst(page, true));
    const withoutScroll = await withPage(fixture, (page) => captureScrollFirst(page, false));
    expect(withScroll.html).toBe(withoutScroll.html);
    expect(serialize(withScroll.geometry)).toBe(serialize(withoutScroll.geometry));
  });

  it("returns to the top and stops at the iteration cap on a very tall page", async () => {
    const tall = `<!doctype html><html><body style="margin:0"><div style="height:200000px"></div></body></html>`;
    await withPage(tall, async (page) => {
      const result = await scrollThroughPageForLazyContent(page);
      expect(result).toEqual({ scrolled: true, iterations: LAZY_SCROLL_MAX_ITERATIONS });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    });
    expect(LAZY_SCROLL_MAX_ITERATIONS).toBe(50);
    expect(getLazyScrollMaxIterations()).toBe(50);
  });

  it("does not follow infinite scroll: iterations come from the initial height", async () => {
    const infinite = `<!doctype html><html><body style="margin:0"><div id="feed"><div style="height:1600px"></div></div>
      <script>
        window.addEventListener("scroll", () => {
          const feed = document.getElementById("feed");
          if (feed.children.length < 400) {
            const d = document.createElement("div");
            d.style.height = "1600px";
            d.textContent = "more";
            feed.appendChild(d);
          }
        });
      </script></body></html>`;
    await withPage(infinite, async (page) => {
      const result = await scrollThroughPageForLazyContent(page);
      // 開始時の高さ 1600px、歩幅 max(800, 500) = 800 → 2 反復 / initial 1600px, step 800 → 2
      expect(result.iterations).toBe(2);
      expect(result.iterations).toBeLessThanOrEqual(LAZY_SCROLL_MAX_ITERATIONS);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      // 歩く間に読み込まれた分は HTML に載る（ADR-0056 Amendment 8 D4、TDA M-1）/ content loaded during the steps is in the HTML
      expect((await page.content()).match(/>more</g)?.length).toBe(2);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(4800);
    });
  });

  it("a virtualised list keeps only the window near the top after the scroll", async () => {
    const virtual = `<!doctype html><html><body style="margin:0"><div id="list" style="height:6000px;position:relative"></div>
      <script>
        const list = document.getElementById("list");
        function render() {
          const first = Math.floor(window.scrollY / 100);
          list.innerHTML = "";
          for (let i = first; i < first + 12; i++) {
            const row = document.createElement("div");
            row.style.cssText = "position:absolute;left:0;right:0;height:100px;top:" + i * 100 + "px";
            row.textContent = "row-" + i;
            list.appendChild(row);
          }
        }
        window.addEventListener("scroll", render);
        render();
      </script></body></html>`;
    const captured = await withPage(virtual, (page) => captureScrollFirst(page));
    expect(captured.html).toContain("row-0");
    expect(captured.html).toContain("row-11");
    // スクロールで unmount された深い行は無い（スクロール前と同じ窓）/ deep rows are not kept
    expect(captured.html).not.toContain("row-40");
  });

  it("fails open: a page whose evaluate throws still returns without throwing", async () => {
    await withPage(MOUNT_ON_SCROLL, async (page) => {
      await page.close();
      const result = await scrollThroughPageForLazyContent(page);
      expect(result).toEqual({ scrolled: false, iterations: 0 });
    });
  });
});

describe("shouldScrollForLazyContent", () => {
  it.each([
    [{}, false, true],
    [{ fullPage: true }, false, true],
    [{ fullPage: false }, false, false],
    [{ skipScreenshot: true }, false, false],
    [{}, true, false],
  ])("%j webgl=%s → %s", (options, webgl, expected) => {
    expect(shouldScrollForLazyContent(options, webgl)).toBe(expected);
  });
});
