// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 動きの証拠の判定（ADR-0057 Amendment 5、`results.motion.motionEvidence`）。Phase 0 の記録（hook）と、時間をおいた
 * 画面の差分（画素）を合わせて、動きの見え方を 1 つの判定にする。分析の手がかりで、安全の判断には使わない
 * （ページは記録も画素も作れる）。保存しない。
 * Motion evidence (ADR-0057 Amendment 5, `results.motion.motionEvidence`): combines the Phase 0 record (hook)
 * with the timed frame-diff (pixels) into one verdict. A hint for analysis, never a safety decision (a page can
 * forge both). Not persisted.
 *
 * @module services/motion/live-motion-evidence
 */
import type { LiveMotionSummary } from "./live-motion-capture";
import type { LiveMotionFrameDiff } from "./live-motion-frame-diff";

/**
 * 動き続けているとみなす requestAnimationFrame の回数（毎秒）。描画のループは 60 前後、何もしないページは 0 に近い。
 * rAF calls per second taken as a running loop; a render loop runs near 60, an idle page near 0.
 */
export const MOTION_EVIDENCE_RAF_ACTIVE_PER_SECOND = 10;

export const MOTION_EVIDENCE_VERDICTS = [
  "corroborated",
  "hook_only",
  "pixels_only",
  "none",
  "not_observable",
] as const;
export type MotionEvidenceVerdict = (typeof MOTION_EVIDENCE_VERDICTS)[number];

/** 判定の結果 / The evidence */
export interface MotionEvidence {
  /** 画素: 変化した / 変化しなかった / 撮れなかった / Pixels: changed, unchanged or not captured */
  pixels: "changed" | "unchanged" | "not_captured";
  /** hook が示したもの / What the hook recorded */
  hook: {
    /** CSS の keyframes / WAAPI が動いている / CSS keyframes or WAAPI running */
    css: boolean;
    /** rAF のループが動いている / An rAF loop is running */
    raf: boolean;
    /** 再生中の video がある / A video is playing */
    video: boolean;
    /** canvas がある / A canvas exists */
    canvas: boolean;
    /** 見つかった動きのライブラリ / Motion libraries found */
    libraries: string[];
  };
  verdict: MotionEvidenceVerdict;
}

const NO_HOOK: MotionEvidence["hook"] = {
  css: false,
  raf: false,
  video: false,
  canvas: false,
  libraries: [],
};

function hookOf(live: LiveMotionSummary | undefined): MotionEvidence["hook"] {
  if (live === undefined) return { ...NO_HOOK, libraries: [] };
  return {
    css: live.behaviour.runningAnimations > 0,
    raf: live.behaviour.rafPerSecond >= MOTION_EVIDENCE_RAF_ACTIVE_PER_SECOND,
    video: live.playingVideos > 0,
    canvas: live.canvases > 0,
    libraries: live.libraries.map((l) => l.id),
  };
}

function pixelsOf(frameDiff: LiveMotionFrameDiff | undefined): MotionEvidence["pixels"] {
  if (frameDiff === undefined) return "not_captured";
  return frameDiff.changed ? "changed" : "unchanged";
}

/**
 * この環境では画素で確かめられないか: 記録が無く画素も変わらない、hook が壊された、headless では WebGL が見えない、canvas や WebGL を
 * hook が示すのに画面を撮れなかった、WebGL を求めたのにこの host に WebGL が無い（`REFTRIX_SOFTWARE_WEBGL=off` の
 * GPU の無い host など、画面は空白で「変化なし」になる）。
 * Whether pixels cannot confirm motion here: no record and no changed pixels; the hook was tampered with; WebGL is not observable headless; the
 * hook shows a canvas or WebGL but no frames were captured; WebGL was requested but this host has none (e.g.
 * `REFTRIX_SOFTWARE_WEBGL=off` on a GPU-less host, where the screen stays blank and reads as unchanged).
 */
function notObservable(
  live: LiveMotionSummary | undefined,
  pixels: MotionEvidence["pixels"],
  hook: MotionEvidence["hook"]
): boolean {
  // 記録が無いのに画素も変わらなければ、動きが無いとは言えない（TDA M-3 on #374）
  // Without a record, unchanged pixels cannot claim "no motion" (TDA M-3 on #374)
  if (live === undefined) return pixels !== "changed";
  if (!live.hookIntact || live.webgl.notObservableHeadless) return true;
  const wantsGl = live.webgl.contextsRequested > 0;
  if (pixels === "not_captured" && (hook.canvas || hook.raf || wantsGl)) return true;
  return pixels === "unchanged" && wantsGl && live.webgl.reasons.includes("webgl_unavailable");
}

/**
 * hook の記録と画素の差分から判定を作る。どちらも無ければ undefined（項目を作らない）。
 * Builds the evidence from the hook record and the pixel diff; undefined when neither exists (no field).
 */
export function buildMotionEvidence(
  live: LiveMotionSummary | undefined,
  frameDiff: LiveMotionFrameDiff | undefined
): MotionEvidence | undefined {
  if (live === undefined && frameDiff === undefined) return undefined;
  const hook = hookOf(live);
  const pixels = pixelsOf(frameDiff);
  const hookAny = hook.css || hook.raf || hook.video || hook.libraries.length > 0;
  let verdict: MotionEvidenceVerdict;
  if (notObservable(live, pixels, hook)) verdict = "not_observable";
  else if (pixels === "changed") verdict = hookAny ? "corroborated" : "pixels_only";
  else verdict = hookAny ? "hook_only" : "none";
  return { pixels, hook, verdict };
}
