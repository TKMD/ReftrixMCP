// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * part-live-geometry のユニットテスト（VR-M-01）
 * Unit tests for part live geometry: paint check, grouping, stability, Node-side re-validation.
 */
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { DEFAULT_PART_EXTRACTION_CONFIG, type PartType } from "../../../src/services/part/types";
import sharp from "../../../src/utils/sharp-safe";
import {
  PAINT_BAND_PAD_PX,
  PAINT_CAPTURE_FIXED_ROWS,
  PAINT_MIN_SHOT_TIMEOUT_MS,
  PendingJudgement,
  judgeGroup,
  shotWaitMs,
  type GroupShots,
  type PaintRun,
  PAINT_CLIP_MAX_ROWS,
  PAINT_CLIP_MERGE_GAP_PX,
  addPaintCounts,
  paintClipsFor,
  paintCounts,
  paintGroupWeight,
  paintMatchFromCounts,
  predictGroupMs,
  shouldStartGroup,
  PART_PAINT_CHECK_BUDGET_MS,
  PART_PAINT_CHECK_SHARE,
  PART_PAINT_DEADLINE_MARGIN_MS,
  PART_MEASURE_STATUS,
  PART_PAINT_MIN_PIXELS,
  PART_PAINT_PRIORITY_PER_TYPE,
  PART_PAINT_PRIORITY_SLAB_PX,
  groupDisjointRects,
  groupForPaintCheck,
  hasPosition,
  isolationShotsValid,
  isPartLiveGeometryEnabled,
  keepStableGeometry,
  measurePartGeometry,
  paintBandFor,
  paintCheckBudgetMs,
  paintMatch,
  paintCheckPriority,
  paintMatchRatio,
  partTypesByPid,
  rowsOf,
  selectPartCandidatePids,
  type PartGeometryMap,
  type RawRgbImage,
} from "../../../src/services/part/part-live-geometry";

function solid(width: number, height: number, rgb: [number, number, number]): RawRgbImage {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) data.set(rgb, i * 3);
  return { data, width, height };
}

function paintRect(
  img: RawRgbImage,
  x: number,
  y: number,
  w: number,
  h: number,
  rgb: [number, number, number]
): void {
  for (let yy = y; yy < y + h; yy++)
    for (let xx = x; xx < x + w; xx++) img.data.set(rgb, (yy * img.width + xx) * 3);
}

// TDA-PPA-M-1: 半透明の画素は背景が分からないので一致の幅が広い。不透明な画素が十分あればそれだけで判定し、
// 半透明の画素しかないときは「半透明だけで一致した」と返して呼び出し側に重なり順で確かめさせる。
// Translucent pixels match a wide range because the real backdrop is unknown: judge on solid
// pixels when there are enough, and flag translucent-only matches for a paint-order check.
describe("paintMatch (TDA-PPA-M-1)", () => {
  const rect = { x: 2, y: 2, width: 10, height: 10 };
  // 白 α 0.6: 事前乗算した色 153、背景が透ける割合 0.4 / white at alpha 0.6 (premultiplied 153)
  const WHITE_06_A: [number, number, number] = [255, 153, 255];
  const WHITE_06_B: [number, number, number] = [153, 255, 153];

  it("judges on the solid pixels when there are enough of them", () => {
    // 白い不透明な芯 4x4 と α 0.6 の白い縁が #ddd の覆いの下にある
    // A solid white 4x4 core with alpha 0.6 white edges, all under a #ddd overlay
    const shot = solid(20, 20, [221, 221, 221]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, WHITE_06_A);
    paintRect(onB, 2, 2, 10, 10, WHITE_06_B);
    paintRect(onA, 5, 5, 4, 4, [255, 255, 255]);
    paintRect(onB, 5, 5, 4, 4, [255, 255, 255]);
    const m = paintMatch(shot, onA, onB, rect)!;
    expect(m.translucent).toBe(false);
    expect(m.ratio).toBeLessThan(0.8);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBeLessThan(0.8);
  });

  it("flags a match made only of translucent pixels", () => {
    // 白 α 0.6 のボタン全体が #ddd の覆いの下: 画素だけでは見分けられない
    // A white alpha 0.6 button under a #ddd overlay: pixels alone cannot tell
    const shot = solid(20, 20, [221, 221, 221]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, WHITE_06_A);
    paintRect(onB, 2, 2, 10, 10, WHITE_06_B);
    expect(paintMatch(shot, onA, onB, rect)).toMatchObject({ translucent: true });
  });

  it("does not flag opaque paint", () => {
    const shot = solid(20, 20, [255, 255, 255]);
    paintRect(shot, 2, 2, 10, 10, [10, 20, 30]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [10, 20, 30]);
    paintRect(onB, 2, 2, 10, 10, [10, 20, 30]);
    expect(paintMatch(shot, onA, onB, rect)).toEqual({ ratio: 1, translucent: false });
  });
});

