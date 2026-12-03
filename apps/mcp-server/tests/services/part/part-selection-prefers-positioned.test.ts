// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * パーツの選別: 実測があるときは、位置を確かめた候補を各タイプの上限の中で先に選ぶ
 * （PLG-DEFAULT-M-1）。上限と件数は無効のときと同じで、実測が無いときの結果は変わらない。
 *
 * Part selection: with live geometry, candidates whose position was verified are taken first
 * within each type's cap (PLG-DEFAULT-M-1). The caps and the count stay those of the flag-off
 * path, and the result without live geometry is unchanged.
 */
import { describe, expect, it } from "vitest";
import { extractPartsFromSection } from "../../../src/services/part/part-extraction.service";
import { DEFAULT_PART_EXTRACTION_CONFIG } from "../../../src/services/part/types";
import type { PartGeometryMap } from "../../../src/services/part/part-live-geometry";
import { PART_PID_ATTR } from "../../../src/utils/part-pid";

const CAP = DEFAULT_PART_EXTRACTION_CONFIG.maxPartsPerType;

/** 番号 100.. のボタンを n 個と、番号 200.. のリンクを n 個 / n buttons (pid 100..) and n links (pid 200..) */
function sectionHtml(n: number): string {
  const buttons = Array.from(
    { length: n },
    (_, i) => `<button ${PART_PID_ATTR}="${100 + i}" class="btn">B${i}</button>`
  ).join("");
  const links = Array.from(
    { length: n },
    (_, i) => `<a ${PART_PID_ATTR}="${200 + i}" href="/l${i}">L${i}</a>`
  ).join("");
  return `<section ${PART_PID_ATTR}="1">${buttons}${links}</section>`;
}

const BOX = { x: 0, y: 1000, width: 1280, height: 2000 };

async function extract(html: string, liveGeometry?: PartGeometryMap) {
  return extractPartsFromSection({
    sectionHtml: html,
    sectionIndex: 0,
    config: DEFAULT_PART_EXTRACTION_CONFIG,
    computedStylesMap: new Map(),
    sectionBoundingBox: BOX,
    ...(liveGeometry ? { liveGeometry } : {}),
  });
}

function labels(parts: Array<{ htmlSnippet: string | null }>): string[] {
  return parts.map((p) => />([^<]+)</.exec(p.htmlSnippet ?? "")?.[1] ?? "?");
}

describe("part selection prefers positioned candidates (PLG-DEFAULT-M-1)", () => {
  it("without live geometry keeps the first CAP per type in document order (unchanged)", async () => {
    const off = await extract(sectionHtml(CAP + 3));
    const want = [
      ...Array.from({ length: CAP }, (_, i) => `B${i}`),
      ...Array.from({ length: CAP }, (_, i) => `L${i}`),
    ];
    expect(labels(off.parts)).toEqual(want);
    expect(off.parts.map((p) => p.sampleIndex)).toEqual([
      ...Array.from({ length: CAP }, (_, i) => i),
      ...Array.from({ length: CAP }, (_, i) => i),
    ]);
    expect(off.skippedCount).toBe(6);
    expect(off.notVisibleCount).toBeUndefined();
  });

  it("takes positioned candidates first within the cap, with the same count as flag-off", async () => {
    const n = CAP + 3;
    // 後ろの 3 つのボタンと最後のリンクだけ位置を確かめた / Only the last 3 buttons and the last link are verified
    const live: PartGeometryMap = new Map();
    for (let i = 0; i < n; i++) {
      const verified = i >= n - 3;
      live.set(100 + i, {
        x: 10,
        y: 1000 + i * 50,
        width: 100,
        height: 40,
        ...(verified ? {} : { unverified: true as const }),
      });
    }
    live.set(200 + n - 1, { x: 10, y: 2500, width: 80, height: 30 });
    const html = sectionHtml(n);
    const on = await extract(html, live);
    const off = await extract(html);

    expect(on.parts.length).toBe(off.parts.length);
    expect(on.skippedCount).toBe(off.skippedCount);
    const buttons = labels(on.parts.filter((p) => p.partType === "button"));
    // 位置のある 3 つ + 文書順の先頭 2 つ、文書順に並ぶ / 3 positioned + the first 2, in document order
    expect(buttons).toEqual(["B0", "B1", `B${n - 3}`, `B${n - 2}`, `B${n - 1}`]);
    const links = labels(on.parts.filter((p) => p.partType === "link"));
    expect(links).toEqual(["L0", "L1", "L2", "L3", `L${n - 1}`]);
    expect(on.parts.filter((p) => p.partType === "button").map((p) => p.sampleIndex)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    // 位置を確かめた 4 件が位置付きで残る / The 4 verified ones keep a position
    expect(on.parts.filter((p) => p.boundingBox.width > 0)).toHaveLength(4);
  });

  it("with live geometry but no verified position selects as flag-off does", async () => {
    const n = CAP + 2;
    const live: PartGeometryMap = new Map();
    for (let i = 0; i < n; i++) {
      live.set(100 + i, { x: 0, y: 0, width: 50, height: 50, unverified: true as const });
    }
    const html = sectionHtml(n);
    const on = await extract(html, live);
    const off = await extract(html);
    expect(labels(on.parts)).toEqual(labels(off.parts));
    expect(on.parts.map((p) => p.sampleIndex)).toEqual(off.parts.map((p) => p.sampleIndex));
  });

  it("judges the min size on the JSDOM box, so a small measured candidate keeps the flag-off count", async () => {
    // 上限ちょうどの候補のうち 1 つだけ実測が小さい（両辺 minPartSize 未満）。無効では JSDOM の箱が 0 で
    // 外れないので、有効でも上限の数だけ残る / Exactly CAP candidates, one measured small: both modes keep CAP
    const live: PartGeometryMap = new Map([[100, { x: 0, y: 1000, width: 8, height: 8 }]]);
    const html = sectionHtml(CAP);
    const on = await extract(html, live);
    const off = await extract(html);
    const onButtons = on.parts.filter((p) => p.partType === "button");
    expect(onButtons).toHaveLength(CAP);
    expect(off.parts.filter((p) => p.partType === "button")).toHaveLength(CAP);
    expect(on.parts.length).toBe(off.parts.length);
    expect(on.skippedCount).toBe(off.skippedCount);
    // 小さい候補も位置付きで残る / The small candidate stays, with its position
    expect(onButtons.filter((p) => p.boundingBox.width > 0)).toHaveLength(1);
  });
});
