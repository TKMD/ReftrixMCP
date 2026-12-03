// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Section Merge Post-Processor
 *
 * JSDOM ベースのセクション検出で発生する過剰分割を、ルールベースのポストプロセッサで修正する。
 * Phase 1 (Layout Analysis) 内、mergeVisionDetectedSections() 後、DB保存前に実行される。
 *
 * Fixes over-segmentation from JSDOM-based section detection via rule-based post-processing.
 * Runs in Phase 1 (Layout Analysis) after mergeVisionDetectedSections(), before DB save.
 *
 * ルール（実行順序） / Rules (execution order):
 * - Rule 4: 巨大セクション再分割（height > 10,000px → 3戦略で再分割、断片は先頭以外 unknown）
 *           Large section split (height > 10,000px → split via 3 strategies; fragments after
 *           the first are typed unknown)
 * - Rule 1: 同一タイプ連続マージ（3+連続の同一タイプセクション → 1つに統合）。実測のあるセクションを
 *           含む群には適用しない（ADR-0056 Amendment 5）
 *           Consecutive same-type merge (3+ consecutive same-type sections → 1); never applied to a
 *           group that holds a measured section (ADR-0056 Amendment 5)
 * - Rule 3: 同名隣接マージ（同一タイプ+同名の2+連続セクション → 1つに統合）。実測のあるセクションは
 *           帯が重なるときだけ統合する（ADR-0056 Amendment 5）
 *           Same-heading adjacent merge (same type + same heading, 2+ consecutive → 1); measured
 *           sections merge only when their bands overlap (ADR-0056 Amendment 5)
 * - Rule 2: コンテンツ空セクション吸収（heading無し+textContent<20文字 → 隣接に吸収）
 *           Empty-content section absorption (no heading + textContent<20 chars → absorb into neighbor)
 *
 * PII: PII分類はPhase 5で実施。このフェーズではPIIフィルタリング不要。
 * PII: PII classification is performed in Phase 5. No PII filtering needed in this phase.
 *
 * @module services/page/section-postprocessor
 */

import { isDevelopment, logger } from "../../utils/logger";
import {
  fragmentLayoutGeometry,
  unionLayoutGeometry,
  type SectionLayoutGeometry,
} from "../section/section-geometry";

// =====================================================
// 定数 / Constants
// =====================================================

/**
 * 同一タイプ連続マージの最小連続数
 * Minimum consecutive count for same-type merge
 */
const MIN_CONSECUTIVE_COUNT = 3;

/**
 * マージ対象のセクションタイプ（構造的に繰り返しが多いタイプ）
 * navigation/hero/footer は個別に意味があるためマージ対象外
 * cta はv0.1.8でマージ対象に変更（3+連続CTAの過剰分割が実データで確認されたため）
 *
 * Section types eligible for merge (types that commonly repeat structurally).
 * navigation/hero/footer are excluded as they have individual significance.
 * cta was added in v0.1.8 (3+ consecutive CTA over-segmentation confirmed in production data).
 */
const MERGEABLE_TYPES = new Set([
  "unknown",
  "feature",
  "testimonial",
  "gallery",
  "partners",
  "portfolio",
  "team",
  "stories",
  "stats",
  "faq",
  "cta",
]);

/**
 * 同名隣接マージの最小連続数（Rule 3用）
 * Minimum consecutive count for same-heading adjacent merge (Rule 3)
 */
const MIN_SAME_HEADING_COUNT = 2;

/**
 * textContent空判定の閾値（文字数）
 * Threshold for textContent empty detection (character count)
 */
const TEXT_CONTENT_EMPTY_THRESHOLD = 20;

/**
 * 入力セクション数の安全上限
 * Maximum input section count safety limit
 */
const MAX_INPUT_SECTIONS = 500;

/**
 * 巨大セクション再分割閾値（px）
 * Large section split threshold (px)
 *
 * TDA MEDIUM-4: 10,000px は DINOv2 ViT-B/14 の入力解像度 224x224 に対して
 * アスペクト比が極端になり visual embedding 品質が劣化する閾値。
 * 一般的なビューポート高さ（900px）の約11倍に相当し、
 * 実データ（supabase.com等）で 10,000px 超セクションの embedding 類似度低下が確認されたため設定。
 *
 * TDA MEDIUM-4: 10,000px is the threshold where aspect ratio becomes extreme
 * relative to DINOv2 ViT-B/14 input resolution (224x224), degrading visual embedding quality.
 * Equals ~11x typical viewport height (900px). Confirmed embedding similarity degradation
 * for sections exceeding 10,000px in production data (e.g., supabase.com).
 */
const MAX_SECTION_HEIGHT = 10_000;

/**
 * 分割後の最小高さ（px）
 * Minimum height after split (px)
 */
const MIN_SPLIT_SECTION_HEIGHT = 1_000;

/**
 * 1セクションからの最大分割数
 * Maximum splits per section
 */
const MAX_SPLIT_COUNT = 20;

/**
 * 2 つの帯が「同じ箱の重複」とみなせる重なりの割合（小さい方の高さに対する）。
 * `@reftrixmcp/webdesign-core` の BAND_OVERLAP_RATIO と同じ値（検出器と同じ判定にする。一致はテストで
 * 確かめる。この後処理が検出器の実装を直接 import しないための複製）。
 * Overlap share (of the smaller height) at which two bands count as a duplicated box. Same value as
 * the detector's BAND_OVERLAP_RATIO (equality is asserted by a test; kept local so this module does not
 * import the detector).
 */