describe("paintMatchRatio", () => {
  const rect = { x: 2, y: 2, width: 10, height: 10 };

  it("returns 1 when the part's opaque paint shows unchanged in the screenshot", () => {
    const shot = solid(20, 20, [255, 255, 255]);
    paintRect(shot, 2, 2, 10, 10, [10, 20, 30]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [10, 20, 30]);
    paintRect(onB, 2, 2, 10, 10, [10, 20, 30]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(1);
  });

  it("returns a low ratio when something else covers the part in the screenshot", () => {
    const shot = solid(20, 20, [200, 0, 0]); // an overlay painted over everything
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [10, 20, 30]);
    paintRect(onB, 2, 2, 10, 10, [10, 20, 30]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(0);
  });

  it("returns null when the part paints nothing (backdrop shows through everywhere)", () => {
    const shot = solid(20, 20, [255, 255, 255]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBeNull();
  });

  it("ignores mostly transparent pixels (alpha below the minimum)", () => {
    const shot = solid(20, 20, [255, 255, 255]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    // alpha 0.3 black: A = 0.7 * magenta, B = 0.7 * green
    paintRect(onA, 2, 2, 10, 10, [179, 0, 179]);
    paintRect(onB, 2, 2, 10, 10, [0, 179, 0]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBeNull();
  });

  it("counts semi-transparent paint and matches it over the real background", () => {
    // alpha 0.95 black text over a white page: shot = 13, A = (13,0,13), B = (0,13,0)
    const shot = solid(20, 20, [255, 255, 255]);
    paintRect(shot, 2, 2, 10, 10, [13, 13, 13]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [13, 0, 13]);
    paintRect(onB, 2, 2, 10, 10, [0, 13, 0]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(1);
  });

  it("matches half-transparent paint over any background it could blend with", () => {
    // alpha 0.6 rgb(0,0,200) over a light grey page: shot = 0.6*paint + 0.4*rgb(200,200,200).
    // The page adds 80 per channel, far beyond the tolerance, so only the blend range matches it.
    const shot = solid(20, 20, [200, 200, 200]);
    paintRect(shot, 2, 2, 10, 10, [80, 80, 200]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [102, 0, 222]);
    paintRect(onB, 2, 2, 10, 10, [0, 102, 120]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(1);
  });

  it("rejects a pixel just above the brightest blend of half-transparent paint", () => {
    // alpha 0.6 rgb(0,0,200): over white it is (102,102,222); +17 is outside the tolerance
    const shot = solid(20, 20, [255, 255, 255]);
    paintRect(shot, 2, 2, 10, 10, [119, 119, 239]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [102, 0, 222]);
    paintRect(onB, 2, 2, 10, 10, [0, 102, 120]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(0);
  });

  it("still rejects semi-transparent paint covered by an opaque overlay", () => {
    const shot = solid(20, 20, [220, 30, 30]); // an overlay painted over everything
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, 10, 10, [13, 0, 13]);
    paintRect(onB, 2, 2, 10, 10, [0, 13, 0]);
    expect(paintMatchRatio(shot, onA, onB, rect)).toBe(0);
  });

  it("needs at least PART_PAINT_MIN_PIXELS painted pixels", () => {
    const shot = solid(20, 20, [0, 0, 0]);
    const onA = solid(20, 20, [255, 0, 255]);
    const onB = solid(20, 20, [0, 255, 0]);
    paintRect(onA, 2, 2, PART_PAINT_MIN_PIXELS - 1, 1, [0, 0, 0]);
    paintRect(onB, 2, 2, PART_PAINT_MIN_PIXELS - 1, 1, [0, 0, 0]);
    expect(paintMatchRatio(shot, onA, onB, { x: 0, y: 0, width: 20, height: 20 })).toBeNull();
  });

  it("clamps rects that leave the image", () => {
    const shot = solid(10, 10, [1, 2, 3]);
    const onA = solid(10, 10, [1, 2, 3]);
    const onB = solid(10, 10, [1, 2, 3]);
    expect(paintMatchRatio(shot, onA, onB, { x: -5, y: -5, width: 100, height: 100 })).toBe(1);
  });
});

describe("groupDisjointRects", () => {
  const g = (
    x: number,
    y: number,
    width: number,
    height: number
  ): { x: number; y: number; width: number; height: number } => ({ x, y, width, height });

  it("puts nested and overlapping rects in different groups and disjoint ones together", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 100, 100)], // parent
      [2, g(10, 10, 20, 20)], // nested in 1
      [3, g(200, 0, 50, 50)], // disjoint from all
      [4, g(15, 15, 20, 20)], // overlaps 2
    ]);
    const groups = groupDisjointRects(map);
    const groupOf = (pid: number): number => groups.findIndex((gr) => gr.includes(pid));
    expect(groupOf(1)).not.toBe(groupOf(2));
    expect(groupOf(2)).not.toBe(groupOf(4));
    expect(groupOf(1)).not.toBe(groupOf(4));
    expect(groupOf(3)).toBe(groupOf(1));
    expect(groups.flat().sort()).toEqual([1, 2, 3, 4]);
  });

  it("treats touching edges as disjoint", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 10, 10)],
      [2, g(10, 0, 10, 10)],
    ]);
    expect(groupDisjointRects(map)).toHaveLength(1);
  });
});

