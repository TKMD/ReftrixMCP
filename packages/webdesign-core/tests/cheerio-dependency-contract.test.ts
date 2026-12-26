// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * cheerio の依存の契約 / cheerio dependency contract
 *
 * `pnpm.overrides` は cheerio 1.2.0 が宣言する範囲の外の parse5 8 / domutils 4 を入れる。domutils 4 は
 * `isTag` などの再エクスポートをやめたため、`patches/domutils@4.1.2.patch` が無いと selector が全て例外になる。
 * The overrides install parse5 8 / domutils 4, outside the ranges cheerio 1.2.0 declares. domutils 4 dropped
 * re-exports such as `isTag`; without `patches/domutils@4.1.2.patch` every selector throws.
 */

import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";

const HTML =
  '<main><section class="a"><h1>T &amp; x</h1><p>one</p><p class="b">two <b>three</b></p></section>' +
  '<section><ul><li>1<li id="k" data-v="7">2<li>3</ul></section></main>';

describe("cheerio dependency contract", () => {
  it.each([
    ["section > p", 2],
    ["p + p, p ~ .b", 1],
    ["section:has(ul)", 1],
    ["li:not(#k)", 2],
    ["li:nth-child(2)", 1],
    ["section:first", 1],
    ["p:contains('three')", 1],
    ['[data-v="7"]', 1],
  ])("selector %s", (selector, count) => {
    expect(cheerio.load(HTML)(selector).length).toBe(count);
  });

  it("走査・テキスト・書き換えが動く / traversal, text and manipulation work", () => {
    const $ = cheerio.load(HTML);
    expect($("#k").parents().length).toBe(5);
    expect($("#k").next().text()).toBe("3");
    expect($("b").closest("section").find("h1").text()).toBe("T & x");
    $("p").remove();
    expect($(".a").html()).toBe("<h1>T &amp; x</h1>");
  });

  it("属性値の < と > は実体参照で書き出し、値は変わらない / attribute < and > are escaped, the value is kept", () => {
    const value = "[&>p]:mt-4 a<b";
    const $ = cheerio.load(`<div class="${value}">x</div>`);
    expect($("div").attr("class")).toBe(value);
    expect($("body").html()).toBe('<div class="[&amp;&gt;p]:mt-4 a&lt;b">x</div>');
    expect(cheerio.load($.html())("div").attr("class")).toBe(value);
  });

  it("深い入れ子のページを扱える / handles a deeply nested page", () => {
    const depth = 5000;
    const $ = cheerio.load("<div>".repeat(depth) + "x" + "</div>".repeat(depth));
    expect($("div").length).toBe(depth);
    expect($("div").last().text()).toBe("x");
  });
});