export const MEASURED_BAND_OVERLAP_RATIO = 0.5;

/**
 * 巨大セクション再分割の Feature flag（ランタイム評価）
 * Feature flag for large section split (runtime evaluation)
 */
function isSectionSplitEnabled(): boolean {
  return process.env["ENABLE_SECTION_SPLIT_POSTPROCESSOR"] !== "false";
}

// =====================================================
// 型定義 / Types
// =====================================================

/**
 * ポストプロセッサが処理するセクションの最小型
 * Minimum section type processed by the post-processor
 */
export interface PostProcessableSection {
  id: string;
  type: string;
  positionIndex: number;
  heading?: string;
  confidence: number;
  htmlSnippet?: string;
  /**
   * 安定 DOM selector (W6 Issue A PR-2 / F-M-04)。additive。merge/split 時の
   * `{ ...section }` spread で保存される。split fragment は同一 container を指す
   * (container scope + sampleIndex で gate が解決)。
   */
  sectionSelector?: string;
  position?: { startY: number; endY: number; height: number; measured?: boolean };
  /**
   * 取り込み時の実測位置と根要素のレイアウト（ADR-0056）。実測できたセクションだけに付く。
   * Measured geometry and root layout from ingest (ADR-0056); only on measured sections. Merge / split keep
   * it via `{ ...section }`; the saved bbox takes y / height from `position`.
   */
  layoutGeometry?: SectionLayoutGeometry;
}

/**
 * `isContinuation` で畳んだ 1 件分（畳んだ後のセクションの型・位置と、畳んだセクションの数）
 * One fold made by `isContinuation`: the type and position of the folded section and the number of
 * sections folded into it
 */
export interface ContinuationFold {
  type: string;
  startY?: number;
  endY?: number;
  /** 畳まれた後のセクションが含むセクション数（2 以上）/ Sections now held by the folded section (2 or more) */
  count: number;
}

/**
 * ポストプロセッサの結果統計
 * Post-processor result statistics
 */
export interface PostProcessResult {
  sections: PostProcessableSection[];
  stats: {
    inputCount: number;
    outputCount: number;
    mergedGroups: number;
    /**
     * 実測のある群で `isContinuation` が直前のセクションに畳んだ続き（型・位置・畳んだ件数）。ベンチが
     * 出力して目で確かめる（tracked-issues §51 L-5）。実測の無い群の Rule 1 の統合は含まない。
     * Continuations folded into the preceding section by `isContinuation` on measured groups (type,
     * position and count), printed by the bench so they can be checked by eye (tracked-issues §51
     * L-5). Rule 1 merges of unmeasured groups are not included.
     */
    continuationFolds: ContinuationFold[];
    sameHeadingMergedCount: number;
    absorbedCount: number;
    /** Rule 4 で再分割された元セクション数 / Number of original sections split by Rule 4 */
    splitCount: number;
    /** Rule 4 で生成された分割セクション数 / Number of split sections generated by Rule 4 */
    splitSectionsGenerated: number;
  };
}

// =====================================================
// Rule 4: 巨大セクション再分割 / Large Section Split
// =====================================================

/**
 * HTML子セクションの分割点を検出する正規表現
 * Regex to detect split points from HTML child elements
 *
 * SEC-07: この正規表現は分割点検出のみに使用。出力・サニタイズには使用しない。
 * SEC-07: This regex is used for split point detection only. Not used for output or sanitization.
 */
const SPLIT_POINT_REGEX = /<(?:section|article|h[1-3])[\s>]/gi;

/**
 * セクション自身の見出し（h1-h3）の有無の判定（`isContinuation` 用。判定だけで、出力・サニタイズには使わない）
 * Detects the section's own heading (h1-h3) for `isContinuation`; detection only, not used for output.
 */
const SECTION_HEADING_REGEX = /<h[1-3][\s>]/i;

/**
 * 実測（`layoutGeometry`）を差し替えたコピーを返す（undefined なら実測を外す、ADR-0056 / TDA M-2）。
 * Returns a copy with the measured geometry replaced (removed when undefined; ADR-0056 / TDA M-2).
 */
function withLayoutGeometry(
  section: PostProcessableSection,
  layoutGeometry: SectionLayoutGeometry | undefined
): PostProcessableSection {
  const copy: PostProcessableSection = { ...section };
  if (layoutGeometry) {
    copy.layoutGeometry = layoutGeometry;
  } else {
    delete copy.layoutGeometry;
  }
  return copy;
}

/**
 * 分割した断片の型。最初の断片だけが元の型を持ち、残りは `unknown`（ADR-0056 Amendment 2）。
 * 分割は埋め込みの縦横比のためで、残りの断片は元のセクションの続きであって別の型のセクション
 * ではない（元の型を写すと hero や footer が何個にも増える）。
 * Type of a split fragment: only the first keeps the original type, the rest are `unknown`
 * (ADR-0056 Amendment 2). The split exists for embedding aspect ratios; later fragments continue
 * the same section and are not sections of that type (copying it multiplied heroes and footers).
 */
function fragmentType(section: PostProcessableSection, fragmentIndex: number): string {
  return fragmentIndex === 0 ? section.type : "unknown";
}

