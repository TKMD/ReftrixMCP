// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-SECTION-GEOMETRY-FAIL-OPEN-001 (L, large-page, ADR-0056, tracked-issues testing.md §49)
 *
 * (a) 番号付けの上限（20,000 要素）を超えるページ、または測定が失敗するページでは、セクションの実測は
 *     fail-open する: Phase 0 は `sectionGeometry` 無しで完了し（番号付き HTML も state に残らない）、
 *     Phase 1 の検出は推定の位置を使い、`layout_info` は `{ measured: false }` になる。
 * (b) Phase 1 の後は `state.layoutHtml` / `state.sectionGeometry` が null（番号付き HTML のコピーと
 *     実測を後続フェーズに持ち越さない。HTML のメモリが 2 倍のまま残らない）。成功時も失敗時も同じ。
 *
 * 実 Chromium（`launchChromium()`）で合成 HTML を `setContent` で読み込み、外部ネットワークは使わない。
 * Phase 0 は本物の `processIngestPhase`（`takeIngestGeometry` を含む）、Phase 1 は本物の
 * `processLayoutPhase` と `defaultAnalyzeLayout`、測定は本物の `SectionGeometryCapture`。
 * `PageIngestAdapter.ingest` 自体は公開 URL と robots.txt の取得を要するため（egress guard が
 * ローカルの送信先を拒否する）、ingest の結果の組み立て（実測があるときだけ番号付き HTML を返し、
 * 実測を付ける）だけをテスト側で adapter と同じ順序・同じ規則で行う。
 *
 * (a) A page above the numbering cap (20,000 elements), or one whose measurement fails, fails
 *     open: Phase 0 completes without `sectionGeometry` (no numbered HTML kept in the state),
 *     Phase 1 detection uses estimated positions and `layout_info` is `{ measured: false }`.
 * (b) After Phase 1, `state.layoutHtml` / `state.sectionGeometry` are null (the numbered HTML copy
 *     and the geometry do not outlive Phase 1), on success and on failure.
 *
 * Real Chromium via `launchChromium()` on synthetic HTML (`setContent`, no external network);
 * real `processIngestPhase` (incl. `takeIngestGeometry`), `processLayoutPhase`,
 * `defaultAnalyzeLayout` and `SectionGeometryCapture`. `PageIngestAdapter.ingest` needs a public
 * URL and a robots.txt fetch (the egress guard rejects local targets), so only the ingest-result
 * assembly (numbered HTML and geometry only when measured) is done here, in the adapter's order
 * and by its rule.
 *
 * P0 standing regression. `.skip()` / `.todo()` are prohibited.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Browser, Page } from "playwright";
import { assertInvName } from "../_setup/inv-assert";
import { launchChromium } from "../../../../src/utils/launch-chromium";
import {
  PART_PID_ATTR,
  PART_PID_MAX_ELEMENTS,
  stripPartPids,
} from "../../../../src/utils/part-pid";
import { SectionGeometryCapture } from "../../../../src/services/section/section-geometry-capture";
import { buildSectionLayoutInfoKeys } from "../../../../src/services/section/section-geometry";
import type {
  IngestAdapterOptions,
  IngestResult,
} from "../../../../src/services/page-ingest-adapter";
import type { IScreenshotPersistenceService } from "../../../../src/services/screenshot-persistence.service";
import { defaultAnalyzeLayout } from "../../../../src/tools/page/handlers/layout-handler";
import {
  processIngestPhase,
  type IngestPhaseDeps,
} from "../../../../src/workers/phases/phase-0-ingest";
import {
  processLayoutPhase,
  type LayoutPhaseDeps,
} from "../../../../src/workers/phases/phase-1-layout";
import type { PhaseContext, PipelineState } from "../../../../src/workers/phases/types";
import type { LayoutServiceResult } from "../../../../src/tools/page/handlers/types";

const INV = "INV-SECTION-GEOMETRY-FAIL-OPEN-001";
const URL_UNDER_TEST = "https://example.com/inv-section-geometry-fail-open";

