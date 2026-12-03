// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 型の取り違えの内訳（純関数、ADR-0056 Amendment 10）。対応した組（境界が合った予測とラベル）だけを
 * 使い、split ごとにラベルの型 × 予測の型の表と、型が違う組の一覧（ページ・ラベルの型・予測の型・
 * ラベルの帯）を作る。エラー行は使わない。stale のページは使い、一覧で印を付ける（取り直しの多くが
 * stale になるため。帯の対応は参考値）。holdout のページは、判定の実行（`--include-holdout`）の
 * ときだけ含める。ふだんの実行で holdout の誤りを見せないため。
 *
 * Type-confusion breakdown (pure functions, ADR-0056 Amendment 10). Only matched pairs (a prediction
 * and a label whose bands agree) are used: per split, a label type × predicted type table and a list of
 * the pairs whose types differ (page, label type, predicted type, label band). Error rows are skipped.
 * Stale pages are used and marked in the list (most recaptures are stale; their band matches are
 * indicative). Holdout pages are included only for the judgement run (`--include-holdout`), so a
 * normal run never shows holdout errors.
 *
 * @module tests/benchmark/sections/type-confusion
 */
import type { PageResult, SiteSplit } from "./summary";

/** 型が違う組 / A matched pair whose types differ */
export interface TypeMismatch {
  page: string;
  stale: boolean;
  labelType: string;
  predictedType: string;
  /** ラベルの帯 / The label band */
  yStart: number;
  yEnd: number;
}

/** split ごとの内訳 / Breakdown for one split */
export interface TypeConfusion {
  split: SiteSplit;
  /** 対応した組の数 / Matched pairs */
  matched: number;
  /** 型が一致した組の数 / Pairs whose types agree */
  correct: number;
  /** ラベルの型 → 予測の型 → 件数 / label type → predicted type → count */
  matrix: Record<string, Record<string, number>>;
  mismatches: TypeMismatch[];
}

export interface TypeConfusionOptions {
  /** holdout も含める（判定の実行のときだけ）/ Include holdout (judgement run only) */
  includeHoldout: boolean;
}

const SPLITS: readonly SiteSplit[] = ["development", "holdout"];

function emptyConfusion(split: SiteSplit): TypeConfusion {
  return { split, matched: 0, correct: 0, matrix: {}, mismatches: [] };
}

/** 1 ページの対応した組を内訳に足す / Adds one page's matched pairs to the breakdown */
function addPage(target: TypeConfusion, page: PageResult): void {
  for (const pair of page.score.pairs) {
    const row = (target.matrix[pair.labelType] ??= {});
    row[pair.predictedType] = (row[pair.predictedType] ?? 0) + 1;
    target.matched += 1;
    if (pair.predictedType === pair.labelType) {
      target.correct += 1;
      continue;
    }
    const band = page.labels[pair.labelIndex];
    target.mismatches.push({
      page: page.name,
      stale: page.stale,
      labelType: pair.labelType,
      predictedType: pair.predictedType,
      yStart: Math.round(band?.yStart ?? 0),
      yEnd: Math.round(band?.yEnd ?? 0),
    });
  }
}

/**
 * split ごとの型の取り違えの内訳（対応が 1 件も無い split は出さない）。
 * Type confusion per split (splits without any matched pair are omitted).
 */
export function typeConfusionBySplit(
  pages: readonly PageResult[],
  options: TypeConfusionOptions
): TypeConfusion[] {
  const out: TypeConfusion[] = [];
  for (const split of SPLITS) {
    if (split === "holdout" && !options.includeHoldout) continue;
    const confusion = emptyConfusion(split);
    for (const page of pages) {
      if (page.error !== undefined || (page.split ?? "development") !== split) continue;
      addPage(confusion, page);
    }
    if (confusion.matched > 0) out.push(confusion);
  }
  return out;
}

/** 表の列（予測の型）: 現れた型を名前の順に / Columns: predicted types that occur, sorted */
function predictedColumns(matrix: TypeConfusion["matrix"]): string[] {
  const set = new Set<string>();
  for (const row of Object.values(matrix)) for (const type of Object.keys(row)) set.add(type);
  return [...set].sort();
}

/**
 * 内訳を表（ラベルの型 × 予測の型、対角が正解）と型が違う組の一覧の行にする。
 * Formats the breakdown as a table (label type × predicted type; the diagonal is correct) and the list
 * of mismatched pairs.
 */
export function formatTypeConfusion(confusion: TypeConfusion): string[] {
  const columns = predictedColumns(confusion.matrix);
  const lines = [
    `\n## Type confusion: ${confusion.split} (matched pairs, stale included; rows = label, columns = predicted)\n`,
    `correct ${confusion.correct} / ${confusion.matched}\n`,
    `| label \\ predicted | ${columns.join(" | ")} |`,
    `|---|${columns.map(() => "---").join("|")}|`,
  ];
  for (const labelType of Object.keys(confusion.matrix).sort()) {
    const row = confusion.matrix[labelType] ?? {};
    const cells = columns.map((type) => {
      const n = row[type] ?? 0;
      if (n === 0) return ".";
      return type === labelType ? `**${n}**` : String(n);
    });
    lines.push(`| ${labelType} | ${cells.join(" | ")} |`);
  }
  lines.push(`\ntype mismatches (${confusion.split}): ${confusion.mismatches.length}`);
  for (const m of confusion.mismatches) {
    lines.push(
      `  ${m.page}${m.stale ? " (stale)" : ""}: label ${m.labelType}, predicted ${m.predictedType}, y ${m.yStart}-${m.yEnd}`
    );
  }
  return lines;
}
