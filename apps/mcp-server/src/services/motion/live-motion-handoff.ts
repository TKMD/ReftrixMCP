// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 の動きの記録を Phase 2 の WebGL 検出に渡す判断（ADR-0057 Amendment 1）。
 *
 * WebGL アニメーションの検出器（`WebGLAnimationDetectorService`）は DOM 上の `<canvas>` だけを
 * 見る。Phase 0 の記録が「canvas が無く、WebGL の context も要求されず、3D ライブラリも見えない」
 * ことを示しているなら、GPU 引数付きの専用ブラウザを起こしてもう一度ページを開いても、検出器は
 * 空の結果を返すだけで、時間（最大 90 秒の networkidle）とメモリを使うだけになる。そのため、
 * 次のすべてが確かめられたときだけ専用ブラウザでのアクセスを省く。1 つでも確かめられなければ
 * 従来どおりアクセスする。
 *
 * - 記録がある（集められなかったときは判断できない）
 * - hook が無傷（ページが記録を壊していない）
 * - DOM 上の canvas が 0（上限で一覧から落ちた分も含め `canvases.total`）
 * - WebGL の context の要求が 0（canvas・OffscreenCanvas を含む）、Worker への描画の移管が 0
 * - three / pixi のライブラリの印が無い（canvas を後から作るページ）
 * - Phase 0 の取り込み時の WebGL 判定が、WebGL・canvas・three.js のどれも見ていない
 *
 * 省くのは「無いと分かった」ときだけで、「見えなかった」ときは省かない。Phase 0 の記録を検出器の
 * `options.webglDetection` に渡す形にはしていない: 検出器の `detectedLibraries`（babylon.js、
 * a-frame、p5.js、playcanvas、phaser を含む）の方が記録のライブラリの一覧より広く、名前も違う
 * （`three.js` と `three`）ため、渡すと専用ブラウザで見えるものを減らす。
 *
 * Decides whether the Phase 0 live-motion record lets Phase 2 skip the dedicated WebGL-animation
 * browser visit (ADR-0057 Amendment 1). The detector only looks at DOM `<canvas>` elements, so when
 * the record proves no canvas, no WebGL request and no 3D library, a GPU-flag browser visit
 * (networkidle up to 90 s) would only return an empty result. The visit is skipped only when every
 * condition above is proven; whenever one is not, it visits as before. "Not seen" never skips; only
 * "proven absent" does. The record is deliberately NOT passed as the detector's
 * `options.webglDetection`: the detector's own `detectedLibraries` (babylon.js, a-frame, p5.js,
 * playcanvas, phaser, ...) are wider than the record's library list and named differently
 * (`three.js` vs `three`), so handing it over would make the dedicated browser report less.
 *
 * @module services/motion/live-motion-handoff
 */

import type { LiveMotionInventory, LiveMotionLibraryId } from "./live-motion-capture";
import type {
  WebGLAnimationFullResult,
  WebGLAnimationSummaryResult,
} from "../../tools/page/handlers/types";

/** 省くときの理由（結果と警告に載る）/ Reason carried in the result and the warning */
export const WEBGL_VISIT_SKIP_REASON = "phase0_no_canvas_no_webgl_request" as const;

/** 省いた理由の一覧（出力 schema の enum）/ All skip reasons (the output-schema enum) */
export const WEBGL_VISIT_SKIP_REASONS = [WEBGL_VISIT_SKIP_REASON] as const;

/** 警告の code / Warning code */
export const WEBGL_VISIT_SKIPPED_WARNING_CODE = "WEBGL_ANIMATION_VISIT_SKIPPED" as const;

/** 省かない理由 / Why the visit is not skipped */
export type WebGLVisitKeepReason =
  | "no_live_record"
  | "hook_not_intact"
  | "canvas_present"
  | "webgl_requested"
  | "rendering_in_worker"
  | "webgl_library"
  | "ingest_webgl_detected";

/** 判断 / Decision */
export type WebGLVisitDecision =
  | { skip: true; reason: typeof WEBGL_VISIT_SKIP_REASON }
  | { skip: false; reason: WebGLVisitKeepReason };

/** Phase 0 の取り込み時の WebGL 判定のうち、判断に使う項目 / The ingest check fields used here */
export interface IngestWebGLSignal {
  detected: boolean;
  canvasCount: number;
  threeJsDetected: boolean;
}

const WEBGL_LIBRARY_IDS: ReadonlySet<LiveMotionLibraryId> = new Set(["three", "pixi"]);

/** 記録そのものが示す、省かない理由（無ければ null）/ Why the record itself rules out skipping */
function recordKeepReason(record: LiveMotionInventory): WebGLVisitKeepReason | null {
  if (!record.hookIntact) return "hook_not_intact";
  if (record.canvases.total > 0) return "canvas_present";
  if (record.webgl.contextsRequested > 0) return "webgl_requested";
  if (record.webgl.transferredToOffscreen > 0) return "rendering_in_worker";
  if (record.libraries.some((l) => WEBGL_LIBRARY_IDS.has(l.id))) return "webgl_library";
  return null;
}

/** 取り込み時の WebGL 判定が示す、省かない理由（無ければ null）/ Why the ingest check rules out skipping */
function ingestKeepReason(
  ingestWebgl: IngestWebGLSignal | null | undefined
): WebGLVisitKeepReason | null {
  if (!ingestWebgl) return null;
  const sawSomething =
    ingestWebgl.detected || ingestWebgl.canvasCount > 0 || ingestWebgl.threeJsDetected;
  return sawSomething ? "ingest_webgl_detected" : null;
}

/**
 * 専用ブラウザでのアクセスを省けるかを決める。
 * Decides whether the dedicated browser visit can be skipped.
 */
export function decideWebGLAnimationVisit(
  liveMotion: LiveMotionInventory | null,
  ingestWebgl: IngestWebGLSignal | null | undefined
): WebGLVisitDecision {
  if (liveMotion === null) return { skip: false, reason: "no_live_record" };
  const keep = recordKeepReason(liveMotion) ?? ingestKeepReason(ingestWebgl);
  return keep === null
    ? { skip: true, reason: WEBGL_VISIT_SKIP_REASON }
    : { skip: false, reason: keep };
}

/**
 * アクセスを省いたときの結果。検出器が canvas を 1 つも見つけなかったときと同じ形にする
 * （件数はすべて 0、検出時間も 0）。
 * The result when the visit is skipped: the same shape as a detector run that found no canvas.
 */
export function createSkippedWebGLAnimationResult(): {
  webgl_animation_summary: WebGLAnimationSummaryResult;
  webgl_animations: WebGLAnimationFullResult;
} {
  return {
    webgl_animation_summary: {
      totalCanvasElements: 0,
      animatedCanvasCount: 0,
      detectedLibraries: [],
      totalPatterns: 0,
      detectionTimeMs: 0,
    },
    webgl_animations: {
      patterns: [],
      summary: {
        totalCanvasElements: 0,
        animatedCanvasCount: 0,
        detectedLibraries: [],
        totalPatterns: 0,
      },
      detectionTimeMs: 0,
    },
  };
}
