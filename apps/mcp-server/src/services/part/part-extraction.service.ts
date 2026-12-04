// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Part Extraction Service
 *
 * Phase 1.1 of page-analyze worker pipeline.
 * セクション内の個別UIパーツ（ボタン、カード、ナビゲーション等）を
 * ヒューリスティクスで識別・抽出し、DOMPurifyでサニタイズする。
 *
 * Identifies and extracts individual UI parts (buttons, cards, navigation, etc.)
 * within sections using heuristics, and sanitizes with DOMPurify.
 *
 * @module services/part/part-extraction.service
 */

import { JSDOM } from "jsdom";
import createDOMPurify from "dompurify";
import sharp from "../../utils/sharp-safe";
import { createHash } from "crypto";
import zlib from "node:zlib";

import {
  type PartType,
  type ExtractedPart,
  type PartExtractionConfig,
  type PartExtractionResult,
  type BoundingBox,
  type PiiRiskLevel,
  type InteractionInfo,
  TAG_TO_PART_TYPE,
  CLASS_PATTERNS,
  ROLE_TO_PART_TYPE,
  ALL_PART_TYPES,
} from "./types";
import { logger, isDevelopment } from "../../utils/logger";
import { PART_PID_ATTR, readPartPid } from "../../utils/part-pid";
import type { PartGeometryMap, PartLiveGeometry } from "./part-live-geometry";
import type { PartStylesMap } from "./part-style-capture";

// ============================================================================
// Constants / 定数
// ============================================================================

/**
 * PIIリスクが 'high' となるパーツタイプ
 * Part types classified as 'high' PII risk
 */
const HIGH_PII_TYPES: ReadonlySet<PartType> = new Set(["avatar"]);

// NOTE: form/input のPII判定は classifyPiiRisk() 内で直接処理
// form/input PII classification is handled directly in classifyPiiRisk()

/**
 * ユーザーデータを示すフィールド名パターン（input の PII 判定用）
 * Field name patterns indicating user data (for input PII classification)
 */
const USER_DATA_FIELD_PATTERNS =
  /\b(email|password|name|phone|tel|address|username|login|user|account)\b/i;

/**
 * 検索用フィールド名パターン（PIIとみなさない）
 * Search field name patterns (not considered PII)
 */
const SEARCH_FIELD_PATTERNS = /\b(search|query|q|filter|keyword)\b/i;

/**
 * Emailマスクパターン / Email mask pattern
 */
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/**
 * 電話番号マスクパターン / Phone mask pattern
 *
 * 区切り文字（ハイフン、ドット、スペース）を少なくとも1つ含む番号のみマッチ。
 * 単純な数字列（例: "12345"）は電話番号とみなさない。
 * Only matches numbers containing at least one separator (hyphen, dot, space).
 * Plain digit sequences (e.g., "12345") are not considered phone numbers.
 */
const PHONE_PATTERN =
  /(\+?\d{1,4}[-.\s])\(?\d{1,4}\)?[-.\s]?\d{1,4}[-.\s]?\d{1,9}|\(?\d{2,4}\)?[-.\s]\d{1,4}[-.\s]\d{1,9}/g;

/**
 * コアパーツタイプのセット（高速ルックアップ用）
 * Core part type set (for fast lookup)
 */
const CORE_PART_TYPE_SET: ReadonlySet<string> = new Set(ALL_PART_TYPES);

// ============================================================================
// DOMPurify Setup / DOMPurifyセットアップ
// ============================================================================

/**
 * パーツ用DOMPurifyインスタンス
 * Part-specific DOMPurify instance
 *
 * html-sanitizer.ts のグローバルインスタンスとは独立して使用。
 * パーツHTMLは小さいためバイパス不要。
 */
const purifyWindow = new JSDOM("").window;
const DOMPurify = createDOMPurify(purifyWindow);

export const PART_DOMPURIFY_CONFIG = {
  FORBID_TAGS: [
    "script",
    "noscript",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "meta",
    "link",
    "base",
    "title",
  ] as string[],
  FORBID_ATTR: [
    PART_PID_ATTR,
    "onclick",
    "ondblclick",
    "onmousedown",
    "onmouseup",
    "onmouseover",
    "onmousemove",
    "onmouseout",
    "onmouseenter",
    "onmouseleave",
    "onkeydown",
    "onkeypress",
    "onkeyup",
    "onfocus",
    "onblur",
    "onchange",
    "onsubmit",
    "onreset",
    "onload",
    "onunload",
    "onerror",
    "onabort",
    "onresize",
    "onscroll",
    "oncontextmenu",
    "formaction",
  ] as string[],
  ALLOW_UNKNOWN_PROTOCOLS: false,
  ALLOW_DATA_ATTR: true,
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  SAFE_FOR_TEMPLATES: true,
  SANITIZE_DOM: true,
  KEEP_CONTENT: true,
};

