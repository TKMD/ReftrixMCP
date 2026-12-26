// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * live-motion-frame-diff の単体テスト（ADR-0057 Amendment 3）。画像は合成した RGBA で、ブラウザは
 * 使わない。実 Chromium での確認は live-motion-frame-diff.browser.test.ts。
 *
 * Unit tests for live-motion-frame-diff (ADR-0057 Amendment 3). Images are synthetic RGBA and no
 * browser is used; the real-Chromium checks live in live-motion-frame-diff.browser.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import sharp from "../../../src/utils/sharp-safe";
import {
  FRAME_DIFF_CHANGED_RATIO_THRESHOLD,
  FRAME_DIFF_DEADLINE_MARGIN_MS,
  FRAME_DIFF_FRAME_COUNT,
  FRAME_DIFF_TIMEOUT_MS,
  FRAME_DIFF_ESCALATED_TIMEOUT_MS,
  captureFrameDiff,
  diffRawFrames,
  summarizeFrameDiffPairs,
  type RawFrame,
} from "../../../src/services/motion/live-motion-frame-diff";

function solid(width: number, height: number, rgb: [number, number, number]): RawFrame {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

function paint(
  frame: RawFrame,
  rect: { x: number; y: number; w: number; h: number },
  rgb: [number, number, number]
): void {
  for (let y = rect.y; y < rect.y + rect.h; y += 1) {
    for (let x = rect.x; x < rect.x + rect.w; x += 1) {
      const o = (y * frame.width + x) * 4;
      frame.data[o] = rgb[0];
      frame.data[o + 1] = rgb[1];
      frame.data[o + 2] = rgb[2];
    }
  }
}

describe("diffRawFrames", () => {
  it("reports zero change and no bbox for identical frames", () => {
    const a = solid(40, 30, [255, 255, 255]);
    const b = solid(40, 30, [255, 255, 255]);
    expect(diffRawFrames(a, b)).toEqual({ changedPixels: 0, bbox: null });
  });

  it("counts changed pixels and returns the tight bbox in compared pixels", () => {
    const a = solid(40, 30, [255, 255, 255]);
    const b = solid(40, 30, [255, 255, 255]);
    paint(b, { x: 10, y: 5, w: 8, h: 6 }, [0, 0, 0]);
    const diff = diffRawFrames(a, b);
    expect(diff.changedPixels).toBe(48);
    expect(diff.bbox).toEqual({ x: 10, y: 5, width: 8, height: 6 });
  });

  it("returns no change for frames whose sizes differ (never throws)", () => {
    const a = solid(40, 30, [255, 255, 255]);
    const b = solid(20, 30, [255, 255, 255]);
    expect(diffRawFrames(a, b)).toEqual({ changedPixels: 0, bbox: null });
  });
});

describe("summarizeFrameDiffPairs", () => {
  const base = { comparedWidth: 40, comparedHeight: 30, viewportWidth: 400, viewportHeight: 300 };

  it("takes the largest ratio over the pairs and scales the union bbox to viewport pixels", () => {
    const summary = summarizeFrameDiffPairs(
      [
        { changedPixels: 12, bbox: { x: 10, y: 5, width: 4, height: 3 } },
        { changedPixels: 60, bbox: { x: 20, y: 10, width: 10, height: 6 } },
      ],
      { ...base, elapsedMs: 900, intervalMs: 300 }
    );
    expect(summary.frames).toBe(FRAME_DIFF_FRAME_COUNT);
    expect(summary.changedRatio).toBeCloseTo(60 / (40 * 30), 6);
    expect(summary.changed).toBe(true);
    // union x:10..30 y:5..16 in 40x30 → ×10 in a 400x300 viewport
    expect(summary.bbox).toEqual({ x: 100, y: 50, width: 200, height: 110 });
    expect(summary.viewport).toEqual({ width: 400, height: 300 });
    expect(summary.elapsedMs).toBe(900);
  });

  it("reports changed=false and no bbox below the ratio threshold", () => {
    const summary = summarizeFrameDiffPairs(
      [
        { changedPixels: 0, bbox: null },
        { changedPixels: 0, bbox: null },
      ],
      { ...base, elapsedMs: 800, intervalMs: 300 }
    );
    expect(summary.changed).toBe(false);
    expect(summary.changedRatio).toBe(0);
    expect(summary.bbox).toBeNull();
  });

  it("treats a ratio under the threshold as unchanged while keeping the raw ratio", () => {
    const pixels = Math.max(1, Math.floor(100 * 100 * FRAME_DIFF_CHANGED_RATIO_THRESHOLD * 0.5));
    const summary = summarizeFrameDiffPairs(
      [{ changedPixels: pixels, bbox: { x: 1, y: 1, width: 1, height: 1 } }],
      { ...base, comparedWidth: 100, comparedHeight: 100, elapsedMs: 800, intervalMs: 300 }
    );
    expect(summary.changed).toBe(false);
    expect(summary.bbox).toBeNull();
    expect(summary.changedRatio).toBeGreaterThan(0);
  });

  it("never returns NaN or Infinity (zero-size frames)", () => {
    const summary = summarizeFrameDiffPairs([{ changedPixels: 5, bbox: null }], {
      comparedWidth: 0,
      comparedHeight: 0,
      viewportWidth: 0,
      viewportHeight: 0,
      elapsedMs: Number.NaN,
      intervalMs: 300,
    });
    expect(Number.isFinite(summary.changedRatio)).toBe(true);
    expect(Number.isFinite(summary.elapsedMs)).toBe(true);
  });

  it("carries only numbers, booleans and a bbox: no url, pixel data or image", () => {
    const summary = summarizeFrameDiffPairs(
      [{ changedPixels: 60, bbox: { x: 20, y: 10, width: 10, height: 6 } }],
      { ...base, elapsedMs: 900, intervalMs: 300 }
    );
    const leaves: unknown[] = [];
    const walk = (v: unknown): void => {
      if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
      else leaves.push(v);
    };
    walk(summary);
    for (const leaf of leaves) {
      expect(["number", "boolean"]).toContain(leaf === null ? "boolean" : typeof leaf);
    }
    expect(JSON.stringify(summary).length).toBeLessThan(400);
  });
});

describe("captureFrameDiff (stubbed page)", () => {
  async function png(rgb: [number, number, number]): Promise<Buffer> {
    return sharp({
      create: {
        width: 64,
        height: 48,
        channels: 3,
        background: { r: rgb[0], g: rgb[1], b: rgb[2] },
      },
    })
      .png()
      .toBuffer();
  }

  it("returns null without taking a screenshot when the ingest deadline leaves no budget", async () => {
    const screenshot = vi.fn();
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const result = await captureFrameDiff(page, {
      deadlineAt: Date.now() + FRAME_DIFF_DEADLINE_MARGIN_MS,
    });
    expect(result).toBeNull();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("returns null (fail-open) when a screenshot rejects", async () => {
    const screenshot = vi.fn().mockRejectedValue(new Error("page crashed (injected)"));
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    expect(await captureFrameDiff(page, { intervalMs: 5 })).toBeNull();
  });

  it("returns null within the time budget when a screenshot never settles", async () => {
    const screenshot = vi.fn(() => new Promise<Buffer>(() => undefined));
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const started = Date.now();
    expect(await captureFrameDiff(page, { timeoutMs: 200, intervalMs: 5 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("takes exactly three viewport shots (never fullPage) and returns changed=true for differing frames", async () => {
    const shots = [await png([255, 255, 255]), await png([255, 255, 255]), await png([0, 0, 0])];
    const screenshot = vi.fn(async () => shots.shift() as Buffer);
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const result = await captureFrameDiff(page, { intervalMs: 5 });
    expect(screenshot).toHaveBeenCalledTimes(FRAME_DIFF_FRAME_COUNT);
    for (const call of screenshot.mock.calls as unknown as Array<[Record<string, unknown>]>) {
      expect(call[0]["fullPage"]).toBeFalsy();
    }
    expect(result?.changed).toBe(true);
    expect(result?.changedRatio).toBeCloseTo(1, 1);
    expect(result?.bbox).not.toBeNull();
  });

  it("returns changed=false for identical frames", async () => {
    const same = await png([10, 120, 200]);
    const screenshot = vi.fn(async () => Buffer.from(same));
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const result = await captureFrameDiff(page, { intervalMs: 5 });
    expect(result?.changed).toBe(false);
    expect(result?.changedRatio).toBe(0);
    expect(result?.bbox).toBeNull();
  });

  it("keeps the three-shot budget at or under 1.5 s and the escalated budget at or under 2.8 s", () => {
    expect(FRAME_DIFF_TIMEOUT_MS).toBeLessThanOrEqual(1_500);
    expect(FRAME_DIFF_ESCALATED_TIMEOUT_MS).toBeLessThanOrEqual(2_800);
  });

  /** 白地に黒い点を置いた 64x48 の PNG / A 64x48 white PNG with black dots */
  async function dots(points: Array<[number, number]>): Promise<Buffer> {
    const w = 64;
    const h = 48;
    const data = Buffer.alloc(w * h * 3, 255);
    for (const [x, y] of points) data.fill(0, (y * w + x) * 3, (y * w + x) * 3 + 3);
    return sharp(data, { raw: { width: w, height: h, channels: 3 } })
      .png()
      .toBuffer();
  }

  it("returns the three-shot result when the fourth shot rejects (TDA M-1 on #374)", async () => {
    const same = await png([255, 255, 255]);
    let calls = 0;
    const screenshot = vi.fn(async () => {
      calls += 1;
      if (calls === 4) throw new Error("page crashed during the fourth shot (injected)");
      return Buffer.from(same);
    });
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const result = await captureFrameDiff(page, { intervalMs: 5, escalationWaitMs: 20 });
    expect(screenshot).toHaveBeenCalledTimes(4);
    expect(result).not.toBeNull();
    expect(result?.frames).toBe(3);
    expect(result?.escalated).toBe(false);
    expect(result?.changed).toBe(false);
  });

  it("returns the three-shot result when the fourth shot never settles", async () => {
    const same = await png([255, 255, 255]);
    let calls = 0;
    const screenshot = vi.fn(() => {
      calls += 1;
      return calls === 4
        ? new Promise<Buffer>(() => undefined)
        : Promise.resolve(Buffer.from(same));
    });
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const started = Date.now();
    const result = await captureFrameDiff(page, {
      intervalMs: 5,
      escalationWaitMs: 20,
      timeoutMs: 800,
    });
    expect(result?.frames).toBe(3);
    expect(result?.escalated).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("compares the fourth shot with the first, not the third (slow change below the per-pair threshold)", async () => {
    // 隣り合う組は 1 点ずつ（閾値未満）、1 枚目と 4 枚目は 3 点（閾値以上）
    // Adjacent pairs differ by one dot each (below the threshold); the first and the fourth by three (above)
    const one = 1 / (64 * 48);
    expect(one).toBeLessThan(FRAME_DIFF_CHANGED_RATIO_THRESHOLD);
    expect(3 * one).toBeGreaterThanOrEqual(FRAME_DIFF_CHANGED_RATIO_THRESHOLD);
    const shots = [
      await dots([]),
      await dots([[10, 10]]),
      await dots([
        [10, 10],
        [30, 20],
      ]),
      await dots([
        [10, 10],
        [30, 20],
        [50, 40],
      ]),
    ];
    const screenshot = vi.fn(async () => shots.shift() as Buffer);
    const page = { screenshot, viewportSize: () => ({ width: 64, height: 48 }) } as unknown as Page;
    const result = await captureFrameDiff(page, { intervalMs: 5, escalationWaitMs: 20 });
    expect(screenshot).toHaveBeenCalledTimes(4);
    expect(result?.escalated).toBe(true);
    expect(result?.frames).toBe(4);
    expect(result?.changed).toBe(true);
  });
});
