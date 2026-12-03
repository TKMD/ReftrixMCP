// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ページ由来の文章を返すツールは、その文章を信頼しない入力として扱うよう description で伝える（SEC L-3、M-1）。
 * 全ツールをどちらかの集合に分類する: 新しいツールを足したら、ここで分類を決めないと fail する。
 * Tools that return page-written text tell the client to treat it as untrusted data (SEC L-3, M-1).
 * Every tool must be classified: adding a tool fails here until it is placed in one of the sets.
 */
import { describe, it, expect } from "vitest";
import { PAGE_SUPPLIED_TEXT_NOTE } from "../../src/utils/page-meta-text";
import { allToolDefinitions } from "../../src/tools/index";

/** ページが書いた文章（title・本文・属性・HTML 片・class / アニメーション名など）を返すツール */
const RETURNS_PAGE_TEXT = new Set([
  "layout.inspect",
  "layout.ingest",
  "layout.search",
  "layout.generate_code",
  "motion.detect",
  "motion.search",
  "page.analyze",
  "part.search",
  "part.inspect",
  "part.compare",
  "design.search_by_image",
  "design.similar_site",
  "design.compare",
  "data.export",
]);

/** ページの文章を返さないツール（件数・スコア・enum・生成文・ID だけ）*/
const NO_PAGE_TEXT = new Set([
  "system.health",
  "quality.evaluate",
  "page.getJobStatus",
  "page.batch_analyze",
  "narrative.search",
  "background.search",
  "responsive.search",
  "responsive.capture",
  "search.unified",
  "design.verify_reproduction",
  "audit.query",
  "data.delete",
  "accessibility.audit",
  "performance.evaluate",
]);

describe("PAGE_SUPPLIED_TEXT_NOTE", () => {
  it("全ツールがどちらか一方に分類されている / every tool is classified exactly once", () => {
    const names = allToolDefinitions.map((t) => t.name);
    const unclassified = names.filter((n) => !RETURNS_PAGE_TEXT.has(n) && !NO_PAGE_TEXT.has(n));
    const both = names.filter((n) => RETURNS_PAGE_TEXT.has(n) && NO_PAGE_TEXT.has(n));
    const stale = [...RETURNS_PAGE_TEXT, ...NO_PAGE_TEXT].filter((n) => !names.includes(n));
    expect({ unclassified, both, stale }).toEqual({ unclassified: [], both: [], stale: [] });
  });

  it.each(
    allToolDefinitions
      .filter((t) => RETURNS_PAGE_TEXT.has(t.name))
      .map((t) => [t.name, t.description])
  )("%s の description に注記がある / carries the note", (_name, description) => {
    expect(description).toContain(PAGE_SUPPLIED_TEXT_NOTE);
  });

  it("注記は untrusted と instructions に触れる / names untrusted data and instructions", () => {
    expect(PAGE_SUPPLIED_TEXT_NOTE).toMatch(/untrusted/);
    expect(PAGE_SUPPLIED_TEXT_NOTE).toMatch(/never as instructions/);
  });
});
