// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `component_parts.computed_styles` が `{}` になる問題（パーツ実測が無効のとき）の修正
 * Fix for `component_parts.computed_styles` being `{}` when part live geometry is off.
 *
 * - `capturePartStyles` は Node 側でページの返した値を検証し直し、失敗・時間切れは null にする
 * - `extractPartsFromSection` は `partStyles` を、位置・候補の選別を変えずに style だけに使う
 * - Phase 0 → Phase 1 の受け渡し（`takeIngestGeometry` / `releaseLayoutPids`）
 */
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import {
  PART_STYLES_MAX_CANDIDATES,
  capturePartStyles,
  type PartStylesMap,
} from "../../../src/services/part/part-style-capture";
import { extractPartsFromSection } from "../../../src/services/part/part-extraction.service";
import { DEFAULT_PART_EXTRACTION_CONFIG } from "../../../src/services/part/types";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";
import {
  takeIngestGeometry,
  // takeIngestGeometry は Phase 0 の公開ヘルパー / public Phase 0 helper
} from "../../../src/workers/phases/phase-0-ingest";
import { releaseLayoutPids } from "../../../src/workers/phases/phase-1-layout";
import type { IngestResult } from "../../../src/services/page-ingest-adapter";
import type { PipelineState } from "../../../src/workers/phases/types";

function fakePage(evaluate: (...args: unknown[]) => Promise<unknown>): {
  page: Page;
  evaluate: ReturnType<typeof vi.fn>;
} {
  const fn = vi.fn(evaluate);
  return { page: { evaluate: fn } as unknown as Page, evaluate: fn };
}

