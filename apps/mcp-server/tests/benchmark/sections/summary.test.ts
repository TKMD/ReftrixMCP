// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ベンチの集計（エラー行・母数の減少の警告）のユニットテスト
 * Unit tests for the bench summary (error rows, warnings when the denominator shrank)
 */
import { describe, expect, it } from "vitest";
import { scorePage, type EvalSection } from "./scorer";
import { errorResult, formatContinuationFolds, summarizeBench, type PageResult } from "./summary";

const s = (type: string, yStart: number, yEnd: number): EvalSection => ({ type, yStart, yEnd });
const labels = [s("hero", 0, 100), s("footer", 100, 200)];

const okRow = (name: string, kind: PageResult["kind"], stale = false): PageResult => ({
  name,
  kind,
  stale,
  measured: 2,
  predicted: labels,
  labels,
  score: scorePage(labels, labels, 1080),
});

describe("errorResult", () => {
  it("should record the error as a row with no predictions and the labels kept", () => {
    // Act
    const row = errorResult(
      { name: "broken", kind: "synthetic", labels, viewportHeight: 1080 },
      new Error("boom")
    );
    // Assert
    expect(row).toEqual({
      name: "broken",
      kind: "synthetic",
      stale: false,
      measured: 0,
      predicted: [],
      labels,
      score: scorePage([], labels, 1080),
      error: "boom",
    });
  });

  it("should keep the url of a site and stringify a non-Error throw", () => {
    const row = errorResult(
      { name: "site", kind: "site", url: "https://example.com/", labels, viewportHeight: 1080 },
      "timeout"
    );
    expect(row.url).toBe("https://example.com/");
    expect(row.error).toBe("timeout");
  });
});

