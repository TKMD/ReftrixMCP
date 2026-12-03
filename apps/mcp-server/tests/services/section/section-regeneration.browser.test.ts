// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium で、実測した typeScale / media / alignment を layout_info の key にし、それから
 * layout.generate_code の骨格を作り、骨格を `design.verify_reproduction` と同じ描画・構造比較
 * （renderCandidate + compareParts）で元のセクションと比べる（ADR-0056 Amendment 3）。
 * 外部ネットワークは使わない（合成 HTML を setContent / data: URL で読み込む）。
 *
 * Real-Chromium check (ADR-0056 Amendment 3): the measured typeScale / media / alignment become
 * layout_info keys, the layout.generate_code skeleton is built from them, and the skeleton is
 * compared to the original section with the same render and structural comparison as
 * `design.verify_reproduction` (renderCandidate + compareParts). No external network (synthetic
 * HTML via setContent and data: URLs).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  SectionGeometryCapture,
  measureSectionExtrasRaw,
} from "../../../src/services/section/section-geometry-capture";
import {
  buildSectionLayoutInfoKeys,
  sectionLayoutGeometryFor,
  type SectionGeometry,
} from "../../../src/services/section/section-geometry";
import { defaultAnalyzeLayout } from "../../../src/tools/page/handlers/layout-handler";
import { LayoutToCodeService } from "../../../src/services/layout-to-code.service";
import { renderCandidate } from "../../../src/services/design/reproduction-render.service";
import {
  compareParts,
  type CandidatePart,
  type ReferencePart,
} from "../../../src/services/design/reproduction-scoring";
import type { CodeGeneratorOptions, SectionPattern } from "../../../src/tools/layout/to-code.tool";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

const VIEWPORT = { width: 1280, height: 800 };

/** 描画済みの 1x1 画像（外部通信なし）/ A tiny data: image (no network) */
const PIXEL =
  "data:image/svg+xml;utf8," +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"/>');

/** 実測と解析の結果（セクション 1 つ分）/ Measure and analyze one page */
async function measureAndAnalyze(
  page: Page,
  html: string
): Promise<{ geometry: SectionGeometry; sections: Awaited<ReturnType<typeof analyze>> }> {
  await page.setContent(html);
  const capture = new SectionGeometryCapture();
  await capture.start(page, false);
  const numbered = await page.content();
  capture.noteSerializedHtml(numbered);
  await page.screenshot({ fullPage: true, type: "png" });
  const geometry = await capture.measure(page);
  expect(geometry).not.toBeNull();
  return { geometry: geometry!, sections: await analyze(numbered, geometry!) };
}

async function analyze(html: string, geometry: SectionGeometry) {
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
  expect(result.success).toBe(true);
  return result.sections ?? [];
}

const PLANS_CSS = `
  body { margin: 0; }
  .plans { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 24px;
    padding: 48px 32px 64px 32px; text-align: center; }
  .plans h2 { font-size: 36px; line-height: 44px; font-weight: 700; }
  .plans p { font-size: 17px; line-height: 26px; }
`;
const PLANS_SECTION = `<section class="plans"><h2>Plans</h2><p>Pick one.</p></section>`;