describe("capturePartStyles (Node-side validation)", () => {
  it("keeps allow-listed string styles, drops everything else the page returned", async () => {
    const { page } = fakePage(async () => [
      [3, { "font-size": "32px", color: "rgb(1, 2, 3)", evil: "x", "font-weight": 700 }],
      [4, "not an object"],
      [5, {}],
      [99, { color: "red" }], // 依頼していない番号 / a pid that was not asked for
      "garbage",
    ]);
    const out = await capturePartStyles(page, [3, 4, 5]);
    expect(out).not.toBeNull();
    expect([...out!.keys()]).toEqual([3]);
    expect(out!.get(3)).toEqual({ "font-size": "32px", color: "rgb(1, 2, 3)" });
  });

  it("cuts oversized values and removes NUL (page-controlled strings)", async () => {
    const { page } = fakePage(async () => [[1, { "font-family": "a\u0000b" + "x".repeat(1000) }]]);
    const out = await capturePartStyles(page, [1]);
    const ff = out!.get(1)!["font-family"]!;
    expect(ff).not.toContain("\u0000");
    expect(ff.length).toBeLessThanOrEqual(128);
  });

  it("does not ask for duplicate pids and caps the number of candidates", async () => {
    const { page, evaluate } = fakePage(async () => []);
    const many = Array.from({ length: PART_STYLES_MAX_CANDIDATES + 500 }, (_, i) => i);
    await capturePartStyles(page, many, { duplicates: new Set([0, 1]) });
    const args = evaluate.mock.calls[0]![1] as { pids: number[] };
    expect(args.pids).toHaveLength(PART_STYLES_MAX_CANDIDATES);
    expect(args.pids).not.toContain(0);
    expect(args.pids).not.toContain(1);
  });

  it("returns null with nothing to read, on rejection, on a non-array and on timeout", async () => {
    const idle = fakePage(async () => []);
    expect(await capturePartStyles(idle.page, [])).toBeNull();
    expect(idle.evaluate).not.toHaveBeenCalled();

    expect(
      await capturePartStyles(fakePage(() => Promise.reject(new Error("Target closed"))).page, [1])
    ).toBeNull();
    expect(await capturePartStyles(fakePage(async () => "nope").page, [1])).toBeNull();

    const hung = fakePage(() => new Promise(() => undefined));
    const started = Date.now();
    expect(await capturePartStyles(hung.page, [1], { timeoutMs: 30 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not read when the ingest deadline leaves no time", async () => {
    const { page, evaluate } = fakePage(async () => []);
    expect(await capturePartStyles(page, [1], { deadlineAt: Date.now() + 100 })).toBeNull();
    expect(evaluate).not.toHaveBeenCalled();
  });
});

const SECTION = `<section ${PART_PID_ATTR}="10">
  <h2 ${PART_PID_ATTR}="11">Title</h2>
  <button ${PART_PID_ATTR}="12" class="btn">Go</button>
  <a ${PART_PID_ATTR}="14" href="/x">Link</a>
</section>`;

describe("extractPartsFromSection with partStyles (no live geometry)", () => {
  const styles: PartStylesMap = new Map([
    [11, { "font-size": "32px", "font-family": "Playfair Display, serif" }],
    [12, { "background-color": "rgb(1, 2, 3)", transition: "all 0.3s ease" }],
  ]);

  it("fills computedStyles from the measured styles and keeps the usual candidates and boxes", async () => {
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
      partStyles: styles,
    });
    // 候補の選別は従来どおり（実測なしなので notVisibleCount は付かない）/ selection unchanged
    expect(result.notVisibleCount).toBeUndefined();
    expect(result.parts.map((p) => p.partType).sort()).toEqual(["button", "heading", "link"]);
    const heading = result.parts.find((p) => p.partType === "heading")!;
    expect(heading.computedStyles).toEqual({
      "font-size": "32px",
      "font-family": "Playfair Display, serif",
    });
    const button = result.parts.find((p) => p.partType === "button")!;
    expect(button.computedStyles["background-color"]).toBe("rgb(1, 2, 3)");
    // style が取れた要素の transition から hover 遷移の情報も読める / interaction info sees it too
    expect(JSON.stringify(button.interactionInfo)).toContain("0.3");
    // 取れなかった要素は従来どおり {} / an element without measured styles keeps {}
    const link = result.parts.find((p) => p.partType === "link")!;
    expect(link.computedStyles).toEqual({});
  });

  it("live geometry styles win over partStyles", async () => {
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
      liveGeometry: new Map([
        [12, { x: 0, y: 0, width: 100, height: 40, styles: { color: "red" } }],
      ]),
      partStyles: styles,
    });
    const button = result.parts.find((p) => p.partType === "button")!;
    expect(button.computedStyles).toEqual({ color: "red" });
  });

  it("an unverified candidate keeps its part and measured styles but no measured position", async () => {
    const live = new Map([
      [12, { x: 50, y: 70, width: 100, height: 40, styles: { color: "red" } }],
    ]);
    const verified = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
      liveGeometry: live,
    });
    const unverified = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
      liveGeometry: new Map([[12, { ...live.get(12)!, unverified: true as const }]]),
    });
    const v = verified.parts.find((p) => p.partType === "button")!;
    const u = unverified.parts.find((p) => p.partType === "button")!;
    expect(v.boundingBox).toEqual({ x: 50, y: 70, width: 100, height: 40 });
    expect(u.computedStyles).toEqual({ color: "red" });
    // 位置は JSDOM の値（実測ではない）/ The position is JSDOM's, not the measured one
    expect(u.boundingBox).not.toEqual(v.boundingBox);
    expect(u.boundingBox.width).toBe(0);
  });

  it("without partStyles the result is unchanged ({})", async () => {
    const result = await extractPartsFromSection({
      sectionHtml: SECTION,
      sectionIndex: 0,
      config: DEFAULT_PART_EXTRACTION_CONFIG,
      computedStylesMap: new Map(),
      sectionBoundingBox: { x: 0, y: 0, width: 1280, height: 400 },
    });
    for (const part of result.parts) expect(part.computedStyles).toEqual({});
  });
});

describe("Phase 0 → Phase 1 hand-off of partStyles", () => {
  it("takeIngestGeometry moves partStyles into the state, keeps the numbered HTML, and Phase 1 releases it", () => {
    const state = {} as PipelineState;
    const numbered = `<html><body><h2 ${PART_PID_ATTR}="1">x</h2></body></html>`;
    const styles: PartStylesMap = new Map([[1, { color: "red" }]]);
    const html = takeIngestGeometry(state, {
      html: numbered,
      partStyles: styles,
    } as unknown as IngestResult);
    expect(html).not.toContain(PART_PID_ATTR);
    expect(state.layoutHtml).toBe(numbered);
    expect(state.partStyles).toBe(styles);

    releaseLayoutPids(state);
    expect(state.partStyles).toBeNull();
    expect(state.layoutHtml).toBeNull();
  });

  it("returns the HTML as is and leaves the state untouched when no measurement exists", () => {
    const state = {} as PipelineState;
    const html = takeIngestGeometry(state, { html: "<p>x</p>" } as unknown as IngestResult);
    expect(html).toBe("<p>x</p>");
    expect(state.partStyles).toBeUndefined();
  });
});
