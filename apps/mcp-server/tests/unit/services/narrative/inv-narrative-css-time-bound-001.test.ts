// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-NARRATIVE-CSS-TIME-BOUND-001: page-supplied CSS reaches the narrative fallback (Phase 4) and the
 * typography extractor; parsing must stay linear so a crafted stylesheet cannot stall the worker
 * (SEC H-1 / H-2 / L-1 of the narrative fix, CWE-1333 / CWE-400).
 * ページ由来の CSS で worker を止められないよう、解析が線形であることを固定する。
 */
import { describe, expect, it } from "vitest";
import { parseLengthPx } from "../../../../src/services/narrative/analyzers/typography-impression";
import { collectPaletteColors } from "../../../../src/services/narrative/analyzers/palette-impression";
import { createTypographyExtractorService } from "../../../../src/services/visual/typography-extractor.service";

function timed(fn: () => unknown): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("INV-NARRATIVE-CSS-TIME-BOUND-001", () => {
  it("parseLengthPx stays fast on a 100,000-digit value (H-1)", () => {
    expect(timed(() => parseLengthPx("1".repeat(100_000) + "x"))).toBeLessThan(200);
  });

  it("parseLengthPx still reads normal lengths", () => {
    expect(parseLengthPx("16px")).toBe(16);
    expect(parseLengthPx("1.5rem")).toBe(24);
    expect(parseLengthPx(".5em")).toBe(8);
    expect(parseLengthPx("clamp(1rem, 2vw, 2rem)")).toBe(32);
  });

  it("the typography extractor stays fast on 1.5M chars of CSS without a brace (H-2)", () => {
    const extractor = createTypographyExtractorService();
    expect(timed(() => extractor.extract("", "a".repeat(1_500_000)))).toBeLessThan(1000);
    expect(timed(() => extractor.extract("", "a{" + "b".repeat(1_500_000)))).toBeLessThan(1000);
  });

  it("the typography extractor stays fast on a huge font-size value (H-1 via the extractor)", () => {
    const extractor = createTypographyExtractorService();
    const css = "body{font-family:Georgia;font-size:" + "1".repeat(200_000) + "x}";
    expect(timed(() => extractor.extract("", css))).toBeLessThan(1000);
  });

  it("the typography extractor still reads ordinary rules", () => {
    const result = createTypographyExtractorService().extract(
      "",
      "h1{font-family:Georgia,serif;font-size:clamp(2rem,4vw,3rem)} body{font-size:16px;line-height:1.6}"
    );
    expect(result.fontFamilies.some((f) => f.primary === "Georgia")).toBe(true);
    expect(result.responsiveTypography.length).toBe(1);
  });

  it("palette scanning stays fast on 600,000 nested braces (L-1)", () => {
    const css = "{".repeat(599_999) + "}";
    expect(timed(() => collectPaletteColors({ externalCss: css }))).toBeLessThan(300);
  });
  it("the extractor stays fast on the remaining crafted inputs at 1.5M chars (re-audit H-2)", () => {
    const extractor = createTypographyExtractorService();
    const n = 1_500_000;
    const fontVars = "a{" + "--font-".repeat(Math.floor(n / 7)) + "}";
    expect(timed(() => extractor.extract("", fontVars))).toBeLessThan(1000);
    expect(
      timed(() => extractor.extract("<style".repeat(Math.floor(n / 6)), undefined))
    ).toBeLessThan(1000);
    expect(
      timed(() => extractor.extract("<style>".repeat(Math.floor(n / 7)), undefined))
    ).toBeLessThan(1000);
    const fontFace = "@font-face{".repeat(Math.floor(n / 11));
    expect(timed(() => extractor.extract("", fontFace))).toBeLessThan(1000);
  });

  it("the extractor still reads @font-face, <style> bodies and --font-* variables", () => {
    const html =
      '<html><head><STYLE type="text/css">h2{font-family:"Playfair Display",serif}</STYLE></head></html>';
    const css =
      ':root{color:red; --font-sans: "Inter", system-ui, sans-serif; --font-mono:Menlo,monospace}' +
      '@font-face { font-family: "Recursive"; font-weight: 300 1000; src: url(r.woff2) }';
    const result = createTypographyExtractorService().extract(html, css);
    const primaries = result.fontFamilies.map((f) => f.primary);
    expect(primaries).toContain("Playfair Display");
    expect(primaries).toContain("Inter");
    expect(primaries).toContain("Menlo");
    expect(result.variableFonts).toContain("Recursive");
  });

  it("keeps the offsets when the page has characters that grow when lowercased (re-audit M-1)", () => {
    // "İ" (U+0130) lowercases to two UTF-16 units; a position found in the lowercased copy must
    // still point at the same place in the original text
    const html = "<p>İİİİİ</p><style>h1{font-family:Georgia;font-size:40px}</style>";
    const css = '/* İİİ */ @font-face{font-family:"Recursive";font-weight:100 900}';
    const result = createTypographyExtractorService().extract(html, css);
    expect(result.fontFamilies.map((f) => f.primary)).toContain("Georgia");
    expect(result.variableFonts).toContain("Recursive");
  });
});