// PLG-DEFAULT-M-1: 描画確認の予算は、抽出が残しそうな候補（帯とタイプごとに文書順の先頭から上限まで）に
// 先に届ける。Paint-check budget goes first to the candidates extraction is likely to keep.
describe("paintCheckPriority (PLG-DEFAULT-M-1)", () => {
  const at = (y: number, extra: object = {}) => ({ x: 0, y, width: 50, height: 20, ...extra });

  it("uses extraction's per-type cap and half the unified viewport as the slab", () => {
    expect(PART_PAINT_PRIORITY_PER_TYPE).toBe(DEFAULT_PART_EXTRACTION_CONFIG.maxPartsPerType);
    expect(PART_PAINT_PRIORITY_SLAB_PX).toBe(540);
  });

  it("picks the first perType per slab and type in pid order, only positioned ones with a type", () => {
    const geometry: PartGeometryMap = new Map();
    const types = new Map<number, PartType>();
    // スラブ 0 にリンク 4 つ（番号の大きい順に入れても番号順で選ぶ）、ボタン 1 つ、種別なし 1 つ、
    // 位置なし 1 つ、非表示 1 つ。スラブ 1 にリンク 2 つ
    for (const pid of [14, 13, 12, 11]) {
      geometry.set(pid, at(10 + pid));
      types.set(pid, "link");
    }
    geometry.set(20, at(30));
    types.set(20, "button");
    geometry.set(21, at(40)); // no type
    geometry.set(22, at(50, { unverified: true }));
    types.set(22, "link");
    geometry.set(23, { x: 0, y: 0, width: 0, height: 0, hidden: true });
    types.set(23, "link");
    for (const pid of [30, 31]) {
      geometry.set(pid, at(600 + pid));
      types.set(pid, "link");
    }
    const picked = paintCheckPriority(geometry, types, 540, 2);
    expect([...picked].sort((p, q) => p - q)).toEqual([11, 12, 20, 30, 31]);
  });

  it("treats a negative top as slab 0", () => {
    const geometry: PartGeometryMap = new Map([[1, at(-30)]]);
    expect([...paintCheckPriority(geometry, new Map([[1, "link" as PartType]]))]).toEqual([1]);
  });
});

describe("partTypesByPid", () => {
  it("maps only elements that identify a part type", () => {
    const types = partTypesByPid([
      { pid: 0, tagName: "DIV", classAttr: null, role: null },
      { pid: 1, tagName: "BUTTON", classAttr: null, role: null },
      { pid: 2, tagName: "A", classAttr: "x", role: null },
    ]);
    expect([...types.keys()]).toEqual([1, 2]);
    expect(types.get(1)).toBe("button");
  });
});