// ============================================================================
// Public Functions / 公開関数
// ============================================================================

/**
 * セクションHTMLからパーツを抽出する（メイン関数）
 * Extract parts from section HTML (main function)
 *
 * @param params - 抽出パラメータ / Extraction parameters
 * @returns 抽出結果 / Extraction result
 */
export async function extractPartsFromSection(params: {
  sectionHtml: string;
  sectionIndex: number;
  config: PartExtractionConfig;
  computedStylesMap: Map<string, Record<string, string>>;
  sectionBoundingBox: BoundingBox;
  fullScreenshot?: Buffer;
  sourceUrl?: string | null;
  /**
   * 取り込み時に測った文書座標の位置（VR-M-01）。あるときは、番号が付き位置が測れた（見えている）
   * 要素だけをパーツ候補にし、位置と computed style はこの実測値を使う。
   * Ingest-time document geometry (VR-M-01). When given, only numbered elements with a measured
   * (visible) geometry are candidates, and their position and computed styles come from it.
   */
  liveGeometry?: PartGeometryMap;
  /**
   * 取り込み時に測った computed style だけ（番号 → style）。パーツ実測が無効のとき、位置・候補の
   * 選別は従来どおりのまま、style だけをここから引く（`liveGeometry` があればそちらが優先）。
   * Ingest-time computed styles only (pid → styles). When part live geometry is off, candidate
   * selection and positions stay as before and only the styles come from here (`liveGeometry`
   * wins when present).
   */
  partStyles?: PartStylesMap;
}): Promise<PartExtractionResult> {
  const startTime = Date.now();
  const {
    sectionHtml,
    config,
    computedStylesMap,
    sectionBoundingBox,
    fullScreenshot,
    sourceUrl,
    liveGeometry,
    partStyles,
  } = params;

  // 空入力 / Empty input guard
  if (!sectionHtml || typeof sectionHtml !== "string" || sectionHtml.trim() === "") {
    return { parts: [], skippedCount: 0, durationMs: 0 };
  }

  const allowedTypes = new Set(config.partTypes);
  const dom = new JSDOM(`<body>${sectionHtml}</body>`);
  const document = dom.window.document;
  const body = document.body;

  // 全要素を走査してパーツ候補を収集 / Walk all elements to collect part candidates
  const allElements = body.querySelectorAll("*");
  const candidates: Array<{ element: Element; partType: PartType }> = [];

  let notVisibleCount = 0;
  for (const element of allElements) {
    const partType = identifyPartType(element);
    if (partType === null) continue;
    if (!allowedTypes.has(partType)) continue;
    if (isProvenHidden(element, liveGeometry)) {
      // 非表示と確かめた要素（checkVisibility が false）だけを選ばない。それ以外は従来どおり候補にする
      // Only proven-hidden elements (checkVisibility false) are skipped; everything else stays a candidate
      notVisibleCount++;
      continue;
    }
    candidates.push({ element, partType });
  }

  // タイプ別サンプリング。実測があるときは、位置を確かめた候補を各タイプの上限の中で先に選ぶ
  // （上限と件数は変えない。選んだ候補は文書順に並べ直す）。実測が無ければ従来どおり文書順
  // Per-type sampling. With live geometry, candidates whose position was verified are taken first
  // within each type's cap (same caps and count; the picks go back to document order). Without
  // live geometry the order is document order, as before
  const typeCounters = new Map<PartType, number>();
  const picked: Array<{ element: Element; partType: PartType; order: number }> = [];
  let skippedCount = 0;

  for (const candidate of positionedFirst(candidates, liveGeometry)) {
    const currentCount = typeCounters.get(candidate.partType) ?? 0;
    if (currentCount >= config.maxPartsPerType) {
      skippedCount++;
      continue;
    }

    // minPartSize フィルタ（JSDOMではgetBoundingClientRectが0を返す場合がある）。実測があっても
    // 常に JSDOM の箱で判定する（無効のときと同じ意味にし、残す件数を「無効 − hidden」に保つ）
    // Min-size filter: always on the JSDOM box, even with live geometry, so it means the same as
    // with the flag off and the kept count stays "flag-off minus hidden"
    const rect = candidate.element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      if (rect.width < config.minPartSize && rect.height < config.minPartSize) {
        skippedCount++;
        continue;
      }
    }

    typeCounters.set(candidate.partType, currentCount + 1);
    picked.push(candidate);
  }
  const sampledCandidates = inDocumentOrder(picked);

  // 各候補をExtractedPartに変換 / Convert each candidate to ExtractedPart
  const parts: ExtractedPart[] = [];
  const cropJobs: CropJob[] = [];

  for (const { element, partType, sampleIndex } of sampledCandidates) {
    const isLogo = isLogoElement(element);
    const piiRiskLevel = classifyPiiRisk(partType, element);

    // 属性を収集 / Collect attributes
    const rawAttributes: Record<string, string> = {};
    for (const attr of element.attributes) {
      if (attr.name === PART_PID_ATTR) continue;
      rawAttributes[attr.name] = attr.value;
    }
    const attributes = maskPiiInAttributes(rawAttributes);

    // CSSクラスリスト / CSS class list
    const cssClasses = Array.from(element.classList);

    // HTMLスニペット（ロゴの場合はnull）/ HTML snippet (null for logos)
    let htmlSnippet: string | null = null;
    if (!isLogo) {
      const rawHtml = element.outerHTML;
      htmlSnippet = DOMPurify.sanitize(rawHtml, PART_DOMPURIFY_CONFIG);
    }

    // 計算済みスタイル / Computed styles
    const live = liveGeometry ? lookupLiveGeometry(element, liveGeometry) : undefined;
    const computedStyles = resolveComputedStyles(element, live, partStyles, computedStylesMap);

    // バウンディングボックス（セクション相対）/ Bounding box (section-relative)
    // 実測値はクランプしない（セクション原点を足すと文書座標に正確に戻るように）。
    // Live values are not clamped, so adding the section origin restores the exact document rect.
    // 描画確認が届かなかった候補は位置を保存しない（従来の経路と同じ）
    // A candidate the paint check did not reach keeps no measured position (as on the usual path)
    const boundingBox = sectionRelativeBox(element, liveGeometry, sectionBoundingBox);

    // インタラクション情報 / Interaction info
    const interactionInfo = extractInteractionInfo(element, computedStyles);

    // 画像クロップは後でまとめて行う（下の cropJobs）/ Image crops run together below (cropJobs)
    if (
      fullScreenshot &&
      !isLogo &&
      piiRiskLevel !== "high" &&
      boundingBox.width > 0 &&
      boundingBox.height > 0
    ) {
      cropJobs.push({
        index: parts.length,
        partType,
        box: {
          x: boundingBox.x + sectionBoundingBox.x,
          y: boundingBox.y + sectionBoundingBox.y,
          width: boundingBox.width,
          height: boundingBox.height,
        },
      });
    }

    // パーツサブタイプ判定 / Part subtype determination
    const partSubtype = inferPartSubtype(partType, element);

    // タグ生成 / Tag generation
    const tags = generatePartTags(partType, element, cssClasses);

    // メタデータ / Metadata
    const metadata: Record<string, unknown> = {};
    if (isLogo) {
      metadata.isLogo = true;
    }

    const extractedPart: ExtractedPart = {
      partType,
      partSubtype,
      htmlSnippet,
      computedStyles,
      boundingBox,
      cssClasses,
      attributes,
      interactionInfo,
      visualSignature: null,
      sampleIndex,
      piiRiskLevel,
      tags,
      metadata,
      sourceUrl: sourceUrl ?? null,
      usageScope: "inspiration_only",
      cropBuffer: null,
    };

    parts.push(extractedPart);
  }

  // 切り抜きは同時に最大 CROP_CONCURRENCY 件。結果は元の順のパーツへ戻す（出力は逐次と同じ）
  // Up to CROP_CONCURRENCY crops at once; results go back to their parts (same output as serial)
  if (fullScreenshot && cropJobs.length > 0) {
    await runWithConcurrency(cropJobs, CROP_CONCURRENCY, async (job) => {
      try {
        const cropBuffer = await cropAndResizePart(fullScreenshot, job.box, config.cropSize);
        const part = parts[job.index]!;
        part.cropBuffer = cropBuffer;
        part.visualSignature = computeVisualSignature(cropBuffer);
      } catch (error) {
        logger.warn("[part-extraction] Failed to crop part image", {
          partType: job.partType,
          error: (error as Error).message,
        });
      }
    });
  }

  const durationMs = Date.now() - startTime;

  if (isDevelopment()) {
    logger.info("[part-extraction] Extraction completed", {
      sectionIndex: params.sectionIndex,
      totalCandidates: candidates.length,
      extractedParts: parts.length,
      skippedCount,
      durationMs,
    });
  }

  return liveGeometry
    ? { parts, skippedCount, durationMs, notVisibleCount }
    : { parts, skippedCount, durationMs };
}

