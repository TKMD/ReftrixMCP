// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * layout.generate_code の骨格が実測のレイアウト（measuredGrid / spacing / typeScale / alignment）を
 * 使うこと（ADR-0056 Amendment 3）。HTML スニペットを持つセクションは従来どおり。
 *
 * The layout.generate_code skeleton uses the measured layout (ADR-0056 Amendment 3). Sections with an
 * HTML snippet are unchanged.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LayoutToCodeService,
  resetLayoutToCodePrismaClientFactory,
  resetLayoutToCodeService,
  setLayoutToCodePrismaClientFactory,
} from "../../src/services/layout-to-code.service";
import type { CodeGeneratorOptions, SectionPattern } from "../../src/tools/layout/to-code.tool";

const measuredInfo = {
  type: "feature",
  heading: "Plans",
  description: "Pick one.",
  measured: true,
  measuredGrid: { display: "grid", columns: 3, gap: 24 },
  spacing: { paddingTop: 48, paddingRight: 32, paddingBottom: 64, paddingLeft: 32 },
  typeScale: {
    headings: [{ level: 2, fontSize: 36, lineHeight: 44, fontWeight: 700 }],
    body: { fontSize: 17, lineHeight: 26 },
  },
  alignment: "center",
};

const pattern = (overrides: Partial<SectionPattern> = {}): SectionPattern => ({
  id: "p1",
  webPageId: "w1",
  sectionType: "feature",
  positionIndex: 1,
  layoutInfo: measuredInfo,
  webPage: {
    id: "w1",
    url: "https://example.com",
    sourceType: "user_provided",
    usageScope: "inspiration_only",
  },
  ...overrides,
});

const options = (framework: CodeGeneratorOptions["framework"], tailwind = false) =>
  ({ framework, typescript: true, tailwind }) as CodeGeneratorOptions;