/**
 * 巨大セクション（height > MAX_SECTION_HEIGHT）を再分割する
 * Splits oversized sections (height > MAX_SECTION_HEIGHT) into smaller ones
 *
 * 3戦略 / 3 strategies:
 * - 戦略A: HTML子セクション検出（section/article/h1-h3 タグ） / Strategy A: HTML child detection
 * - 戦略B: 等分割フォールバック / Strategy B: Equal division fallback
 * - 戦略C: 分割しない（Graceful Degradation） / Strategy C: No split (Graceful Degradation)
 *
 * @param sections - 入力セクション配列 / Input section array
 * @returns 分割後のセクション配列、分割統計、分割されたセクションIDのSet
 *          Split sections, split statistics, and Set of split section IDs
 */
function splitOversizedSections(sections: PostProcessableSection[]): {
  sections: PostProcessableSection[];
  splitCount: number;
  splitSectionsGenerated: number;
  splitSectionIds: Set<string>;
} {
  if (!isSectionSplitEnabled()) {
    return { sections, splitCount: 0, splitSectionsGenerated: 0, splitSectionIds: new Set() };
  }

  const result: PostProcessableSection[] = [];
  let splitCount = 0;
  let splitSectionsGenerated = 0;
  const splitSectionIds = new Set<string>();

  for (const section of sections) {
    const height = section.position?.height;

    // 分割不要: position無し、高さ未超過、または NaN/Infinity
    // No split needed: no position, height within limit, or NaN/Infinity
    if (!section.position || !height || height <= MAX_SECTION_HEIGHT || !Number.isFinite(height)) {
      result.push(section);
      continue;
    }

    // 戦略A: HTML子セクション検出 / Strategy A: HTML child detection
    const strategySplits = trySplitByHtml(section);
    if (strategySplits) {
      for (const s of strategySplits) {
        splitSectionIds.add(s.id);
      }
      result.push(...strategySplits);
      splitCount++;
      splitSectionsGenerated += strategySplits.length;
      continue;
    }

    // 戦略B: 等分割フォールバック / Strategy B: Equal division fallback
    const equalSplits = trySplitEqually(section);
    if (equalSplits) {
      for (const s of equalSplits) {
        splitSectionIds.add(s.id);
      }
      result.push(...equalSplits);
      splitCount++;
      splitSectionsGenerated += equalSplits.length;
      continue;
    }

    // 戦略C: 分割しない（Graceful Degradation） / Strategy C: No split
    result.push(section);
  }

  return { sections: result, splitCount, splitSectionsGenerated, splitSectionIds };
}

/**
 * 戦略A: HTML子セクション（section/article/h1-h3）を分割点として使用
 * Strategy A: Use HTML child sections (section/article/h1-h3) as split points
 *
 * SEC-07: HTML解析は分割点検出のみに使用。出力・サニタイズには使用しない。
 * SEC-07: HTML parsing is used for split point detection only. Not used for output or sanitization.
 *
 * @returns 分割セクション配列、または分割不可能な場合はnull / Split sections or null if not splittable
 */
function trySplitByHtml(section: PostProcessableSection): PostProcessableSection[] | null {
  if (!section.htmlSnippet || !section.position) {
    return null;
  }

  // SEC-07: HTML解析は分割点検出のみに使用。出力には使用しない。
  // SEC-07: HTML parsing for split point detection only. Not used for output.
  const matches: number[] = [];
  let match: RegExpExecArray | null;
  const regex = new RegExp(SPLIT_POINT_REGEX.source, "gi");
  while ((match = regex.exec(section.htmlSnippet)) !== null) {
    matches.push(match.index);
  }

  // 2つ以上の分割点が必要（最初の1つはセクション自体の開始点と重なる可能性）
  // Need 2+ split points (first one may overlap with section start)
  if (matches.length < 2) {
    return null;
  }

  // 分割数の制限 / Limit split count
  const splitCount = Math.min(matches.length, MAX_SPLIT_COUNT);

  // SEC-08: NaN/Infinity防御 / SEC-08: NaN/Infinity defense
  if (!Number.isFinite(splitCount) || splitCount <= 0) {
    return null;
  }

  // 各分割点を元にセクションの高さを按分
  // Distribute section height proportionally based on split points
  const totalLength = section.htmlSnippet.length;
  const splitPositions = matches.slice(0, splitCount);
  const { startY, height } = section.position;

  const splits: PostProcessableSection[] = [];
  for (let i = 0; i < splitPositions.length; i++) {
    const ratioStart = splitPositions[i]! / totalLength;
    const ratioEnd = i + 1 < splitPositions.length ? splitPositions[i + 1]! / totalLength : 1;

    const splitStartY = startY + height * ratioStart;
    const splitEndY = startY + height * ratioEnd;
    const splitHeight = splitEndY - splitStartY;

    // SEC-08: NaN/Infinity防御 / SEC-08: NaN/Infinity defense
    if (
      !Number.isFinite(splitStartY) ||
      !Number.isFinite(splitEndY) ||
      !Number.isFinite(splitHeight)
    ) {
      continue;
    }

    // 最小高さチェック / Minimum height check
    if (splitHeight < MIN_SPLIT_SECTION_HEIGHT) {
      continue;
    }

    // 断片の位置は HTML の文字数比からの推定なので実測を外す（TDA M-2）
    // Fragment positions are estimated from the HTML length ratio: drop the measurement (TDA M-2)
    splits.push({
      ...withLayoutGeometry(section, undefined),
      type: fragmentType(section, splits.length),
      id: `${section.id}-split-${i}`,
      positionIndex: section.positionIndex + i,
      position: {
        startY: splitStartY,
        endY: splitEndY,
        height: splitHeight,
      },
    });
  }

  // 分割結果が2つ未満なら戦略Aは失敗 / Strategy A fails if less than 2 splits
  if (splits.length < 2) {
    return null;
  }

  return splits;
}