const SECTIONS = `
  <header><a href="#a">Home</a><a href="#b">Work</a><a href="#c">About</a><a href="#d">Contact</a></header>
  <section class="hero" style="height:600px"><h1>Big title</h1><p>Lead copy.</p><a href="#s">Start</a></section>
  <section class="features"><div><h3>One</h3><p>First</p></div><div><h3>Two</h3><p>Second</p></div><div><h3>Three</h3><p>Third</p></div></section>
  <footer><p>Company</p><p>&copy; 2026 Example</p></footer>`;

function page(body: string, head = ""): string {
  return `<!doctype html><html><head><style>body{margin:0;font:16px/1.5 sans-serif}</style>${head}</head><body>${body}</body></html>`;
}

/** 番号付けの上限を 1 つ超える要素数のページ / A page one element above the numbering cap */
const OVER_CAP_PAGE = page(
  `${SECTIONS}<div style="display:none">${"<i></i>".repeat(PART_PID_MAX_ELEMENTS)}</div>`
);

/** 測定の evaluate が throw するページ / A page whose measurement evaluate throws */
const MEASURE_THROWS_PAGE = page(
  SECTIONS,
  `<script>Element.prototype.getBoundingClientRect = function () { throw new Error("hostile"); };</script>`
);

const NORMAL_PAGE = page(SECTIONS);

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

interface IngestRun {
  numbered: boolean;
  rawHtml: string;
}

/**
 * Phase 0 の adapter の代わり: 本物の Chromium と `SectionGeometryCapture` を adapter と同じ順序で
 * 動かす（begin → content → noteSerializedHtml → fullPage screenshot → measure）。
 * Stands in for the adapter: real Chromium and `SectionGeometryCapture` in the adapter's order.
 */
function fakeIngestDeps(html: string, run: IngestRun): IngestPhaseDeps {
  return {
    pageIngestAdapter: {
      ingest: async (options: IngestAdapterOptions & { url: string }): Promise<IngestResult> => {
        const p: Page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        try {
          await p.setContent(html);
          const capture = await SectionGeometryCapture.begin(p, options, null);
          const rawHtml = await p.content();
          capture.noteSerializedHtml(rawHtml);
          const shot = await p.screenshot({ fullPage: true, type: "png" });
          const sectionGeometry = await capture.measure(p, { deadlineAt: Date.now() + 60_000 });
          run.numbered = capture.isNumbered;
          run.rawHtml = rawHtml;
          // adapter の規則: 実測があるときだけ番号付き HTML を返し、実測を付ける
          // adapter rule: numbered HTML and geometry only when measured
          const out = sectionGeometry ? rawHtml : stripPartPids(rawHtml);
          const result: IngestResult = {
            success: true,
            url: options.url,
            finalUrl: options.url,
            html: out,
            htmlSize: out.length,
            screenshots: [
              {
                viewportName: "desktop",
                viewport: { width: 1280, height: 800 },
                data: shot.toString("base64"),
                format: "png",
                fullPage: true,
                size: shot.length,
              },
            ],
            viewportInfo: {
              documentWidth: 1280,
              documentHeight: 0,
              viewportWidth: 1280,
              viewportHeight: 800,
              scrollHeight: 0,
            },
            metadata: { title: "" },
            ingestedAt: new Date(),
            source: { type: "user_provided", usageScope: "inspiration_only" },
          };
          if (sectionGeometry) result.sectionGeometry = sectionGeometry;
          return result;
        } finally {
          await p.close();
        }
      },
      getSharedBrowser: async () => browser,
    },
    prisma: { webPage: { upsert: vi.fn().mockResolvedValue({ id: "unused" }) } },
    screenshotPersistenceService: {
      saveScreenshot: vi.fn().mockResolvedValue("/tmp/unused.png"),
    } as unknown as IScreenshotPersistenceService,
  };
}