/**
 * 候補に文書順の番号を付け、実測があるときは位置を確かめた候補を前に出す（安定な並べ替え、
 * それぞれの中では文書順）。実測が無ければ文書順のまま。
 * Numbers the candidates in document order and, with live geometry, moves the ones with a verified
 * position to the front (stable: document order within each). Without live geometry the order is
 * unchanged.
 */
function positionedFirst(
  candidates: ReadonlyArray<{ element: Element; partType: PartType }>,
  liveGeometry: PartGeometryMap | undefined
): Array<{ element: Element; partType: PartType; order: number }> {
  const numbered = candidates.map((c, order) => ({ ...c, order }));
  if (!liveGeometry) return numbered;
  const positioned = numbered.filter((c) => measuredPosition(c.element, liveGeometry));
  const rest = numbered.filter((c) => !measuredPosition(c.element, liveGeometry));
  return [...positioned, ...rest];
}

/**
 * 選んだ候補を文書順に戻し、タイプごとの通し番号（sampleIndex）を付け直す。
 * Puts the picks back in document order and renumbers sampleIndex per type.
 */
function inDocumentOrder(
  picked: ReadonlyArray<{ element: Element; partType: PartType; order: number }>
): Array<{ element: Element; partType: PartType; sampleIndex: number }> {
  const perType = new Map<PartType, number>();
  return [...picked]
    .sort((p, q) => p.order - q.order)
    .map(({ element, partType }) => {
      const sampleIndex = perType.get(partType) ?? 0;
      perType.set(partType, sampleIndex + 1);
      return { element, partType, sampleIndex };
    });
}

