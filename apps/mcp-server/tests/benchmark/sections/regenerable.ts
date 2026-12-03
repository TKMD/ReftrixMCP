// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 再生成可能率（ADR-0056 Amendment 3）: `layout_info` に bbox・grid・spacing・typeScale が揃う
 * セクションの割合。`layout.generate_code` が骨格を出すのに必要な key がどれだけ付くかの指標。
 * 目標は 0.90 以上（計画の成功の目安）。
 *
 * Regenerable rate (ADR-0056 Amendment 3): the share of sections whose `layout_info` carries bbox,
 * grid, spacing and typeScale together; the keys `layout.generate_code` needs for a skeleton.
 * Target: at least 0.90 (the plan's success measure).
 *
 * @module tests/benchmark/sections/regenerable
 */
import type { SectionLayoutInfoKeys } from "../../../src/services/section/section-geometry";

/** 目標の下限 / Target floor */
export const REGENERABLE_TARGET = 0.9;

export interface RegenerableCounts {
  /** セクション数 / Sections */
  total: number;
  /** bbox + measuredGrid + spacing + typeScale が揃う数 / Sections with all four keys */
  ready: number;
  /** 上のうち見出しの文字スタイルも 1 つ以上ある数（厳しい基準）/ of which with at least one heading style */
  withHeading: number;
}

/** bbox・grid・spacing・typeScale が揃うか / Whether all four keys are present */
export function isRegenerable(keys: SectionLayoutInfoKeys): boolean {
  return (
    keys.measured &&
    keys.bbox !== undefined &&
    keys.measuredGrid !== undefined &&
    keys.spacing !== undefined &&
    keys.typeScale !== undefined
  );
}

/** 上に加えて見出しのスタイルがあるか / Regenerable and with a heading style */
export function isRegenerableWithHeading(keys: SectionLayoutInfoKeys): boolean {
  return isRegenerable(keys) && (keys.typeScale?.headings.length ?? 0) > 0;
}

/** セクションごとの key を数える / Counts over the sections' keys */
export function countRegenerable(keysList: readonly SectionLayoutInfoKeys[]): RegenerableCounts {
  return {
    total: keysList.length,
    ready: keysList.filter(isRegenerable).length,
    withHeading: keysList.filter(isRegenerableWithHeading).length,
  };
}

export interface RegenerableRate extends RegenerableCounts {
  rate: number;
  rateWithHeading: number;
}

/** ページをまたいだ割合（セクション数の加重、0 件なら null）/ Rate across pages (section-weighted) */
export function regenerableRate(counts: readonly RegenerableCounts[]): RegenerableRate | null {
  const total = counts.reduce((a, c) => a + c.total, 0);
  if (total === 0) return null;
  const ready = counts.reduce((a, c) => a + c.ready, 0);
  const withHeading = counts.reduce((a, c) => a + c.withHeading, 0);
  return { total, ready, withHeading, rate: ready / total, rateWithHeading: withHeading / total };
}
