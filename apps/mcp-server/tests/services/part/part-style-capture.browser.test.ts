// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium で、パーツ実測が無効でもパーツの computed style が取れることを確かめる。
 * Phase 0 の取り込みと同じ経路（`SectionGeometryCapture` の番号付け → `capturePartStyles` →
 * 番号付き HTML からの `extractPartsFromSection`）。外部ネットワークは使わない。
 *
 * Real-Chromium check that part computed styles are stored even with part live geometry off, on the
 * same path as the Phase 0 ingest (numbering by `SectionGeometryCapture`, `capturePartStyles`, then
 * `extractPartsFromSection` on the numbered HTML). No external network.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import { SectionGeometryCapture } from "../../../src/services/section/section-geometry-capture";
import { capturePartStyles } from "../../../src/services/part/part-style-capture";
import { extractPartsFromSection } from "../../../src/services/part/part-extraction.service";
import { DEFAULT_PART_EXTRACTION_CONFIG } from "../../../src/services/part/types";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";
import { PartGeometryCapture } from "../../../src/services/part/part-live-geometry";
import { readPartStylesWhenAsked } from "../../../src/services/page-ingest-adapter";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

const PAGE = `<!doctype html><html><head><style>
  body { margin: 0; font-family: Georgia, serif; }
  h2.title { font: 700 40px "Playfair Display", Georgia, serif; color: rgb(20, 20, 60); }
  button.cta { display: block; width: 160px; height: 48px; background: rgb(220, 40, 30);
    color: #fff; border: 0; border-radius: 8px; font: 600 18px Arial, sans-serif;
    transition: background-color 0.25s ease; }
  a.plain { color: rgb(10, 120, 60); }
  button.gone { display: none; }
</style></head><body>
  <section>
    <h2 class="title">Heading</h2>
    <button class="cta">Book now</button>
    <button class="gone">Hidden</button>
    <a class="plain" href="/x">Link</a>
  </section>
</body></html>`;

