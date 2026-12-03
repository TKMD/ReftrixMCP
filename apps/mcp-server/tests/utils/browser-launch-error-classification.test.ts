// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 起動失敗の固定文言が、文言で分類する呼び出し元でブラウザのエラーとして扱われること
 * The fixed launch-failure message is classified as a browser error by callers that match on text
 */
import { describe, it, expect } from "vitest";
import { BROWSER_LAUNCH_FAILED_MESSAGE } from "../../src/utils/browser-launch-error";
import { determineErrorCode } from "../../src/tools/page/handlers/result-builder";
import { PAGE_ANALYZE_ERROR_CODES } from "../../src/tools/page/schemas";

describe("BROWSER_LAUNCH_FAILED_MESSAGE classification", () => {
  it("page.analyze が BROWSER_ERROR に分類する / page.analyze maps it to BROWSER_ERROR", () => {
    expect(determineErrorCode(BROWSER_LAUNCH_FAILED_MESSAGE)).toBe(
      PAGE_ANALYZE_ERROR_CODES.BROWSER_ERROR
    );
  });

  it("文言に path や call log を含まない / carries no path or call log", () => {
    expect(BROWSER_LAUNCH_FAILED_MESSAGE).not.toMatch(/[/\\]|Call log|--/);
    expect(BROWSER_LAUNCH_FAILED_MESSAGE.toLowerCase()).toContain("browser");
  });
});