/**
 * 戦略B: 等分割フォールバック
 * Strategy B: Equal division fallback
 *
 * @returns 分割セクション配列、または分割不可能な場合はnull / Split sections or null if not splittable
 */
function trySplitEqually(section: PostProcessableSection): PostProcessableSection[] | null {
  if (!section.position) {
    return null;
  }

  const { startY, height } = section.position;

  // SEC-08: NaN/Infinity防御 / SEC-08: NaN/Infinity defense
  const rawSplitCount = Math.ceil(height / MAX_SECTION_HEIGHT);
  if (!Number.isFinite(rawSplitCount) || rawSplitCount <= 0) {
    return null;
  }

  const splitCount = Math.min(rawSplitCount, MAX_SPLIT_COUNT);
  const splitHeight = height / splitCount;

  // SEC-08: NaN/Infinity防御 / SEC-08: NaN/Infinity defense
  if (!Number.isFinite(splitHeight) || splitHeight <= 0) {
    return null;
  }

  // 分割後が最小高さ未満なら戦略Cへ / Fall through to Strategy C if below minimum height
  if (splitHeight < MIN_SPLIT_SECTION_HEIGHT) {
    return null;
  }

  const splits: PostProcessableSection[] = [];
  for (let i = 0; i < splitCount; i++) {
    const splitStartY = startY + splitHeight * i;
    const splitEndY =
      i === splitCount - 1
        ? startY + height // 最後の分割は元の endY を使用 / Last split uses original endY
        : startY + splitHeight * (i + 1);
    const actualHeight = splitEndY - splitStartY;

    // SEC-08: NaN/Infinity防御 / SEC-08: NaN/Infinity defense
    if (
      !Number.isFinite(splitStartY) ||
      !Number.isFinite(splitEndY) ||
      !Number.isFinite(actualHeight)
    ) {
      continue;
    }

    // 等分の断片は実測の範囲の部分なので bbox は残す。根の grid / spacing は断片に当てはまらない
    // Equal slices lie inside the measured range: keep the bbox, drop the root's grid / spacing
    splits.push({
      ...withLayoutGeometry(section, fragmentLayoutGeometry(section.layoutGeometry)),
      type: fragmentType(section, splits.length),
      id: `${section.id}-split-${i}`,
      positionIndex: section.positionIndex + i,
      position: {
        startY: splitStartY,
        endY: splitEndY,
        height: actualHeight,
      },
    });
  }

  if (splits.length < 2) {
    return null;
  }

  return splits;
}

// =====================================================
// 実測の判定 / Measured-section helpers (ADR-0056 Amendment 5)
// =====================================================

/**
 * 実測のあるセクションか。`position.measured === true`、または実測の根のレイアウト（`layoutGeometry`、
 * 実測できたセクションだけに付く）を持つ。
 * Whether the section was measured: `position.measured === true`, or it carries the measured root layout
 * (`layoutGeometry`, attached to measured sections only).
 */
function isMeasuredSection(section: PostProcessableSection): boolean {
  return section.position?.measured === true || section.layoutGeometry !== undefined;
}

/**
 * 2 つのセクションの帯が大きく重なるか（検出器の `bandsOverlap` と同じ判定: 小さい方の高さの
 * `MEASURED_BAND_OVERLAP_RATIO` 超が重なる）。位置が無い、または高さが正でないときは重ならない。
 * Whether two sections' bands overlap substantially (the detector's `bandsOverlap` rule: more than
 * `MEASURED_BAND_OVERLAP_RATIO` of the smaller height); false without positions or a positive height.
 */
function sectionBandsOverlap(a: PostProcessableSection, b: PostProcessableSection): boolean {
  if (!a.position || !b.position) return false;
  const smaller = Math.min(
    a.position.endY - a.position.startY,
    b.position.endY - b.position.startY
  );
  const overlap =
    Math.min(a.position.endY, b.position.endY) - Math.max(a.position.startY, b.position.startY);
  return (
    Number.isFinite(smaller) &&
    Number.isFinite(overlap) &&
    smaller > 0 &&
    overlap > smaller * MEASURED_BAND_OVERLAP_RATIO
  );
}

// =====================================================
// Rule 1: 同一タイプ連続マージ / Consecutive Same-Type Merge
// =====================================================

/**
 * 同一タイプが3つ以上連続するセクションを1つにマージする
 * Merges 3+ consecutive sections of the same type into one
 *
 * TDA MEDIUM-5: excludeIds に含まれるセクションIDはマージ対象から除外する。
 * Rule 4 で分割されたセクションが Rule 1 で再マージされることを防止する。
 *
 * TDA MEDIUM-5: Section IDs in excludeIds are excluded from merge candidates.
 * Prevents Rule 4 split sections from being re-merged by Rule 1.
 *
 * @param sections - 入力セクション配列 / Input section array
 * @param excludeIds - マージ対象外のセクションIDセット / Section IDs excluded from merging
 * @returns マージ後のセクション配列とマージ数 / Merged sections and merge count
 */