/**
 * パーツの computed style を決める。優先順位: 実測（liveGeometry）→ 取り込み時に測った style
 * （partStyles、パーツ実測が無効のとき）→ 要素 id / data-part-id で引く既存の map → 空。
 * Resolves a part's computed styles. Precedence: live geometry, then the ingest-time styles
 * (`partStyles`, when part live geometry is off), then the legacy map keyed by element id /
 * `data-part-id`, then empty.
 */
function resolveComputedStyles(
  element: Element,
  live: PartLiveGeometry | undefined,
  partStyles: PartStylesMap | undefined,
  computedStylesMap: Map<string, Record<string, string>>
): Record<string, string> {
  if (live?.styles) return live.styles;
  const pid = partStyles ? readPartPid(element) : null;
  const measured = pid === null ? undefined : partStyles?.get(pid);
  const elementId = element.id || element.getAttribute("data-part-id") || "";
  return measured ?? computedStylesMap.get(elementId) ?? {};
}

function lookupLiveGeometry(
  element: Element,
  liveGeometry: PartGeometryMap
): PartLiveGeometry | undefined {
  const pid = readPartPid(element);
  return pid === null ? undefined : liveGeometry.get(pid);
}

/** 非表示と確かめた（checkVisibility が false）候補か / Whether the candidate is proven hidden */
function isProvenHidden(element: Element, liveGeometry: PartGeometryMap | undefined): boolean {
  return liveGeometry !== undefined && lookupLiveGeometry(element, liveGeometry)?.hidden === true;
}

/**
 * 実測の位置（描画確認が届かなかった `unverified` の候補は位置なし）。
 * The measured position; none for an `unverified` candidate the paint check did not reach.
 */
function measuredPosition(
  element: Element,
  liveGeometry: PartGeometryMap | undefined
): PartLiveGeometry | undefined {
  const live = liveGeometry ? lookupLiveGeometry(element, liveGeometry) : undefined;
  // 位置なし（unverified）と非表示（hidden）は位置を使わない / No position for unverified or hidden
  return live && !live.unverified && !live.hidden ? live : undefined;
}

/**
 * セクション相対の箱。実測があればそれを（クランプせず、セクション原点を足すと文書座標に戻る）、
 * 無ければ JSDOM の値を使う。
 * Section-relative box: the measured one when present (unclamped, so adding the section origin
 * restores the document rect), else JSDOM's.
 */
function sectionRelativeBox(
  element: Element,
  liveGeometry: PartGeometryMap | undefined,
  sectionBoundingBox: BoundingBox
): BoundingBox {
  const position = measuredPosition(element, liveGeometry);
  if (!position) return jsdomSectionRelativeBox(element, sectionBoundingBox);
  return {
    x: position.x - sectionBoundingBox.x,
    y: position.y - sectionBoundingBox.y,
    width: position.width,
    height: position.height,
  };
}

function jsdomSectionRelativeBox(element: Element, sectionBoundingBox: BoundingBox): BoundingBox {
  const rect = element.getBoundingClientRect();
  return {
    x: Math.max(0, rect.left - sectionBoundingBox.x),
    y: Math.max(0, rect.top - sectionBoundingBox.y),
    width: rect.width,
    height: rect.height,
  };
}

/**
 * パーツ種別を判定する
 * Identify part type from element
 *
 * 優先順位: タグ → クラスパターン → ARIA role
 * Priority: tag → class pattern → ARIA role
 *
 * @param element - DOM要素 / DOM element
 * @returns パーツタイプまたはnull / Part type or null
 */
export function identifyPartType(element: Element): PartType | null {
  return identifyPartTypeFromAttrs(
    element.tagName,
    element.getAttribute("class"),
    element.getAttribute("role")
  );
}

/**
 * タグ名・class 属性・role 属性からパーツ種別を判定する（DOM 非依存の SSOT）
 * Identify part type from raw tag / class / role values (DOM-independent SSOT).
 *
 * `identifyPartType` と design.verify_reproduction（ブラウザから取得した属性値）が共有する。
 * Shared by `identifyPartType` and design.verify_reproduction (attribute values read in-browser).
 *
 * @param tagName - タグ名 / Tag name
 * @param classAttr - class 属性値（無ければ null）/ class attribute (null if absent)
 * @param role - role 属性値（無ければ null）/ role attribute (null if absent)
 */
