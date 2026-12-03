// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * layout.generate_code のエスケープ後の残り L（L-1 / L-2 / L-3）。
 * Remaining L items after the layout.generate_code escaping (L-1, L-2, L-3).
 */
import { describe, expect, it } from "vitest";
import { parse as babelParse } from "@babel/parser";
import { convertHtmlToJsx } from "../../../../src/services/layout/html-to-jsx-converter";
import { splitIntoComponents } from "../../../../src/services/layout/component-splitter";
import { escapeRawTextStyle } from "../../../../src/services/layout/code-text-escape";
import { sanitizeHtml } from "../../../../src/utils/html-sanitizer";
import { LayoutToCodeService } from "../../../../src/services/layout-to-code.service";
import type {
  CodeGeneratorOptions,
  SectionPattern,
} from "../../../../src/tools/layout/to-code.tool";

const CSS =
  'a > b { color: red } .x::after { content: "{" } @media (min-width: 1px) { p { margin: 0 } }';
const STYLE_SNIPPET = `<div class="box"><style>${CSS}</style><p>t</p></div>`;

describe("L-1: <style> text is raw text in Vue / Svelte / Astro", () => {
  for (const templateTarget of ["svelte", "astro", "vue"] as const) {
    it(`${templateTarget}: CSS is kept as written (no entities)`, () => {
      const out = convertHtmlToJsx(STYLE_SNIPPET, { templateTarget });
      const open = templateTarget === "astro" ? "<style is:inline>" : "<style>";
      expect(out).toContain(`${open}${CSS}</style>`);
      expect(out).not.toMatch(/&gt;|&lt;|&#123;|&#125;|&amp;/);
    });
  }

  it("jsx (default): CSS stays entity-escaped, which JSX decodes back to the same text", () => {
    const out = convertHtmlToJsx(STYLE_SNIPPET);
    expect(out).toContain("&gt;");
    expect(out).toContain("&#123;");
    expect(out).not.toContain("a > b");
  });

  it("escapeRawTextStyle neutralises every closing style tag form", () => {
    for (const evil of ["</style>", "</STYLE>", "</style >", "</StYlE\n>", "</style/>"]) {
      const out = escapeRawTextStyle(`a{}${evil}<img src=x onerror=alert(1)>`);
      expect(out).not.toMatch(/<\/style/i);
      expect(out).toContain("<\\/");
    }
    expect(escapeRawTextStyle(CSS)).toBe(CSS);
  });

  it("escapeRawTextStyle neutralises any closing tag, not only </style (re-audit L-1: <noscript>)", () => {
    // Where <noscript> is itself raw text (scripting on, x/net/html), </noscript> would end it first.
    for (const evil of ["</noscript>", "</NOSCRIPT >", "</title>", "</textarea>", "</x"]) {
      const out = escapeRawTextStyle(`a{}${evil}{alert(1)}<img src=x onerror=alert(2)>`);
      expect(out).not.toMatch(/<\//);
    }
  });

  it("the service emits raw CSS for svelte / astro and escaped CSS for react", async () => {
    const service = new LayoutToCodeService();
    const make = (framework: string): Promise<{ code: string }> =>
      service.generateCode(
        {
          id: "p1",
          webPageId: "w1",
          sectionType: "feature",
          positionIndex: 1,
          layoutInfo: { heading: "x" },
          htmlSnippet: STYLE_SNIPPET,
          webPage: {
            id: "w1",
            url: "https://example.com",
            sourceType: "user_provided",
            usageScope: "inspiration_only",
          },
        } as unknown as SectionPattern,
        { framework, typescript: true, tailwind: false } as unknown as CodeGeneratorOptions
      );
    for (const framework of ["svelte", "astro", "vue"]) {
      const { code } = await make(framework);
      expect(code).toContain(CSS);
    }
    const react = await make("react");
    expect(react).toBeDefined();
    expect(react.code).not.toContain("a > b");
  });
});

function parseJsx(jsx: string): unknown {
  return babelParse(`const M = () => (<>${jsx}</>);`, {
    sourceType: "module",
    plugins: ["jsx", "typescript"],
  });
}

function collect(
  node: unknown,
  pred: (n: Record<string, unknown>) => boolean
): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const rec = n as Record<string, unknown>;
    if (pred(rec)) found.push(rec);
    for (const v of Object.values(rec)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(node);
  return found;
}

describe("L-2: splitComponents repeat marker is real JSX", () => {
  const html = `
    <div class="team">
      <div class="team-member"><img src="a1.jpg" alt="A" /><h4>Name 1</h4></div>
      <div class="team-member"><img src="a2.jpg" alt="B" /><h4>Name 2</h4></div>
    </div>`;

  it("parses with @babel/parser and holds a .map() expression, not text", () => {
    const { mainComponent } = splitIntoComponents(html);
    const ast = parseJsx(mainComponent.jsx);
    const maps = collect(
      ast,
      (n) =>
        n.type === "CallExpression" &&
        (n.callee as { property?: { name?: string } }).property?.name === "map"
    );
    expect(maps).toHaveLength(1);
    const containers = collect(ast, (n) => n.type === "JSXExpressionContainer");
    expect(containers.length).toBeGreaterThanOrEqual(1);
    // 文字列として出ていない / not emitted as text
    expect(mainComponent.jsx).not.toContain("&gt;");
    expect(mainComponent.jsx).not.toContain("&#123;");
    expect(mainComponent.jsx).not.toContain("reftrix-repeat");
    // 2 つ目以降の繰り返し要素は残らない / the later repeats are gone
    expect(mainComponent.jsx).not.toContain("Name 2");
    expect(mainComponent.jsx).toContain("<TeamMember");
  });

  it("page-derived values stay escaped in the sub component", () => {
    const evil = `<div class="x-card"><h4>{alert(1)}</h4><p>&lt;img src=x&gt;</p></div>`;
    const { subComponents, mainComponent } = splitIntoComponents(
      `<div class="wrap">${evil}${evil}<span>a</span></div>`
    );
    expect(subComponents.length).toBeGreaterThan(0);
    for (const sub of subComponents) {
      expect(sub.jsx).not.toContain("{alert(1)}");
      parseJsx(sub.jsx);
    }
    parseJsx(mainComponent.jsx);
  });

  it("a class name with regex metacharacters neither throws nor hangs", () => {
    const start = Date.now();
    for (const cls of ["(a-card", "[x-item", "a+b-card", "(a+)+$-item", "a\\-card"]) {
      const h = `<div class="wrap"><div class="${cls}"><p>1</p></div><div class="${cls}"><p>2</p></div></div>`;
      const r = splitIntoComponents(h);
      parseJsx(r.mainComponent.jsx);
    }
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe("L-3: attribute name and URL scheme allowlists", () => {
  const out = (html: string): string => convertHtmlToJsx(html);

  it("drops URL attributes with a script-capable scheme", () => {
    const bad = [
      "javascript:alert(1)",
      " JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "&#106;avascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "blob:https://x/y",
      "file:///etc/passwd",
      "foo:bar",
    ];
    for (const value of bad) {
      for (const [tag, attr] of [
        ["a", "href"],
        ["img", "src"],
        ["form", "action"],
        ["button", "formaction"],
        ["video", "poster"],
        ["iframe", "src"],
      ] as const) {
        const res = out(`<${tag} ${attr}="${value}">x</${tag}>`);
        expect(res.toLowerCase()).not.toMatch(/script|data:|vbscript|blob:|file:|foo:/);
        expect(res.toLowerCase()).not.toContain(`${attr}=`);
      }
    }
  });

  it("keeps http / https / relative / # / mailto / tel", () => {
    for (const value of [
      "https://example.com/a?b=1",
      "http://example.com",
      "/path/a.html",
      "a/b:c.html",
      "../up.html",
      "//cdn.example.com/x.png",
      "#section",
      "?q=1",
      "mailto:a@example.com",
      "tel:+81312345678",
    ]) {
      expect(out(`<a href="${value}">x</a>`)).toContain(`href="${value}"`);
    }
  });

  it("checks every srcset candidate", () => {
    expect(out('<img srcset="a.png 1x, b.png 2x">')).toContain('srcSet="a.png 1x, b.png 2x"');
    expect(out('<img srcset="a.png 1x, javascript:alert(1) 2x">')).not.toContain("srcSet");
    expect(out('<img srcset="data:image/png;base64,AAAA 1x">')).not.toContain("srcSet");
  });

  it("drops attribute names that are template directives or not plain names", () => {
    const attrs = [
      "v-html",
      "v-on:click",
      ":foo",
      "@click",
      "set:html",
      "client:load",
      "is:raw",
      "dangerouslySetInnerHTML",
      "dangerouslysetinnerhtml",
      "{x}",
      'a"b',
      "x'y",
      "onerror",
      "srcdoc",
      "1abc",
    ];
    for (const name of attrs) {
      const res = out(`<div ${name}="payload"><p>t</p></div>`);
      expect(res).not.toContain("payload");
    }
  });

  it("keeps ordinary attributes", () => {
    const res = out(
      '<div id="a" title="t" role="note" data-x="1" aria-label="l" tabindex="0"><p>t</p></div>'
    );
    for (const frag of [
      'id="a"',
      'title="t"',
      'role="note"',
      'data-x="1"',
      'aria-label="l"',
      'tabIndex="0"',
    ]) {
      expect(res).toContain(frag);
    }
  });
});

// ==========================================================
// SEC 監査の修正 / Fixes for the SEC audit
// ==========================================================

type Framework = "html" | "react" | "vue" | "svelte" | "astro";
const FRAMEWORKS: Framework[] = ["react", "vue", "svelte", "astro"];

const generate = async (
  framework: Framework,
  html: string,
  tailwind: boolean
): Promise<string[]> => {
  const service = new LayoutToCodeService();
  const out: string[] = [];
  // 取り込み時の sanitize を通した値と、通さない値（変換器だけで効く防御）の両方
  // Both the value after the ingest sanitize and the raw one (the converter's own defence)
  for (const snippet of [html, sanitizeHtml(html)]) {
    const { code } = await service.generateCode(
      {
        id: "p1",
        webPageId: "w1",
        sectionType: "feature",
        positionIndex: 1,
        layoutInfo: { heading: "x" },
        htmlSnippet: snippet,
        webPage: {
          id: "w1",
          url: "https://example.com",
          sourceType: "user_provided",
          usageScope: "inspiration_only",
        },
      } as unknown as SectionPattern,
      { framework, typescript: true, tailwind } as unknown as CodeGeneratorOptions
    );
    out.push(code);
  }
  return out;
};

describe("H-1: foreign-content <style> is not raw text", () => {
  const CASES: Record<string, string> = {
    svg: '<div class="w"><svg><style>&lt;img src=x onerror=alert(1)&gt;</style></svg><p>t</p></div>',
    svgClose:
      '<div class="w"><svg><style>&lt;/style&gt;&lt;img src=x onerror=alert(1)&gt;{alert(1)}</style></svg><p>t</p></div>',
    svgSplitByComment:
      '<div class="w"><svg><style>&lt;/<!---->style&gt;{alert(document.domain)}</style></svg><p>t</p></div>',
    mathSplitByComment:
      '<div class="w"><math><style>&lt;/<!---->style&gt;{alert(document.domain)}</style></math><p>t</p></div>',
    svgSplitByScript:
      '<div class="w"><svg><style>&lt;/<script>x</script>style&gt;{alert(1)}</style></svg><p>t</p></div>',
    foreignObject:
      '<div class="w"><svg><foreignObject><style>&lt;img src=x onerror=alert(1)&gt;{alert(1)}</style></foreignObject></svg><p>t</p></div>',
  };
  const closesExceedOpens = (code: string): boolean =>
    (code.match(/<\/style>/gi)?.length ?? 0) > (code.match(/<style[\s>]/gi)?.length ?? 0);

  for (const tailwind of [false, true]) {
    for (const framework of ["vue", "svelte", "astro"] as const) {
      for (const [name, html] of Object.entries(CASES)) {
        it(`${framework} tailwind=${tailwind}: ${name}`, async () => {
          for (const code of await generate(framework, html, tailwind)) {
            expect(code).not.toMatch(/<img/i);
            expect(code).not.toContain("{alert");
            expect(closesExceedOpens(code)).toBe(false);
          }
        });
      }
    }
  }

  it("the converter alone: split text and non-HTML namespaces stay escaped", () => {
    for (const templateTarget of ["vue", "svelte", "astro"] as const) {
      for (const html of Object.values(CASES)) {
        const out = convertHtmlToJsx(html, { templateTarget });
        expect(out).not.toMatch(/<img/i);
        expect(out).not.toContain("{alert");
        expect(closesExceedOpens(out)).toBe(false);
      }
    }
  });

  it("an HTML <style> with only text still gets raw text", () => {
    expect(convertHtmlToJsx(STYLE_SNIPPET, { templateTarget: "svelte" })).toContain(CSS);
  });
});

describe("SEC L-1: dangerous elements are dropped", () => {
  const HTML: Record<string, string> = {
    animate:
      '<svg><a><animate attributeName="href" values="javascript:alert(1)"/><text y="20">x</text></a></svg>',
    set: '<svg><a><set attributeName="href" to="javascript:alert(1)"/><text y="20">x</text></a></svg>',
    base: '<div><base href="//evil.example/"><p>t</p></div>',
    meta: '<div><meta http-equiv="refresh" content="0;url=https://evil.example/"><p>t</p></div>',
  };
  for (const tailwind of [false, true]) {
    for (const framework of FRAMEWORKS) {
      it(`${framework} tailwind=${tailwind}`, async () => {
        for (const html of Object.values(HTML)) {
          for (const code of await generate(framework, html, tailwind)) {
            expect(code).not.toMatch(/<(animate|set|base|meta)[\s/>]/i);
            expect(code).not.toContain("javascript:");
            expect(code).not.toContain("evil.example");
          }
        }
      });
    }
  }

  it("a charset meta and a relative form action are kept", () => {
    expect(convertHtmlToJsx('<div><meta charset="UTF-8"></div>')).toContain("<meta");
    expect(convertHtmlToJsx('<form action="/send"><p>t</p></form>')).toContain('action="/send"');
  });

  it("form action / formaction that leave the page are dropped", () => {
    for (const url of ["https://evil.example/", "//evil.example/", "http://evil.example/"]) {
      const out = convertHtmlToJsx(
        `<form action="${url}"><button formaction="${url}">b</button></form>`
      );
      expect(out).not.toContain("evil.example");
    }
  });
});

describe("SEC L-3: the URL and attribute-name cases through generateCode", () => {
  const BAD_URLS = [
    '<a href="javascript:alert(1)">x</a>',
    '<a href="java&#9;script:alert(1)">x</a>',
    '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
    '<video poster="vbscript:x"></video>',
    '<img srcset="a.png 1x, javascript:alert(1) 2x">',
  ];
  const BAD_NAMES = [
    '<div v-html="payload"><p>t</p></div>',
    '<div set:html="payload"><p>t</p></div>',
    '<div client:load="payload"><p>t</p></div>',
    '<div dangerouslySetInnerHTML="payload"><p>t</p></div>',
    '<div onclick="payload"><p>t</p></div>',
  ];
  for (const tailwind of [false, true]) {
    for (const framework of FRAMEWORKS) {
      it(`${framework} tailwind=${tailwind}: URL schemes`, async () => {
        for (const html of BAD_URLS) {
          for (const code of await generate(framework, html, tailwind)) {
            expect(code).not.toMatch(/javascript:|vbscript:|data:image/i);
          }
        }
      });
      it(`${framework} tailwind=${tailwind}: attribute names`, async () => {
        for (const html of BAD_NAMES) {
          for (const code of await generate(framework, html, tailwind)) {
            expect(code).not.toContain("payload");
          }
        }
      });
    }
  }
});

describe("SEC L-2 (Astro): a page <style> is inline and takes no lang / type", () => {
  it("astro adds is:inline and drops lang / type", () => {
    const out = convertHtmlToJsx(
      '<div><style lang="scss" type="text/x" media="print">@import "x";</style></div>',
      { templateTarget: "astro" }
    );
    expect(out).toContain("<style");
    expect(out).toContain("is:inline");
    expect(out).not.toMatch(/lang=|type=/);
    expect(out).toContain('media="print"');
  });
  it("other targets do not get is:inline", () => {
    for (const templateTarget of ["jsx", "vue", "svelte"] as const) {
      const out = convertHtmlToJsx("<div><style>a{}</style></div>", { templateTarget });
      expect(out).not.toContain("is:inline");
    }
  });
});

describe("splitComponents uses the unique sub component name in the map", () => {
  it("a second repeating group with the same name references NameN", () => {
    const html = `
      <div class="wrap">
        <div class="g1"><div class="item-card"><h4>A</h4><p>a</p></div><div class="item-card"><h4>B</h4><p>b</p></div></div>
        <div class="g2"><div class="item-card"><h4>C</h4><p>c</p></div><div class="item-card"><h4>D</h4><p>d</p></div></div>
      </div>`;
    const { mainComponent, subComponents } = splitIntoComponents(html);
    const names = subComponents.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    for (const m of mainComponent.jsx.matchAll(/<([A-Z][A-Za-z0-9]*) key=\{index\}/g)) {
      expect(names).toContain(m[1]);
    }
    expect(mainComponent.jsx).toContain("<ItemCard2 ");
    parseJsx(mainComponent.jsx);
  });
});
