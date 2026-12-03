// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション検出の採点（純関数）。予測したセクションとラベルを縦方向の IoU で 1 対 1 に（件数が最大になるよう）対応付け、
 * 境界の precision / recall / F1、対応したペアの型の正解率、構造の違反を数える。
 *
 * Section-detection scorer (pure functions). Predicted sections are matched one-to-one to labelled
 * sections by vertical IoU (maximum number of pairs; greedy by IoU, then augmenting paths), then boundary precision / recall / F1, type
 * accuracy over matched pairs and structural violations are reported.
 *
 * @module tests/benchmark/sections/scorer
 */

/** 採点の単位（文書座標の縦の帯）/ Scoring unit: a vertical band in document px */
export interface EvalSection {
  type: string;
  yStart: number;
  yEnd: number;
}

/** 対応付けの既定の閾値 / Default IoU threshold for a match */
export const MATCH_MIN_IOU = 0.5;

/** 構造の上限 / Structural limits */
export const STRUCTURE_LIMITS = {
  hero: 1,
  footer: 1,
  navigation: 2,
} as const;

/** 構造の違反の種類 / Kinds of structural violation */
export type ViolationKind =
  | "hero-count"
  | "footer-count"
  | "navigation-count"
  | "footer-not-last"
  | "hero-below-first-viewport";

export interface Violation {
  kind: ViolationKind;
  detail: string;
}

export interface MatchedPair {
  predictedIndex: number;
  labelIndex: number;
  iou: number;
  predictedType: string;
  labelType: string;
}

export interface PageScore {
  predictedCount: number;
  labelCount: number;
  matchedCount: number;
  precision: number;
  recall: number;
  f1: number;
  /** 対応したペアのうち型が一致した数 / Matched pairs whose type agrees */
  typeCorrect: number;
  /** 対応が 0 件のときは null / null when nothing matched */
  typeAccuracy: number | null;
  violations: Violation[];
  pairs: MatchedPair[];
}

export interface AggregateScore {
  pages: number;
  predictedCount: number;
  labelCount: number;
  matchedCount: number;
  /** ページをまたいで件数を合算した値 / Pooled over all pages */
  micro: { precision: number; recall: number; f1: number; typeAccuracy: number | null };
  /** ページごとの値の平均（型の正解率は対応のあるページだけ）/ Mean of per-page values */
  macro: { precision: number; recall: number; f1: number; typeAccuracy: number | null };
  violations: number;
}

function bandLength(s: EvalSection): number {
  return Math.max(0, s.yEnd - s.yStart);
}

/**
 * 縦方向の IoU（交わり ÷ 和）。どちらも長さ 0 なら 0。
 * Vertical intersection-over-union; 0 when the union is empty.
 */
