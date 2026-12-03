// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 帯の selector（`::band(n)`、ADR-0056 Amendment 6）は `querySelector` が例外を投げることに頼らず、
 * 明示的に判定して再取得しない（SEC L-2）。
 * A band selector (`::band(n)`, ADR-0056 Amendment 6) is detected explicitly and never re-queried,
 * instead of relying on `querySelector` throwing (SEC L-2).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { waitForRafSettle } from "../../../src/services/part/section-selector.helper";
import {
  BAND_SELECTOR_PATTERN,
  isBandSelector,
} from "../../../src/services/section/section-band-selector";
import { resolveLiveSectionGeometry } from "../../../src/services/part/section-screenshot-fallback.service";
import {
  runBboxPageEvaluate,
  type PartSelectorData,
} from "../../../src/services/part/part-bbox-playwright.service";

vi.mock("../../../src/services/part/section-selector.helper", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  waitForRafSettle: vi.fn().mockResolvedValue(undefined),
}));

describe("isBandSelector", () => {
  it("matches only a trailing ::band(digits)", () => {
    expect(isBandSelector("section.stack:nth-of-type(1)::band(2)")).toBe(true);
    expect(isBandSelector("div#x::band(10)")).toBe(true);
    expect(isBandSelector("section.stack:nth-of-type(1)")).toBe(false);
    expect(isBandSelector("div::band(x)")).toBe(false);
    expect(isBandSelector("div::band(2) > p")).toBe(false);
    expect(isBandSelector("")).toBe(false);
  });
});

describe("resolveLiveSectionGeometry with a band selector", () => {
  beforeEach(() => {
    vi.mocked(waitForRafSettle).mockClear();
  });

  it("returns null without evaluating anything or waiting for rAF", async () => {
    const evaluate = vi.fn();
    const page = { evaluate } as unknown as Page;
    await expect(resolveLiveSectionGeometry(page, "section.stack::band(2)")).resolves.toBeNull();
    expect(evaluate).not.toHaveBeenCalled();
    expect(waitForRafSettle).not.toHaveBeenCalled();
  });

  it("still queries a normal selector", async () => {
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce(undefined) // scrollIntoView
      .mockResolvedValue({ top: 10, height: 20 });
    const page = { evaluate } as unknown as Page;
    const result = await resolveLiveSectionGeometry(page, "section.stack:nth-of-type(1)");
    expect(evaluate).toHaveBeenCalled();
    expect(waitForRafSettle).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ top: 10, height: 20 });
  });
});

describe("runBboxPageEvaluate with a band selector", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;
  afterEach(() => {
    (globalThis as { document?: unknown }).document = originalDocument;
  });

  const part = (sectionSelector: string): PartSelectorData => ({
    id: "p1",
    sectionSelector,
    selectors: ["a.btn"],
    sectionStartY: 0,
    sampleIndex: 0,
  });

  it("resolves to null without calling querySelector", async () => {
    const querySelector = vi.fn(() => ({ querySelectorAll: () => [] }));
    (globalThis as { document?: unknown }).document = { querySelector };
    // page.evaluate の本体をそのまま Node で実行する / run the evaluate body directly in Node
    const page = {
      evaluate: async (fn: (data: PartSelectorData[]) => unknown, data: PartSelectorData[]) =>
        fn(data),
    } as unknown as Page;
    const result = await runBboxPageEvaluate(page, [part("section.stack::band(1)")]);
    expect(result).toEqual([null]);
    expect(querySelector).not.toHaveBeenCalled();
  });

  it("still queries a normal selector", async () => {
    const querySelector = vi.fn(() => null);
    (globalThis as { document?: unknown }).document = { querySelector };
    const page = {
      evaluate: async (fn: (data: PartSelectorData[]) => unknown, data: PartSelectorData[]) =>
        fn(data),
    } as unknown as Page;
    await runBboxPageEvaluate(page, [part("section.stack:nth-of-type(1)")]);
    expect(querySelector).toHaveBeenCalledTimes(1);
  });

  it("keeps the in-page pattern equal to the shared pattern", () => {
    // page.evaluate は import できないので、同じ正規表現を本体に書く。その一致を固定する
    // page.evaluate cannot import, so the body repeats the pattern; pin that they match
    const source = readFileSync(
      path.join(__dirname, "../../../src/services/part/part-bbox-playwright.service.ts"),
      "utf8"
    );
    expect(source).toContain(`/${BAND_SELECTOR_PATTERN.source}/.test(part.sectionSelector)`);
  });
});
