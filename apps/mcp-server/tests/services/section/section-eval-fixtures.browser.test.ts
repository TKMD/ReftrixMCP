// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 合成 fixture（`tests/fixtures/section-eval/`）でのセクション検出の約束（ADR-0056 Amendment 2）。
 * ベンチ（`pnpm bench:sections`）と同じ取り込み・解析（実 Chromium で描画して実測、Phase 1 の
 * `defaultAnalyzeLayout`、Vision なし）で、各 fixture の構造を確かめる。外部ネットワークは使わない。
 *
 * Section-detection contracts on the synthetic fixtures (ADR-0056 Amendment 2), using the bench's
 * capture and analysis (render and measure in real Chromium, Phase 1 `defaultAnalyzeLayout`, no
 * Vision). No external network.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import { analyzeSections, captureSynthetic } from "../../benchmark/sections/capture";
import {
  scorePage,
  structuralViolations,
  verticalIoU,
  type EvalSection,
} from "../../benchmark/sections/scorer";

const VIEWPORT = { width: 1920, height: 1080 };
const FIXTURE_DIR = path.join(__dirname, "..", "..", "fixtures", "section-eval");

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

interface Analyzed {
  predicted: EvalSection[];
  labels: EvalSection[];
}

async function analyzeFixture(name: string): Promise<Analyzed> {
  const html = readFileSync(path.join(FIXTURE_DIR, `${name}.html`), "utf8");
  const captured = await captureSynthetic(browser, html, VIEWPORT);
  const analyzed = await analyzeSections(captured.html, captured.geometry, undefined);
  return { predicted: analyzed.sections, labels: captured.labels };
}

const ofType = (sections: readonly EvalSection[], type: string): EvalSection[] =>
  sections.filter((s) => s.type === type);

/** ラベルの帯に IoU >= 0.5 で重なる予測 / The prediction overlapping a label band at IoU >= 0.5 */
function predictionFor(
  predicted: readonly EvalSection[],
  label: EvalSection | undefined
): EvalSection | undefined {
  if (!label) return undefined;
  return predicted.find((p) => verticalIoU(p, label) >= 0.5);
}

/** 全 fixture に共通の構造の約束 / Structural contract shared by every fixture */
function expectSoundStructure({ predicted }: Analyzed): void {
  expect(structuralViolations(predicted, VIEWPORT.height)).toEqual([]);
  expect(ofType(predicted, "hero")).toHaveLength(1);
  expect(ofType(predicted, "footer")).toHaveLength(1);
  expect(ofType(predicted, "navigation").length).toBeLessThanOrEqual(2);
}