export function verticalIoU(a: EvalSection, b: EvalSection): number {
  const inter = Math.max(0, Math.min(a.yEnd, b.yEnd) - Math.max(a.yStart, b.yStart));
  const union = bandLength(a) + bandLength(b) - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * IoU が閾値以上の組から、件数が最大になる 1 対 1 の対応を取る。まず IoU の大きい順に貪欲に取り
 * （同じ IoU は予測の順、ラベルの順）、次に増加路で件数を増やせる限り組み替える。
 *
 * 貪欲だけでは最大にならない場合がある: 2 つのラベルをちょうど半分ずつ覆う予測は両方と IoU 0.5 に
 * なり、同点の順で先にラベル 0 を取ると、ラベル 0 としか組めない別の予測が余る。ラベルの帯が重ならず
 * 閾値が 0.5 以上なら、1 つの予測が 2 つのラベルと組めるのはこの IoU ちょうど 0.5 のときだけなので、
 * 組み替えが起きるのもこのときだけで、それ以外は貪欲の結果（各ラベルが IoU 最大の予測を取る）のまま。
 * 組み替え後の IoU の合計は最大化しない。
 *
 * Maximum-cardinality one-to-one matching over pairs with IoU >= the threshold: greedy by
 * descending IoU first (ties: predicted order, then label order), then augmenting paths for as long
 * as they add a pair. Greedy alone is not maximal: a prediction covering two labels exactly half
 * each has IoU 0.5 with both, and if the tie order gives it label 0 another prediction that only
 * fits label 0 is left over. With non-overlapping labels and a threshold >= 0.5 a prediction can
 * fit two labels only at exactly IoU 0.5, so augmentation happens only then; otherwise the greedy
 * pairs (each label takes its best prediction) are kept. Total IoU after augmentation is not
 * maximised.
 */
export function matchSections(
  predicted: readonly EvalSection[],
  labels: readonly EvalSection[],
  minIoU: number = MATCH_MIN_IOU
): MatchedPair[] {
  const candidates: MatchedPair[] = [];
  predicted.forEach((p, pi) => {
    labels.forEach((l, li) => {
      const iou = verticalIoU(p, l);
      if (iou >= minIoU && iou > 0) {
        candidates.push({
          predictedIndex: pi,
          labelIndex: li,
          iou,
          predictedType: p.type,
          labelType: l.type,
        });
      }
    });
  });
  candidates.sort(
    (a, b) => b.iou - a.iou || a.predictedIndex - b.predictedIndex || a.labelIndex - b.labelIndex
  );
  // 予測ごとの候補（IoU の大きい順）/ Candidates per prediction, best IoU first
  const byPredicted = new Map<number, MatchedPair[]>();
  for (const c of candidates) {
    const list = byPredicted.get(c.predictedIndex) ?? [];
    list.push(c);
    byPredicted.set(c.predictedIndex, list);
  }
  const ofPredicted = new Map<number, MatchedPair>();
  const ofLabel = new Map<number, MatchedPair>();
  const take = (c: MatchedPair): void => {
    ofPredicted.set(c.predictedIndex, c);
    ofLabel.set(c.labelIndex, c);
  };
  for (const c of candidates) {
    if (!ofPredicted.has(c.predictedIndex) && !ofLabel.has(c.labelIndex)) take(c);
  }
  // 増加路（Kuhn 法）/ Augmenting paths (Kuhn's algorithm)
  const augment = (pi: number, visited: Set<number>): boolean => {
    for (const c of byPredicted.get(pi) ?? []) {
      if (visited.has(c.labelIndex)) continue;
      visited.add(c.labelIndex);
      const holder = ofLabel.get(c.labelIndex);
      if (holder === undefined || augment(holder.predictedIndex, visited)) {
        take(c);
        return true;
      }
    }
    return false;
  };
  for (const pi of [...byPredicted.keys()].sort((a, b) => a - b)) {
    if (!ofPredicted.has(pi)) augment(pi, new Set());
  }
  return [...ofLabel.values()].sort((a, b) => a.labelIndex - b.labelIndex);
}

function countLimitViolation(
  predicted: readonly EvalSection[],
  type: keyof typeof STRUCTURE_LIMITS,
  kind: ViolationKind
): Violation | null {
  const count = predicted.filter((s) => s.type === type).length;
  const limit = STRUCTURE_LIMITS[type];
  return count > limit ? { kind, detail: `${type}=${count} (max ${limit})` } : null;
}

function isInside(inner: EvalSection, outer: EvalSection): boolean {
  return inner.yStart >= outer.yStart && inner.yEnd <= outer.yEnd;
}

/**
 * 予測の構造の違反: hero > 1、footer > 1、navigation > 2、footer があるのに最後のセクションが
 * footer でない、hero の上端が最初のビューポートの外。「最後」は footer の帯の中にある footer 以外の
 * 予測（footer の中の著作権表示など）を除いて、yStart が最大のもの。yStart が同じなら yEnd が大きい
 * もの、それも同じなら配列で先のもの（帯が同じ footer 以外の予測は footer の中なので除かれ、結果は
 * 配列の順に依らない）。
 * Structural violations of a prediction: hero > 1, footer > 1, navigation > 2, a footer exists but
 * the last section is not a footer, a hero starting below the first viewport. "Last" ignores
 * non-footer predictions inside a footer band (e.g. a copyright line) and is the largest yStart,
 * then the largest yEnd, then the earlier index (a non-footer with the footer's exact band is inside
 * it and ignored, so the result does not depend on array order).
 */
export function structuralViolations(
  predicted: readonly EvalSection[],
  viewportHeight: number
): Violation[] {
  const violations: Violation[] = [];
  for (const [type, kind] of [
    ["hero", "hero-count"],
    ["footer", "footer-count"],
    ["navigation", "navigation-count"],
  ] as const) {
    const v = countLimitViolation(predicted, type, kind);
    if (v) violations.push(v);
  }
  const footers = predicted.filter((s) => s.type === "footer");
  if (footers.length > 0) {
    const outside = predicted.filter(
      (s) => s.type === "footer" || !footers.some((f) => isInside(s, f))
    );
    const last = [...outside].sort((a, b) => b.yStart - a.yStart || b.yEnd - a.yEnd)[0];
    if (last && last.type !== "footer") {
      violations.push({ kind: "footer-not-last", detail: `last section is ${last.type}` });
    }
  }
  for (const s of predicted) {
    if (s.type === "hero" && s.yStart >= viewportHeight) {
      violations.push({
        kind: "hero-below-first-viewport",
        detail: `hero starts at y=${Math.round(s.yStart)} (viewport ${viewportHeight})`,
      });
    }
  }
  return violations;
}

function ratio(num: number, den: number): number {
  return den > 0 ? num / den : 0;
}

function f1Of(precision: number, recall: number): number {
  return precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
}

/** 1 ページ分の採点 / Score one page */
export function scorePage(
  predicted: readonly EvalSection[],
  labels: readonly EvalSection[],
  viewportHeight: number,
  minIoU: number = MATCH_MIN_IOU
): PageScore {
  const pairs = matchSections(predicted, labels, minIoU);
  const precision = ratio(pairs.length, predicted.length);
  const recall = ratio(pairs.length, labels.length);
  const typeCorrect = pairs.filter((p) => p.predictedType === p.labelType).length;
  return {
    predictedCount: predicted.length,
    labelCount: labels.length,
    matchedCount: pairs.length,
    precision,
    recall,
    f1: f1Of(precision, recall),
    typeCorrect,
    typeAccuracy: pairs.length > 0 ? typeCorrect / pairs.length : null,
    violations: structuralViolations(predicted, viewportHeight),
    pairs,
  };
}

function mean(values: readonly number[]): number {
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

/** 複数ページの集計（micro と macro）/ Aggregate several pages (micro and macro) */
export function aggregateScores(scores: readonly PageScore[]): AggregateScore {
  const predictedCount = scores.reduce((a, s) => a + s.predictedCount, 0);
  const labelCount = scores.reduce((a, s) => a + s.labelCount, 0);
  const matchedCount = scores.reduce((a, s) => a + s.matchedCount, 0);
  const typeCorrect = scores.reduce((a, s) => a + s.typeCorrect, 0);
  const microP = ratio(matchedCount, predictedCount);
  const microR = ratio(matchedCount, labelCount);
  const typeAccs = scores.flatMap((s) => (s.typeAccuracy === null ? [] : [s.typeAccuracy]));
  return {
    pages: scores.length,
    predictedCount,
    labelCount,
    matchedCount,
    micro: {
      precision: microP,
      recall: microR,
      f1: f1Of(microP, microR),
      typeAccuracy: matchedCount > 0 ? typeCorrect / matchedCount : null,
    },
    macro: {
      precision: mean(scores.map((s) => s.precision)),
      recall: mean(scores.map((s) => s.recall)),
      f1: mean(scores.map((s) => s.f1)),
      typeAccuracy: typeAccs.length > 0 ? mean(typeAccs) : null,
    },
    violations: scores.reduce((a, s) => a + s.violations.length, 0),
  };
}
