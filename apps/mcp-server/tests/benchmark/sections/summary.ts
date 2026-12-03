// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ベンチの結果の行と集計（純関数）。取得や解析に失敗したページは行として残し（予測なし・`error`
 * 付き）、集計からは外す。集計の母数が減ったときは警告の文を返す。
 *
 * Bench rows and summary (pure functions). A page whose capture or analysis failed stays as a row
 * (no predictions, with `error`) and is left out of the aggregate; a shrunken denominator yields a
 * warning line.
 *
 * @module tests/benchmark/sections/summary
 */
import type { ContinuationFold } from "../../../src/services/page/section-postprocessor.service";
import { regenerableRate, type RegenerableCounts, type RegenerableRate } from "./regenerable";
import {
  aggregateScores,
  scorePage,
  type AggregateScore,
  type EvalSection,
  type PageScore,
} from "./scorer";

export type SiteSplit = "development" | "holdout";

export interface PageResult {
  name: string;
  kind: "site" | "synthetic";
  /** 実サイトのラベルの split（無ければ development）/ Site label split (absent = development) */
  split?: SiteSplit;
  url?: string;
  stale: boolean;
  measured: number;
  predicted: EvalSection[];
  labels: EvalSection[];
  score: PageScore;
  /** 再生成可能率の数（無ければ 0 件扱い）/ Regenerable counts (absent counts as none) */
  regenerable?: RegenerableCounts;
  /** 再生したときの取得（取得の時刻と骨格ハッシュ。実取得では無い）/ Capture used in replay (absent live) */
  capture?: { capturedAt: string; htmlSha256: string };
  /**
   * 後処理の Rule 1 が、実測のある群で見出しの無い続きを畳んだ記録（無ければ畳みなし）。目で確かめる
   * ために出力する（tracked-issues §51 L-5）。
   * Folds made by Rule 1 on measured groups (absent = none), printed for a check by eye (§51 L-5).
   */
  continuationFolds?: ContinuationFold[];
  error?: string;
}

export interface ErrorRowInput {
  name: string;
  kind: PageResult["kind"];
  url?: string;
  labels: EvalSection[];
  viewportHeight: number;
}

/** 失敗したページの行 / Row for a page that failed */
export function errorResult(input: ErrorRowInput, error: unknown): PageResult {
  return {
    name: input.name,
    kind: input.kind,
    ...(input.url !== undefined ? { url: input.url } : {}),
    stale: false,
    measured: 0,
    predicted: [],
    labels: input.labels,
    score: scorePage([], input.labels, input.viewportHeight),
    error: error instanceof Error ? error.message : String(error),
  };
}

export interface BenchSummary {
  /** stale とエラーを除いた実サイトの集計（0 件なら null）/ Sites without stale and errors */
  siteAgg: AggregateScore | null;
  /** エラーを除いた合成 fixture の集計（0 件なら null）/ Fixtures without errors */
  synAgg: AggregateScore | null;
  /** split ごとの実サイトの集計（stale とエラーを除く、0 件なら null）/ Per-split site aggregates */
  siteSplits: Record<SiteSplit, AggregateScore | null>;
  /**
   * split ごとの集計で stale も含めたもの（エラーは除く）。取得ごとに骨格が変わるページ（推薦・在庫の
   * 表示が変わる EC など）の参考値で、stale のラベルは帯がずれている可能性がある。
   * Per-split aggregates including stale pages (errors excluded): a reference for pages whose
   * skeleton changes on every capture (EC recommendations, stock badges); stale labels may be off.
   */
  siteSplitsWithStale: Record<SiteSplit, AggregateScore | null>;
  staleCount: number;
  errorCount: number;
  syntheticErrorCount: number;
  scoredSites: number;
  scoredSynthetic: number;
  /** 再生成可能率（セクション数の加重。0 件なら null）/ Regenerable rate (section-weighted; null when none) */
  regenerableSites: RegenerableRate | null;
  regenerableSynthetic: RegenerableRate | null;
  /** 母数が減ったときの警告 / Warnings when the denominator shrank */
  warnings: string[];
}

const emptyCounts: RegenerableCounts = { total: 0, ready: 0, withHeading: 0 };

/** 実サイトと合成 fixture の集計 / Summarize sites and synthetic fixtures */
export function summarizeBench(
  sites: readonly PageResult[],
  synthetic: readonly PageResult[]
): BenchSummary {
  const freshSites = sites.filter((r) => !r.stale && r.error === undefined);
  const okSynthetic = synthetic.filter((r) => r.error === undefined);
  const staleCount = sites.filter((r) => r.stale).length;
  const errorCount = sites.filter((r) => r.error !== undefined).length;
  const syntheticErrorCount = synthetic.length - okSynthetic.length;
  const warnings: string[] = [];
  if (freshSites.length < sites.length) {
    warnings.push(
      `WARNING: site aggregate covers ${freshSites.length} / ${sites.length} pages (stale ${staleCount}, errors ${errorCount}); not comparable with the baseline`
    );
  }
  if (syntheticErrorCount > 0) {
    warnings.push(
      `WARNING: synthetic aggregate covers ${okSynthetic.length} / ${synthetic.length} fixtures (errors ${syntheticErrorCount}); not comparable with the baseline`
    );
  }
  const splitAgg = (pool: readonly PageResult[], split: SiteSplit): AggregateScore | null => {
    const rows = pool.filter((r) => (r.split ?? "development") === split);
    return rows.length > 0 ? aggregateScores(rows.map((r) => r.score)) : null;
  };
  const scoredSites = sites.filter((r) => r.error === undefined);
  return {
    siteAgg: freshSites.length > 0 ? aggregateScores(freshSites.map((r) => r.score)) : null,
    siteSplits: {
      development: splitAgg(freshSites, "development"),
      holdout: splitAgg(freshSites, "holdout"),
    },
    siteSplitsWithStale: {
      development: splitAgg(scoredSites, "development"),
      holdout: splitAgg(scoredSites, "holdout"),
    },
    synAgg: okSynthetic.length > 0 ? aggregateScores(okSynthetic.map((r) => r.score)) : null,
    staleCount,
    errorCount,
    syntheticErrorCount,
    scoredSites: freshSites.length,
    scoredSynthetic: okSynthetic.length,
    regenerableSites: regenerableRate(freshSites.map((r) => r.regenerable ?? emptyCounts)),
    regenerableSynthetic: regenerableRate(okSynthetic.map((r) => r.regenerable ?? emptyCounts)),
    warnings,
  };
}

/**
 * ページごとの、後処理 Rule 1 が畳んだ続きの一覧（ページ・型・位置・畳んだ件数）。畳みが無ければ
 * 空配列。畳みすぎていないかを目で確かめるための出力で、合否は判定しない（tracked-issues §51 L-5）。
 * Lists, per page, the continuations folded by post-processing Rule 1 (page, type, y-range, count);
 * empty when nothing was folded. A printout for checking over-folding by eye; it gates nothing
 * (tracked-issues §51 L-5).
 */
export function formatContinuationFolds(pages: readonly PageResult[]): string[] {
  const lines: string[] = [];
  for (const page of pages) {
    for (const fold of page.continuationFolds ?? []) {
      const range =
        fold.startY !== undefined && fold.endY !== undefined
          ? `${Math.round(fold.startY)}-${Math.round(fold.endY)}`
          : "no position";
      lines.push(`${page.name}: ${fold.type} ${range} (${fold.count} sections folded into one)`);
    }
  }
  return lines;
}
