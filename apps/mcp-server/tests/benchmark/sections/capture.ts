// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ベンチの取得と解析。実サイトは page.analyze の Phase 0 と同じ取り込み（`pageIngestAdapter.ingest`、
 * 中で `launchChromium()` を使う）で取得し、Phase 1 と同じ `defaultAnalyzeLayout` に実測を渡す。
 * DB には書かない（`defaultAnalyzeLayout` は DB に触れない。Vision は使わない）。
 * 合成 fixture は自作 HTML を `setContent` で読み込み、ネットワークを使わない。
 *
 * Capture and analysis for the section bench. Real sites go through the same ingest as page.analyze
 * Phase 0 (`pageIngestAdapter.ingest`, which uses `launchChromium()`), and the measured geometry is
 * passed to `defaultAnalyzeLayout` as in Phase 1. Nothing is written to a DB (`defaultAnalyzeLayout`
 * does not touch it; Vision is off). Synthetic fixtures are loaded with `setContent` (no network).
 *
 * @module tests/benchmark/sections/capture
 */
import type { Browser } from "playwright";
import { pageIngestAdapter } from "../../../src/services/page-ingest-adapter";
import { scrollThroughPageForLazyContent } from "../../../src/services/page-lazy-scroll";
import { SectionGeometryCapture } from "../../../src/services/section/section-geometry-capture";
import {
  buildSectionLayoutInfoKeys,
  type SectionGeometry,
} from "../../../src/services/section/section-geometry";
import { countRegenerable, type RegenerableCounts } from "./regenerable";
import { defaultAnalyzeLayout } from "../../../src/tools/page/handlers/layout-handler";
import type { ContinuationFold } from "../../../src/services/page/section-postprocessor.service";
import { EVAL_GROUP_ATTR, mergeLabelGroups } from "./label-groups";
import type { EvalSection } from "./scorer";

export interface Viewport {
  width: number;
  height: number;
}

export interface CapturedPage {
  url: string;
  finalUrl: string;
  /** 番号付きの HTML（実測が取れたとき）/ Numbered HTML when geometry was measured */
  html: string;
  geometry: SectionGeometry | null;
  /** フルページのスクリーンショット（PNG）/ Full-page screenshot (PNG) */
  screenshotPng: Buffer | null;
}

/** 取り込みのタイムアウト（Phase 0 の既定と同じ）/ Ingest timeout (Phase 0 default) */
export const BENCH_INGEST_TIMEOUT_MS = 60_000;

/** Phase 0 と同じ設定で取り込む / Ingest with the Phase 0 options */
export async function captureUrl(url: string, viewport: Viewport): Promise<CapturedPage> {
  const result = await pageIngestAdapter.ingest({
    url,
    timeout: BENCH_INGEST_TIMEOUT_MS,
    waitForDomStable: true,
    simulateUserInteraction: true,
    skipScreenshot: false,
    capturePartGeometry: false,
    captureSectionGeometry: true,
    viewport,
  });
  if (!result.success || !result.html) {
    throw new Error(result.error ?? `ingest failed: ${url}`);
  }
  const shot = result.screenshots?.[0]?.data;
  return {
    url,
    finalUrl: result.finalUrl,
    html: result.html,
    geometry: result.sectionGeometry ?? null,
    screenshotPng: shot ? Buffer.from(shot, "base64") : null,
  };
}

/** 取り込みのブラウザを閉じる / Close the ingest browser */
export async function closeCapture(): Promise<void> {
  await pageIngestAdapter.close();
}

/** 合成 fixture のラベルの属性 / Attribute marking a labelled element in synthetic fixtures */
export const EVAL_LABEL_ATTR = "data-eval-label";

export interface CapturedSynthetic {
  html: string;
  geometry: SectionGeometry | null;
  labels: EvalSection[];
}

/**
 * 合成 fixture を実 Chromium で描画して測る。ラベルは `data-eval-label` を持つ要素の実測の帯で、
 * 解析に渡す HTML からは属性を外す。
 * Render and measure a synthetic fixture; labels are the measured bands of elements carrying
 * `data-eval-label`, and the attribute is removed from the HTML passed to analysis.
 */
