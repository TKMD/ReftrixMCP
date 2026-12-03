// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Vision セクション境界と HTML 検出セクションの統合（page.analyze Phase 1）
 * Merge of Vision section boundaries into HTML-detected sections (page.analyze Phase 1)
 *
 * @module tools/page/handlers/vision-section-merge
 */

import { v7 as uuidv7 } from "uuid";
import { logger, isDevelopment } from "../../../utils/logger";
import type { SectionBoundariesData } from "../../../services/vision-adapter";
import type { SectionLayoutGeometry } from "../../../services/section/section-geometry";

// =====================================================
// 内部型定義
// =====================================================

/**
 * セクション型定義（mutable版 - perSectionVisionで後から更新されるため）
 */
export type MutableSection = {
  id: string;
  type: string;
  positionIndex: number;
  heading?: string;
  confidence: number;
  htmlSnippet?: string;
  /**
   * 安定 DOM selector (W6 Issue A PR-2 / F-M-04)。bbox-resolve / section fallback が
   * live container を再 query して DOM-ancestry containment を判定するために persist。
   * additive — Vision 検出専用セクション (DOM element 無し) では undefined。
   */
  sectionSelector?: string;
  position?: { startY: number; endY: number; height: number };
  /**
   * 取り込み時の実測位置と根要素のレイアウト（ADR-0056）。実測できたセクションだけに付く。
   * Measured geometry and root layout from ingest (ADR-0056); only on measured sections.
   */
  layoutGeometry?: SectionLayoutGeometry;
  visionFeatures?: {
    success: boolean;
    features: Array<{
      type: string;
      confidence: number;
      description?: string;
    }>;
    textRepresentation?: string;
    error?: string;
    processingTimeMs: number;
    modelName: string;
    sectionBounds?: {
      startY: number;
      endY: number;
      height: number;
    };
  };
};

type VisionBoundary = SectionBoundariesData["sections"][number];

/** 重なり判定のしきい値（どちらかの高さに対する割合）/ Overlap threshold (share of either height) */
const OVERLAP_RATIO_THRESHOLD = 0.5;

/**
 * y 方向の重なりの割合（境界と HTML セクションのどちらかの高さに対する大きい方）。
 * Vertical overlap ratio: the larger share of either the boundary's or the section's height.
 */
function overlapRatio(
  startY: number,
  endY: number,
  position: { startY: number; endY: number }
): number {
  const overlapHeight = Math.max(
    0,
    Math.min(endY, position.endY) - Math.max(startY, position.startY)
  );
  return Math.max(
    overlapHeight / (endY - startY),
    overlapHeight / (position.endY - position.startY)
  );
}

/**
 * しきい値を超えて最も重なる HTML セクションの添字（無ければ -1）。
 * Index of the HTML section overlapping most beyond the threshold (-1 when none).
 */
function findBestOverlap(sections: MutableSection[], startY: number, endY: number): number {
  let bestIndex = -1;
  let bestRatio = OVERLAP_RATIO_THRESHOLD;
  sections.forEach((section, i) => {
    if (!section.position) return;
    const ratio = overlapRatio(startY, endY, section.position);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestIndex = i;
    }
  });
  return bestIndex;
}

/**
 * Vision で確認されたセクションの信頼度を上げ（最大 0.15）、unknown なら型を置き換える。
 * Boosts a Vision-confirmed section (at most 0.15) and replaces an `unknown` type.
 */
function boostSection(section: MutableSection, boundary: VisionBoundary): void {
  const boostAmount = Math.min(0.15, boundary.confidence * 0.2);
  section.confidence = Math.min(1, section.confidence + boostAmount);
  if (section.type === "unknown" && boundary.type !== "unknown") {
    section.type = boundary.type;
  }
}

