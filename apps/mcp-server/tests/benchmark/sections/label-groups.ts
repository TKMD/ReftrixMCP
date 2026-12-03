// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 合成 fixture のラベルのまとめ（`data-eval-group`）。同じ group の値を持つ要素の帯を 1 つのラベル
 * （上端の最小から下端の最大まで）にまとめる。1 つのセクションが兄弟の要素にまたがるとき（`<footer>` の
 * 外のサイトマップと著作権の行など）に使う。ADR-0056 Amendment 11。
 * Grouped labels for synthetic fixtures (`data-eval-group`): the bands of elements sharing a group
 * value become one label (from the smallest top to the largest bottom). Used when one section spans
 * sibling elements (a sitemap and a copyright row outside `<footer>`, ...). ADR-0056 Amendment 11.
 */
import type { EvalSection } from "./scorer";

/** ラベルのまとめの属性 / Attribute grouping labelled elements into one label */
export const EVAL_GROUP_ATTR = "data-eval-group";

/** 測ったラベル（group を持つことがある）/ A measured label, possibly grouped */
export interface MeasuredLabel extends EvalSection {
  group?: string;
}

/**
 * 同じ group のラベルを 1 つにまとめ、y の順に返す。group の中で型が違えば fixture の誤りとして
 * throw する。group を持たないラベルはそのまま。
 * Merges labels sharing a group into one and returns them in y order. Throws on a group whose
 * members have different types (a fixture error); labels without a group pass through.
 */
export function mergeLabelGroups(labels: readonly MeasuredLabel[]): EvalSection[] {
  const out: EvalSection[] = [];
  const groups = new Map<string, EvalSection>();
  for (const { group, ...label } of labels) {
    if (group === undefined || group === "") {
      out.push(label);
      continue;
    }
    const seen = groups.get(group);
    if (!seen) {
      const first = { ...label };
      groups.set(group, first);
      out.push(first);
      continue;
    }
    if (seen.type !== label.type) {
      throw new Error(
        `label group "${group}" mixes types ${seen.type} and ${label.type}: give its members one type`
      );
    }
    seen.yStart = Math.min(seen.yStart, label.yStart);
    seen.yEnd = Math.max(seen.yEnd, label.yEnd);
  }
  return out.sort((a, b) => a.yStart - b.yStart);
}