export async function captureSynthetic(
  browser: Browser,
  fixtureHtml: string,
  viewport: Viewport
): Promise<CapturedSynthetic> {
  const page = await browser.newPage({ viewport });
  try {
    await page.setContent(fixtureHtml);
    // Phase 0 と同じ順序: lazy scroll → 番号付け → 直列化（ADR-0056 Amendment 8）
    // Same order as Phase 0: lazy scroll → numbering → serialization (ADR-0056 Amendment 8)
    await scrollThroughPageForLazyContent(page);
    const capture = new SectionGeometryCapture();
    await capture.start(page, false);
    const html = await page.content();
    capture.noteSerializedHtml(html);
    await page.screenshot({ fullPage: true, type: "png" });
    const geometry = await capture.measure(page);
    const measured = await page.evaluate(
      ([attr, groupAttr]: [string, string]) => {
        return Array.from(document.querySelectorAll(`[${attr}]`)).map((el) => {
          const r = el.getBoundingClientRect();
          const group = el.getAttribute(groupAttr);
          return {
            type: el.getAttribute(attr) ?? "unknown",
            yStart: r.top + window.scrollY,
            yEnd: r.bottom + window.scrollY,
            ...(group !== null ? { group } : {}),
          };
        });
      },
      [EVAL_LABEL_ATTR, EVAL_GROUP_ATTR] as [string, string]
    );
    // 同じ data-eval-group の要素は 1 つのラベルにまとめる（ADR-0056 Amendment 11）
    // Elements sharing a data-eval-group become one label (ADR-0056 Amendment 11)
    const labels = mergeLabelGroups(measured);
    const stripped = html.replace(/\sdata-eval-(?:label|group)="[^"]*"/g, "");
    return { html: stripped, geometry, labels };
  } finally {
    await page.close();
  }
}

export interface AnalyzedSections {
  sections: EvalSection[];
  /** 位置が実測だったセクションの数 / Sections whose position was measured */
  measuredCount: number;
  /** 位置を持たないセクション（採点から外す）/ Sections without a position (not scored) */
  withoutPosition: number;
  /** 再生成可能率の数（ADR-0056 Amendment 3）/ Regenerable counts (ADR-0056 Amendment 3) */
  regenerable: RegenerableCounts;
  /**
   * 後処理の Rule 1 が見出しの無い続きを畳んだ記録（tracked-issues §51 L-5）。差し替えた検出器は
   * 返さなくてよい。
   * Continuations folded by post-processing Rule 1 (§51 L-5); a swapped-in detector may omit it.
   */
  continuationFolds?: ContinuationFold[];
}

/**
 * Phase 1 と同じ解析（Vision なし）でセクションを得る。
 * Run the Phase 1 layout analysis (without Vision) and return the sections.
 */
export async function analyzeSections(
  html: string,
  geometry: SectionGeometry | null,
  baseUrl: string | undefined,
  options: { fetchExternalCss?: boolean } = {}
): Promise<AnalyzedSections> {
  const result = await defaultAnalyzeLayout(
    html,
    {
      useVision: false,
      fullPage: true,
      include_html: false,
      includeHtml: false,
      include_screenshot: false,
      includeScreenshot: false,
      fetchExternalCss: (options.fetchExternalCss ?? true) && baseUrl !== undefined,
      saveToDb: false,
      autoAnalyze: false,
      perSectionVision: false,
      scrollVision: false,
    } as Parameters<typeof defaultAnalyzeLayout>[1],
    undefined,
    undefined,
    baseUrl,
    undefined,
    undefined,
    undefined,
    undefined,
    geometry
  );
  if (!result.success) {
    throw new Error(`layout analysis failed: ${result.error?.message ?? "unknown"}`);
  }
  const sections: EvalSection[] = [];
  let measuredCount = 0;
  let withoutPosition = 0;
  const keysList: ReturnType<typeof buildSectionLayoutInfoKeys>[] = [];
  for (const s of result.sections ?? []) {
    if (!s.position) {
      withoutPosition += 1;
      continue;
    }
    if (s.layoutGeometry) measuredCount += 1;
    keysList.push(buildSectionLayoutInfoKeys(s.position, s.layoutGeometry));
    sections.push({ type: s.type, yStart: s.position.startY, yEnd: s.position.endY });
  }
  return {
    sections,
    measuredCount,
    withoutPosition,
    regenerable: countRegenerable(keysList),
    ...(result.continuationFolds ? { continuationFolds: result.continuationFolds } : {}),
  };
}
