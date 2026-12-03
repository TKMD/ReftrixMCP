// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ページ内でスクロール量を読む 8 箇所が同じ形を使うことを source で固定する（TDA L-1）。
 * scrollingElement を先に読み、window の値は scrollingElement が無いときだけ使う形で、ページが
 * `var scrollY = 0` や `function scrollX(){}` で上書きしても正しい（tracked part-live-geometry.md §21）。
 * 対象のファイルで `window.scrollX` / `window.scrollY` をこの形の外で読まないことも確かめる。
 *
 * Pins in source that the 8 in-page scroll-offset reads share one shape (TDA L-1): scrollingElement
 * first, window's value only without a scrolling element, so a page shadowing them (`var scrollY = 0`,
 * `function scrollX(){}`) cannot win (tracked part-live-geometry.md §21). Also checks those files
 * read `window.scrollX` / `window.scrollY` nowhere else.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../../../src/services");

/** 正規の形（比較の前に空白を除く）/ The canonical shape (whitespace removed before comparing) */
const CANONICAL = `[window.scrollX, window.scrollY, window.innerWidth, window.innerHeight].map(
  (v, i) => {
    const se = document.scrollingElement;
    if (i < 2 && se) return i === 0 ? se.scrollLeft : se.scrollTop;
    if (typeof v === "number") return v;
    const root = document.documentElement;
    return Number([root.scrollLeft, root.scrollTop, root.clientWidth, root.clientHeight][i]) || 0;
  }
) as [number, number, number, number];`;

const SITES: ReadonlyArray<[string, number]> = [
  ["part/part-live-geometry.ts", 1],
  ["section/section-geometry-capture.ts", 2],
  ["part/section-screenshot-fallback.service.ts", 2],
  ["part/bbox-resolution-pipeline.ts", 2],
  ["part/part-bbox-playwright.service.ts", 1],
];

/** 行コメントを外し、空白をすべて除く（prettier の折り返しに依らない）/ Drops line comments and all whitespace */
function normalize(source: string): string {
  return source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
    .join("")
    .replace(/\s+/g, "")
    .replace(/,\]/g, "]")
    .replace(/return\((Number\(.+?\)\|\|0)\);/g, "return$1;");
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("in-page scroll offset reads share one shape (TDA L-1)", () => {
  it.each(SITES)(
    "%s uses the canonical read %i time(s) and reads window.scrollX/Y nowhere else",
    (file, n) => {
      const text = normalize(readFileSync(path.join(SRC, file), "utf8"));
      expect(count(text, normalize(CANONICAL))).toBe(n);
      // 正規の形の中の 1 回ずつ以外に window.scrollX / scrollY を読まない
      // no window.scrollX / scrollY read beyond the one inside each canonical read
      expect(count(text, "window.scrollX")).toBe(n);
      expect(count(text, "window.scrollY")).toBe(n);
    }
  );

  it("covers 8 sites in total", () => {
    expect(SITES.reduce((a, [, n]) => a + n, 0)).toBe(8);
  });
});