function mergeConsecutiveSameType(
  sections: PostProcessableSection[],
  excludeIds: Set<string> = new Set()
): { sections: PostProcessableSection[]; mergedGroups: number; folds: ContinuationFold[] } {
  // 実測のある群の続き付け（2 件でも起きる）があるので、早期 return は 2 件未満だけ
  // Continuation attaching on measured groups can happen with 2 sections, so only < 2 returns early
  if (sections.length < 2) {
    return { sections, mergedGroups: 0, folds: [] };
  }

  const result: PostProcessableSection[] = [];
  const folds: ContinuationFold[] = [];
  let mergedGroups = 0;
  let i = 0;

  while (i < sections.length) {
    const current = sections[i]!;

    // マージ対象外タイプはそのまま保持
    // Non-mergeable types are kept as-is
    if (!MERGEABLE_TYPES.has(current.type)) {
      result.push(current);
      i++;
      continue;
    }

    // TDA MEDIUM-5: Rule 4分割セクションはマージ対象外
    // TDA MEDIUM-5: Rule 4 split sections are excluded from merging
    if (excludeIds.has(current.id)) {
      result.push(current);
      i++;
      continue;
    }

    // 同一タイプの連続セクションを収集（excludeIds除外）
    // Collect consecutive sections of the same type (excluding excludeIds)
    const group: PostProcessableSection[] = [current];
    let j = i + 1;
    while (
      j < sections.length &&
      sections[j]!.type === current.type &&
      !excludeIds.has(sections[j]!.id)
    ) {
      group.push(sections[j]!);
      j++;
    }

    const folded = foldSameTypeGroup(group);
    result.push(...folded.sections);
    folds.push(...folded.folds);
    mergedGroups += folded.mergedGroups;

    i = j;
  }

  return { sections: result, mergedGroups, folds };
}

/**
 * 自分の見出し（h1-h3）を持たない、または空のセクションは、直前の同型セクションの続きとみなす。
 * 検出器の `heading` は h4 以下（カルーセルのカードの題名など）でも埋まるため、`heading` の有無ではなく、
 * セクション自身の snippet に h1-h3 があるかで見る。snippet が無いときは `heading` の有無だけで判定する。
 * A section with no heading of its own (h1-h3) or with empty content continues the preceding
 * same-type section. The detector's `heading` is also filled from h4 and below (card titles in a
 * carousel), so this looks for an h1-h3 in the section's own snippet rather than at `heading`;
 * without a snippet only the presence of `heading` counts.
 */
function isContinuation(section: PostProcessableSection): boolean {
  if (!section.heading || isEmptyContent(section)) return true;
  return section.htmlSnippet !== undefined && !SECTION_HEADING_REGEX.test(section.htmlSnippet);
}

/**
 * 同型の連続した群を畳む（Rule 1 の本体、ADR-0056 Amendment 5）。
 * - 実測の無い群: 3 件以上なら 1 つに統合する（従来どおり。過分割の安全網）。
 * - 実測のあるセクションを含む群: 検出器が境界を決めているので統合しない。ただし、自分の見出し
 *   （h1-h3）が無い、または空の後続は、直前のセクションの続きとして付ける（見出しの下に続く
 *   カードの帯・空のスペーサー。背景や DOM の判断は持ち込まない最小の条件、`isContinuation`）。
 * Folds a run of consecutive same-type sections (the body of Rule 1, ADR-0056 Amendment 5):
 * - no measured section: merged into one at 3+ (as before; the over-segmentation safety net);
 * - a measured section inside: the detector decides the boundaries, so no merge, except that a
 *   successor with no heading of its own (h1-h3) or with empty content is attached to the preceding
 *   section as its continuation (card bands under a heading, an empty spacer; no background or DOM
 *   logic; see `isContinuation`).
 */
function foldSameTypeGroup(group: PostProcessableSection[]): {
  sections: PostProcessableSection[];
  mergedGroups: number;
  folds: ContinuationFold[];
} {
  if (!group.some(isMeasuredSection)) {
    return group.length >= MIN_CONSECUTIVE_COUNT
      ? { sections: [mergeGroup(group)], mergedGroups: 1, folds: [] }
      : { sections: group, mergedGroups: 0, folds: [] };
  }
  const runs: PostProcessableSection[][] = [];
  for (const section of group) {
    const current = runs[runs.length - 1];
    if (current && isContinuation(section)) {
      current.push(section);
    } else {
      runs.push([section]);
    }
  }
  const sections = runs.map((run) => (run.length > 1 ? mergeGroup(run) : run[0]!));
  const folds: ContinuationFold[] = [];
  runs.forEach((run, i) => {
    if (run.length > 1) folds.push(describeFold(sections[i]!, run.length));
  });
  return { sections, mergedGroups: folds.length, folds };
}

/** 畳んだ後のセクションから、畳んだ 1 件の記述を作る / Describes one fold from the folded section */
function describeFold(folded: PostProcessableSection, count: number): ContinuationFold {
  const fold: ContinuationFold = { type: folded.type, count };
  if (folded.position) {
    fold.startY = folded.position.startY;
    fold.endY = folded.position.endY;
  }
  return fold;
}

/**
 * セクショングループを1つに統合
 * Merge a group of sections into one
 *
 * @param group - マージ対象のセクション群（3+件） / Sections to merge (3+)
 * @returns マージ後のセクション / Merged section
 */