function initialState(): PipelineState {
  return {
    actualWebPageId: "",
    normalizedUrl: URL_UNDER_TEST,
    completedPhases: [],
    failedPhases: [],
    results: {},
    layoutResultForNarrative: null,
    sectionSaveResult: null,
    motionSaveResult: null,
    jsSaveResult: null,
    bgSaveResult: null,
    motionResultForEmbedding: null,
    jsAnimationsForEmbedding: null,
    scrollVisionSaveResult: null,
    scrollVisionResultForEmbedding: null,
    scrollVisionCapturesForDeferred: null,
    html: null,
    screenshotBase64: undefined,
    narrativePreDisabled: false,
    visionPreDisabled: false,
    memoryAborted: false,
  } as PipelineState;
}

function context(): PhaseContext {
  return {
    job: {
      id: "inv-section-geometry-fail-open",
      updateProgress: vi.fn().mockResolvedValue(undefined),
      extendLock: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    } as unknown as PhaseContext["job"],
    options: {
      features: { layout: true },
      // DB 保存なし・Vision なし・パーツ抽出なし / no DB save, no vision, no part extraction
      layoutOptions: { useVision: false, saveToDb: false, scrollVision: false },
      partExtractionOptions: { enabled: false },
    } as unknown as PhaseContext["options"],
    url: URL_UNDER_TEST,
    webPageId: "",
    effectiveToken: "token",
    effectiveLockDuration: 60_000,
    statusTracker: {
      startPhase: vi.fn(),
      completePhase: vi.fn(),
      failPhase: vi.fn(),
      skipPhase: vi.fn(),
    } as unknown as PhaseContext["statusTracker"],
  };
}

interface LayoutCall {
  html: string;
  geometryArg: unknown;
  result: LayoutServiceResult | null;
}

function layoutDeps(call: LayoutCall, failLayout = false): LayoutPhaseDeps {
  return {
    defaultAnalyzeLayout: async (html, options, screenshot, _cs, baseUrl, _p, _v, _pc, id, geo) => {
      call.html = html;
      call.geometryArg = geo;
      if (failLayout) throw new Error("layout analysis failed (injected)");
      const result = await defaultAnalyzeLayout(
        html,
        options as Parameters<typeof defaultAnalyzeLayout>[1],
        screenshot,
        undefined,
        baseUrl,
        undefined,
        undefined,
        undefined,
        id,
        geo
      );
      call.result = result;
      return result;
    },
    saveBackgroundDesigns: vi.fn(),
    saveSectionPatterns: vi.fn(),
    postProcessSections: vi.fn(),
    extractPartsFromSection: vi.fn(),
    saveExtractedParts: vi.fn(),
    prisma: {},
  };
}

async function runPhase0(html: string): Promise<{ state: PipelineState; run: IngestRun }> {
  const state = initialState();
  const run: IngestRun = { numbered: false, rawHtml: "" };
  const ctx = context();
  await processIngestPhase(state, ctx, fakeIngestDeps(html, run));
  return { state, run };
}

