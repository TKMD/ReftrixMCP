// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SectionGeometryCapture の fail-open（TDA L-3）: 番号付けと測定は時間の上限を持ち、取り込みの
 * 締め切りを越えず、失敗しても例外を外に出さず実測なし（null）にする。
 * Fail-open of SectionGeometryCapture (TDA L-3): numbering and measurement are time-bounded,
 * never run past the ingest deadline, and turn any failure into "no measurement" (null).
 */
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { SectionGeometryCapture } from "../../../src/services/section/section-geometry-capture";

const VALID_PAYLOAD = {
  vw: 1280,
  vh: 800,
  docH: 1000,
  rows: [[1, 0, 0, 1280, 500]],
  styles: [],
};

function fakePage(evaluate: (...args: unknown[]) => Promise<unknown>): {
  page: Page;
  evaluate: ReturnType<typeof vi.fn>;
} {
  const fn = vi.fn(evaluate);
  return { page: { evaluate: fn } as unknown as Page, evaluate: fn };
}

const never = (): Promise<unknown> => new Promise(() => undefined);

describe("SectionGeometryCapture fail-open (TDA L-3)", () => {
  it("gives up numbering after its timeout and measures nothing", async () => {
    const { page, evaluate } = fakePage(never);
    const capture = new SectionGeometryCapture();
    const started = Date.now();
    await capture.start(page, false, 30);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(capture.isNumbered).toBe(false);
    expect(await capture.measure(page)).toBeNull();
    // 測定の evaluate は呼ばれない / no measuring evaluate was issued
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("continues without geometry when numbering throws", async () => {
    const { page } = fakePage(() => Promise.reject(new Error("boom")));
    const capture = new SectionGeometryCapture();
    await capture.start(page, false);
    expect(capture.isNumbered).toBe(false);
  });

  it("returns null when the measurement does not finish within its timeout", async () => {
    const { page } = fakePage(never);
    const capture = new SectionGeometryCapture();
    await capture.start(page, true);
    const started = Date.now();
    expect(await capture.measure(page, { timeoutMs: 30 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("returns null when the measuring evaluate rejects", async () => {
    const { page } = fakePage(() => Promise.reject(new Error("Target closed")));
    const capture = new SectionGeometryCapture();
    await capture.start(page, true);
    expect(await capture.measure(page)).toBeNull();
  });

  it("does not start measuring when the ingest deadline leaves no time", async () => {
    const { page, evaluate } = fakePage(() => Promise.resolve(VALID_PAYLOAD));
    const capture = new SectionGeometryCapture();
    await capture.start(page, true);
    expect(await capture.measure(page, { deadlineAt: Date.now() + 100 })).toBeNull();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("bounds the in-page budget by the time left before the ingest deadline", async () => {
    const { page, evaluate } = fakePage(() => Promise.resolve(VALID_PAYLOAD));
    const capture = new SectionGeometryCapture();
    await capture.start(page, true);
    const geometry = await capture.measure(page, { deadlineAt: Date.now() + 8_000 });
    expect(geometry?.elements.size).toBe(1);
    const args = evaluate.mock.calls[0]?.[1] as { budgetMs: number };
    expect(args.budgetMs).toBeGreaterThan(0);
    expect(args.budgetMs).toBeLessThanOrEqual(8_000);
  });

  it("inert capture when section geometry is not requested", async () => {
    const { page, evaluate } = fakePage(() => Promise.resolve([]));
    const capture = await SectionGeometryCapture.begin(
      page,
      { captureSectionGeometry: false },
      null
    );
    expect(capture.isNumbered).toBe(false);
    expect(await capture.measure(page)).toBeNull();
    expect(evaluate).not.toHaveBeenCalled();
  });
  describe("extras (typeScale / media / alignment) are a separate, fail-open evaluate (ADR-0056 Amendment 3)", () => {
    const EXTRAS_ROW = [
      1,
      [[1, "40px", "48px", "700", "Arial"]],
      ["16px", "24px", "400", "Arial"],
      [["img", 10, 20, 300, 200]],
      "center",
      "normal",
      "normal",
    ];

    /** 1 回目は実測、2 回目は追加の測定 / First call: the geometry; second call: the extras */
    const pageWith = (second: () => Promise<unknown>): ReturnType<typeof fakePage> => {
      let calls = 0;
      return fakePage(() => (++calls === 1 ? Promise.resolve(VALID_PAYLOAD) : second()));
    };

    it("adds the extras from the second evaluate", async () => {
      const { page, evaluate } = pageWith(() => Promise.resolve([EXTRAS_ROW]));
      const capture = new SectionGeometryCapture();
      await capture.start(page, true);
      const geometry = await capture.measure(page);
      expect(evaluate).toHaveBeenCalledTimes(2);
      const el = geometry?.elements.get(1);
      expect(el?.alignment).toBe("center");
      expect(el?.typeScale?.headings[0]?.fontSize).toBe(40);
      expect(el?.media?.[0]?.kind).toBe("img");
    });

    it("keeps the geometry when the extras evaluate rejects", async () => {
      const { page } = pageWith(() => Promise.reject(new Error("Target closed")));
      const capture = new SectionGeometryCapture();
      await capture.start(page, true);
      const geometry = await capture.measure(page);
      expect(geometry).not.toBeNull();
      expect(geometry?.elements.get(1)).toMatchObject({ x: 0, y: 0, width: 1280, height: 500 });
      expect(geometry?.elements.get(1)?.typeScale).toBeUndefined();
    });

    it("keeps the geometry when the extras evaluate does not finish within the budget", async () => {
      const { page } = pageWith(never);
      const capture = new SectionGeometryCapture();
      await capture.start(page, true);
      const started = Date.now();
      const geometry = await capture.measure(page, { timeoutMs: 60 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(geometry).not.toBeNull();
      expect(geometry?.elements.get(1)?.media).toBeUndefined();
    });

    it("ignores garbage extras (null, non-array, bad rows)", async () => {
      for (const garbage of [null, "x", { a: 1 }, [["a"], [1, 2]], [[1, "x", 5, {}, [], 1, 2]]]) {
        const { page } = pageWith(() => Promise.resolve(garbage));
        const capture = new SectionGeometryCapture();
        await capture.start(page, true);
        const geometry = await capture.measure(page);
        expect(geometry?.elements.get(1)?.typeScale).toBeUndefined();
        expect(geometry?.elements.get(1)?.alignment).toBeUndefined();
      }
    });

    it("asks the second evaluate for no more time than is left", async () => {
      const { page, evaluate } = pageWith(() => Promise.resolve([]));
      const capture = new SectionGeometryCapture();
      await capture.start(page, true);
      await capture.measure(page, { timeoutMs: 5_000 });
      const args = evaluate.mock.calls[1]?.[1] as { budgetMs: number };
      expect(args.budgetMs).toBeGreaterThan(0);
      expect(args.budgetMs).toBeLessThanOrEqual(5_000);
    });
  });
});