describe("part computed styles without part live geometry (real Chromium)", () => {
  it("reads the styles of numbered part candidates and extraction stores them", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      expect(capture.isNumbered).toBe(true);
      const html = await page.content();
      capture.noteSerializedHtml(html);

      const candidates = capture.partCandidatePids();
      expect(candidates.length).toBeGreaterThanOrEqual(3);
      const styles = await capturePartStyles(page, candidates, {
        duplicates: capture.duplicatePids(),
      });
      expect(styles).not.toBeNull();

      const result = await extractPartsFromSection({
        sectionHtml: html,
        sectionIndex: 0,
        config: DEFAULT_PART_EXTRACTION_CONFIG,
        computedStylesMap: new Map(),
        sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 800 },
        partStyles: styles!,
      });

      const heading = result.parts.find((p) => p.partType === "heading")!;
      expect(heading.computedStyles["font-size"]).toBe("40px");
      expect(heading.computedStyles["font-weight"]).toBe("700");
      expect(heading.computedStyles["color"]).toBe("rgb(20, 20, 60)");
      expect(heading.computedStyles["font-family"]).toContain("Playfair Display");

      const cta = result.parts.find(
        (p) => p.partType === "button" && p.cssClasses.includes("cta")
      )!;
      expect(cta.computedStyles["background-color"]).toBe("rgb(220, 40, 30)");
      expect(cta.computedStyles["border-radius"]).toBe("8px");
      expect(cta.computedStyles["transition"]).toContain("0.25s");

      const link = result.parts.find((p) => p.partType === "link")!;
      expect(link.computedStyles["color"]).toBe("rgb(10, 120, 60)");

      // 番号は保存される文字列に残らない / the pid never reaches the stored snippet
      for (const part of result.parts) {
        expect(JSON.stringify({ h: part.htmlSnippet, a: part.attributes })).not.toContain(
          PART_PID_ATTR
        );
      }
    } finally {
      await page.close();
    }
  });

  it("two pages with different styling give different stored styles (not a shared default)", async () => {
    const read = async (css: string): Promise<Record<string, string>> => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      try {
        await page.setContent(
          `<!doctype html><html><head><style>${css}</style></head><body><section><button class="b">Go</button></section></body></html>`
        );
        const capture = new SectionGeometryCapture();
        await capture.start(page, false);
        const html = await page.content();
        capture.noteSerializedHtml(html);
        const styles = await capturePartStyles(page, capture.partCandidatePids());
        const result = await extractPartsFromSection({
          sectionHtml: html,
          sectionIndex: 0,
          config: DEFAULT_PART_EXTRACTION_CONFIG,
          computedStylesMap: new Map(),
          sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 800 },
          ...(styles ? { partStyles: styles } : {}),
        });
        return result.parts.find((p) => p.partType === "button")!.computedStyles;
      } finally {
        await page.close();
      }
    };
    const a = await read(".b{background:rgb(0,0,0);color:#fff;font:16px serif}");
    const b = await read(".b{background:rgb(250,200,0);color:#000;font:24px sans-serif}");
    expect(a["background-color"]).toBe("rgb(0, 0, 0)");
    expect(b["background-color"]).toBe("rgb(250, 200, 0)");
    expect(a).not.toEqual(b);
  });

  // 2026-11-09 の検証で 663 行中 573 行の computed_styles が {} だった（task 01a1c038）。PR #298 の後、
  // パーツ実測は既定で有効（#326）。その既定の経路で、DOM のあるパーツはすべて style を持つことを確かめる
  // （位置を確かめられなかった・覆われたパーツも含む）。
  // The 2026-11-09 test had computed_styles {} on 573 of 663 rows (task 01a1c038). After PR #298 part
  // live geometry is on by default (#326); on that default path every part with a DOM node has styles,
  // unverified (covered) parts included.
  it("with part live geometry on (the default), every extracted part with a DOM node has styles", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(
        PAGE.replace(
          "</section>",
          `<div style="position:relative;width:200px;height:60px">
             <button class="under" style="display:block;width:160px;height:48px;background:rgb(5,150,150)">Under</button>
             <div style="position:absolute;inset:0;background:rgb(255,255,255)"></div>
           </div></section>`
        )
      );
      const partCapture = new PartGeometryCapture();
      await partCapture.start(page);
      const html = await page.content();
      partCapture.noteSerializedHtml(html);
      await partCapture.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const geo = await partCapture.afterScreenshot(page, true, 800, png);
      expect(geo).not.toBeNull();
      // 覆われたボタンは位置を確かめられない（unverified）/ The covered button is unverified
      const underPid = Number(
        await page.evaluate(
          (attr: string) => document.querySelector("button.under")?.getAttribute(attr) ?? "NaN",
          PART_PID_ATTR
        )
      );
      expect(geo!.get(underPid)?.unverified).toBe(true);

      const result = await extractPartsFromSection({
        sectionHtml: html,
        sectionIndex: 0,
        config: DEFAULT_PART_EXTRACTION_CONFIG,
        computedStylesMap: new Map(),
        sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 800 },
        liveGeometry: geo!,
      });

      expect(result.parts.length).toBeGreaterThanOrEqual(4);
      // display:none のボタンはパーツにならない / The display:none button is not a part
      expect(result.parts.some((p) => p.cssClasses.includes("gone"))).toBe(false);
      for (const part of result.parts) {
        expect(Object.keys(part.computedStyles).length, part.partType).toBeGreaterThan(0);
      }
      const under = result.parts.find((p) => p.cssClasses.includes("under"))!;
      expect(under.computedStyles["background-color"]).toBe("rgb(5, 150, 150)");
      const cta = result.parts.find((p) => p.cssClasses.includes("cta"))!;
      expect(cta.computedStyles["background-color"]).toBe("rgb(220, 40, 30)");
    } finally {
      await page.close();
    }
  });

  it("reads styles when part live geometry is on but comes back null, and not when it exists", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      // Phase 0 と同じ順: パーツ実測が番号を振り、セクションの実測はその番号を使う
      // Same order as Phase 0: the part capture numbers, the section capture reuses it
      const partCapture = new PartGeometryCapture();
      await partCapture.start(page);
      const sectionCapture = await SectionGeometryCapture.begin(
        page,
        { captureSectionGeometry: true },
        partCapture
      );
      const html = await page.content();
      partCapture.noteSerializedHtml(html);
      sectionCapture.noteSerializedHtml(html);
      // セクションの実測は自分で番号を振っていないので候補を持たない
      // The section capture did not number the page, so it has no candidates of its own
      expect(sectionCapture.partCandidatePids()).toEqual([]);
      const deadlineAt = Date.now() + 30_000;

      const fallback = await readPartStylesWhenAsked(
        page,
        { capturePartStyles: true },
        partCapture,
        null,
        sectionCapture,
        deadlineAt
      );
      expect(fallback).not.toBeNull();
      const result = await extractPartsFromSection({
        sectionHtml: html,
        sectionIndex: 0,
        config: DEFAULT_PART_EXTRACTION_CONFIG,
        computedStylesMap: new Map(),
        sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 800 },
        partStyles: fallback!,
      });
      const cta = result.parts.find((p) => p.partType === "button")!;
      expect(cta.computedStyles["background-color"]).toBe("rgb(220, 40, 30)");

      const withGeometry = await readPartStylesWhenAsked(
        page,
        { capturePartStyles: true },
        partCapture,
        new Map([[1, { x: 0, y: 0, width: 10, height: 10 }]]),
        sectionCapture,
        deadlineAt
      );
      expect(withGeometry).toBeNull();
    } finally {
      await page.close();
    }
  });
});