describe("typeScale / media / alignment are measured (real Chromium)", () => {
  it("records computed heading and body styles, large media, and alignment", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      const { sections } = await measureAndAnalyze(
        page,
        `<!doctype html><html><head><style>
          body { margin: 0; font: 16px/24px Arial, sans-serif; }
          header { height: 80px; }
          .band { padding: 40px 32px; text-align: center; }
          .band h1 { font-size: 48px; line-height: 56px; font-weight: 800; }
          .band h3 { font-size: 22px; font-weight: 600; }
          .band p { font-size: 18px; }
          .band img { display: block; width: 400px; height: 300px; margin: 0 auto; }
          .band svg { display: block; width: 24px; height: 24px; }
          .tile { height: 500px; background-image: url("${PIXEL}"); }
        </style></head><body>
          <header><a href="#">Home</a></header>
          <section class="band"><h1>Big</h1><h3>Sub</h3><h3>Second</h3><p>Lead</p>
            <img src="${PIXEL}" alt=""><svg viewBox="0 0 1 1"></svg></section>
          <section class="tile"><h2>Tile heading</h2><p>Some tile copy that reads like content.</p></section>
        </body></html>`
      );
      const band = sections.find((s) => s.layoutGeometry?.typeScale?.headings[0]?.level === 1);
      expect(band, "section with an h1").toBeDefined();
      const keys = buildSectionLayoutInfoKeys(band!.position, band!.layoutGeometry);
      expect(keys.typeScale?.headings).toEqual([
        {
          level: 1,
          fontSize: 48,
          lineHeight: 56,
          fontWeight: 800,
          fontFamily: "Arial",
          color: "rgb(0, 0, 0)",
        },
        // 2 つ目の h3 は使わない / the second h3 is not used
        {
          level: 3,
          fontSize: 22,
          lineHeight: 24,
          fontWeight: 600,
          fontFamily: "Arial",
          color: "rgb(0, 0, 0)",
        },
      ]);
      expect(keys.typeScale?.body).toMatchObject({ fontSize: 18, fontFamily: "Arial" });
      expect(keys.alignment).toBe("center");
      // 24x24 のアイコンは除き、400x300 の画像だけ / the 24px icon is skipped, the 400x300 image kept
      expect(keys.media).toHaveLength(1);
      expect(keys.media?.[0]?.kind).toBe("img");
      expect(keys.media?.[0]?.bbox.width).toBeCloseTo(400, 0);
      expect(keys.media?.[0]?.bbox.height).toBeCloseTo(300, 0);
      // URL は持たない / no URL is kept
      expect(JSON.stringify(keys)).not.toContain("data:");

      const tile = sections.find((s) => s.layoutGeometry?.media?.some((m) => m.kind === "bg"));
      expect(tile, "section with a background image").toBeDefined();
      const tileKeys = buildSectionLayoutInfoKeys(tile!.position, tile!.layoutGeometry);
      expect(tileKeys.media?.[0]?.bbox.height).toBeCloseTo(500, 0);
    } finally {
      await page.close();
    }
  });

  it("returns at most six media, largest first, from the page itself (L-2)", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      const imgs = Array.from(
        { length: 12 },
        (_, i) =>
          `<img src="${PIXEL}" alt="" style="display:block;width:${100 + i * 20}px;height:100px">`
      ).join("");
      await page.setContent(
        `<!doctype html><html><body style="margin:0"><section><h2>Gallery</h2><p>Many images</p>${imgs}</section></body></html>`
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      const raw = (await measureSectionExtrasRaw(page, 5_000)) as unknown[][];
      const row = raw.find((r) => Array.isArray(r[3]) && (r[3] as unknown[]).length > 0);
      const media = row?.[3] as number[][] | undefined;
      expect(media).toHaveLength(6);
      const areas = (media ?? []).map((m) => Number(m[3]) * Number(m[4]));
      expect([...areas].sort((a, b) => b - a)).toEqual(areas);
      expect(areas[0]).toBe(320 * 100);
    } finally {
      await page.close();
    }
  });

  it("derives alignment from a flex main axis", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      const { sections } = await measureAndAnalyze(
        page,
        `<!doctype html><html><head><style>
          body { margin: 0; }
          .row { display: flex; justify-content: center; padding: 40px; height: 200px; }
          .col { display: flex; flex-direction: column; align-items: flex-end; padding: 40px; height: 200px; }
        </style></head><body>
          <section class="row"><h2>Row</h2><p>Centered by justify-content</p></section>
          <section class="col"><h2>Col</h2><p>Right by align-items</p></section>
        </body></html>`
      );
      const alignments = sections.map(
        (s) => buildSectionLayoutInfoKeys(s.position, s.layoutGeometry).alignment
      );
      expect(alignments).toContain("center");
      expect(alignments).toContain("right");
    } finally {
      await page.close();
    }
  });
});