export function identifyPartTypeFromAttrs(
  tagName: string,
  classAttr: string | null,
  role: string | null
): PartType | null {
  // 1. タグベース検出 / Tag-based detection
  const tagType = TAG_TO_PART_TYPE[tagName.toLowerCase()];
  if (tagType !== undefined) {
    return tagType;
  }

  // 2. クラスパターン検出 / Class pattern detection
  // SVG要素のclassNameはSVGAnimatedStringのためgetAttribute('class')を使用
  const classAttrValue = classAttr ?? "";
  if (classAttrValue.length > 0) {
    for (const { pattern, type } of CLASS_PATTERNS) {
      if (pattern.test(classAttrValue)) {
        return type;
      }
    }
  }

  // 3. ARIA role検出 / ARIA role detection
  if (role) {
    const roleType = ROLE_TO_PART_TYPE[role];
    if (roleType !== undefined && CORE_PART_TYPE_SET.has(roleType)) {
      return roleType as PartType;
    }
  }

  return null;
}

/**
 * PIIリスクレベルを分類する
 * Classify PII risk level
 *
 * @param partType - パーツタイプ / Part type
 * @param element - DOM要素 / DOM element
 * @returns PIIリスクレベル / PII risk level
 */
export function classifyPiiRisk(partType: PartType, element: Element): PiiRiskLevel {
  // avatar → high
  if (HIGH_PII_TYPES.has(partType)) {
    return "high";
  }

  // form → low（常にユーザーデータを含む可能性がある）
  if (partType === "form") {
    return "low";
  }

  // input → フィールド名に応じて判定
  if (partType === "input") {
    const nameAttr = element.getAttribute("name") ?? "";
    const typeAttr = element.getAttribute("type") ?? "";

    // 検索フィールドは PII とみなさない
    if (SEARCH_FIELD_PATTERNS.test(nameAttr) || typeAttr === "search") {
      return "none";
    }

    // ユーザーデータフィールドの場合は low
    if (USER_DATA_FIELD_PATTERNS.test(nameAttr) || USER_DATA_FIELD_PATTERNS.test(typeAttr)) {
      return "low";
    }

    return "none";
  }

  return "none";
}

/**
 * 属性内のPIIをマスクする
 * Mask PII in attributes
 *
 * @param attributes - HTML属性 / HTML attributes
 * @returns マスク済み属性 / Masked attributes
 */
export function maskPiiInAttributes(attributes: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {};
  for (const [key, value] of Object.entries(attributes)) {
    let maskedValue = value;
    maskedValue = maskedValue.replace(EMAIL_PATTERN, "***@***.***");
    maskedValue = maskedValue.replace(PHONE_PATTERN, "***-****-****");
    masked[key] = maskedValue;
  }
  return masked;
}

/**
 * クロップ領域を画像範囲内にクランプする（leaf helper、単一定義）
 * Clamp a crop region within the image bounds (leaf helper, single definition)
 *
 * `cropAndResizePart()` 内にインラインで書かれていた 4 式を behaviour-invariant な
 * code motion で切り出したものであり、**production の唯一の定義**である。
 * `INV-SHARP-PIPELINE-PARITY-001` の Layer A guard はこの helper を import して
 * 「実効 extract 寸法」を得る — guard 側で clamp 式を複製すると production 側の
 * clamp 変更で guard が silent に stale 化し、BI-16 が Layer A assert に課した
 * 「チェーン再実装禁止」と同 class の drift surface を guard 層に新設するため。
 *
 * Extracted from the four inline expressions inside `cropAndResizePart()` by a
 * behaviour-invariant code motion; this is the **single production definition**.
 * The `INV-SHARP-PIPELINE-PARITY-001` Layer A guard imports it to derive the
 * "effective extract dimensions" rather than re-implementing the clamp, which
 * would create the same class of drift surface that BI-16 forbids for the
 * Layer A assert chain.
 *
 * @param boundingBox - クロップ領域（非整数・負座標・画像外はみ出しを許容） / Crop region (non-integer, negative and out-of-bounds values allowed)
 * @param imgWidth - 元画像の幅 / Source image width
 * @param imgHeight - 元画像の高さ / Source image height
 * @returns sharp `.extract()` に渡せるクランプ済み領域 / Clamped region suitable for sharp `.extract()`
 */
export function clampExtractRegion(
  boundingBox: BoundingBox,
  imgWidth: number,
  imgHeight: number
): { left: number; top: number; width: number; height: number } {
  const left = Math.max(0, Math.round(boundingBox.x));
  const top = Math.max(0, Math.round(boundingBox.y));
  const width = Math.min(Math.round(boundingBox.width), Math.max(1, imgWidth - left));
  const height = Math.min(Math.round(boundingBox.height), Math.max(1, imgHeight - top));
  return { left, top, width, height };
}

