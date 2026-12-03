// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Reftrix E2E Test - Playwright browser tests
 *
 * Playwright のブラウザ操作だけを検証する（オフライン: `page.setContent` で固定の HTML を使い、外部ネットワークに出ない）。
 * Browser-only Playwright tests (offline: fixed HTML via `page.setContent`, no external network).
 *
 * このファイルは `src` の module を import しない。MCP ツールの handler（layout / motion / quality / page.analyze）を
 * 呼ぶ流れは、`@reftrixmcp/ml`（ESM の dist）に届き、Playwright の require hook が CJS に変換して `import.meta` で
 * 落ちる（tracked-issues/testing.md §55）ため、Playwright では扱わない。vitest の e2e にある近いテスト:
 *   - tests/e2e/webdesign-tools-e2e.test.ts（layout.ingest / layout.search / quality.evaluate / motion.detect。
 *     `RUN_E2E_TESTS=true` のときだけ走る opt-in で、既定の `pnpm test` では走らない）
 *   - tests/e2e/page-analyze.e2e.test.ts（page.analyze の入力検証・SSRF・機能フラグ）
 * This file imports no `src` module: flows that call the MCP tool handlers reach `@reftrixmcp/ml` (an ESM dist)
 * that Playwright's require hook turns into CJS and fails on `import.meta` (§55), so Playwright does not cover them.
 * Nearest vitest e2e coverage: `webdesign-tools-e2e.test.ts` (opt-in, `RUN_E2E_TESTS=true`; not part of the
 * default `pnpm test`) and `page-analyze.e2e.test.ts` (validation, SSRF, feature flags).
 *
 * @module tests/e2e/playwright/mcp-tools-integration
 */

import { test, expect } from "@playwright/test";

/**
 * テスト用HTMLコンテンツ（ネットワーク非依存）/ Test HTML (network independent)
 */
const TEST_HTML_CONTENT = `
<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>MCP Tools E2E Test Page</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 0; }
    .container { max-width: 1200px; margin: 0 auto; padding: 20px; }

    /* Hero Section */
    .hero {
      background: linear-gradient(135deg, #3B82F6 0%, #8B5CF6 100%);
      padding: 80px 20px;
      text-align: center;
    }
    .hero h1 { color: white; font-size: 48px; margin: 0 0 16px; }
    .hero p { color: rgba(255,255,255,0.9); font-size: 18px; max-width: 600px; margin: 0 auto; }

    /* Features Section */
    .features {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 24px;
      padding: 60px 20px;
      background: #F8FAFC;
    }
    .feature-card {
      background: white;
      padding: 24px;
      border-radius: 12px;
      box-shadow: 0 4px 6px rgba(0,0,0,0.05);
    }
    .feature-card h3 { color: #1E293B; margin-top: 0; }
    .feature-card p { color: #64748B; line-height: 1.6; }

    /* CTA Section */
    .cta {
      background: #1E293B;
      padding: 60px 20px;
      text-align: center;
    }
    .cta-button {
      background: #3B82F6;
      color: white;
      padding: 16px 32px;
      border: none;
      border-radius: 8px;
      font-size: 16px;
      cursor: pointer;
      transition: background 0.2s ease;
    }
    .cta-button:hover { background: #2563EB; }

    /* Animations */
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(20px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); }
      50% { transform: scale(1.02); }
    }
    .animate-fadeIn { animation: fadeIn 0.6s ease-out; }
    .animate-pulse { animation: pulse 2s infinite; }

    /* Footer */
    .footer {
      background: #0F172A;
      color: #94A3B8;
      padding: 40px 20px;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="container">
    <section class="hero animate-fadeIn">
      <h1>Welcome to MCP Tools Test</h1>
      <p>This page is designed to test Reftrix MCP tools including layout analysis, motion detection, and quality evaluation.</p>
    </section>

    <section class="features">
      <div class="feature-card">
        <h3>Layout Analysis</h3>
        <p>Detects and analyzes page structure including hero, features, CTA, and footer sections.</p>
      </div>
      <div class="feature-card">
        <h3>Motion Detection</h3>
        <p>Identifies CSS animations, transitions, and keyframe definitions for motion pattern analysis.</p>
      </div>
      <div class="feature-card">
        <h3>Quality Evaluation</h3>
        <p>Evaluates design quality based on originality, craftsmanship, and contextuality metrics.</p>
      </div>
    </section>

    <section class="cta">
      <button class="cta-button animate-pulse">Get Started</button>
    </section>

    <footer class="footer">
      <p>&copy; 2026 Reftrix MCP Tools Test</p>
    </footer>
  </div>
</body>
</html>
`;

test.describe("Browser Integration Tests", () => {
  test("should render fixed HTML and expose its title", async ({ page }) => {
    await page.setContent(TEST_HTML_CONTENT, { waitUntil: "domcontentloaded" });

    await expect(page).toHaveTitle("MCP Tools E2E Test Page");
    await expect(page.locator("section.hero h1")).toHaveText("Welcome to MCP Tools Test");
    await expect(page.locator("section")).toHaveCount(3);
  });

  test("should capture a page screenshot", async ({ page }) => {
    await page.setContent(TEST_HTML_CONTENT, { waitUntil: "domcontentloaded" });

    const screenshot = await page.screenshot({ fullPage: true, type: "png" });

    // PNG signature
    expect(screenshot.length).toBeGreaterThan(1000);
    expect(screenshot.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  });

  test("should extract HTML from the browser", async ({ page }) => {
    await page.setContent(TEST_HTML_CONTENT, { waitUntil: "domcontentloaded" });

    const html = await page.content();

    expect(html).toContain("<title>MCP Tools E2E Test Page</title>");
    expect(html).toContain("animate-fadeIn");
    expect(html).toContain("@keyframes pulse");
  });
});