describe("colours are measured (real Chromium, ADR-0056 Amendment 15)", () => {
  it("records the root background and the heading / body colours, never a transparent one", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      const { sections } = await measureAndAnalyze(
        page,
        `<!doctype html><html><head><style>
          body { margin: 0; font: 16px/24px Arial, sans-serif; color: rgb(20, 20, 20); }
          section { padding: 48px 32px; height: 400px; }
          .dark { background-color: #102030; color: rgb(240, 240, 240); }
          .dark h2 { color: #ffcc00; }
          .dark p { color: rgba(255, 255, 255, 0.7); }
          .plain h2 { color: rgb(200, 0, 0); }
        </style></head><body>
          <section class="dark"><h2>Dark band</h2><p>Light copy on a dark background.</p></section>
          <section class="plain"><h2>Plain</h2><p>Body copy on the page background.</p></section>
        </body></html>`
      );
      const keysOf = (heading: string) => {
        const s = sections.find((x) => JSON.stringify(x).includes(heading));
        expect(s, heading).toBeDefined();
        return buildSectionLayoutInfoKeys(s!.position, s!.layoutGeometry);
      };
      const dark = keysOf("Dark band");
      expect(dark.measured).toBe(true);
      expect(dark.background).toBe("rgb(16, 32, 48)");
      expect(dark.typeScale?.headings[0]?.color).toBe("rgb(255, 204, 0)");
      expect(dark.typeScale?.body?.color).toBe("rgba(255, 255, 255, 0.7)");

      const plain = keysOf("Plain");
      expect(plain.measured).toBe(true);
      // 根に背景色が無い（透明）なら書かない / a transparent root writes no background
      expect(plain.background).toBeUndefined();
      expect(plain.typeScale?.headings[0]?.color).toBe("rgb(200, 0, 0)");
      expect(plain.typeScale?.body?.color).toBe("rgb(20, 20, 20)");
    } finally {
      await page.close();
    }
  });

  it("keeps the rects and the root background when the extras evaluate fails (fail-open)", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      await page.setContent(
        `<!doctype html><html><body style="margin:0"><section style="height:400px;background:#123456;color:#abcdef"><h2>T</h2><p>Copy</p></section></body></html>`
      );
      const capture = new SectionGeometryCapture();
      await capture.start(page, false);
      // 追加の測定だけが使う Element.querySelector を壊す（矩形・style の evaluate は使わない）
      // Break Element.querySelector, used only by the extras evaluate (not by the rect / style one)
      await page.evaluate(() => {
        Element.prototype.querySelector = () => {
          throw new Error("broken by the page");
        };
      });
      const geometry = await capture.measure(page);
      expect(geometry).not.toBeNull();
      const root = [...geometry!.elements.values()].find((g) => g.height === 400);
      expect(root, "the 400px section is measured").toBeDefined();
      expect(root!.typeScale).toBeUndefined();
      const pid = [...geometry!.elements.entries()].find(([, g]) => g === root)![0];
      const keys = buildSectionLayoutInfoKeys(
        { startY: root!.y, endY: root!.y + 400, height: 400 },
        sectionLayoutGeometryFor(geometry, pid)
      );
      expect(keys.measured).toBe(true);
      expect(keys.background).toBe("rgb(18, 52, 86)");
      expect(keys.typeScale).toBeUndefined();
    } finally {
      await page.close();
    }
  });
});

