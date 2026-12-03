// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium で、敵対的な heading / description / component の文言を入れた html 出力を描画し、
 * スクリプトが動かず、文言が文字としてそのまま表示されることを確かめる（SEC M-1 of layout PR-4）。
 * 外部ネットワークは使わない（setContent のみ）。
 *
 * Real-Chromium check: html output built from hostile heading / description / component texts must
 * run no script and show the text as plain text. No external network (setContent only).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { launchChromium } from "../../src/utils/launch-chromium";
import { LayoutToCodeService } from "../../src/services/layout-to-code.service";
import type { CodeGeneratorOptions, SectionPattern } from "../../src/tools/layout/to-code.tool";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

const HEADING =
  '</title><script>window.__pwn=1</script><img src=x onerror="window.__pwn=2">{{ 7*7 }} &lt;b&gt;';
const DESCRIPTION = `</p><svg onload="window.__pwn=3"></svg><script>window.__pwn=4</script> '"\``;

const pattern = (extra: Record<string, unknown> = {}) =>
  ({
    id: "p1",
    webPageId: "w1",
    sectionType: "feature",
    positionIndex: 1,
    layoutInfo: { heading: HEADING, description: DESCRIPTION },
    webPage: {
      id: "w1",
      url: "https://example.com",
      sourceType: "user_provided",
      usageScope: "inspiration_only",
    },
    ...extra,
  }) as unknown as SectionPattern;

describe("generated html renders hostile text as text (real Chromium)", () => {
  for (const tailwind of [false, true]) {
    it(`heading, description and components run no script (tailwind=${tailwind})`, async () => {
      const service = new LayoutToCodeService();
      const { code } = await service.generateCode(
        pattern({
          components: [
            { type: "heading", level: 2, text: HEADING },
            { type: "paragraph", text: DESCRIPTION },
            { type: "button", text: HEADING },
            { type: "image", src: 'x" onerror="window.__pwn=5', alt: DESCRIPTION },
          ],
        }),
        { framework: "html", typescript: true, tailwind } as CodeGeneratorOptions
      );

      const context = await browser.newContext({ javaScriptEnabled: true });
      try {
        const page = await context.newPage();
        // 外部へは出さない / never reach the network
        await page.route("**/*", (route) =>
          route.request().url().startsWith("about:") ? route.continue() : route.abort()
        );
        await page.setContent(code, { waitUntil: "load" });
        await page.waitForTimeout(100);

        const pwn = await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn);
        expect(pwn).toBeUndefined();
        expect(await page.locator("script:not([src])").count()).toBe(0);
        expect(await page.locator("img[onerror], svg[onload]").count()).toBe(0);
        expect(await page.title()).toContain("<script>window.__pwn=1</script>");
        expect(await page.locator("body").innerText()).toContain("{{ 7*7 }} &lt;b&gt;");
      } finally {
        await context.close();
      }
    });
  }

  it("snippet path: aria-label heading and attribute values never become elements (H-2)", async () => {
    const service = new LayoutToCodeService();
    const { code } = await service.generateCode(
      pattern({
        layoutInfo: { heading: "<img src=a> <svg onload=window.__pwn=7>", description: "d" },
        htmlSnippet:
          '<div title="<img src=a> <svg onload=window.__pwn=8>"><img src="https://e.example/a.png"><p>hi</p></div>',
      }),
      { framework: "html", typescript: true, tailwind: false } as CodeGeneratorOptions
    );
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) =>
        route.request().url().startsWith("about:") || route.request().url().startsWith("data:")
          ? route.continue()
          : route.abort()
      );
      await page.setContent(code, { waitUntil: "load" });
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn)).toBe(
        undefined
      );
      expect(await page.locator("svg").count()).toBe(0);
      // 実際の img は 1 つだけ（外部 URL はプレースホルダーに置き換わる）
      expect(await page.locator("img").count()).toBe(1);
      expect(await page.locator("img").getAttribute("src")).toContain("data:image/svg+xml");
      expect(await page.locator("[title]").getAttribute("title")).toBe(
        "<img src=a> <svg onload=window.__pwn=8>"
      );
      expect(await page.locator("section, div").first().getAttribute("aria-label")).toContain(
        "<svg onload=window.__pwn=7>"
      );
    } finally {
      await context.close();
    }
  });

  it("layout skeleton without components (heading + description) renders as text", async () => {
    const service = new LayoutToCodeService();
    const { code } = await service.generateCode(pattern(), {
      framework: "html",
      typescript: true,
      tailwind: false,
    } as CodeGeneratorOptions);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.route("**/*", (route) =>
        route.request().url().startsWith("about:") ? route.continue() : route.abort()
      );
      await page.setContent(code, { waitUntil: "load" });
      await page.waitForTimeout(100);
      expect(await page.evaluate(() => (window as unknown as { __pwn?: number }).__pwn)).toBe(
        undefined
      );
      expect(await page.locator("h2").innerText()).toBe(
        '</title><script>window.__pwn=1</script><img src=x onerror="window.__pwn=2">{{ 7*7 }} &lt;b&gt;'
      );
    } finally {
      await context.close();
    }
  });
});