/** パーツ画像の切り抜きを同時に行う数（sharp の作業スレッド数と同じ）/ Concurrent part crops (sharp's default thread pool) */
const CROP_CONCURRENCY = 4;

/** 後でまとめて行う切り抜き / A crop deferred until all parts are built */
interface CropJob {
  index: number;
  partType: PartType;
  box: BoundingBox;
}

/** 最大 `limit` 件ずつ並行に処理する / Runs `work` over items with at most `limit` in flight */
async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
    }
  });
  await Promise.all(runners);
}

/**
 * 画像をクロップしてリサイズする
 * Crop and resize image
 *
 * @param fullScreenshot - フルスクリーンショット / Full screenshot buffer
 * @param boundingBox - クロップ領域 / Crop region
 * @param cropSize - リサイズ後のサイズ / Target size (width & height)
 * @returns クロップ済み画像バッファ / Cropped image buffer
 */
export async function cropAndResizePart(
  fullScreenshot: Buffer,
  boundingBox: BoundingBox,
  cropSize: number
): Promise<Buffer> {
  if (boundingBox.width <= 0 || boundingBox.height <= 0) {
    throw new Error(
      `Invalid bounding box: width=${boundingBox.width}, height=${boundingBox.height}. Both must be positive.`
    );
  }

  // 一度だけ decode した画素から切り出す（パーツごとにページ全体の PNG を decode しない）。
  // 出力は PNG 入力の経路と byte 単位で同じ（INV-SHARP-PIPELINE-PARITY-001 Layer A）。
  // Crop from pixels decoded once per screenshot instead of decoding the whole-page PNG per part;
  // the output is byte-identical to the PNG-input path (INV-SHARP-PIPELINE-PARITY-001 Layer A).
  const decoded = await decodeScreenshotOnce(fullScreenshot);
  if (decoded !== null) {
    const region = clampExtractRegion(boundingBox, decoded.width, decoded.height);
    const png = await sharp(decoded.data, {
      raw: { width: decoded.width, height: decoded.height, channels: decoded.channels },
    })
      .extract(region)
      .resize(cropSize, cropSize, { fit: "cover", kernel: "cubic" })
      .removeAlpha()
      .toColorspace("srgb")
      .png()
      .toBuffer();
    const patched = replacePngPhys(png, decoded.phys);
    if (patched !== null) return patched;
  }

  const metadata = await sharp(fullScreenshot).metadata();
  const imgWidth = metadata.width ?? 0;
  const imgHeight = metadata.height ?? 0;

  // クロップ領域を画像範囲内にクランプ / Clamp crop region within image bounds
  const { left, top, width, height } = clampExtractRegion(boundingBox, imgWidth, imgHeight);

  return sharp(fullScreenshot)
    .extract({ left, top, width, height })
    .resize(cropSize, cropSize, { fit: "cover", kernel: "cubic" })
    .removeAlpha()
    .toColorspace("srgb")
    .toBuffer();
}

/** 一度だけ decode したスクリーンショット / A screenshot decoded once */
export interface DecodedScreenshot {
  data: Buffer;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  /** 入力 PNG の pHYs chunk の中身（9 byte）/ Payload of the input PNG's pHYs chunk (9 bytes) */
  phys: Buffer;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * PNG の IDAT より前の chunk を読む。形式が違えば null。
 * Reads the chunks before IDAT; null when the buffer is not a well-formed PNG.
 */
function pngHeaderChunks(
  png: Buffer
): Array<{ type: string; offset: number; length: number }> | null {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const out: Array<{ type: string; offset: number; length: number }> = [];
  let offset = 8;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("latin1", offset + 4, offset + 8);
    if (offset + 12 + length > png.length) return null;
    if (type === "IDAT") return out;
    out.push({ type, offset, length });
    offset += 12 + length;
  }
  return null;
}

/**
 * 出力 PNG の pHYs chunk の中身を差し替える（CRC も計算し直す）。PNG 入力の経路は入力の解像度を
 * そのまま書くが、生画素からの経路は libvips の既定値を書く。違いはこの 9 byte だけ。
 * Replaces the payload of the output's pHYs chunk (recomputing the CRC). The PNG-input path writes
 * the input's resolution, the raw path writes libvips' default; these 9 bytes are the only difference.
 */
function replacePngPhys(png: Buffer, phys: Buffer): Buffer | null {
  const chunks = pngHeaderChunks(png);
  const chunk = chunks?.find((c) => c.type === "pHYs" && c.length === 9);
  if (!chunk) return null;
  const out = Buffer.from(png);
  phys.copy(out, chunk.offset + 8);
  out.writeUInt32BE(
    zlib.crc32(out.subarray(chunk.offset + 4, chunk.offset + 8 + 9)),
    chunk.offset + 17
  );
  return out;
}