describe("layout.generate_code skeleton from measured layout", () => {
  let service: LayoutToCodeService;
  beforeEach(() => {
    resetLayoutToCodeService();
    resetLayoutToCodePrismaClientFactory();
    service = new LayoutToCodeService();
  });
  afterEach(() => {
    resetLayoutToCodeService();
    resetLayoutToCodePrismaClientFactory();
  });

  it("html: puts grid columns, gap, padding and alignment on the section, sizes on heading and body", async () => {
    const { code } = await service.generateCode(pattern(), options("html"));
    expect(code).toContain(
      '<section class="" style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); column-gap: 24px; padding-top: 48px; padding-right: 32px; padding-bottom: 64px; padding-left: 32px; text-align: center">'
    );
    expect(code).toContain(
      '<h2 style="font-size: 36px; line-height: 44px; font-weight: 700">Plans</h2>'
    );
    expect(code).toContain('<p style="font-size: 17px; line-height: 26px">Pick one.</p>');
  });

  it("html + tailwind: the measured grid replaces the legacy grid wrapper", async () => {
    const { code } = await service.generateCode(
      pattern({ layoutInfo: { ...measuredInfo, grid: { columns: 4, gap: "32px" } } }),
      options("html", true)
    );
    expect(code).toContain("grid-template-columns: repeat(3, minmax(0, 1fr))");
    expect(code).not.toContain("md:grid-cols-4");
    expect(code).toContain('style="font-size: 36px; line-height: 44px; font-weight: 700"');
  });

  it("html: uses the measured heading level for component headings", async () => {
    const { code } = await service.generateCode(
      pattern({
        components: [
          { type: "heading", level: 2, text: "Plans" },
          { type: "heading", level: 4, text: "Other" },
          { type: "paragraph", text: "Body copy" },
        ],
      }),
      options("html")
    );
    expect(code).toContain(
      '<h2 style="font-size: 36px; line-height: 44px; font-weight: 700">Plans</h2>'
    );
    expect(code).toContain("<h4>Other</h4>");
    expect(code).toContain('<p style="font-size: 17px; line-height: 26px">Body copy</p>');
  });

  it("react: a style object on the section and the heading", async () => {
    const { code } = await service.generateCode(pattern(), options("react"));
    expect(code).toContain(
      "style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', columnGap: '24px', paddingTop: '48px'"
    );
    expect(code).toContain(
      "<h2 style={{ fontSize: '36px', lineHeight: '44px', fontWeight: '700' }}>Plans</h2>"
    );
  });

  it.each(["vue", "svelte", "astro"] as const)(
    "%s: a style attribute on the section",
    async (fw) => {
      const { code } = await service.generateCode(pattern(), options(fw));
      expect(code).toContain(
        'style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr))'
      );
      expect(code).toContain(
        '<h2 style="font-size: 36px; line-height: 44px; font-weight: 700">Plans</h2>'
      );
    }
  );

  it("an unmeasured row keeps the previous skeleton (no style, h2)", async () => {
    const { code } = await service.generateCode(
      pattern({ layoutInfo: { type: "feature", heading: "Plans", description: "Pick one." } }),
      options("html")
    );
    expect(code).not.toContain("style=");
    expect(code).toContain("<h2>Plans</h2>");
  });

  it("a section with an HTML snippet is unchanged", async () => {
    const withSnippet = pattern({ htmlSnippet: '<section class="f"><h2>Plans</h2></section>' });
    const withoutMeasure = pattern({
      htmlSnippet: '<section class="f"><h2>Plans</h2></section>',
      layoutInfo: { type: "feature", heading: "Plans" },
    });
    for (const fw of ["html", "react", "vue", "svelte", "astro"] as const) {
      const a = (await service.generateCode(withSnippet, options(fw))).code;
      const b = (await service.generateCode(withoutMeasure, options(fw))).code;
      expect(a, fw).toBe(b);
    }
  });

  // 骨格の CSS（実測から作った style）に、悪意のある値が出ない。heading / description の
  // エスケープは別の既存の問題（tracked）なので、ここでは骨格の style だけを見る。
  // The skeleton CSS (style built from the measurement) never carries hostile values. Escaping of
  // heading / description is a separate, existing issue (tracked), so only the style is checked.
  const PAYLOAD_STRINGS = [
    "{{a}}",
    "{a}",
    "`",
    "${a}",
    "</style><script>alert(1)</script>",
    "url(//x)",
    "expression(alert(1))",
    "NaN",
    "Infinity",
    "1e308",
    "1px; background: url(x)",
    '1px" onload="x',
  ];
  const hostileInfo = (value: unknown): Record<string, unknown> => ({
    type: "feature",
    heading: "Plans",
    description: "Pick one.",
    measured: true,
    measuredGrid: { display: value, columns: value, gap: value, direction: value, template: value },
    spacing: {
      paddingTop: value,
      paddingRight: value,
      paddingBottom: value,
      paddingLeft: value,
      marginTop: value,
      marginBottom: value,
    },
    alignment: value,
    typeScale: {
      headings: [{ level: 2, fontSize: value, lineHeight: value, fontWeight: value }],
      body: { fontSize: value, lineHeight: value, fontWeight: value },
    },
  });
  const styleValues = (code: string): string[] => [
    ...[...code.matchAll(/style="([^"]*)"/g)].map((m) => m[1] ?? ""),
    ...[...code.matchAll(/style=\{\{([^}]*)\}\}/g)].map((m) => m[1] ?? ""),
  ];
  const SAFE_STYLE = /^[a-zA-Z0-9\s:;,.()'%-]*$/;
  const FRAMEWORKS = ["html", "react", "vue", "svelte", "astro"] as const;
  const hostileValues: unknown[] = [
    ...PAYLOAD_STRINGS,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1e308,
    -1e308,
    { toString: () => "x" },
    ["a"],
  ];

  describe.each(FRAMEWORKS.flatMap((fw) => [false, true].map((tw) => [fw, tw] as const)))(
    "hostile layout_info: %s, tailwind %s",
    (fw, tw) => {
      it.each(hostileValues.map((v, i) => [i, v] as const))(
        "payload #%i never reaches the skeleton style",
        async (_i, value) => {
          const { code } = await service.generateCode(
            pattern({
              layoutInfo: hostileInfo(value) as NonNullable<SectionPattern["layoutInfo"]>,
            }),
            options(fw, tw)
          );
          for (const css of styleValues(code)) {
            expect(css).toMatch(SAFE_STYLE);
            expect(css).not.toMatch(/url\(|expression\(|NaN|Infinity|e\+?308|script/i);
          }
          expect(code).not.toContain("alert(");
          expect(code).not.toContain("onload");
        }
      );

      it("a valid measurement still produces a style (control)", async () => {
        const { code } = await service.generateCode(pattern(), options(fw, tw));
        expect(
          styleValues(code).some((c) => /grid-template-columns|gridTemplateColumns/.test(c))
        ).toBe(true);
      });
    }
  );

  it("html + tailwind: a measurement without a measured grid keeps the legacy grid classes", async () => {
    const { code } = await service.generateCode(
      pattern({
        layoutInfo: {
          type: "feature",
          heading: "Plans",
          measured: true,
          spacing: { paddingTop: 48 },
          grid: { columns: 3, gap: "32px" },
        },
      }),
      options("html", true)
    );
    expect(code).toContain("md:grid-cols-3");
    expect(code).toContain("gap-8");
    expect(code).toContain('style="padding-top: 48px"');
  });

  it("html + tailwind: a block root (no grid / flex declaration) keeps the legacy grid classes", async () => {
    const { code } = await service.generateCode(
      pattern({
        layoutInfo: {
          type: "feature",
          heading: "Plans",
          measured: true,
          measuredGrid: { display: "block" },
          spacing: { paddingTop: 48 },
          grid: { columns: 2, gap: "16px" },
        },
      }),
      options("html", true)
    );
    expect(code).toContain("md:grid-cols-2");
  });

  it("reads the measured keys from a stored record (layout_info jsonb)", async () => {
    setLayoutToCodePrismaClientFactory(() => ({
      sectionPattern: {
        findUnique: async () => ({
          id: "p1",
          webPageId: "w1",
          sectionType: "feature",
          sectionName: null,
          positionIndex: 1,
          layoutInfo: {
            bbox: { x: 0, y: 0, width: 1, height: 1 },
            viewport: { width: 1280, height: 800 },
            ...measuredInfo,
          },
          visualFeatures: null,
          components: [],
          htmlSnippet: null,
          cssSnippet: null,
          externalCssContent: null,
          cssFramework: null,
          cssFrameworkMeta: null,
          textRepresentation: null,
          webPage: {
            id: "w1",
            url: "https://example.com",
            title: null,
            sourceType: "user_provided",
            usageScope: "inspiration_only",
          },
        }),
      },
    }));
    const loaded = await service.getSectionPatternById("p1");
    expect(loaded?.layoutInfo?.measured).toBe(true);
    expect(loaded?.layoutInfo?.measuredGrid).toEqual(measuredInfo.measuredGrid);
    const { code } = await service.generateCode(loaded!, options("html"));
    expect(code).toContain("grid-template-columns: repeat(3, minmax(0, 1fr))");
  });

  it("does not carry measured keys of an unmeasured row", async () => {
    setLayoutToCodePrismaClientFactory(() => ({
      sectionPattern: {
        findUnique: async () => ({
          id: "p2",
          webPageId: "w1",
          sectionType: "feature",
          sectionName: null,
          positionIndex: 1,
          layoutInfo: { measured: false, measuredGrid: { display: "grid", columns: 9 } },
          visualFeatures: null,
          components: [],
          htmlSnippet: null,
          cssSnippet: null,
          externalCssContent: null,
          cssFramework: null,
          cssFrameworkMeta: null,
          textRepresentation: null,
          webPage: {
            id: "w1",
            url: "https://example.com",
            title: null,
            sourceType: "user_provided",
            usageScope: "inspiration_only",
          },
        }),
      },
    }));
    const loaded = await service.getSectionPatternById("p2");
    expect(loaded?.layoutInfo?.measuredGrid).toBeUndefined();
  });
});