describe("the regenerated skeleton matches the original (design.verify_reproduction structural diff)", () => {
  const options = { framework: "html", typescript: true, tailwind: false } as CodeGeneratorOptions;

  async function regenerate(layoutKeys: Record<string, unknown>): Promise<string> {
    const pattern: SectionPattern = {
      id: "s1",
      webPageId: "w1",
      sectionType: "feature",
      positionIndex: 0,
      layoutInfo: { heading: "Plans", description: "Pick one.", ...layoutKeys },
      webPage: {
        id: "w1",
        url: "https://example.com",
        sourceType: "user_provided",
        usageScope: "inspiration_only",
      },
    };
    const { code } = await new LayoutToCodeService().generateCode(pattern, options);
    const match = /<section[\s\S]*<\/section>/.exec(code);
    expect(match, "generated section").not.toBeNull();
    return match![0];
  }

  it("has no high or medium diffs on layout and type (same grid, gap, padding, heading size)", async () => {
    const page = await browser.newPage({ viewport: VIEWPORT });
    let keys: Record<string, unknown>;
    try {
      const { sections } = await measureAndAnalyze(
        page,
        `<!doctype html><html><head><style>${PLANS_CSS}</style></head><body>${PLANS_SECTION}</body></html>`
      );
      const plans = sections.find((s) => s.layoutGeometry?.grid?.columns === 3);
      expect(plans, "measured grid section").toBeDefined();
      keys = { ...buildSectionLayoutInfoKeys(plans!.position, plans!.layoutGeometry) };
    } finally {
      await page.close();
    }
    expect(keys["measured"]).toBe(true);

    const generated = await regenerate(keys);
    const original = await renderCandidate({
      html: PLANS_SECTION,
      css: PLANS_CSS,
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });
    const rebuilt = await renderCandidate({
      html: generated,
      css: "",
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });

    // 元のセクションの部品を参照として、骨格と比べる / the original's parts are the reference
    const refs: ReferencePart[] = original.parts.map((p: CandidatePart) => ({
      partType: p.partType,
      text: p.text,
      rect: p.rect,
      styles: p.styles,
      highPii: false,
    }));
    expect(refs.length).toBeGreaterThan(0);
    const result = compareParts(refs, rebuilt.parts, 100);
    const heavy = result.diffs.filter((d) => d.severity !== "low");
    expect(heavy, JSON.stringify(heavy)).toEqual([]);
    expect(result.missingParts).toEqual([]);
    expect(result.layoutScore ?? 0).toBeGreaterThanOrEqual(0.9);
    expect(result.styleScore ?? 0).toBeGreaterThanOrEqual(0.9);

    // 対照: 実測の key が無い骨格は、同じ比較で目に見えて悪い（比較に判別力がある）
    // Control: a skeleton without the measured keys is visibly worse under the same comparison
    const plain = await renderCandidate({
      html: await regenerate({}),
      css: "",
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });
    const plainResult = compareParts(refs, plain.parts, 100);
    expect(plainResult.diffs.some((d) => d.severity !== "low")).toBe(true);
    expect(plainResult.styleScore ?? 1).toBeLessThan(result.styleScore ?? 0);
  });

  it("the skeleton's computed layout equals the measured values", async () => {
    const keys = {
      measured: true,
      measuredGrid: { display: "grid", columns: 3, gap: 24 },
      spacing: { paddingTop: 48, paddingRight: 32, paddingBottom: 64, paddingLeft: 32 },
      typeScale: { headings: [{ level: 2, fontSize: 36, lineHeight: 44, fontWeight: 700 }] },
      alignment: "center",
    };
    const generated = await regenerate(keys);
    const page = await browser.newPage({ viewport: VIEWPORT });
    try {
      await page.setContent(`<!doctype html><body style="margin:0">${generated}</body>`);
      const computed = await page.evaluate(() => {
        const s = getComputedStyle(document.querySelector("section")!);
        const h = getComputedStyle(document.querySelector("h2")!);
        return {
          display: s.display,
          columns: s.gridTemplateColumns.split(" ").length,
          gap: s.columnGap,
          padding: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft],
          align: s.textAlign,
          h2: [h.fontSize, h.lineHeight, h.fontWeight],
        };
      });
      expect(computed).toEqual({
        display: "grid",
        columns: 3,
        gap: "24px",
        padding: ["48px", "32px", "64px", "32px"],
        align: "center",
        h2: ["36px", "44px", "700"],
      });
    } finally {
      await page.close();
    }
  });
});
