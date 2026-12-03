// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * layout.generate_code: ページ由来の文字列が生成コードで markup / 式 / 文字列リテラルとして
 * 解釈されないこと（SEC M-1 of layout PR-4）。5 フレームワーク × tailwind の有無。
 *
 * Page-derived strings must not become markup, template expressions or break string literals in the
 * generated code, for 5 frameworks x tailwind on/off.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import {
  LayoutToCodeService,
  resetLayoutToCodePrismaClientFactory,
  resetLayoutToCodeService,
} from "../../src/services/layout-to-code.service";
import { convertHtmlToJsx } from "../../src/services/layout/html-to-jsx-converter";
import {
  escapeHtmlText,
  escapeTemplateMarkup,
  safeHeadingLevel,
} from "../../src/services/layout/code-text-escape";
import type { CodeGeneratorOptions, SectionPattern } from "../../src/tools/layout/to-code.tool";

const FRAMEWORKS = ["html", "react", "vue", "svelte", "astro"] as const;

/** Hostile text: each fragment must come out inert. */
const PAYLOAD =
  "<script>alert(1)</script></style><img src=x onerror=alert(1)>{a}{{a}}${a}`'\"\\\n &lt;b&gt;";

const pattern = (layoutInfo: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({
    id: "p1",
    webPageId: "w1",
    sectionType: "feature",
    positionIndex: 1,
    layoutInfo,
    webPage: {
      id: "w1",
      url: "https://example.com",
      sourceType: "user_provided",
      usageScope: "inspiration_only",
    },
    ...extra,
  }) as unknown as SectionPattern;

const opts = (framework: (typeof FRAMEWORKS)[number], tailwind: boolean) =>
  ({ framework, typescript: true, tailwind }) as CodeGeneratorOptions;

describe("layout.generate_code text escaping", () => {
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

  for (const framework of FRAMEWORKS) {
    for (const tailwind of [false, true]) {
      describe(`${framework} tailwind=${tailwind}`, () => {
        it("heading and description are inert text", async () => {
          const { code } = await service.generateCode(
            pattern({ heading: PAYLOAD, description: PAYLOAD }),
            opts(framework, tailwind)
          );
          expect(code).not.toContain("<script>alert");
          expect(code).not.toContain("</style><img");
          expect(code).not.toMatch(/<img/i);
          expect(code).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
          if (framework !== "html") {
            // template languages: braces are entities (plain HTML has no expressions)
            expect(code).not.toContain("{a}");
            expect(code).not.toContain("{{");
            expect(code).toContain("&#123;a&#125;");
          }
          // the literal text "&lt;b&gt;" is shown as text, so its "&" is escaped (no double decode)
          expect(code).toContain("&amp;lt;b&amp;gt;");
          if (framework !== "html") expect(code).toContain("&#39;"); // html is re-serialised by the DOM, which keeps quotes in text
          if (framework !== "html") expect(code).toContain("&quot;");
        });

        it("a hostile sectionType in the default heading is inert", async () => {
          const { code } = await service.generateCode(
            pattern({}, { sectionType: "<script>x</script>{{a}}" }),
            opts(framework, tailwind)
          );
          expect(code).not.toContain("<script>x");
          if (framework !== "html") expect(code).not.toContain("{{a}}");
          expect(code).not.toMatch(/[{}]a[{}]*Section/);
        });

        it("an HTML snippet whose text decodes to markup stays text", async () => {
          const { code } = await service.generateCode(
            pattern(
              { heading: "x" },
              {
                htmlSnippet:
                  '<div><p>&lt;img src=x onerror=alert(1)&gt; {a} {{a}}</p><a title="q&quot; onclick=&quot;alert(1)" href="/x">t</a></div>',
              }
            ),
            opts(framework, tailwind)
          );
          expect(code).not.toMatch(/<img src=x/);
          if (framework !== "html") {
            expect(code).not.toContain("{a}");
            expect(code).not.toContain("{{a}}");
          }
          expect(code).not.toMatch(/title="[^"]*" onclick=/);
        });
      });
    }
  }

  describe("html components", () => {
    for (const tailwind of [false, true]) {
      it(`component text, level, variant, src, alt are inert (tailwind=${tailwind})`, async () => {
        const { code } = await service.generateCode(
          pattern(
            { heading: "H" },
            {
              components: [
                { type: "heading", level: "1><script>alert(1)</script><h1", text: PAYLOAD },
                { type: "paragraph", text: PAYLOAD },
                { type: "button", text: PAYLOAD, variant: 'x" onclick="alert(1)' },
                { type: "image", src: 'x" onerror="alert(1)', alt: PAYLOAD },
              ],
            }
          ),
          opts("html", tailwind)
        );
        expect(new JSDOM(code).window.document.querySelectorAll("script:not([src])").length).toBe(
          0
        );
        expect(
          new JSDOM(code).window.document.querySelectorAll("[onerror], [onclick]").length
        ).toBe(0);
        expect(code).not.toMatch(/"\s+onerror=/);
        expect(code).not.toMatch(/"\s+onclick=/);
        expect(code).not.toMatch(/<h[^1-6aet]/);
      });
    }
  });

  it("html <title> is inert", async () => {
    const { code } = await service.generateCode(
      pattern({ heading: "</title><script>alert(1)</script>" }),
      opts("html", false)
    );
    expect(code).toContain("<title>&lt;/title&gt;&lt;script&gt;");
    expect(code).not.toContain("<script");
  });

  it("keeps ordinary text unchanged", async () => {
    const { code } = await service.generateCode(
      pattern({ heading: "Plans", description: "Pick one." }),
      opts("react", false)
    );
    expect(code).toContain(">Plans</h2>");
    expect(code).toContain(">Pick one.</p>");
  });
});

describe("escape helpers", () => {
  it("escapeHtmlText escapes & < > \" '", () => {
    expect(escapeHtmlText(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
  it("escapeTemplateMarkup also escapes braces", () => {
    expect(escapeTemplateMarkup("{{a}}")).toBe("&#123;&#123;a&#125;&#125;");
  });
  it("safeHeadingLevel only returns 1..6", () => {
    expect(safeHeadingLevel(3)).toBe(3);
    expect(safeHeadingLevel("2")).toBe(2);
    expect(safeHeadingLevel("1><x")).toBe(2);
    expect(safeHeadingLevel(9, 4)).toBe(4);
  });
});

describe("convertHtmlToJsx output text", () => {
  it("escapes decoded text and attribute values", () => {
    const jsx = convertHtmlToJsx('<p title="a&quot; onclick=&quot;x">&lt;i&gt;{a}&amp;</p>');
    expect(jsx).not.toContain("<i>");
    expect(jsx).not.toContain("{a}");
    expect(jsx).not.toMatch(/title="[^"]*" onclick=/);
    expect(jsx).toContain("&amp;");
  });
});