describe("synthetic section fixtures (ADR-0056 Amendment 2)", () => {
  it("banner-not-hero: a banner of link tiles is not the hero", async () => {
    const page = await analyzeFixture("banner-not-hero");
    expectSoundStructure(page);
    const bannerLabel = page.labels.find((l) => l.type === "gallery");
    const banner = predictionFor(page.predicted, bannerLabel);
    expect(banner).toBeDefined();
    expect(banner?.type).not.toBe("hero");
    // hero は最初のビューポートの key visual / the hero is the first-view key visual
    const heroLabel = page.labels.find((l) => l.type === "hero");
    expect(predictionFor(page.predicted, heroLabel)?.type).toBe("hero");
    expect(scorePage(page.predicted, page.labels, VIEWPORT.height).matchedCount).toBe(
      page.labels.length
    );
  });

  it("footer-wrapper-copyright: the page wrapper holding a copyright is not detected", async () => {
    const page = await analyzeFixture("footer-wrapper-copyright");
    expectSoundStructure(page);
    const pageEnd = Math.max(...page.labels.map((l) => l.yEnd));
    // ページ全体を覆う予測は無い / no prediction covers the whole page
    expect(page.predicted.some((p) => p.yEnd - p.yStart >= pageEnd * 0.9)).toBe(false);
    const footerLabel = page.labels.find((l) => l.type === "footer");
    expect(predictionFor(page.predicted, footerLabel)?.type).toBe("footer");
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.typeAccuracy).toBe(1);
  });

  it("multiple-nav-blocks: at most two navigation sections, the header first", async () => {
    const page = await analyzeFixture("multiple-nav-blocks");
    expectSoundStructure(page);
    const navLabel = page.labels.find((l) => l.type === "navigation");
    expect(predictionFor(page.predicted, navLabel)?.type).toBe("navigation");
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.typeAccuracy).toBe(1);
  });

  it("nested-wrapper-header: BEM *-header elements are not navigation, the wrapper is not a section", async () => {
    const page = await analyzeFixture("nested-wrapper-header");
    expectSoundStructure(page);
    // navigation は上端の l-header だけ / the only navigation is the top l-header
    const navigation = ofType(page.predicted, "navigation");
    expect(navigation).toHaveLength(1);
    expect(navigation[0]!.yStart).toBe(0);
    const pageEnd = Math.max(...page.labels.map((l) => l.yEnd));
    expect(page.predicted.some((p) => p.yEnd - p.yStart >= pageEnd * 0.9)).toBe(false);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.typeAccuracy).toBe(1);
  });

  it("slider-hero: a slider of many images stays one hero", async () => {
    const page = await analyzeFixture("slider-hero");
    expectSoundStructure(page);
    const heroLabel = page.labels.find((l) => l.type === "hero");
    expect(predictionFor(page.predicted, heroLabel)?.type).toBe("hero");
    expect(scorePage(page.predicted, page.labels, VIEWPORT.height).typeAccuracy).toBe(1);
  });

  it("short-carousel-hero: a short first-view carousel is the hero, not the tall band below", async () => {
    const page = await analyzeFixture("short-carousel-hero");
    expectSoundStructure(page);
    const heroLabel = page.labels.find((l) => l.type === "hero");
    expect(predictionFor(page.predicted, heroLabel)?.type).toBe("hero");
    const newsLabel = page.labels.find((l) => l.type === "stories");
    expect(predictionFor(page.predicted, newsLabel)?.type).not.toBe("hero");
  });

  // ADR-0056 Amendment 5: 実測のあるページでは Rule 1 が同型の連続を 1 つに束ねない
  // ADR-0056 Amendment 5: on a measured page Rule 1 no longer folds same-type neighbours into one
  it("consecutive-features: three measured feature sections stay three sections", async () => {
    const page = await analyzeFixture("consecutive-features");
    expectSoundStructure(page);
    const labels = ofType(page.labels, "feature");
    expect(labels).toHaveLength(3);
    for (const label of labels) {
      expect(predictionFor(page.predicted, label)).toBeDefined();
    }
    // 3 つのラベルが 3 つの別の予測に対応する / the three labels map to three distinct predictions
    const matched = new Set(labels.map((l) => predictionFor(page.predicted, l)));
    expect(matched.size).toBe(3);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
  });

  // 否定例: 見出し 1 つの下に続く heading の無いカードの帯と空のスペーサーは、1 つのセクションのまま
  // Negative case: heading-less card bands and an empty spacer under one heading stay one section
  it("carousel-run: heading-less card bands and a spacer stay with their heading (one section)", async () => {
    const page = await analyzeFixture("carousel-run");
    expectSoundStructure(page);
    const labels = ofType(page.labels, "stories");
    expect(labels).toHaveLength(1);
    const matched = predictionFor(page.predicted, labels[0]);
    expect(matched).toBeDefined();
    expect(matched?.type).toBe("stories");
    // ラベルの帯の中の予測はちょうど 1 つ / exactly one prediction inside the labelled band
    const inside = page.predicted.filter(
      (p) => p.yStart >= labels[0]!.yStart - 1 && p.yEnd <= labels[0]!.yEnd + 1
    );
    expect(inside).toHaveLength(1);
    expect(scorePage(page.predicted, page.labels, VIEWPORT.height).matchedCount).toBe(
      page.labels.length
    );
  });

  // ADR-0056 Amendment 6: 区切りの要素が無い大きなブロックを、背景色の変化か見出し行で帯に分ける
  // ADR-0056 Amendment 6: a large block with no divider elements is split at background changes or
  // heading rows
  it.each(["inner-band-background", "inner-band-heading-rows"])(
    "%s: one block of three bands is split into three sections, one per band",
    async (name) => {
      const page = await analyzeFixture(name);
      expectSoundStructure(page);
      const bandLabels = page.labels.filter((l) =>
        ["about", "pricing", "contact"].includes(l.type)
      );
      expect(bandLabels).toHaveLength(3);
      const matched = bandLabels.map((l) => predictionFor(page.predicted, l));
      for (const prediction of matched) expect(prediction).toBeDefined();
      expect(new Set(matched).size).toBe(3);
      // 帯ごとに分類される / each band is classified on its own content
      expect(matched.map((m) => m?.type)).toEqual(["about", "pricing", "contact"]);
      const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
      expect(score.matchedCount).toBe(page.labels.length);
    }
  );

  // 否定例: カード格子と「自分の h2 + 項目の h3」の一覧は、帯に分けず 1 つのセクションのまま
  // Negative cases: a card grid and an own-h2-plus-h3-items list stay one section
  it.each(["inner-band-card-grid", "inner-band-h2-h3-list"])(
    "%s: stays one section (not split into bands)",
    async (name) => {
      const page = await analyzeFixture(name);
      expectSoundStructure(page);
      const label = ofType(page.labels, "feature");
      expect(label).toHaveLength(1);
      expect(predictionFor(page.predicted, label[0])).toBeDefined();
      const inside = page.predicted.filter(
        (p) => p.yStart >= label[0]!.yStart - 1 && p.yEnd <= label[0]!.yEnd + 1
      );
      expect(inside).toHaveLength(1);
      expect(scorePage(page.predicted, page.labels, VIEWPORT.height).matchedCount).toBe(
        page.labels.length
      );
    }
  );

  // ADR-0056 Amendment 7: 視覚的なブロックを包む候補（main）も帯に分ける。見出しと中身が兄弟で並ぶ
  // 平らな構造は、見出し行で分ける
  // ADR-0056 Amendment 7: a candidate wrapping a visual block (main) is split into bands too; a flat
  // structure of sibling headings and content is split at the heading rows
  it("wrapped-flat-heading-rows: four flat heading + content pairs become four sections", async () => {
    const page = await analyzeFixture("wrapped-flat-heading-rows");
    expectSoundStructure(page);
    const bandLabels = page.labels.filter((l) =>
      ["feature", "stories", "pricing", "contact"].includes(l.type)
    );
    expect(bandLabels).toHaveLength(4);
    const matched = bandLabels.map((l) => predictionFor(page.predicted, l));
    for (const prediction of matched) expect(prediction).toBeDefined();
    expect(new Set(matched).size).toBe(4);
    expect(matched.map((m) => m?.type)).toEqual(["feature", "stories", "pricing", "contact"]);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
  });

  // 題名の h1 が 1 つだけのページは、次のレベルの h2 の行で分け、題名を含む先頭を 1 つの帯にする
  // A page with one title h1 is split at the next level's (h2) rows; the leading part with the
  // title is a band of its own
  it("titled-h2-sections: the title lead and each h2 row become their own sections", async () => {
    const page = await analyzeFixture("titled-h2-sections");
    expect(structuralViolations(page.predicted, VIEWPORT.height)).toEqual([]);
    const bandLabels = page.labels.filter((l) =>
      ["hero", "about", "feature", "cta"].includes(l.type)
    );
    expect(bandLabels).toHaveLength(5);
    const matched = bandLabels.map((l) => predictionFor(page.predicted, l));
    for (const prediction of matched) expect(prediction).toBeDefined();
    expect(new Set(matched).size).toBe(5);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
  });

  // 別の形の正例: main が無く、h3 が混ざり、帯の高さが不揃いでも、h1 を飛ばして h2 の行で分ける
  // A second shape: no main, h3 mixed in, uneven band heights; still split at the h2 rows
  it("titled-uneven-sections: an unwrapped title hero and uneven h2 rows become five sections", async () => {
    const page = await analyzeFixture("titled-uneven-sections");
    expect(structuralViolations(page.predicted, VIEWPORT.height)).toEqual([]);
    const bandLabels = page.labels.filter((l) =>
      ["hero", "feature", "pricing", "testimonial", "contact"].includes(l.type)
    );
    expect(bandLabels).toHaveLength(5);
    const matched = bandLabels.map((l) => predictionFor(page.predicted, l));
    for (const prediction of matched) expect(prediction).toBeDefined();
    expect(new Set(matched).size).toBe(5);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
  });

  // 否定例: h1 の下に低い（300px）記事カードが並ぶ一覧は、カードごとの帯に刻まず 1 つのまま
  // Negative case: short (300px) article cards under an h1 are not cut into one band per card
  it("titled-card-list: short cards under the title h1 stay one section", async () => {
    const page = await analyzeFixture("titled-card-list");
    expectSoundStructure(page);
    const label = ofType(page.labels, "stories");
    expect(label).toHaveLength(1);
    expect(predictionFor(page.predicted, label[0])).toBeDefined();
    const inside = page.predicted.filter(
      (p) => p.yStart >= label[0]!.yStart - 1 && p.yEnd <= label[0]!.yEnd + 1
    );
    expect(inside).toHaveLength(1);
    expect(scorePage(page.predicted, page.labels, VIEWPORT.height).matchedCount).toBe(
      page.labels.length
    );
  });

  // ADR-0056 Amendment 9: 見出しの語は、セクションの題名として読める見出しにだけ当てる
  // ADR-0056 Amendment 9: heading words apply only to a heading that reads as the section title
  it("heading-title-not-label: only a title heading carries a type word", async () => {
    const page = await analyzeFixture("heading-title-not-label");
    expectSoundStructure(page);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    // 平らな題名「選ばれる理由」は feature（正例）/ the plain title 選ばれる理由 is feature (positive)
    const reasons = predictionFor(page.predicted, ofType(page.labels, "feature")[0]);
    expect(reasons?.type).toBe("feature");
    // 記事の題名の中の「理由」では feature にならず、日付付きの一覧の stories（否定例）
    // 理由 inside article titles does not make feature; the dated list is stories (negative)
    expect(predictionFor(page.predicted, ofType(page.labels, "stories")[0])?.type).toBe("stories");
    // 読点で区切った文の見出しの review は testimonial にならない（否定例）
    // the review in a comma-separated sentence heading is not a testimonial (negative)
    expect(ofType(page.predicted, "testimonial")).toHaveLength(0);
    expect(score.typeAccuracy).toBe(1);
  });

  // ADR-0056 Amendment 9 / 10: 画像の数だけでは gallery にならない。名乗る一覧は gallery
  // image count alone is no gallery; a grid that names itself stays gallery
  it("image-grid-labelled-or-bare: labelled cards are feature, a named grid stays gallery, the bare grid is a known miss", async () => {
    const page = await analyzeFixture("image-grid-labelled-or-bare");
    expectSoundStructure(page);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    const [portfolio, moments] = ofType(page.labels, "gallery");
    expect(predictionFor(page.predicted, portfolio)?.type).toBe("gallery");
    expect(predictionFor(page.predicted, ofType(page.labels, "feature")[0])?.type).toBe("feature");
    // 既知の取りこぼし（Amendment 10 の引き換え）: 名乗らない写真の並び「Moments」の正解は gallery の
    // ままだが、検出器は名乗らない画像の並びを feature にする（development の 20 サイトで画像の数だけの
    // gallery 13 件のうちラベルが gallery だったのは 1 件だったため）。直ったらこの期待を gallery に戻す。
    // Known miss (the Amendment 10 trade-off): the unnamed photo grid "Moments" stays labelled gallery,
    // but the detector reads an unnamed image run as feature (one of 13 count-only galleries on the 20
    // development sites was labelled gallery). Flip this expectation back to gallery once it is fixed.
    expect(predictionFor(page.predicted, moments)?.type).toBe("feature");
    expect(score.typeCorrect).toBe(page.labels.length - 1);
  });

  // ADR-0056 Amendment 11: 開発の集合に無かったページの形（tracked-issues testing.md §59）
  // ADR-0056 Amendment 11: page shapes missing from the development set (§59)
  it("header-over-hero: a transparent header over the key visual stays navigation and the main area splits", async () => {
    const page = await analyzeFixture("header-over-hero");
    expectSoundStructure(page);
    const navLabel = page.labels.find((l) => l.type === "navigation");
    expect(predictionFor(page.predicted, navLabel)?.type).toBe("navigation");
    const pageEnd = Math.max(...page.labels.map((l) => l.yEnd));
    expect(page.predicted.some((p) => p.yEnd - p.yStart >= pageEnd * 0.9)).toBe(false);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.predictedCount).toBe(page.labels.length);
  });

  it("short-main-wrapper: the only main area between header and footer splits under two viewports", async () => {
    const page = await analyzeFixture("short-main-wrapper");
    expectSoundStructure(page);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.predictedCount).toBe(page.labels.length);
  });

  it("footer-sitemap-copyright: the sitemap above and the copyright row after <footer> join the footer", async () => {
    const page = await analyzeFixture("footer-sitemap-copyright");
    expectSoundStructure(page);
    const footerLabel = page.labels.find((l) => l.type === "footer");
    expect(predictionFor(page.predicted, footerLabel)?.type).toBe("footer");
    // 問い合わせの帯（リンク 1 つ）は footer に入らない / the contact band (one link) stays out
    const contactLabel = page.labels.find((l) => l.type === "contact");
    expect(predictionFor(page.predicted, contactLabel)).toBeDefined();
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.predictedCount).toBe(page.labels.length);
  });

  it("fixed-header-wrapped-footer: the fixed header div is the navigation band and the wrapper holding the footer splits", async () => {
    const page = await analyzeFixture("fixed-header-wrapped-footer");
    expectSoundStructure(page);
    const navLabel = page.labels.find((l) => l.type === "navigation");
    expect(predictionFor(page.predicted, navLabel)?.type).toBe("navigation");
    const footerLabel = page.labels.find((l) => l.type === "footer");
    expect(predictionFor(page.predicted, footerLabel)?.type).toBe("footer");
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.predictedCount).toBe(page.labels.length);
  });

  it("side-by-side-rows: a portal body of side-by-side rows splits at each titled row", async () => {
    const page = await analyzeFixture("side-by-side-rows");
    expectSoundStructure(page);
    const score = scorePage(page.predicted, page.labels, VIEWPORT.height);
    expect(score.matchedCount).toBe(page.labels.length);
    expect(score.predictedCount).toBe(page.labels.length);
  });

  it("tall-section: Rule 4 fragments after the first are typed unknown", async () => {
    const page = await analyzeFixture("tall-section");
    expectSoundStructure(page);
    const tallLabel = page.labels.find((l) => l.type === "about")!;
    const fragments = page.predicted.filter(
      (p) => p.yStart >= tallLabel.yStart && p.yEnd <= tallLabel.yEnd
    );
    expect(fragments.length).toBeGreaterThanOrEqual(2);
    // 元の型を持つのは先頭の断片だけ / only the first fragment keeps the original type
    expect(ofType(fragments, "about")).toHaveLength(1);
    expect(fragments[0]!.type).toBe("about");
    expect(fragments.slice(1).every((f) => f.type === "unknown")).toBe(true);
  });
});