function mergeGroup(group: PostProcessableSection[]): PostProcessableSection {
  const first = group[0]!;

  // position再計算（NaN/Infinity防御付き）
  // Recalculate position with NaN/Infinity defense
  let mergedPosition = first.position;
  if (group.some((s) => s.position)) {
    const positions = group.filter((s) => s.position).map((s) => s.position!);
    const newStartY = Math.min(...positions.map((p) => p.startY));
    const newEndY = Math.max(...positions.map((p) => p.endY));
    const newHeight = newEndY - newStartY;

    if (Number.isFinite(newStartY) && Number.isFinite(newEndY) && Number.isFinite(newHeight)) {
      mergedPosition = { startY: newStartY, endY: newEndY, height: newHeight };
    } else {
      logger.warn(
        "[section-postprocessor] Invalid position after merge, using first section position",
        {
          groupSize: group.length,
        }
      );
      mergedPosition = first.position;
    }
  }

  // heading: 最初の非nullなheadingを使用
  // heading: use first non-null heading
  const headingSection = group.find((s) => s.heading);

  // confidence: グループ内の最大値
  // confidence: max in group
  const confidence = Math.max(...group.map((s) => s.confidence));

  // 先頭セクションをベースにマージ結果を構築（追加プロパティ保持のためスプレッド）
  // Build merged result from first section as base (spread to preserve additional properties)
  // htmlSnippet: 先頭セクションのみ保持（SEC監査: XSSリスク回避のため単純結合しない）
  // htmlSnippet: keep only first section's snippet (SEC audit: avoid XSS risk from concatenation)
  // スプレッドベースでマージ結果を構築
  // Build via spread, then conditionally set optional fields
  // 実測は全員が実測のときだけ残す（bbox は和、TDA M-2）/ Keep geometry only if all are measured
  const merged: PostProcessableSection = {
    ...withLayoutGeometry(first, unionLayoutGeometry(group.map((s) => s.layoutGeometry))),
    confidence: Number.isFinite(confidence) ? confidence : first.confidence,
  };

  if (mergedPosition) {
    merged.position = mergedPosition;
  }

  if (headingSection?.heading) {
    merged.heading = headingSection.heading;
  }

  return merged;
}

// =====================================================
// Rule 3: 同名隣接マージ / Same-Heading Adjacent Merge
// =====================================================

/**
 * 同名の群に次のセクションを加えられるか: 同一タイプ・同名で、Rule 4 の断片ではなく、実測のある隣は
 * 帯が重なる（同じ箱の重複）ときだけ。離れた同見出しの隣接は別のセクションのまま。
 * Whether the next section joins a same-heading group: same type and heading, not a Rule 4 fragment,
 * and a measured neighbour only when the bands overlap (a duplicated box); apart-but-adjacent same
 * headings stay separate sections (ADR-0056 Amendment 5).
 */
function canJoinSameHeadingGroup(
  group: readonly PostProcessableSection[],
  candidate: PostProcessableSection,
  excludeIds: ReadonlySet<string>
): boolean {
  const first = group[0]!;
  const last = group[group.length - 1]!;
  if (candidate.type !== first.type || candidate.heading !== first.heading) return false;
  if (excludeIds.has(candidate.id)) return false;
  if (!isMeasuredSection(last) && !isMeasuredSection(candidate)) return true;
  return sectionBandsOverlap(last, candidate);
}

/**
 * 同一タイプかつ同名の2+連続セクションを1つにマージする
 * Merges 2+ consecutive sections with same type and same heading
 *
 * SEC: heading=null/undefined/空文字列同士はマージ対象外
 * SEC: null/undefined/empty string headings are NOT treated as matching
 *
 * ADR-0056 Amendment 5: 実測のあるセクションは帯が重なるときだけ統合（実測の無い群は従来どおり）。
 * ADR-0056 Amendment 5: measured sections merge only when their bands overlap (unmeasured groups as before).
 *
 * @param sections - 入力セクション配列 / Input section array
 * @returns マージ後のセクション配列とマージ数 / Merged sections and merge count
 */
function mergeConsecutiveSameHeading(
  sections: PostProcessableSection[],
  excludeIds: Set<string> = new Set()
): { sections: PostProcessableSection[]; sameHeadingMergedCount: number } {
  if (sections.length < MIN_SAME_HEADING_COUNT) {
    return { sections, sameHeadingMergedCount: 0 };
  }

  const result: PostProcessableSection[] = [];
  let sameHeadingMergedCount = 0;
  let i = 0;

  while (i < sections.length) {
    const current = sections[i]!;

    // heading無し、またはMERGEABLE_TYPES外はスキップ
    // Skip if no heading or non-mergeable type
    if (!current.heading || !MERGEABLE_TYPES.has(current.type)) {
      result.push(current);
      i++;
      continue;
    }

    // Rule 4分割セクションはマージ対象外
    // Rule 4 split sections are excluded from merging
    if (excludeIds.has(current.id)) {
      result.push(current);
      i++;
      continue;
    }

    // 同一タイプ+同名の連続セクションを収集（excludeIds除外）
    // Collect consecutive sections with same type and same heading (excluding excludeIds)
    const group: PostProcessableSection[] = [current];
    let j = i + 1;
    while (j < sections.length && canJoinSameHeadingGroup(group, sections[j]!, excludeIds)) {
      group.push(sections[j]!);
      j++;
    }

    if (group.length >= MIN_SAME_HEADING_COUNT) {
      const merged = mergeGroup(group);
      result.push(merged);
      sameHeadingMergedCount++;
    } else {
      result.push(...group);
    }

    i = j;
  }

  return { sections: result, sameHeadingMergedCount };
}

// =====================================================
// Rule 2: コンテンツ空セクション吸収 / Empty Content Absorption
// =====================================================

