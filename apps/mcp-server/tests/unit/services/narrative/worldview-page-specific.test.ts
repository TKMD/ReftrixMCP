// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `design_narratives.color_impression` / `typography_personality` がページごとに違うこと。
 *
 * 2026-11-09 の 6 サイト検証で、見た目の違う 2 サイト（stay-worker / redesigner）が同一の文字列
 * （`neutral and balanced` / `modern sans-serif`）になった。原因は、Vision を使えないときのフォール
 * バックが (1) タイポグラフィを Phase 4 から渡されず、(2) 色を CSS 変数の名前付き値の部分一致でしか
 * 見ず、変数が無いページはすべて既定値になることだった。実際の色（スクリーンショットの決定論的な
 * 抽出、無ければ CSS の色宣言）と実際の書体（html / 外部 CSS）から導くことを確かめる。
 *
 * On 2026-11-09 two visually different sites produced identical text. The no-Vision fallback never
 * received typography and judged colour only by substring checks on CSS custom properties, so any page
 * without such variables got the defaults. These tests pin deriving both from the page's actual
 * colours (deterministic screenshot extraction, else CSS colour declarations) and typefaces.
 */
import { describe, expect, it } from "vitest";
import { NarrativeAnalysisService } from "../../../../src/services/narrative/narrative-analysis.service";
import type { VisualFeatures } from "../../../../src/tools/page/output.schemas";

const DARK_SERIF_HTML = `<!doctype html><html><head><title>Maison Noir</title><style>
  :root { }
  body { background: #0b1f4d; color: #f4efe6; font-family: "Playfair Display", Georgia, serif; font-size: 18px; line-height: 1.7; }
  h1 { font-family: "Playfair Display", Georgia, serif; font-size: 64px; color: #ff6a00; }
  h2 { font-family: "Playfair Display", Georgia, serif; font-size: 40px; }
  h3 { font-size: 28px; } p { font-size: 18px; }
  a { color: #ff6a00; } .btn { background: #ff6a00; color: #0b1f4d; }
</style></head><body><h1>Maison</h1><p>Haute couture</p></body></html>`;

const LIGHT_SANS_HTML = `<!doctype html><html><head><title>Pop Studio</title><style>
  body { background: #fff7fb; color: #3a2540; font-family: "Poppins", "Helvetica Neue", Arial, sans-serif; font-size: 15px; line-height: 1.4; }
  h1 { font-family: "Poppins", sans-serif; font-size: 36px; color: #ff4d9d; }
  h2 { font-size: 28px; } p { font-size: 15px; }
  a { color: #ff4d9d; } .btn { background: #ffd23f; color: #3a2540; }
</style></head><body><h1>Pop</h1><p>Play</p></body></html>`;

function service(): NarrativeAnalysisService {
  return new NarrativeAnalysisService({ enableEmbedding: false });
}

async function worldViewOf(
  html: string,
  extra: { visualFeatures?: VisualFeatures } = {}
): Promise<{
  colorImpression: { overall: string; dominantEmotion: string; harmony: string };
  typographyPersonality: { style: string; readability: string; hierarchy: string };
  moodCategory: string;
  moodDescription: string;
}> {
  const result = await service().analyze({
    html,
    options: { forceVision: false, generateEmbedding: false },
    ...(extra.visualFeatures ? { existingAnalysis: { visualFeatures: extra.visualFeatures } } : {}),
  });
  return result.worldView;
}

describe("worldview fallback is specific to the page (no Vision, no CSS variables)", () => {
  it("gives different colour impressions for different CSS palettes", async () => {
    const dark = await worldViewOf(DARK_SERIF_HTML);
    const light = await worldViewOf(LIGHT_SANS_HTML);
    expect(dark.colorImpression.overall).not.toBe("neutral and balanced");
    expect(light.colorImpression.overall).not.toBe("neutral and balanced");
    expect(dark.colorImpression.overall).not.toBe(light.colorImpression.overall);
    // 実際の色が文面に現れる / the actual colours appear in the text
    expect(dark.colorImpression.overall.toLowerCase()).toContain("dark");
    expect(dark.colorImpression.overall).toMatch(/#0b1f4d/i);
    expect(light.colorImpression.overall.toLowerCase()).toContain("light");
    expect(light.colorImpression.overall).toMatch(/#ff4d9d|#ffd23f|#fff7fb/i);
  });

  it("gives different typography personalities for different typefaces", async () => {
    const dark = await worldViewOf(DARK_SERIF_HTML);
    const light = await worldViewOf(LIGHT_SANS_HTML);
    expect(dark.typographyPersonality.style).not.toBe("modern sans-serif");
    expect(dark.typographyPersonality.style).not.toBe(light.typographyPersonality.style);
    expect(dark.typographyPersonality.style).toContain("Playfair Display");
    expect(dark.typographyPersonality.style.toLowerCase()).toContain("serif");
    expect(light.typographyPersonality.style).toContain("Poppins");
    expect(light.typographyPersonality.style.toLowerCase()).toContain("sans");
    // 本文の大きさ・行間・見出しとの差から読みやすさ・階層が変わる / readability and hierarchy follow the numbers
    expect(dark.typographyPersonality.readability).toBe("high");
    expect(light.typographyPersonality.readability).not.toBe("high");
    expect(dark.typographyPersonality.hierarchy).toBe("clear");
  });

  it("the whole stored text differs between the two pages", async () => {
    const dark = await worldViewOf(DARK_SERIF_HTML);
    const light = await worldViewOf(LIGHT_SANS_HTML);
    expect(dark.moodDescription).not.toBe(light.moodDescription);
  });

  it("prefers the colours measured from the screenshot over CSS declarations", async () => {
    const visualFeatures: VisualFeatures = {
      colors: {
        dominant: ["#0a3d2a", "#0d5c3e"],
        accent: ["#f2c94c"],
        palette: [
          { color: "#0a3d2a", percentage: 55 },
          { color: "#0d5c3e", percentage: 25 },
          { color: "#f2c94c", percentage: 6 },
        ],
        source: "deterministic",
        confidence: 0.95,
      },
      theme: {
        type: "dark",
        backgroundColor: "#0a3d2a",
        textColor: "#f5f5f5",
        contrastRatio: 12,
        luminance: { background: 0.03, foreground: 0.9 },
        source: "deterministic",
        confidence: 0.95,
      },
    };
    // CSS は青系だが、実際に描画された色（緑）を優先する / CSS says blue, the rendered colour is green
    const wv = await worldViewOf(DARK_SERIF_HTML, { visualFeatures });
    expect(wv.colorImpression.overall.toLowerCase()).toContain("green");
    expect(wv.colorImpression.overall).toMatch(/#0a3d2a/i);
  });

  it("still falls back to the neutral default when the page has no usable colour or font at all", async () => {
    const wv = await worldViewOf("<!doctype html><html><body><p>plain</p></body></html>");
    expect(wv.colorImpression.overall).toBe("neutral and balanced");
    expect(wv.typographyPersonality.style).toBe("modern sans-serif");
  });
});
