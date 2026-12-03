// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * layout.generate_code のエスケープの監査の修正（H-1 / H-2 / M-1 / M-2 / M-3）。
 * Audit fixes for the layout.generate_code escaping (H-1, H-2, M-1, M-2, M-3).
 */
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { parse as babelParse } from "@babel/parser";
import { sanitizeHtml } from "../../src/utils/html-sanitizer";
import { LayoutToCodeService } from "../../src/services/layout-to-code.service";
import { convertHtmlToJsx } from "../../src/services/layout/html-to-jsx-converter";
import type { CodeGeneratorOptions, SectionPattern } from "../../src/tools/layout/to-code.tool";

type Framework = "html" | "react" | "vue" | "svelte" | "astro";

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

const opts = (framework: Framework, tailwind: boolean, extra: Record<string, unknown> = {}) =>
  ({ framework, typescript: true, tailwind, ...extra }) as CodeGeneratorOptions;

/** React 出力を babel で解析し、JSX の属性が className / style / key だけであること */
function assertJsxAttributesAllowed(code: string): void {
  const ast = babelParse(code, { sourceType: "module", plugins: ["jsx", "typescript"] });
  const names: string[] = [];
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    if (n.type === "JSXAttribute") {
      const nm = n.name as { type: string; name?: string };
      names.push(nm.name ?? nm.type);
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(ast.program);
  for (const name of names) expect(["className", "style", "key", "aria-label"]).toContain(name);
}

describe("snippet class / style are escaped (H-1)", () => {
  const CLASS_ATTACKS: Record<string, string> = {
    vue: '<div class=\'a" v-html="`<img src=x onerror=alert(1)>`" data-x="\'><p>t</p></div>',
    astro: '<div class=\'a" set:html="<img src=x onerror=alert(1)>" data-x="\'><p>t</p></div>',
    svelte: "<div class='a\" onmouseover={()=>alert(1)} data-x=\"'><p>t</p></div>",
    react:
      '<div class=\'a" dangerouslySetInnerHTML={ {__html:"<img src=x onerror=alert(1)>"} } data-x="\'><p>t</p></div>',
  };
  const STYLE_PROP =
    '<div style="window} } title={alert(document.domain)} a={ {y: 1"><p>t</p></div>';
  const STYLE_VALUE =
    '<div style="color: #fff&quot; @click=&quot;alert(1)&quot; a=&quot;"><p>t</p></div>';
  const BAD_NAMES = [
    "v-html",
    "set:html",
    "onmouseover",
    "dangerouslysetinnerhtml",
    "@click",
    "data-x",
  ];
  /** 引用符の外に出た属性があれば、その名前が element の属性として現れる */
  const badAttribute = (code: string): string | undefined => {
    const doc = new JSDOM(code).window.document;
    for (const el of Array.from(doc.querySelectorAll("*"))) {
      for (const name of el.getAttributeNames()) {
        const lower = name.toLowerCase();
        if (BAD_NAMES.some((bad) => lower === bad || lower.startsWith(`${bad}=`))) return name;
        if (lower.includes("onerror") || lower.includes("alert(")) return name;
      }
    }
    return undefined;
  };

  const gen = async (framework: Framework, html: string, tailwind: boolean) => {
    const service = new LayoutToCodeService();
    const out: string[] = [];
    for (const snippet of [html, sanitizeHtml(html)]) {
      const { code } = await service.generateCode(
        pattern({ heading: "x" }, { htmlSnippet: snippet }),
        opts(framework, tailwind)
      );
      out.push(code);
    }
    return out;
  };

  for (const tailwind of [false, true]) {
    for (const framework of ["vue", "astro", "svelte", "react"] as const) {
      it(`${framework} tailwind=${tailwind}: hostile class adds no attribute`, async () => {
        for (const code of await gen(framework, CLASS_ATTACKS[framework]!, tailwind)) {
          expect(badAttribute(code)).toBeUndefined();
          if (framework === "react") assertJsxAttributesAllowed(code);
        }
      });
      it(`${framework} tailwind=${tailwind}: hostile style property / value add no attribute`, async () => {
        for (const html of [STYLE_PROP, STYLE_VALUE]) {
          for (const code of await gen(framework, html, tailwind)) {
            expect(badAttribute(code)).toBeUndefined();
            expect(code).not.toContain("title={alert");
            if (framework === "react") assertJsxAttributesAllowed(code);
          }
        }
      });
    }
  }
});

describe("style values never carry a raw space (re-audit M-1)", () => {
  // Vue reads `style={{...}}` as an unquoted static attribute, so a raw space in a value
  // starts a new attribute name (e.g. a dynamic `@[...]` v-on) even without quotes in the value.
  const payload =
    '<div style="color: red @[Object.constructor(String.fromCharCode(97,108,101,114,116,40,49,41))()] b">x</div>';
  it("convertHtmlToJsx escapes every space inside style values", () => {
    const jsx = convertHtmlToJsx(sanitizeHtml(payload));
    const styleValue = /style=\{\{([\s\S]*?)\}\}/.exec(jsx)?.[1] ?? "";
    const literals = styleValue.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
    expect(literals.length).toBeGreaterThan(0);
    for (const lit of literals) expect(lit).not.toContain(" ");
  });
  for (const tailwind of [false, true]) {
    it(`vue tailwind=${tailwind}: no attribute name starts inside the style value`, async () => {
      const r = await new LayoutToCodeService().generateCode(
        pattern({ heading: "x" }, { htmlSnippet: sanitizeHtml(payload) }),
        opts("vue", tailwind)
      );
      expect(r.code).not.toMatch(/\s@\[/);
      expect(r.code).not.toMatch(/ b"\}\}/);
    });
  }
});

describe("converter style handling (M-1)", () => {
  it("a quote in a style value terminates and stays a string literal", () => {
    const jsx = convertHtmlToJsx("<div style=\"font-family: 'Inter'; color: red\">x</div>");
    expect(jsx).toContain("fontFamily");
    expect(jsx).toContain("Inter");
    expect(jsx).toContain("color");
  });
});

describe("html output: img rewriting does not realise markup from attribute values (H-2)", () => {
  const html = async (
    extra: Record<string, unknown>,
    layoutInfo: Record<string, unknown> = { heading: "x" }
  ) => {
    const service = new LayoutToCodeService();
    return (await service.generateCode(pattern(layoutInfo, extra), opts("html", false))).code;
  };
  it("heading used as aria-label", async () => {
    const code = await html(
      { htmlSnippet: "<div><p>hi</p></div>" },
      { heading: "<img src=a> <svg onload=alert(1)>" }
    );
    const dom = new JSDOM(code);
    expect(dom.window.document.querySelectorAll("svg, img").length).toBe(0);
    expect(code).not.toMatch(/<svg onload/);
  });
  it("attribute value in the snippet", async () => {
    const code = await html({
      htmlSnippet: '<div title="<img src=a> <svg onload=alert(1)>"><p>hi</p></div>',
    });
    const dom = new JSDOM(code);
    expect(dom.window.document.querySelectorAll("svg, img").length).toBe(0);
    expect(dom.window.document.querySelector("[title]")?.getAttribute("title")).toBe(
      "<img src=a> <svg onload=alert(1)>"
    );
  });
  it("still replaces real external img src, srcset, source and css url()", async () => {
    const code = await html({
      htmlSnippet:
        '<div style="background: url(https://e.com/a.png)"><img src="https://e.com/a.png" srcset="https://e.com/a.png 2x"><picture><source src="/b.png"></picture></div>',
    });
    expect(code).not.toContain("e.com");
    expect(code).not.toContain('"/b.png"');
    expect(code).toContain("data:image/svg+xml");
  });
});

describe("component splitter names are identifiers (M-2)", () => {
  const split = async (cls: string) => {
    const service = new LayoutToCodeService();
    const snippet = `<div><div class="${cls}"><p>1</p><p>2</p><p>3</p></div></div>`;
    return service.generateCode(
      pattern({ heading: "x" }, { htmlSnippet: snippet }),
      opts("react", false, { splitComponents: true })
    );
  };
  for (const cls of [
    "x-y}from'data:text/javascript,alert(1)';// z",
    "../../../tmp/pwn-x z",
    "1abc",
  ]) {
    it(`class ${JSON.stringify(cls)}`, async () => {
      const r = await split(cls);
      for (const line of r.code.split("\n").filter((l) => l.startsWith("import"))) {
        expect(line).not.toContain("data:");
        expect(line).not.toContain("..");
      }
      for (const sub of r.subComponents ?? []) {
        // React treats a lowercase tag as a host element, so the name starts uppercase (re-audit L-1)
        expect(sub.name).toMatch(/^[A-Z][A-Za-z0-9]*$/);
        expect(sub.filename).toMatch(/^[A-Z][A-Za-z0-9]*\.(tsx|jsx)$/);
      }
      expect(() =>
        babelParse(r.code, { sourceType: "module", plugins: ["jsx", "typescript"] })
      ).not.toThrow();
    });
  }
});

describe("css snippets cannot close <style> (M-3)", () => {
  it("cssSnippet and externalCssContent", async () => {
    const service = new LayoutToCodeService();
    const { code } = await service.generateCode(
      pattern(
        { heading: "x" },
        {
          htmlSnippet: "<div><p>hi</p></div>",
          cssSnippet: "a{}</style><script>alert(1)</script>",
          externalCssContent: "b{}</STYLE ><script>alert(2)</script>",
        }
      ),
      opts("html", false)
    );
    const dom = new JSDOM(code);
    expect(dom.window.document.querySelectorAll("script:not([src])").length).toBe(0);
  });
});