describe("groupForPaintCheck (PLG-DEFAULT-M-1)", () => {
  const g = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

  it("keeps every group disjoint and every candidate in exactly one group", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 400, 300)], // card
      [2, g(10, 10, 50, 20)], // link in card
      [3, g(100, 10, 50, 20)], // link in card
      [4, g(500, 0, 100, 40)], // disjoint button
      [5, g(0, 1000, 400, 300)], // second card
      [6, g(10, 1010, 50, 20)], // link in second card
    ]);
    const groups = groupForPaintCheck(map, new Set([2, 3, 6]));
    expect(groups.flat().sort()).toEqual([1, 2, 3, 4, 5, 6]);
    const overlap = (a: number, b: number): boolean => {
      const p = map.get(a)!;
      const q = map.get(b)!;
      return (
        p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height
      );
    };
    for (const gr of groups)
      for (const a of gr) for (const b of gr) if (a !== b) expect(overlap(a, b)).toBe(false);
  });

  it("checks a priority leaf first even when size-first grouping would leave it for later", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 400, 300)], // container (not priority)
      [2, g(10, 10, 50, 20)], // priority link inside it
      [7, g(0, 2000, 80, 30)], // footer links (not priority)
      [8, g(100, 2000, 80, 30)],
      [9, g(200, 2000, 80, 30)],
    ]);
    const groups = groupForPaintCheck(map, new Set([2]));
    expect(groups[0]).toEqual([2]);
    expect([...groups[1]!].sort()).toEqual([1, 7, 8, 9]);
    // 大きさで先に組を作る従来の分け方では、優先する候補は 2 番目の組になる
    // The plain size-first grouping leaves the priority link for the second group
    const plain = groupDisjointRects(map).sort((p, q) => q.length - p.length);
    expect(plain[0]).not.toContain(2);
  });

  it("lets a non-priority candidate ride along only within a priority group's rows", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 50, 20)], // priority
      [2, g(0, 500, 50, 20)], // priority
      [3, g(200, 100, 50, 20)], // inside rows 0..520: rides along
      [4, g(200, 2000, 50, 20)], // outside the rows: new group
    ]);
    const groups = groupForPaintCheck(map, new Set([1, 2]));
    expect(groups).toHaveLength(2);
    expect([...groups[0]!].sort()).toEqual([1, 2, 3]);
    expect(groups[1]).toEqual([4]);
  });

  it("orders groups by priority count, then size", () => {
    const map: PartGeometryMap = new Map([
      [1, g(0, 0, 100, 100)],
      [2, g(10, 10, 20, 20)], // nested in 1
      [3, g(12, 12, 5, 5)], // nested in 2
    ]);
    const groups = groupForPaintCheck(map, new Set([1, 2]));
    expect(groups).toEqual([[2], [1], [3]]);
  });
});

describe("keepStableGeometry", () => {
  it("keeps only elements present in both measurements within tolerance", () => {
    const before: PartGeometryMap = new Map([
      [1, { x: 0, y: 0, width: 10, height: 10 }],
      [2, { x: 0, y: 0, width: 10, height: 10 }],
      [3, { x: 0, y: 0, width: 10, height: 10 }],
    ]);
    const after: PartGeometryMap = new Map([
      [1, { x: 1, y: 2, width: 10, height: 10 }],
      [2, { x: 0, y: 30, width: 10, height: 10 }],
    ]);
    expect([...keepStableGeometry(before, after).keys()]).toEqual([1]);
  });
});