/**
 * コンテンツが空のセクションを隣接セクションに吸収する
 * Absorbs empty-content sections into neighboring sections
 *
 * 空の判定: heading無し、htmlSnippetが無いか極小（<50文字）
 * Empty criteria: no heading, no htmlSnippet or very small (<50 chars)
 *
 * @param sections - 入力セクション配列 / Input section array
 * @returns 吸収後のセクション配列と吸収数 / Absorbed sections and count
 */
function absorbEmptyContentSections(
  sections: PostProcessableSection[],
  excludeIds: Set<string> = new Set()
): {
  sections: PostProcessableSection[];
  absorbedCount: number;
} {
  if (sections.length <= 1) {
    return { sections, absorbedCount: 0 };
  }

  const keep: boolean[] = new Array(sections.length).fill(true);
  let absorbedCount = 0;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]!;

    // 空でないセクションは保持
    // Keep non-empty sections
    if (!isEmptyContent(section)) {
      continue;
    }

    // 明確なタイプを持つセクションは保持（unknownのみ吸収対象）
    // Keep sections with definite types (only unknown is eligible for absorption)
    if (section.type !== "unknown") {
      continue;
    }

    // Rule 4 の断片（先頭以外は unknown）は吸収しない（分割を戻さない、ADR-0056 Amendment 2）
    // Rule 4 fragments (unknown after the first) are not absorbed (the split is kept)
    if (excludeIds.has(section.id)) {
      continue;
    }

    // 前のセクションに吸収（前がなければ次に吸収）
    // Absorb into previous section (or next if no previous)
    const prevIdx = findPrevKept(keep, i);
    const nextIdx = findNextKept(keep, i, sections.length);

    // 前のセクションに吸収し、無ければ次に吸収する
    // Absorb into the previous section, or the next one when there is none
    const targetIdx = prevIdx !== -1 ? prevIdx : nextIdx;
    if (targetIdx !== -1 && absorbInto(sections, targetIdx, section, targetIdx === prevIdx)) {
      keep[i] = false;
      absorbedCount++;
    }
    // 前後とも無い場合はそのまま保持
    // Keep if no neighbors available
  }

  const result = sections.filter((_, i) => keep[i]);
  return { sections: result, absorbedCount };
}

/**
 * 空のセクションを隣（`targetIdx`）に吸収し、隣の範囲を広げる。実測の範囲は推定の位置では
 * 広げない（吸収はするが範囲はそのまま、TDA M-2）。両方実測なら bbox も和にする。
 * Absorbs an empty section into its neighbour and widens the neighbour's range. A measured range
 * is never widened by an estimated position (absorbed, range unchanged; TDA M-2); when both are
 * measured the bbox becomes their union.
 *
 * @returns 吸収したか（位置が無ければ吸収しない）/ Whether it was absorbed (not without positions)
 */
function absorbInto(
  sections: PostProcessableSection[],
  targetIdx: number,
  absorbed: PostProcessableSection,
  targetIsBefore: boolean
): boolean {
  const target = sections[targetIdx]!;
  if (!target.position || !absorbed.position) {
    return false;
  }
  if (target.layoutGeometry && !absorbed.layoutGeometry) {
    return true;
  }
  // 前に吸収するときは終わりだけ、後ろに吸収するときは始まりだけを広げる（従来どおり）
  // Absorbing into the previous section widens its end, into the next its start (as before)
  const startY = targetIsBefore
    ? target.position.startY
    : Math.min(target.position.startY, absorbed.position.startY);
  const endY = targetIsBefore
    ? Math.max(target.position.endY, absorbed.position.endY)
    : target.position.endY;
  const height = endY - startY;
  if (!Number.isFinite(startY) || !Number.isFinite(endY) || !Number.isFinite(height)) {
    return true;
  }
  const union = unionLayoutGeometry([target.layoutGeometry, absorbed.layoutGeometry]);
  const widened =
    target.layoutGeometry && union
      ? withLayoutGeometry(target, { ...target.layoutGeometry, bbox: union.bbox })
      : target;
  sections[targetIdx] = { ...widened, position: { startY, endY, height } };
  return true;
}

/**
 * セクションのコンテンツが空かどうかを判定
 * Determines if a section has empty content
 *
 * SEC: この正規表現は空判定のみに使用。出力・サニタイズには使用しない。
 * SEC: This regex is used for empty-content detection only. Not used for output or sanitization.
 */
function isEmptyContent(section: PostProcessableSection): boolean {
  // headingがあれば非空
  if (section.heading) {
    return false;
  }

  // htmlSnippetが無いなら空
  if (!section.htmlSnippet) {
    return true;
  }

  // HTMLタグ除去後のtextContentで判定（SEC: 判定のみ、出力には使用しない）
  // Determine by textContent after HTML tag removal (SEC: detection only, not used for output)
  // SEC: do...whileループでネストされた悪意ある文字列を完全除去（CodeQL js/incomplete-multi-character-sanitization 対策）
  let textContent = section.htmlSnippet;
  {
    const tagPattern = /<[^>]*>/g;
    let prev;
    do {
      prev = textContent;
      textContent = textContent.replace(tagPattern, "");
    } while (prev !== textContent);
  }
  textContent = textContent.trim();
  if (textContent.length < TEXT_CONTENT_EMPTY_THRESHOLD) {
    return true;
  }

  return false;
}

/** 前方で保持されているセクションのインデックスを探す */
function findPrevKept(keep: boolean[], current: number): number {
  for (let i = current - 1; i >= 0; i--) {
    if (keep[i]) return i;
  }
  return -1;
}