/** スクリーンショットごとの decode 結果（Buffer が解放されれば消える）/ Per-screenshot decode, dropped with the Buffer */
const decodedScreenshots = new WeakMap<Buffer, Promise<DecodedScreenshot | null>>();

let noPhysOutputPhys: Promise<Buffer | null> | null = null;

/**
 * pHYs の無い PNG（Chromium のスクリーンショット）を PNG 入力の経路に通したとき出力に書かれる pHYs
 * の中身。1 × 1 の PNG から pHYs を外して実際に通して得る（libvips の既定値に追従する）。プロセスで 1 回。
 * The pHYs payload the PNG-input path writes for a PNG without pHYs (Chromium screenshots), found
 * by running a 1 × 1 PNG stripped of its pHYs through that path (follows libvips' default). Once
 * per process.
 */
function physForInputWithoutPhys(): Promise<Buffer | null> {
  noPhysOutputPhys ??= (async (): Promise<Buffer | null> => {
    try {
      const probe = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 1, g: 2, b: 3 } },
      })
        .png()
        .toBuffer();
      const chunks = pngHeaderChunks(probe);
      const phys = chunks?.find((c) => c.type === "pHYs");
      const stripped = phys
        ? Buffer.concat([
            probe.subarray(0, phys.offset),
            probe.subarray(phys.offset + 12 + phys.length),
          ])
        : probe;
      const out = await sharp(stripped)
        .extract({ left: 0, top: 0, width: 1, height: 1 })
        .resize(2, 2, { fit: "cover", kernel: "cubic" })
        .removeAlpha()
        .toColorspace("srgb")
        .toBuffer();
      const outPhys = pngHeaderChunks(out)?.find((c) => c.type === "pHYs" && c.length === 9);
      return outPhys ? Buffer.from(out.subarray(outPhys.offset + 8, outPhys.offset + 17)) : null;
    } catch {
      return null;
    }
  })();
  return noPhysOutputPhys;
}

/**
 * 出力に書く pHYs の中身を決める。IDAT 前の chunk が IHDR だけなら PNG 入力の経路が書く既定値、
 * IHDR + pHYs ならその中身。それ以外は null（従来の経路を使う）。
 * The pHYs payload to write: the PNG-input path's default when only IHDR precedes IDAT, the
 * input's own payload for IHDR + pHYs, otherwise null (use the usual path).
 */
async function outputPhysFor(png: Buffer): Promise<Buffer | null> {
  const chunks = pngHeaderChunks(png);
  if (!chunks || chunks[0]?.type !== "IHDR") return null;
  if (chunks.length === 1) return physForInputWithoutPhys();
  const phys = chunks[1]!;
  if (chunks.length !== 2 || phys.type !== "pHYs" || phys.length !== 9) return null;
  return Buffer.from(png.subarray(phys.offset + 8, phys.offset + 17));
}

/**
 * 1 回だけ decode する経路の画素数の上限（24 MP）。超える画像は従来どおりパーツごとに decode する
 * （生画素を抽出の間ずっと持たない。1280 × 20000 で約 +107 MB になっていた、TDA M-1）。
 * Pixel cap (24 MP) for the decode-once path; larger images keep the per-part decode, so raw
 * pixels are not held for the whole extraction (1280 × 20000 cost about +107 MB, TDA M-1).
 */
export const CROP_DECODE_ONCE_MAX_PIXELS = 24_000_000;

/**
 * IHDR が 1 回だけ decode する経路の条件を満たすか: ビット深度 8 で、画素数が上限以下（TDA L-1・M-1）。
 * Whether the IHDR qualifies for the decode-once path: bit depth 8 and at most the pixel cap.
 */
function ihdrQualifies(png: Buffer): boolean {
  // IHDR の中身は署名 8 byte + 長さ 4 + 種類 4 の後: 幅 4・高さ 4・ビット深度 1
  // IHDR data follows the 8-byte signature and the 4-byte length and type: width, height, bit depth
  if (png.length < 25) return false;
  const pixels = png.readUInt32BE(16) * png.readUInt32BE(20);
  return png[24] === 8 && pixels <= CROP_DECODE_ONCE_MAX_PIXELS;
}

/** 切り抜き用に生画素へ decode する（使えない PNG は null）/ Decodes to raw pixels for crops */
async function decodeForCrops(png: Buffer): Promise<DecodedScreenshot | null> {
  if (!ihdrQualifies(png)) return null;
  const phys = await outputPhysFor(png);
  if (phys === null) return null;
  try {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const channels = info.channels;
    if (channels !== 1 && channels !== 2 && channels !== 3 && channels !== 4) return null;
    return { data, width: info.width, height: info.height, channels, phys };
  } catch {
    return null;
  }
}