describe("INV-SECTION-GEOMETRY-FAIL-OPEN-001: section geometry fails open and is released after Phase 1", () => {
  it(`${INV} (a) a page above the ${PART_PID_MAX_ELEMENTS}-element cap finishes Phase 0 without geometry and Phase 1 uses estimates (measured:false)`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    // Arrange / Act — Phase 0
    const { state, run } = await runPhase0(OVER_CAP_PAGE);

    // Assert — Phase 0 は完了、番号付けは諦め、実測も番号付き HTML も state に無い
    expect(state.completedPhases).toContain("ingest");
    expect(state.screenshotBase64).toBeTruthy();
    expect(run.numbered).toBe(false);
    expect(run.rawHtml).not.toContain(PART_PID_ATTR);
    expect(state.sectionGeometry ?? null).toBeNull();
    expect(state.layoutHtml ?? null).toBeNull();
    expect(state.html).not.toContain(PART_PID_ATTR);

    // Act — Phase 1
    const call: LayoutCall = { html: "", geometryArg: undefined, result: null };
    await processLayoutPhase(state, context(), layoutDeps(call));

    // Assert — 推定の位置で検出し、layout_info は measured:false
    expect(state.completedPhases).toContain("layout");
    expect(call.geometryArg ?? null).toBeNull();
    expect(call.html).not.toContain(PART_PID_ATTR);
    const sections = call.result?.sections ?? [];
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      expect(section.layoutGeometry, section.type).toBeUndefined();
      expect(section.position, section.type).toBeDefined();
      expect(buildSectionLayoutInfoKeys(section.position, section.layoutGeometry)).toEqual({
        measured: false,
      });
    }
    expect(state.layoutHtml).toBeNull();
    expect(state.sectionGeometry).toBeNull();
  });

  it(`${INV} (a) a page whose measurement throws finishes Phase 0 without geometry and with unnumbered HTML`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state, run } = await runPhase0(MEASURE_THROWS_PAGE);

    // 番号は振れたが測定が失敗した → 実測なし・番号を外した HTML / numbered, measurement failed
    expect(run.numbered).toBe(true);
    expect(run.rawHtml).toContain(PART_PID_ATTR);
    expect(state.completedPhases).toContain("ingest");
    expect(state.sectionGeometry ?? null).toBeNull();
    expect(state.layoutHtml ?? null).toBeNull();
    expect(state.html).not.toContain(PART_PID_ATTR);

    const call: LayoutCall = { html: "", geometryArg: undefined, result: null };
    await processLayoutPhase(state, context(), layoutDeps(call));
    const sections = call.result?.sections ?? [];
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      expect(buildSectionLayoutInfoKeys(section.position, section.layoutGeometry)).toEqual({
        measured: false,
      });
    }
  });

  it(`${INV} (b) a measured page keeps the numbered HTML and geometry through Phase 1 only, then releases them`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0(NORMAL_PAGE);

    // Phase 0 の後: 番号付き HTML と実測は state にあり、他フェーズ用の HTML には番号が無い
    expect(state.sectionGeometry).not.toBeNull();
    expect(state.sectionGeometry!.elements.size).toBeGreaterThan(0);
    expect(state.layoutHtml).toContain(PART_PID_ATTR);
    expect(state.html).not.toContain(PART_PID_ATTR);

    const call: LayoutCall = { html: "", geometryArg: undefined, result: null };
    await processLayoutPhase(state, context(), layoutDeps(call));

    // Phase 1 は番号付き HTML と実測を使った / Phase 1 used the numbered HTML and geometry
    expect(call.html).toContain(PART_PID_ATTR);
    expect(call.geometryArg).not.toBeNull();
    const sections = call.result?.sections ?? [];
    expect(
      sections.some((s) => buildSectionLayoutInfoKeys(s.position, s.layoutGeometry).measured)
    ).toBe(true);

    // Phase 1 の後は解放、後続フェーズへの断片から番号が外れる / released after Phase 1
    expect(state.layoutHtml).toBeNull();
    expect(state.sectionGeometry).toBeNull();
    expect(state.partGeometry).toBeNull();
    for (const section of state.layoutResultForNarrative?.sections ?? []) {
      expect(section.htmlSnippet ?? "").not.toContain(PART_PID_ATTR);
    }
  });

  it(`${INV} (b) a failing Phase 1 still releases the numbered HTML and geometry`, async () => {
    assertInvName(expect.getState().currentTestName ?? "", INV);
    const { state } = await runPhase0(NORMAL_PAGE);
    expect(state.layoutHtml).toContain(PART_PID_ATTR);
    expect(state.sectionGeometry).not.toBeNull();

    const call: LayoutCall = { html: "", geometryArg: undefined, result: null };
    await processLayoutPhase(state, context(), layoutDeps(call, true));

    expect(state.failedPhases).toContain("layout");
    expect(state.layoutHtml).toBeNull();
    expect(state.sectionGeometry).toBeNull();
  });
});