/** 実測の y を持つ Vision 境界から新しいセクションを作る / New section from a measured boundary */
function createVisionSection(boundary: VisionBoundary, positionIndex: number): MutableSection {
  return {
    id: uuidv7(),
    type: boundary.type || "unknown",
    positionIndex,
    confidence: boundary.confidence * 0.85, // Vision検出は若干低めに設定
    position: {
      startY: boundary.startY,
      endY: boundary.endY,
      height: boundary.endY - boundary.startY,
    },
    // Vision検出セクションはHTMLスニペットなし
    visionFeatures: {
      success: true,
      features: [
        {
          type: "section_boundaries",
          confidence: boundary.confidence,
          description: `Vision-detected ${boundary.type} section`,
        },
      ],
      processingTimeMs: 0,
      modelName: "llama3.2-vision",
    },
  };
}

/** y 順に並べ、positionIndex を振り直す / Sort by y and renumber positionIndex */
function reindexByStartY(sections: MutableSection[]): void {
  sections.sort((a, b) => (a.position?.startY ?? 0) - (b.position?.startY ?? 0));
  sections.forEach((section, index) => {
    section.positionIndex = index;
  });
}

type MergeOutcome = "boosted" | "added" | "skipped_unmeasured" | "ignored";

/** 境界 1 つを統合する / Merges one boundary */
function mergeBoundary(sections: MutableSection[], boundary: VisionBoundary): MergeOutcome {
  if (boundary.endY - boundary.startY <= 0) return "ignored";
  // 実測の y が無い境界は使わない。推定の y（index × 300）を実測の位置と重ねても意味が無いので、
  // ブースト・型の置き換え・追加のどれもしない（ADR-0056、TDA L-2）
  // A boundary without a measured y is not used: comparing an estimated y (index × 300) with
  // measured positions is meaningless, so it neither boosts, replaces a type nor adds a section
  if (boundary.measured !== true) return "skipped_unmeasured";
  const bestIndex = findBestOverlap(sections, boundary.startY, boundary.endY);
  const existing = bestIndex >= 0 ? sections[bestIndex] : undefined;
  if (existing) {
    boostSection(existing, boundary);
    return "boosted";
  }
  sections.push(createVisionSection(boundary, sections.length));
  return "added";
}

// =====================================================
// セクション統合処理（Phase 1: Vision統合）
// =====================================================

/**
 * Vision検出セクション境界をHTML検出結果と統合
 *
 * y が実測（`measured: true`）の境界だけを使う（ADR-0056）。現行の Vision adapter の y は推定値
 * （`index × 300` 等）なので、実質的に何もしない。
 * - 既存セクションと Y 座標で 50% 超重なる境界: 信頼度をブーストし、unknown なら型を置き換える
 * - 重ならない境界: 新規セクションとして追加する
 *
 * Only boundaries with a measured y (`measured: true`) are used (ADR-0056); current adapters
 * return estimated y (`index × 300`), so in practice nothing changes. A boundary overlapping a
 * section by more than 50% boosts its confidence (and replaces an `unknown` type); a
 * non-overlapping one is added as a new section.
 *
 * @param htmlSections - HTML解析で検出されたセクション
 * @param visionBoundaries - Vision分析で検出されたセクション境界
 * @returns 統合されたセクション配列
 */
export function mergeVisionDetectedSections(
  htmlSections: MutableSection[],
  visionBoundaries: SectionBoundariesData | undefined
): MutableSection[] {
  const boundaries = visionBoundaries?.sections ?? [];
  if (boundaries.length === 0) {
    return htmlSections;
  }

  const mergedSections: MutableSection[] = [...htmlSections];
  const counts: Record<MergeOutcome, number> = {
    boosted: 0,
    added: 0,
    skipped_unmeasured: 0,
    ignored: 0,
  };
  for (const boundary of boundaries) {
    counts[mergeBoundary(mergedSections, boundary)]++;
  }
  reindexByStartY(mergedSections);

  if (isDevelopment()) {
    logger.info("[layout-handler] mergeVisionDetectedSections: completed", {
      originalHtmlSections: htmlSections.length,
      visionSections: boundaries.length,
      addedVisionSections: counts.added,
      boostedSections: counts.boosted,
      skippedUnmeasuredSections: counts.skipped_unmeasured,
      totalMergedSections: mergedSections.length,
    });
  }

  return mergedSections;
}