describe("summarizeBench", () => {
  it("should give no warning when every page was scored", () => {
    const summary = summarizeBench([okRow("a", "site")], [okRow("f", "synthetic")]);
    expect(summary.warnings).toEqual([]);
    expect(summary).toMatchObject({
      staleCount: 0,
      errorCount: 0,
      syntheticErrorCount: 0,
      scoredSites: 1,
      scoredSynthetic: 1,
    });
    expect(summary.siteAgg?.pages).toBe(1);
    expect(summary.synAgg?.pages).toBe(1);
  });

  it("should leave stale and error sites out of the aggregate and warn with the counts", () => {
    // Arrange
    const sites = [
      okRow("fresh", "site"),
      okRow("old", "site", true),
      errorResult({ name: "down", kind: "site", labels, viewportHeight: 1080 }, new Error("x")),
    ];
    // Act
    const summary = summarizeBench(sites, []);
    // Assert
    expect(summary).toMatchObject({ staleCount: 1, errorCount: 1, scoredSites: 1 });
    expect(summary.siteAgg?.pages).toBe(1);
    expect(summary.warnings).toEqual([
      "WARNING: site aggregate covers 1 / 3 pages (stale 1, errors 1); not comparable with the baseline",
    ]);
  });

  it("should give a null site aggregate and a warning when every site failed", () => {
    const sites = [
      errorResult({ name: "a", kind: "site", labels, viewportHeight: 1080 }, new Error("x")),
      errorResult({ name: "b", kind: "site", labels, viewportHeight: 1080 }, new Error("y")),
    ];
    const summary = summarizeBench(sites, []);
    expect(summary.siteAgg).toBeNull();
    expect(summary.warnings).toEqual([
      "WARNING: site aggregate covers 0 / 2 pages (stale 0, errors 2); not comparable with the baseline",
    ]);
  });

  it("should keep a failing synthetic fixture as a row, outside the aggregate, with a warning", () => {
    const synthetic = [
      okRow("ok", "synthetic"),
      errorResult({ name: "bad", kind: "synthetic", labels: [], viewportHeight: 1080 }, "x"),
    ];
    const summary = summarizeBench([], synthetic);
    expect(summary).toMatchObject({ syntheticErrorCount: 1, scoredSynthetic: 1 });
    expect(summary.synAgg?.pages).toBe(1);
    expect(summary.warnings).toEqual([
      "WARNING: synthetic aggregate covers 1 / 2 fixtures (errors 1); not comparable with the baseline",
    ]);
  });

  it("should give null aggregates and no warning when there is nothing to score", () => {
    const summary = summarizeBench([], []);
    expect(summary.siteAgg).toBeNull();
    expect(summary.synAgg).toBeNull();
    expect(summary.warnings).toEqual([]);
  });
  it("should aggregate development and holdout sites separately, fresh sites only", () => {
    // Arrange
    const dev = okRow("dev", "site");
    const holdout: PageResult = {
      ...okRow("held", "site"),
      split: "holdout",
      predicted: [],
      score: scorePage([], labels, 1080),
    };
    const staleHoldout: PageResult = { ...okRow("old", "site", true), split: "holdout" };
    // Act
    const summary = summarizeBench([dev, holdout, staleHoldout], []);
    // Assert: 分けた集計は全体の集計と別に出る / split aggregates sit beside the overall one
    expect(summary.siteAgg?.pages).toBe(2);
    expect(summary.siteSplits.development?.pages).toBe(1);
    expect(summary.siteSplits.development?.micro.f1).toBe(1);
    expect(summary.siteSplits.holdout?.pages).toBe(1);
    expect(summary.siteSplits.holdout?.micro.f1).toBe(0);
    // stale を含めた集計（エラーは除く）は別に出す / the stale-inclusive aggregate is separate
    expect(summary.siteSplitsWithStale.holdout?.pages).toBe(2);
    expect(summary.siteSplitsWithStale.development?.pages).toBe(1);
  });

  it("should leave error rows out of the stale-inclusive split aggregate", () => {
    const failed: PageResult = {
      ...errorResult({ name: "down", kind: "site", labels, viewportHeight: 1080 }, "x"),
      split: "holdout",
    };
    const summary = summarizeBench([failed], []);
    expect(summary.siteSplitsWithStale.holdout).toBeNull();
  });

  it("should treat a site row without a split as development and give null for an empty split", () => {
    const summary = summarizeBench([okRow("a", "site")], []);
    expect(summary.siteSplits.development?.pages).toBe(1);
    expect(summary.siteSplits.holdout).toBeNull();
  });

  it("should compute the regenerable rate over fresh sites only, section-weighted", () => {
    const withCounts = (row: PageResult, total: number, ready: number): PageResult => ({
      ...row,
      regenerable: { total, ready, withHeading: ready },
    });
    const sites = [
      withCounts(okRow("a", "site"), 8, 8),
      withCounts(okRow("stale", "site", true), 10, 0),
      withCounts(okRow("b", "site"), 2, 1),
      errorResult({ name: "e", kind: "site", labels, viewportHeight: 1080 }, "x"),
    ];
    const summary = summarizeBench(sites, [okRow("syn", "synthetic")]);
    expect(summary.regenerableSites).toMatchObject({ total: 10, ready: 9 });
    expect(summary.regenerableSites?.rate).toBeCloseTo(0.9);
    // 数の無い行は 0 件として扱い、全体が 0 件なら null / rows without counts count as none; none at all is null
    expect(summary.regenerableSynthetic).toBeNull();
  });
});

describe("formatContinuationFolds (tracked-issues §51 L-5)", () => {
  it("should list nothing when no page folded a continuation", () => {
    expect(formatContinuationFolds([okRow("a", "site"), okRow("f", "synthetic")])).toEqual([]);
  });

  it("should print the page, type, y-range and count of each fold", () => {
    const folded: PageResult = {
      ...okRow("example-site", "site"),
      continuationFolds: [
        { type: "stories", startY: 1853.4, endY: 3180.6, count: 3 },
        { type: "gallery", count: 2 },
      ],
    };
    expect(formatContinuationFolds([okRow("other", "site"), folded])).toEqual([
      "example-site: stories 1853-3181 (3 sections folded into one)",
      "example-site: gallery no position (2 sections folded into one)",
    ]);
  });
});
