// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ページが `function scrollX(){}` / `function scrollY(){}` を global に宣言すると `window.scrollX/Y` が
 * 関数になり、ページ内の測定で `r.left + sx` が文字列の連結になって、すべての位置が数値の検査で
 * 黙って捨てられていた（criterion.com: 39 件中 0 件、`[SectionGeometry] No usable measurement`）。
 * 実 Chromium で、上書きされたページをスクロールした状態でもパーツ・セクションの位置が数値で
 * 正しく取れることを確かめる。外部ネットワークは使わない（setContent）。
 *
 * A page declaring global `function scrollX(){}` / `function scrollY(){}` turns `window.scrollX/Y`
 * into functions, so in-page `r.left + sx` concatenated strings and every position was dropped
 * silently by the numeric check (criterion.com: 0 of 39 parts, `[SectionGeometry] No usable
 * measurement`). Real Chromium: on such a page, scrolled, part and section positions still come
 * back as correct numbers. No external network (setContent).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Browser, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  PART_PID_ATTR,
  PART_MEASURE_STATUS,
  assignPartPids,
  hasPosition,
  measurePartGeometry,
} from "../../../src/services/part/part-live-geometry";
import {
  SectionGeometryCapture,
  measureSectionExtrasRaw,
} from "../../../src/services/section/section-geometry-capture";
import { resolveLiveSectionGeometry } from "../../../src/services/part/section-screenshot-fallback.service";
import { runBboxPageEvaluate } from "../../../src/services/part/part-bbox-playwright.service";
import { countNonNumericRows } from "../../../src/services/section/section-geometry";
import { BboxResolutionPipeline } from "../../../src/services/part/bbox-resolution-pipeline";
import type { PartBboxEnvConfig } from "../../../src/utils/env-validators";
import { logger } from "../../../src/utils/logger";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

// 関数で上書き（criterion.com）と、数値で上書き（`var scrollY = 0`、polyfill の代入）。数値の上書きは
// typeof の検査を通るので、scrollingElement を先に読む必要がある（TDA M-1）
// A function shadow (criterion.com) and a numeric shadow (`var scrollY = 0`, a polyfill assignment);
// a numeric one passes a typeof check, so scrollingElement must be read first (TDA M-1)
const SHADOWS = [
  { kind: "function", script: "function scrollX() { return 0; } function scrollY() { return 0; }" },
  { kind: "number", script: "var scrollX = 0; var scrollY = 0;" },
] as const;

const page = (script: string): string => `<!doctype html><html><head>
<script>${script}</script>
<style>body { margin: 0; width: 3000px } section { height: 900px; padding: 40px; box-sizing: border-box }</style>
</head><body>
  <section id="s1"><h1>Top</h1><a id="top-link" href="#a">Top link</a></section>
  <section id="s2"><h2>Second</h2><button id="btn" style="display:block;width:200px;height:50px;margin-left:300px">Go</button>
    <img id="pic" alt="" style="display:block;width:400px;height:300px;background:#888"></section>
  <section id="s3"><p>Third</p></section>
</body></html>`;

async function open(shadow: (typeof SHADOWS)[number]): Promise<Page> {
  const p = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await p.setContent(page(shadow.script));
  await p.evaluate(() => document.scrollingElement!.scrollTo(150, 1000));
  // 上書きが効いている（このテストの前提）/ the shadowing is in effect (the premise of this test)
  const seen = await p.evaluate(() => [typeof window.scrollY, String(window.scrollY)]);
  expect(seen[0]).toBe(shadow.kind);
  if (shadow.kind === "number") expect(seen[1]).toBe("0");
  return p;
}

/** 文書座標の矩形（scrollingElement から）/ Document-space rect, read via scrollingElement */
async function docRect(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.evaluate((elId: string) => {
    const r = document.getElementById(elId)!.getBoundingClientRect();
    const se = document.scrollingElement!;
    return { x: r.left + se.scrollLeft, y: r.top + se.scrollTop };
  }, id);
}

async function pidOf(page: Page, id: string): Promise<number> {
  const v = await page.evaluate(
    (a: { id: string; attr: string }) =>
      document.getElementById(a.id)?.getAttribute(a.attr) ?? null,
    { id, attr: PART_PID_ATTR }
  );
  expect(v, id).not.toBeNull();
  return Number(v);
}