/**
 * スクリーンショットを一度だけ生画素へ decode する。IDAT より前の chunk が IHDR だけか IHDR と pHYs
 * だけの PNG に限る（他の chunk があると PNG 入力の経路と出力が変わりうるので、従来の経路を使う）。
 * Decodes the screenshot to raw pixels once. Only PNGs whose chunks before IDAT are IHDR alone or
 * IHDR and pHYs qualify; anything else uses the usual path, whose output could otherwise differ.
 */
export function decodeScreenshotOnce(png: Buffer): Promise<DecodedScreenshot | null> {
  const cached = decodedScreenshots.get(png);
  if (cached) return cached;
  const pending = decodeForCrops(png);
  decodedScreenshots.set(png, pending);
  return pending;
}

/**
 * 画像バッファからビジュアルシグネチャ（SHA-256）を生成する
 * Compute visual signature (SHA-256) from image buffer
 *
 * @param imageBuffer - 画像バッファ / Image buffer
 * @returns SHA-256ハッシュ文字列（64文字hex） / SHA-256 hash string (64 char hex)
 */
export function computeVisualSignature(imageBuffer: Buffer): string {
  return createHash("sha256").update(imageBuffer).digest("hex");
}

/**
 * 要素がロゴかどうかを判定する
 * Determine if element is a logo
 *
 * header内の SVG で .logo / [class*="logo"] クラスを持つ場合にtrue。
 * True when an SVG or element with .logo / [class*="logo"] class is inside a header.
 *
 * @param element - DOM要素 / DOM element
 * @returns ロゴかどうか / Whether the element is a logo
 */
export function isLogoElement(element: Element): boolean {
  // header内でない場合はロゴではない / Not a logo if not inside header
  const header = element.closest("header");
  if (!header) {
    return false;
  }

  // SVGタグ + logoクラスパターン / SVG tag + logo class pattern
  const tagName = element.tagName.toLowerCase();

  // SVG要素のclassNameはSVGAnimatedString（stringではない）ため、
  // getAttribute('class') を使用する
  // SVG element className is SVGAnimatedString (not a string),
  // so use getAttribute('class') instead
  const classString = element.getAttribute("class") ?? "";

  const hasLogoClass = /\blogo\b/i.test(classString) || classString.toLowerCase().includes("logo");

  if (tagName === "svg" && hasLogoClass) {
    return true;
  }

  // SVG以外でもlogoクラスを持つ場合 / Non-SVG elements with logo class
  if (hasLogoClass) {
    return true;
  }

  return false;
}

// ============================================================================
// Internal Functions / 内部関数
// ============================================================================

/**
 * インタラクション情報を抽出する
 * Extract interaction information from element
 */
function extractInteractionInfo(
  element: Element,
  computedStyles: Record<string, string>
): InteractionInfo {
  const tagName = element.tagName.toLowerCase();
  const isInteractive = ["button", "a", "input", "select", "textarea"].includes(tagName);

  const transitionValue = computedStyles["transition"] ?? "";
  const hasTransition = transitionValue !== "" && transitionValue !== "none";

  return {
    hasHover: isInteractive,
    hasFocus: isInteractive,
    hasActive: isInteractive,
    hasTransition,
    ...(hasTransition && transitionValue ? { transitionDuration: transitionValue } : {}),
  };
}

/**
 * パーツサブタイプを推定する
 * Infer part subtype from element attributes and classes
 */
function inferPartSubtype(partType: PartType, element: Element): string | null {
  const classList = element.getAttribute("class") ?? "";

  switch (partType) {
    case "button": {
      if (/\bprimary\b/i.test(classList)) return "primary_button";
      if (/\bsecondary\b/i.test(classList)) return "secondary_button";
      if (/\bicon\b/i.test(classList)) return "icon_button";
      if (/\bghost\b/i.test(classList)) return "ghost_button";
      const typeAttr = element.getAttribute("type");
      if (typeAttr === "submit") return "submit_button";
      return null;
    }
    case "input": {
      const typeAttr = element.getAttribute("type") ?? "text";
      return `${typeAttr}_input`;
    }
    case "heading": {
      const tagName = element.tagName.toLowerCase();
      return tagName; // h1, h2, h3, etc.
    }
    case "image": {
      if (element.getAttribute("loading") === "lazy") return "lazy_image";
      return null;
    }
    default:
      return null;
  }
}

/**
 * パーツタグを生成する
 * Generate tags for a part
 */
function generatePartTags(partType: PartType, element: Element, cssClasses: string[]): string[] {
  const tags: string[] = [partType];
  const tagName = element.tagName.toLowerCase();

  if (tagName !== partType) {
    tags.push(tagName);
  }

  // 主要なCSSフレームワーク用クラスからタグを生成
  for (const cls of cssClasses) {
    if (/^(btn|cta|card|badge|chip|nav|hero|avatar)/i.test(cls)) {
      tags.push(cls.toLowerCase());
    }
  }

  return [...new Set(tags)];
}
