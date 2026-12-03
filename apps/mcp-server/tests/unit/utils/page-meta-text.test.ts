// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * sanitizePageMetaText / page meta persistence
 *
 * `web_pages.title` / `description` は取り込み時のページ由来テキストを保存する。
 * ページ由来の値は信用しないので、文字列以外は捨て、タグと制御文字を除き、空白を畳み、長さを切る。
 * `web_pages.title` / `description` store page-derived text from ingest; non-strings are dropped,
 * tags and control characters removed, whitespace collapsed and the length capped.
 */

import { describe, it, expect } from "vitest";
import {
  sanitizePageMetaText,
  PAGE_TITLE_MAX_CHARS,
  PAGE_DESCRIPTION_MAX_CHARS,
} from "../../../src/utils/page-meta-text";
import {
  buildPhase05UpsertArgs,
  buildEarlyInsertUpsertArgs,
} from "../../../src/workers/phases/web-page-ingest-writes";

describe("sanitizePageMetaText", () => {
  it("returns plain text unchanged and trims it", () => {
    expect(sanitizePageMetaText("  Stay Worker | Home  ", PAGE_TITLE_MAX_CHARS)).toBe(
      "Stay Worker | Home"
    );
  });

  it("returns null for non-strings, empty and whitespace-only input", () => {
    expect(sanitizePageMetaText(undefined, 100)).toBeNull();
    expect(sanitizePageMetaText(null, 100)).toBeNull();
    expect(sanitizePageMetaText(42, 100)).toBeNull();
    expect(sanitizePageMetaText({ toString: () => "x" }, 100)).toBeNull();
    expect(sanitizePageMetaText("", 100)).toBeNull();
    expect(sanitizePageMetaText(" \n\t ", 100)).toBeNull();
  });

  it("removes HTML tags and keeps the text content", () => {
    const out = sanitizePageMetaText(
      "Hello <script>alert(1)</script><b>World</b> <img src=x onerror=y>",
      200
    );
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
    expect(out).toContain("Hello");
    expect(out).toContain("World");
  });

  it("removes NUL and other control characters and collapses whitespace", () => {
    expect(sanitizePageMetaText("a\u0000b\u0007c\n\n  d\te", 100)).toBe("abc d e");
  });

  it("caps the length without splitting a surrogate pair", () => {
    const long = "あ".repeat(PAGE_TITLE_MAX_CHARS + 50);
    const out = sanitizePageMetaText(long, PAGE_TITLE_MAX_CHARS);
    expect(out).not.toBeNull();
    expect([...(out as string)].length).toBeLessThanOrEqual(PAGE_TITLE_MAX_CHARS);

    const emoji = "😀".repeat(10);
    const cut = sanitizePageMetaText(emoji, 5) as string;
    expect([...cut].length).toBe(5);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("uses a larger cap for descriptions than for titles", () => {
    expect(PAGE_DESCRIPTION_MAX_CHARS).toBeGreaterThan(PAGE_TITLE_MAX_CHARS);
  });

  it("is ReDoS-safe on an unterminated tag opener", () => {
    const start = Date.now();
    sanitizePageMetaText("<".repeat(200_000) + "text", 300);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("web_pages upsert arguments carry the page title and description", () => {
  const base = {
    webPageId: "0190a1b2-0000-7000-8000-000000000001",
    normalizedUrl: "https://example.com/",
    sanitizedHtml: "<html></html>",
    htmlHash: "h".repeat(64),
    phase0EarlyInsertEnabled: true,
  };

  it("W1 create and update include title and description when given", () => {
    const args = buildPhase05UpsertArgs({
      ...base,
      title: "Example Domain",
      description: "An example page",
    });
    expect((args.create as { title?: string | null }).title).toBe("Example Domain");
    expect((args.create as { description?: string | null }).description).toBe("An example page");
    expect((args.update as { title?: string }).title).toBe("Example Domain");
    expect((args.update as { description?: string }).description).toBe("An example page");
  });

  it("W1 update never overwrites an existing title/description with null", () => {
    const args = buildPhase05UpsertArgs({ ...base });
    expect(args.update).not.toHaveProperty("title");
    expect(args.update).not.toHaveProperty("description");
    expect((args.create as { title?: string | null }).title).toBeNull();
  });

  it("W0 early insert is unchanged (title and description stay null before the fetch)", () => {
    const args = buildEarlyInsertUpsertArgs({
      webPageId: base.webPageId,
      normalizedUrl: base.normalizedUrl,
    });
    expect((args.create as { title?: string | null }).title).toBeNull();
    expect(args.update).not.toHaveProperty("title");
  });
});

describe("sanitizePageMetaText format controls (SEC L-2)", () => {
  it("removes bidi controls, zero-width characters and the BOM", () => {
    const spoofed = "Safe‮exe.txt​⁦x⁩﻿";
    expect(sanitizePageMetaText(spoofed, 100)).toBe("Safeexe.txtx");
  });
});