describe("measurePartGeometry Node-side re-validation", () => {
  it("drops unrequested pids, duplicates, non-finite or huge coordinates and malformed rows", async () => {
    const rows: unknown = [
      [1, 0, 0, 10, 10, { "font-size": "12px", bogus: "x" }, 0],
      [1, 5, 5, 10, 10, null, 0], // duplicate
      [2, 0, 0, 10, 10, null, 0], // not requested
      [3, Number.NaN, 0, 10, 10, null, 0],
      [4, 0, 0, 2_000_000, 10, null, 0],
      ["6", 0, 0, 10, 10, null, 0],
      [7, 0, 0, 10],
      [8, 0, 0, 10, 10, null, 9], // unknown status
      [9, 0, 0, 10, 10, null], // old 6-column row
      "garbage",
    ];
    const page = { evaluate: async () => rows } as unknown as Page;
    const map = await measurePartGeometry(page, [1, 3, 4, 6, 7, 8, 9], true);
    expect([...map.keys()]).toEqual([1]);
    expect(map.get(1)).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      styles: { "font-size": "12px" },
    });
  });

  it("keeps unverified rows without a position and hidden rows without styles", async () => {
    const rows: unknown = [
      [1, 0, 0, 10, 10, { color: "red" }, PART_MEASURE_STATUS.unverified],
      [2, 0, 0, 0, 10, { color: "blue" }, PART_MEASURE_STATUS.ok], // zero size
      [3, 0, 0, 10, 10, { color: "green" }, PART_MEASURE_STATUS.hidden],
      [4, 5, 6, 10, 10, null, PART_MEASURE_STATUS.ok],
    ];
    const page = { evaluate: async () => rows } as unknown as Page;
    const map = await measurePartGeometry(page, [1, 2, 3, 4], true);
    expect(map.get(1)).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      styles: { color: "red" },
      unverified: true,
    });
    expect(map.get(2)?.unverified).toBe(true);
    expect(map.get(3)).toEqual({ x: 0, y: 0, width: 0, height: 0, hidden: true });
    expect(hasPosition(map.get(4))).toBe(true);
    expect([1, 2, 3].map((pid) => hasPosition(map.get(pid)))).toEqual([false, false, false]);
  });

  it("keepStableGeometry returns only entries usable before and after within tolerance", () => {
    const before: PartGeometryMap = new Map([
      [1, { x: 0, y: 0, width: 10, height: 10 }],
      [2, { x: 0, y: 0, width: 10, height: 10 }],
      [3, { x: 0, y: 0, width: 10, height: 10, unverified: true as const }],
    ]);
    const after: PartGeometryMap = new Map([
      [1, { x: 1, y: 1, width: 10, height: 10 }],
      [2, { x: 0, y: 0, width: 10, height: 10, unverified: true as const }],
      [3, { x: 0, y: 0, width: 10, height: 10 }],
    ]);
    expect([...keepStableGeometry(before, after).keys()]).toEqual([1]);
  });

  it("returns an empty map when the page returns a non-array", async () => {
    const page = { evaluate: async () => ({ length: 3 }) } as unknown as Page;
    expect((await measurePartGeometry(page, [1], false)).size).toBe(0);
  });
});

describe("selectPartCandidatePids", () => {
  it("keeps only elements that identify a part type", () => {
    const pids = selectPartCandidatePids([
      { pid: 0, tagName: "DIV", classAttr: null, role: null },
      { pid: 1, tagName: "BUTTON", classAttr: null, role: null },
      { pid: 2, tagName: "SPAN", classAttr: null, role: null },
    ]);
    expect(pids).toEqual([1]);
  });
});

describe("isPartLiveGeometryEnabled", () => {
  // ADR-0056 Amendment 14 revision 4: 既定は有効、"false" だけが無効 / on by default, only "false" turns it off
  it("is on by default and for any value other than false", () => {
    expect(isPartLiveGeometryEnabled({})).toBe(true);
    expect(isPartLiveGeometryEnabled({ PART_LIVE_GEOMETRY_ENABLED: "" })).toBe(true);
    expect(isPartLiveGeometryEnabled({ PART_LIVE_GEOMETRY_ENABLED: "true" })).toBe(true);
    for (const value of ["0", "off", "no", "flase", "1"]) {
      expect(isPartLiveGeometryEnabled({ PART_LIVE_GEOMETRY_ENABLED: value })).toBe(true);
    }
  });

  it("is off only for false, ignoring case and surrounding spaces", () => {
    for (const value of ["false", "FALSE", " False ", "\tfalse\n"]) {
      expect(isPartLiveGeometryEnabled({ PART_LIVE_GEOMETRY_ENABLED: value })).toBe(false);
    }
  });
});

describe("isolationShotsValid", () => {
  const rects = [{ x: 2, y: 2, width: 10, height: 10 }];
  it("accepts shots whose pixels outside the candidates show the two backdrops", () => {
    const a = solid(40, 40, [255, 0, 255]);
    const b = solid(40, 40, [0, 255, 0]);
    paintRect(a, 2, 2, 10, 10, [10, 10, 10]);
    paintRect(b, 2, 2, 10, 10, [10, 10, 10]);
    expect(isolationShotsValid(a, b, rects)).toBe(true);
  });
  it("accepts shots where the candidates' subtrees paint far outside their boxes", () => {
    // an inline link whose image overflows: most of the shot is the image, not the backdrop
    const a = solid(40, 40, [255, 0, 255]);
    const b = solid(40, 40, [0, 255, 0]);
    paintRect(a, 0, 0, 40, 24, [120, 80, 40]);
    paintRect(b, 0, 0, 40, 24, [120, 80, 40]);
    expect(isolationShotsValid(a, b, rects)).toBe(true);
  });

  it("rejects a stale frame (the shots show the page instead of the backdrops)", () => {
    const page = solid(40, 40, [250, 250, 250]);
    expect(isolationShotsValid(page, page, rects)).toBe(false);
  });
});