/** 後方で保持されているセクションのインデックスを探す */
function findNextKept(keep: boolean[], current: number, length: number): number {
  for (let i = current + 1; i < length; i++) {
    if (keep[i]) return i;
  }
  return -1;
}

// =====================================================
// メインエントリポイント / Main Entry Point
// =====================================================

/**
 * セクション配列をポストプロセスして過剰分割を修正する
 * Post-processes section array to fix over-segmentation
 *
 * Feature flag: ENABLE_SECTION_MERGE_POSTPROCESSOR (default: true, opt-out)
 *
 * 実行順序 / Execution order: Rule 4 → Rule 1 → Rule 3 → Rule 2
 * Rule 4 を最初に実行する理由: 分割により新たな連続同一タイプが発生する可能性があり、
 * Rule 1 で処理できるため。ただし TDA MEDIUM-5 により、Rule 4 で分割されたセクション間の
 * マージは excludeIds で防止される。
 *
 * Rule 4 runs first because splits may create new consecutive same-type sequences
 * processable by Rule 1. However, TDA MEDIUM-5 prevents re-merging of Rule 4 split
 * sections via excludeIds.
 *
 * @param sections - 入力セクション配列 / Input section array
 * @returns ポストプロセス結果 / Post-process result
 */
export function postProcessSections(sections: PostProcessableSection[]): PostProcessResult {
  const inputCount = sections.length;
  const emptyStats = {
    inputCount,
    outputCount: inputCount,
    mergedGroups: 0,
    continuationFolds: [],
    sameHeadingMergedCount: 0,
    absorbedCount: 0,
    splitCount: 0,
    splitSectionsGenerated: 0,
  };

  // Feature flag チェック / Feature flag check
  if (process.env["ENABLE_SECTION_MERGE_POSTPROCESSOR"] === "false") {
    if (isDevelopment()) {
      logger.debug("[section-postprocessor] Disabled via feature flag");
    }
    return { sections, stats: emptyStats };
  }

  // 空配列のearly return / Early return for empty array
  if (sections.length === 0) {
    return {
      sections: [],
      stats: { ...emptyStats, inputCount: 0, outputCount: 0 },
    };
  }

  // 安全上限チェック / Safety limit check
  if (sections.length > MAX_INPUT_SECTIONS) {
    logger.warn("[section-postprocessor] Input exceeds safety limit, skipping post-processing", {
      sectionCount: sections.length,
      limit: MAX_INPUT_SECTIONS,
    });
    return { sections, stats: emptyStats };
  }

  try {
    // Rule 4: 巨大セクション再分割 / Large section split
    const rule4Result = splitOversizedSections(sections);

    // SEC-09: Rule 4出力後の安全上限チェック / SEC-09: Safety limit check after Rule 4 output
    if (rule4Result.sections.length > MAX_INPUT_SECTIONS) {
      logger.warn(
        "[section-postprocessor] Post-Rule 4 output exceeds safety limit, returning Rule 4 result only",
        {
          sectionCount: rule4Result.sections.length,
          limit: MAX_INPUT_SECTIONS,
        }
      );
      // positionIndex を再採番 / Re-number positionIndex
      for (let i = 0; i < rule4Result.sections.length; i++) {
        rule4Result.sections[i]!.positionIndex = i;
      }
      return {
        sections: rule4Result.sections,
        stats: {
          ...emptyStats,
          outputCount: rule4Result.sections.length,
          splitCount: rule4Result.splitCount,
          splitSectionsGenerated: rule4Result.splitSectionsGenerated,
        },
      };
    }

    // Rule 1: 同一タイプ連続マージ（TDA MEDIUM-5: Rule 4分割セクション除外）
    // Rule 1: Consecutive same-type merge (TDA MEDIUM-5: exclude Rule 4 split sections)
    const rule1Result = mergeConsecutiveSameType(rule4Result.sections, rule4Result.splitSectionIds);

    // Rule 3: 同名隣接マージ（Rule 4分割セクション除外）
    // Rule 3: Same-heading adjacent merge (exclude Rule 4 split sections)
    const rule3Result = mergeConsecutiveSameHeading(
      rule1Result.sections,
      rule4Result.splitSectionIds
    );

    // Rule 2: コンテンツ空セクション吸収 / Empty content absorption
    const rule2Result = absorbEmptyContentSections(
      rule3Result.sections,
      rule4Result.splitSectionIds
    );

    // positionIndex を再採番 / Re-number positionIndex
    const processed = rule2Result.sections;
    for (let i = 0; i < processed.length; i++) {
      processed[i]!.positionIndex = i;
    }

    const stats = {
      inputCount,
      outputCount: processed.length,
      mergedGroups: rule1Result.mergedGroups,
      continuationFolds: rule1Result.folds,
      sameHeadingMergedCount: rule3Result.sameHeadingMergedCount,
      absorbedCount: rule2Result.absorbedCount,
      splitCount: rule4Result.splitCount,
      splitSectionsGenerated: rule4Result.splitSectionsGenerated,
    };

    if (isDevelopment()) {
      logger.info("[section-postprocessor] Post-processing complete", stats);
    }

    return { sections: processed, stats };
  } catch (error) {
    // Graceful Degradation: 失敗時は元のセクション配列をそのまま返す
    // Graceful Degradation: return original sections on failure
    logger.warn("[section-postprocessor] Post-processing failed, returning original sections", {
      error: (error as Error).message,
      sectionCount: sections.length,
    });
    return { sections, stats: emptyStats };
  }
}
