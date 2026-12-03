// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-PART-PID-NOT-PERSISTED-001（VR-M-01）
 *
 * 取り込み時に振る `data-reftrix-pid` は、パーツ抽出が実測位置を引くためだけに使い、保存・
 * ハッシュ・埋め込み・後続フェーズに渡る文字列に残さない。あわせて、実測位置があるときの
 * パーツ抽出（見えている要素だけ・実測位置と style を使う）を固定する。
 *
 * The ingest-time `data-reftrix-pid` is only a key for part extraction and never survives into a
 * persisted, hashed, embedded or later-phase string. Also pins extraction with live geometry.
 */
import { describe, expect, it } from "vitest";
import { extractPartsFromSection } from "../../../src/services/part/part-extraction.service";
import { DEFAULT_PART_EXTRACTION_CONFIG } from "../../../src/services/part/types";
import type { PartGeometryMap } from "../../../src/services/part/part-live-geometry";
import { sanitizeHtml } from "../../../src/utils/html-sanitizer";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";
import { releaseLayoutPids } from "../../../src/workers/phases/phase-1-layout";
import type { PipelineState } from "../../../src/workers/phases/types";
import { defaultAnalyzeLayout } from "../../../src/tools/page/handlers/layout-handler";
import {
  saveSectionPatterns,
  type LayoutSection,
  type SectionPatternPrismaClient,
} from "../../../src/services/worker-db-save.service";
import { saveExtractedParts } from "../../../src/services/part/part-db.service";
import type { SectionGeometry } from "../../../src/services/section/section-geometry";

const SECTION = `<section ${PART_PID_ATTR}="10">
  <h2 ${PART_PID_ATTR}="11">Title</h2>
  <button ${PART_PID_ATTR}="12" class="btn">Go</button>
  <button ${PART_PID_ATTR}="13" class="btn">Hidden at capture</button>
  <a ${PART_PID_ATTR}="14" href="/x">Link</a>
</section>`;