describe("paintBandFor", () => {
  it("covers the group's rows with padding on both sides", () => {
    const band = paintBandFor(
      [
        { y: 300, height: 40 },
        { y: 900, height: 100 },
      ],
      5000
    );
    expect(band).toEqual({
      y: 300 - PAINT_BAND_PAD_PX,
      height: 1000 + PAINT_BAND_PAD_PX - (300 - PAINT_BAND_PAD_PX),
    });
  });

  it("clamps to the screenshot and rounds outward", () => {
    expect(paintBandFor([{ y: 10.6, height: 20.2 }], 50)).toEqual({ y: 0, height: 50 });
    expect(paintBandFor([{ y: 100.4, height: 10.2 }], 1000, 0)).toEqual({ y: 100, height: 11 });
  });

  it("returns null with no rects or no rows", () => {
    expect(paintBandFor([], 1000)).toBeNull();
    expect(paintBandFor([{ y: 0, height: 10 }], 0)).toBeNull();
  });
});

describe("paintClipsFor (PLG-DEFAULT-M-1, RSS)", () => {
  const pad = PAINT_BAND_PAD_PX;

  it("merges candidates whose padded rows are within the merge gap into one band", () => {
    const bands = paintClipsFor(
      [
        { y: 300, height: 40 },
        { y: 300 + 40 + 2 * pad + PAINT_CLIP_MERGE_GAP_PX, height: 10 },
      ],
      20_000
    );
    expect(bands).toHaveLength(1);
    expect(bands[0]!.y).toBe(300 - pad);
  });

  it("skips a gap longer than the merge gap (two bands, the gap rows are not captured)", () => {
    const second = 300 + 40 + 2 * pad + PAINT_CLIP_MERGE_GAP_PX + 1;
    const bands = paintClipsFor(
      [
        { y: 300, height: 40 },
        { y: second, height: 10 },
      ],
      20_000
    );
    expect(bands).toEqual([
      { y: 300 - pad, height: 40 + 2 * pad },
      { y: second - pad, height: 10 + 2 * pad },
    ]);
  });

  it("cuts a long range into bands of at most PAINT_CLIP_MAX_ROWS rows, contiguous and in order", () => {
    const bands = paintClipsFor([{ y: 1000, height: 10_000 }], 20_000);
    expect(bands.length).toBe(Math.ceil((10_000 + 2 * pad) / PAINT_CLIP_MAX_ROWS));
    for (let i = 1; i < bands.length; i++) {
      expect(bands[i]!.y).toBe(bands[i - 1]!.y + bands[i - 1]!.height);
    }
    expect(bands[0]!.y).toBe(1000 - pad);
    const last = bands[bands.length - 1]!;
    expect(last.y + last.height).toBe(1000 + 10_000 + pad);
    for (const b of bands.slice(0, -1)) expect(b.height).toBe(PAINT_CLIP_MAX_ROWS);
  });

  it("never captures a band of padding only (a short remainder joins the last band)", () => {
    const h = PAINT_CLIP_MAX_ROWS - 2 * pad + pad; // padded range = maxRows + pad
    const bands = paintClipsFor([{ y: 1000, height: h }], 20_000);
    expect(bands).toEqual([{ y: 1000 - pad, height: h + 2 * pad }]);
  });

  it("clamps to the screenshot and returns nothing without rows", () => {
    expect(paintClipsFor([{ y: 10, height: 20 }], 50)).toEqual([{ y: 0, height: 50 }]);
    expect(paintClipsFor([], 1000)).toEqual([]);
    expect(paintClipsFor([{ y: 0, height: 10 }], 0)).toEqual([]);
  });

  it("puts every candidate row in exactly one band", () => {
    const rects = [
      { y: 0, height: 30 },
      { y: 5000, height: 9000 },
      { y: 9100, height: 50 },
      { y: 19_900, height: 99 },
    ];
    const bands = paintClipsFor(rects, 20_000);
    for (const r of rects) {
      for (let y = Math.floor(r.y); y < Math.ceil(r.y + r.height); y++) {
        expect(bands.filter((b) => y >= b.y && y < b.y + b.height)).toHaveLength(1);
      }
    }
  });
});