describe.each(SHADOWS)(
  "measurement on a page that shadows scrollX / scrollY with a $kind (real Chromium)",
  (shadow) => {
    it("part live geometry returns numeric positions", async () => {
      const page = await open(shadow);
      try {
        await assignPartPids(page);
        const pid = await pidOf(page, "btn");
        const geometry = await measurePartGeometry(page, [pid], false);
        const g = geometry.get(pid);
        expect(hasPosition(g)).toBe(true);
        const want = await docRect(page, "btn");
        expect(g!.x).toBeCloseTo(want.x, 0);
        expect(g!.y).toBeCloseTo(want.y, 0);
        expect(want.y).toBeGreaterThan(900);
      } finally {
        await page.close();
      }
    });

    it("section geometry and its extras return numeric positions", async () => {
      const page = await open(shadow);
      try {
        const capture = new SectionGeometryCapture();
        await capture.start(page, false);
        const geometry = await capture.measure(page);
        expect(geometry).not.toBeNull();
        const s2 = geometry!.elements.get(await pidOf(page, "s2"))!;
        const want = await docRect(page, "s2");
        expect(s2.x).toBeCloseTo(want.x, 0);
        expect(s2.y).toBeCloseTo(want.y, 0);

        const rows = (await measureSectionExtrasRaw(page, 5_000)) as unknown[][];
        const pic = await docRect(page, "pic");
        const media = rows.flatMap((r) => (Array.isArray(r[3]) ? (r[3] as unknown[][]) : []));
        const img = media.find((m) => m[0] === "img");
        expect(img).toBeDefined();
        expect(img![1]).toBeCloseTo(pic.x, 0);
        expect(img![2]).toBeCloseTo(pic.y, 0);
      } finally {
        await page.close();
      }
    });

    it("the screenshot fallback and the bbox pass return numeric positions", async () => {
      const page = await open(shadow);
      try {
        const live = await resolveLiveSectionGeometry(page, "#s3");
        expect(live).not.toBeNull();
        expect(live!.top).toBeCloseTo((await docRect(page, "s3")).y, 0);

        await page.evaluate(() => document.scrollingElement!.scrollTo(0, 950));
        const [r] = await runBboxPageEvaluate(page, [
          {
            id: "p1",
            sectionSelector: "#s2",
            selectors: ["#btn"],
            sectionStartY: 900,
            sampleIndex: 0,
          },
        ]);
        expect(r).not.toBeNull();
        expect(Number.isFinite(r!.y)).toBe(true);
        expect(r!.y).toBeCloseTo((await docRect(page, "btn")).y - 900, 0);
      } finally {
        await page.close();
      }
    });

    it("the bbox pre-emptive scroll walks the page instead of stopping after one step", async () => {
      const page = await open(shadow);
      try {
        await page.evaluate(() => {
          document.scrollingElement!.scrollTo(0, 0);
          const w = window as unknown as { __maxTop: number };
          w.__maxTop = 0;
          window.addEventListener("scroll", () => {
            w.__maxTop = Math.max(w.__maxTop, document.scrollingElement!.scrollTop);
          });
        });
        const pipeline = new BboxResolutionPipeline({
          preEmptiveScrollMaxIterations: 3,
        } as unknown as PartBboxEnvConfig);
        await (
          pipeline as unknown as { preEmptiveScrollReplay(p: Page): Promise<void> }
        ).preEmptiveScrollReplay(page);
        // 1 歩 = 800 × 0.8 = 640px。3 歩で 1920px まで進む（止まると 640px）
        // one step = 800 × 0.8 = 640 px; three steps reach 1920 px (stopping early leaves 640 px)
        const maxTop = await page.evaluate(
          () => (window as unknown as { __maxTop: number }).__maxTop
        );
        const bottom = await page.evaluate(
          () => document.scrollingElement!.scrollHeight - document.scrollingElement!.clientHeight
        );
        expect(bottom).toBeGreaterThan(1280);
        expect(maxTop).toBeGreaterThanOrEqual(Math.min(1920, bottom));
        expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
      } finally {
        await page.close();
      }
    });
  }
);

describe("dropping non-numeric measurements is observable", () => {
  it("part measurement warns once with counts when every row is non-numeric", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const ok = PART_MEASURE_STATUS.ok;
      const fake = {
        evaluate: async (): Promise<unknown> => [
          [1, "0function scrollX(){}", 10, 20, 20, null, ok],
          [2, 5, "0function scrollY(){}", 20, 20, null, ok],
        ],
      } as unknown as Page;
      const map = await measurePartGeometry(fake, [1, 2], false);
      expect(map.size).toBe(0);
      const calls = warn.mock.calls.filter((c) => String(c[0]).startsWith("[PartLiveGeometry]"));
      expect(calls).toHaveLength(1);
      expect(calls[0]![1]).toEqual({ rows: 2, nonNumericRows: 2 });
      expect(JSON.stringify(calls[0])).not.toContain("function");
    } finally {
      warn.mockRestore();
    }
  });

  it("section payload counts non-numeric rows without page text", () => {
    const counts = countNonNumericRows({
      rows: [
        [1, "0function scrollX(){}", 0, 10, 10],
        [2, 0, 0, 10, 10],
      ],
    });
    expect(counts).toEqual({ rows: 2, nonNumericRows: 1 });
    expect(countNonNumericRows(null)).toEqual({ rows: 0, nonNumericRows: 0 });
  });
});