describe("INV-PART-PID-NOT-PERSISTED-001", () => {
  it("extraction with live geometry skips only hidden elements, uses live rect/styles, drops the pid", async () => {
    const live: PartGeometryMap = new Map([
      [11, { x: 40, y: 1010, width: 300, height: 40, styles: { "font-size": "32px" } }],
      [
        12,
        { x: 40, y: 1080, width: 120, height: 44, styles: { "background-color": "rgb(1, 2, 3)" } },
      ],
      [13, { x: 0, y: 0, width: 0, height: 0, hidden: true as const }],
      [14, { x: -20, y: 990, width: 80, height: 20 }],
    ]);
    const sectionBox = { x: 0, y: 1000, width: 1280, height: 400 };
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: sectionBox,
      liveGeometry: live,
    });

    expect(result.notVisibleCount).toBe(1);
    expect(result.parts.map((p) => p.partType).sort()).toEqual(["button", "heading", "link"]);
    const button = result.parts.find((p) => p.partType === "button")!;
    expect(button.boundingBox).toEqual({ x: 40, y: 80, width: 120, height: 44 });
    expect(button.computedStyles).toEqual({ "background-color": "rgb(1, 2, 3)" });
    // 実測値はクランプしない（セクション原点を足すと文書座標に戻る）/ live boxes are not clamped
    const link = result.parts.find((p) => p.partType === "link")!;
    expect(link.boundingBox).toEqual({ x: -20, y: -10, width: 80, height: 20 });

    for (const part of result.parts) {
      expect(JSON.stringify({ h: part.htmlSnippet, a: part.attributes })).not.toContain(
        PART_PID_ATTR
      );
    }
  });

  it("extraction keeps an element missing from the live geometry, without a position (as with the flag off)", async () => {
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 1000, width: 1280, height: 400 },
      liveGeometry: new Map([[12, { x: 40, y: 1080, width: 120, height: 44 }]]),
    });
    const off = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 1000, width: 1280, height: 400 },
    });
    expect(result.notVisibleCount).toBe(0);
    expect(result.parts.length).toBe(off.parts.length);
    const positioned = result.parts.filter((p) => p.boundingBox.width > 0);
    expect(positioned.map((p) => p.boundingBox)).toEqual([
      { x: 40, y: 80, width: 120, height: 44 },
    ]);
  });

  it("extraction without live geometry is unchanged (no notVisibleCount, JSDOM boxes)", async () => {
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
    });
    expect(result.notVisibleCount).toBeUndefined();
    expect(result.parts.filter((p) => p.partType === "button")).toHaveLength(2);
    for (const part of result.parts) {
      expect(JSON.stringify({ h: part.htmlSnippet, a: part.attributes })).not.toContain(
        PART_PID_ATTR
      );
    }
  });

  it("sanitizeHtml strips pids on the DOMPurify path", () => {
    expect(sanitizeHtml(SECTION)).not.toContain(PART_PID_ATTR);
    expect(
      sanitizeHtml(
        `<html><head><title>t</title></head><body ${PART_PID_ATTR}="0"><p ${PART_PID_ATTR}="1">x</p></body></html>`,
        { preserveDocumentStructure: true }
      )
    ).not.toContain(PART_PID_ATTR);
  });

  it("sanitizeHtml strips pids on the bypass path for huge HTML", () => {
    const huge = `<div ${PART_PID_ATTR}="1">` + "<p>x</p>".repeat(200_000) + `</div>`;
    expect(huge.length).toBeGreaterThan(1_000_000);
    expect(sanitizeHtml(huge)).not.toContain(PART_PID_ATTR);
  });

  it("releaseLayoutPids strips snippets handed to later phases and drops the numbered HTML", () => {
    const state = {
      layoutHtml: SECTION,
      partGeometry: new Map(),
      sectionGeometry: {
        viewport: { width: 1, height: 1 },
        documentHeight: 1,
        elements: new Map(),
      },
      layoutResultForNarrative: {
        sections: [{ htmlSnippet: SECTION }, { htmlSnippet: undefined }],
      },
    } as unknown as PipelineState;
    releaseLayoutPids(state);
    expect(state.layoutHtml).toBeNull();
    expect(state.partGeometry).toBeNull();
    // ADR-0056: セクションの実測も同じ寿命 / section geometry has the same lifetime
    expect(state.sectionGeometry).toBeNull();
    const sections = (
      state.layoutResultForNarrative as unknown as { sections: Array<{ htmlSnippet?: string }> }
    ).sections;
    expect(sections[0]!.htmlSnippet).not.toContain(PART_PID_ATTR);
  });

  // TDA L-5: 既定の経路（パーツ実測 OFF・セクション実測 ON）でも、番号付き HTML で解析した
  // セクションと、そこから抽出したパーツの保存値に番号が残らない。
  // TDA L-5: on the default path (part live geometry OFF, section geometry ON) neither the saved
  // sections analyzed from numbered HTML nor the parts extracted from them keep a pid.
  it("default path (section geometry only): saved sections and parts carry no pid", async () => {
    const numberedPage = `<!doctype html><html><body ${PART_PID_ATTR}="0">
      <header ${PART_PID_ATTR}="1"><nav ${PART_PID_ATTR}="2"><a ${PART_PID_ATTR}="3" href="/a">Home</a><a ${PART_PID_ATTR}="4" href="/b">Docs</a><a ${PART_PID_ATTR}="5" href="/c">Blog</a></nav></header>
      ${SECTION.replace("<section ", '<section class="features" ')}
      <footer ${PART_PID_ATTR}="20"><p ${PART_PID_ATTR}="21">Company</p></footer>
    </body></html>`;
    const geometry: SectionGeometry = {
      viewport: { width: 1280, height: 800 },
      documentHeight: 1600,
      elements: new Map([
        [1, { x: 0, y: 0, width: 1280, height: 80 }],
        [10, { x: 0, y: 80, width: 1280, height: 1200 }],
        [20, { x: 0, y: 1280, width: 1280, height: 320 }],
      ]),
    };
    const layout = await defaultAnalyzeLayout(
      numberedPage,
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
    const sections = (layout.sections ?? []) as LayoutSection[];
    expect(sections.length).toBeGreaterThan(0);
    // 解析の中間結果には番号が残っている（前提の確認）/ the analysis itself still sees pids
    expect(sections.some((s) => (s.htmlSnippet ?? "").includes(PART_PID_ATTR))).toBe(true);

    const sectionRows: unknown[] = [];
    const sectionPrisma: SectionPatternPrismaClient = {
      sectionPattern: {
        deleteMany: async () => ({ count: 0 }),
        createMany: async (args: { data: unknown[] }) => {
          sectionRows.push(...args.data);
          return { count: args.data.length };
        },
      },
    } as unknown as SectionPatternPrismaClient;
    await saveSectionPatterns(sectionPrisma, "page-1", sections);
    expect(sectionRows.length).toBe(sections.length);
    expect(JSON.stringify(sectionRows)).not.toContain(PART_PID_ATTR);

    const partRows: unknown[] = [];
    const partPrisma = {
      componentPart: {
        createMany: async (args: { data: unknown[] }) => {
          partRows.push(...args.data);
          return { count: args.data.length };
        },
      },
    };
    for (const [index, section] of sections.entries()) {
      const { parts } = await extractPartsFromSection({
        sectionHtml: section.htmlSnippet ?? "",
        sectionIndex: index,
        config: DEFAULT_PART_EXTRACTION_CONFIG,
        computedStylesMap: new Map(),
        sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
      });
      await saveExtractedParts(partPrisma as never, "page-1", `section-${index}`, parts, null);
    }
    expect(partRows.length).toBeGreaterThan(0);
    expect(JSON.stringify(partRows)).not.toContain(PART_PID_ATTR);
  });
});