describe("paintCounts across row bands", () => {
  it("summed counts over bands give the same decision as one image", () => {
    const shot = solid(40, 300, [250, 250, 250]);
    const a = solid(40, 300, [255, 0, 255]);
    const b = solid(40, 300, [0, 255, 0]);
    for (const img of [shot, a, b]) paintRect(img, 5, 80, 20, 150, [10, 20, 30]);
    // 一部の画素は一致しない（覆い）/ Some pixels do not match (an overlay)
    paintRect(shot, 5, 200, 20, 30, [200, 0, 0]);
    const rect = { x: 5, y: 80, width: 20, height: 150 };
    const whole = paintMatch(shot, a, b, rect);
    const sum = { painted: 0, match: 0, solid: 0, solidMatch: 0 };
    for (const [y, h] of [
      [50, 100],
      [150, 60],
      [210, 90],
    ] as const) {
      addPaintCounts(
        sum,
        paintCounts(rowsOf(shot, y, h), rowsOf(a, y, h), rowsOf(b, y, h), {
          ...rect,
          y: rect.y - y,
        })
      );
    }
    expect(paintMatchFromCounts(sum)).toEqual(whole);
    expect(whole!.ratio).toBeCloseTo(120 / 150, 5);
  });
});

describe("paint group cost prediction", () => {
  it("weighs captured rows plus a fixed cost per capture", () => {
    expect(
      paintGroupWeight(
        [
          { y: 0, height: 100 },
          { y: 5000, height: 300 },
        ],
        8000
      )
    ).toBe(400 + 2 * PAINT_CAPTURE_FIXED_ROWS);
    expect(paintGroupWeight(null, 8000)).toBe(8000 + PAINT_CAPTURE_FIXED_ROWS);
  });

  it("predicts from the time per weight of the groups checked so far", () => {
    expect(predictGroupMs(600, 6000, 3000)).toBe(300);
    expect(predictGroupMs(0, 0, 3000)).toBe(0);
  });

  it("always starts the first group and later ones only when the prediction fits", () => {
    expect(shouldStartGroup(100, 0, -5, 999)).toBe(true);
    expect(shouldStartGroup(0, 0, 100, 0)).toBe(false);
    expect(shouldStartGroup(1000, 1, 300, 299)).toBe(true);
    expect(shouldStartGroup(1000, 1, 300, 301)).toBe(false);
    expect(shouldStartGroup(1000, 1, 0, 0)).toBe(false);
  });
});

describe("shotWaitMs (TDA M-1)", () => {
  it("splits what is left over the shots still to take", () => {
    expect(shotWaitMs({ endAt: 1000, now: () => 400, floorMs: 0 }, 3)).toBe(200);
    expect(shotWaitMs({ endAt: 1000, now: () => 400, floorMs: 0 }, 1)).toBe(600);
  });

  it("has no floor after the first group, so a spent budget gives zero or less", () => {
    expect(shotWaitMs({ endAt: 1000, now: () => 1000, floorMs: 0 }, 2)).toBe(0);
    expect(shotWaitMs({ endAt: 1000, now: () => 1500, floorMs: 0 }, 2)).toBe(0);
  });

  it("keeps the minimum for the first group", () => {
    expect(
      shotWaitMs({ endAt: 1000, now: () => 1500, floorMs: PAINT_MIN_SHOT_TIMEOUT_MS }, 2)
    ).toBe(PAINT_MIN_SHOT_TIMEOUT_MS);
  });
});

describe("PendingJudgement (TDA L-2)", () => {
  it("rethrows a rejected judgement from wait, without an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const pending = new PendingJudgement();
      const error = new Error("decode failed");
      pending.start(Promise.reject(error));
      // 待つ前に何周かイベントループを回す（未処理の reject ならここで報告される）
      // Spin the event loop before waiting (an unhandled rejection would be reported here)
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(pending.wait()).rejects.toBe(error);
      // 一度投げたら次の wait は投げない / Once thrown, the next wait does not throw
      await expect(pending.wait()).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("records how long the last judgement took on the given clock", async () => {
    let t = 0;
    const pending = new PendingJudgement(() => t);
    pending.start(
      (async (): Promise<void> => {
        await Promise.resolve();
        t += 250;
      })()
    );
    await pending.wait();
    expect(pending.lastMs).toBe(250);
  });
});

describe("judgeGroup with a stale band (TDA L-2)", () => {
  async function png(img: RawRgbImage): Promise<Buffer> {
    return sharp(Buffer.from(img.data), {
      raw: { width: img.width, height: img.height, channels: 3 },
    })
      .png()
      .toBuffer();
  }

  it("leaves only the stale band's candidates unjudged", async () => {
    const W = 40;
    const H = 300;
    const shot = solid(W, H, [250, 250, 250]);
    const isoA = solid(W, H, [255, 0, 255]);
    const isoB = solid(W, H, [0, 255, 0]);
    for (const img of [shot, isoA, isoB]) {
      paintRect(img, 5, 10, 20, 20, [10, 20, 30]); // candidate 1 (band 0)
      paintRect(img, 5, 200, 20, 20, [10, 20, 30]); // candidate 2 (band 1)
    }
    const bands = [
      { y: 0, height: 100 },
      { y: 150, height: 100 },
    ];
    // 帯 1 は古いフレーム: 2 枚ともページのまま（背景が 2 色にならない）
    // Band 1 is a stale frame: both shots show the page (no two backdrops)
    const captured: GroupShots = {
      bands,
      shots: [
        [await png(rowsOf(isoA, 0, 100)), await png(rowsOf(isoB, 0, 100))],
        [await png(rowsOf(shot, 150, 100)), await png(rowsOf(shot, 150, 100))],
      ],
    };
    const g1 = { x: 5, y: 10, width: 20, height: 20 };
    const g2 = { x: 5, y: 200, width: 20, height: 20 };
    const run = {
      shot,
      scaledWidth: W,
      shotWidth: W,
      shotHeight: H,
      ratio: 1,
      inside: new Map([
        [1, g1],
        [2, g2],
      ]),
      out: new Map(),
      mismatched: new Map(),
      translucentOnly: new Map(),
      checkedGroups: 1,
      staleGroups: 0,
      bandGroups: 0,
    } as unknown as PaintRun;
    await judgeGroup(run, [1, 2], [g1, g2], captured);
    expect([...run.out.keys()]).toEqual([1]);
    expect(run.mismatched.has(2)).toBe(false);
    expect(run.translucentOnly.has(2)).toBe(false);
    expect(run.staleGroups).toBe(1);
    expect(run.bandGroups).toBe(1);
  });
});

describe("rowsOf", () => {
  it("views the rows without copying and matches pixel addressing", () => {
    const img = solid(4, 10, [0, 0, 0]);
    paintRect(img, 1, 6, 1, 1, [9, 8, 7]);
    const view = rowsOf(img, 5, 3);
    expect(view.height).toBe(3);
    expect(view.width).toBe(4);
    expect(view.data.buffer).toBe(img.data.buffer);
    expect([...view.data.subarray((1 * 4 + 1) * 3, (1 * 4 + 1) * 3 + 3)]).toEqual([9, 8, 7]);
  });

  it("clamps to the image", () => {
    expect(rowsOf(solid(2, 4, [1, 1, 1]), 3, 10).height).toBe(1);
  });

  it("gives the same paint decision as the full image with shifted rects", () => {
    const shot = solid(40, 200, [250, 250, 250]);
    const a = solid(40, 200, [255, 0, 255]);
    const b = solid(40, 200, [0, 255, 0]);
    for (const img of [shot, a, b]) paintRect(img, 5, 120, 20, 20, [10, 20, 30]);
    const rect = { x: 5, y: 120, width: 20, height: 20 };
    const full = paintMatch(shot, a, b, rect);
    const band = paintMatch(rowsOf(shot, 100, 60), rowsOf(a, 100, 60), rowsOf(b, 100, 60), {
      ...rect,
      y: 20,
    });
    expect(band).toEqual(full);
  });
});

describe("paintCheckBudgetMs", () => {
  it("is capped and bounded by the deadline margin", () => {
    expect(paintCheckBudgetMs(undefined, 0)).toBe(PART_PAINT_CHECK_BUDGET_MS);
    expect(paintCheckBudgetMs(PART_PAINT_DEADLINE_MARGIN_MS + 700, 0)).toBe(700);
    expect(paintCheckBudgetMs(PART_PAINT_DEADLINE_MARGIN_MS - 1, 0)).toBeLessThanOrEqual(0);
  });

  it("is held to a share of the ingest time so far", () => {
    expect(paintCheckBudgetMs(undefined, 10_000, 0)).toBe(10_000 * PART_PAINT_CHECK_SHARE);
    expect(paintCheckBudgetMs(undefined, 1_000_000, 0)).toBe(PART_PAINT_CHECK_BUDGET_MS);
    expect(paintCheckBudgetMs(undefined, 5, 10)).toBe(0);
  });
});
