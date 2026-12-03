// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Timed frame-diff / 時間をおいた画面の差分（ADR-0057 Amendment 3）
 *
 * Phase 0 の取り込みの終わりに、ビューポートのスクリーンショットを時間をおいて 3 枚撮り、Sharp で
 * 小さく縮めて Pixelmatch で隣り合う 2 組を比べる。「時間とともに画面が変わったか」を、変化した画素の
 * 割合と、変化した領域の bbox（ビューポートの CSS px）として返す。URL・画素データ・画像は持たない。
 *
 * - 撮るのはビューポートだけ（fullPage ではない）。スクロールしない。撮影・アニメーションの停止/再開・
 *   セクションの実測が終わった後で呼ぶ（止めたアニメーションのままでは差が出ない）。
 * - 1 枚撮るごとに縮めた RGBA に変換し、撮った画像のバッファはその場で手放す（保持するのは幅 480px 以下の
 *   3 枚だけ）。
 * - 上限時間（1.5 秒）は Node 側で掛ける。どの失敗・時間切れ・取り込みの締め切り不足も null（fail-open）で、
 *   取り込みは止めない。
 * - 「変化なし」は「動きが無い」ではない: スクロールで始まる動き、操作で始まる動き、止まっている video、
 *   撮った時間より遅い動きは差として見えない。
 *
 * After the ingest's other captures, takes three viewport screenshots spaced in time, shrinks them
 * with Sharp and compares the two adjacent pairs with Pixelmatch. Returns whether the screen changed
 * over time as a changed-pixel ratio and the bbox of the changed region (viewport CSS px). It carries no
 * URL, pixel data or image. Only the viewport is shot (no fullPage, no scrolling), after the other
 * captures have finished and animations resumed. Each shot is converted to a small RGBA frame at once
 * and the full-size buffer is dropped (only three frames of at most 480 px width are kept). The 1.5 s
 * budget is enforced on the Node side; any failure, timeout or lack of ingest-deadline time yields
 * null (fail-open) and never stops the ingest. "No change" does not mean "no motion": scroll-driven or
 * interaction-driven motion, a paused video, or motion slower than the sampled time is not visible as a
 * difference.
 *
 * @module services/motion/live-motion-frame-diff
 */

import type { Page } from "playwright";
import pixelmatch from "pixelmatch";
import sharp from "../../utils/sharp-safe";
import { logger } from "../../utils/logger";
import { settleWithin } from "./live-motion-capture";

// =============================================
// 定数 / Constants
// =============================================

/** 撮る枚数 / Number of shots */
export const FRAME_DIFF_FRAME_COUNT = 3;

/** 撮影の間に置く時間（ms）/ Wait between shots (ms) */
export const FRAME_DIFF_INTERVAL_MS = 300;

/** 上限時間（ms、撮影と変換と比較の合計）/ Time budget (ms, shots plus decode plus compare) */
export const FRAME_DIFF_TIMEOUT_MS = 1_500;

/**
 * 取り込みの締め切りの手前に残す余裕（ms）。これを差し引いた残りが、撮影の間の待ちより短ければ撮らない。
 * Margin kept before the ingest deadline; nothing is shot when what remains cannot cover the waits.
 */
export const FRAME_DIFF_DEADLINE_MARGIN_MS = 5_000;

/** 比較する画像の幅の上限（px）/ Max width of the compared image (px) */
export const FRAME_DIFF_COMPARE_MAX_WIDTH = 480;

/** 変化したと言う画素の割合の下限 / Ratio of changed pixels from which the screen counts as changed */
export const FRAME_DIFF_CHANGED_RATIO_THRESHOLD = 0.0005;

/** Pixelmatch の閾値（0-1）/ Pixelmatch threshold (0-1) */
const PIXELMATCH_THRESHOLD = 0.1;

/** スクリーンショットの JPEG 品質（同じ画面は同じバイト列になる）/ Screenshot JPEG quality */
const SHOT_JPEG_QUALITY = 50;

// =============================================
// 型 / Types
// =============================================

/** 縮めた RGBA の画像 / A shrunken RGBA image */
export interface RawFrame {
  data: Buffer;
  width: number;
  height: number;
}

/** 変化した領域（比較した画像の px）/ Changed region (compared-image px) */
interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 2 枚の比較結果 / Result of comparing two frames */
export interface FrameDiffPair {
  changedPixels: number;
  bbox: PixelBox | null;
}

/** ジョブの結果に載せる frame-diff / The frame-diff carried in the job result */
export interface LiveMotionFrameDiff {
  /** 撮った枚数 / Shots taken */
  frames: number;
  /** 撮影の間に置いた時間（ms）/ Wait between shots (ms) */
  intervalMs: number;
  /** 撮影から比較までに実際にかかった時間（ms）/ Actual time spent (ms) */
  elapsedMs: number;
  /** 撮ったビューポートの大きさ（CSS px）/ Viewport size shot (CSS px) */
  viewport: { width: number; height: number };
  /** 隣り合う組の最大の変化の割合（0-1）/ Largest changed ratio over the adjacent pairs (0-1) */
  changedRatio: number;
  /** 割合が閾値以上か / Whether the ratio reaches the threshold */
  changed: boolean;
  /** 変化した領域の和（ビューポートの CSS px）。変化なしは null / Union of changed regions; null if unchanged */
  bbox: PixelBox | null;
}

/** 集めるオプション / Options */
export interface FrameDiffOptions {
  /** 取り込みの締め切り（epoch ms）/ Ingest deadline (epoch ms) */
  deadlineAt?: number;
  /** 上限時間（既定 1.5 秒）/ Time budget (default 1.5 s) */
  timeoutMs?: number;
  /** 撮影の間（既定 300ms）/ Wait between shots (default 300 ms) */
  intervalMs?: number;
}

// =============================================
// 比較 / Compare
// =============================================

/**
 * 同じ大きさの 2 枚を比べる。大きさが違うときは変化なし（例外は投げない）。
 * Compares two same-size frames; differing sizes yield no change (never throws).
 */
export function diffRawFrames(a: RawFrame, b: RawFrame): FrameDiffPair {
  if (a.width !== b.width || a.height !== b.height || a.width <= 0 || a.height <= 0) {
    return { changedPixels: 0, bbox: null };
  }
  const { width, height } = a;
  const mask = Buffer.alloc(width * height * 4);
  const changedPixels = pixelmatch(a.data, b.data, mask, width, height, {
    threshold: PIXELMATCH_THRESHOLD,
    diffMask: true,
  });
  return { changedPixels, bbox: changedPixels === 0 ? null : maskBox(mask, width, height) };
}

/** マスクの alpha が立っている画素を囲む最小の箱。無ければ null / Tight box around the mask's drawn pixels; null if none */
function maskBox(mask: Buffer, width: number, height: number): PixelBox | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((mask[(y * width + x) * 4 + 3] ?? 0) === 0) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** 有限な非負の数だけを通す / Passes only finite non-negative numbers */
function finiteOrZero(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 要約に必要な、撮影ごとの条件 / Per-run context the summary needs */
export interface FrameDiffContext {
  comparedWidth: number;
  comparedHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  elapsedMs: number;
  intervalMs: number;
}

/**
 * 組の結果をジョブの結果の形にまとめる。割合は最大の組、bbox は変化した組の和を、ビューポートの
 * CSS px に直す。閾値未満は changed=false で bbox を持たない（割合は生の値のまま残す）。
 * Folds the pair results into the job-result shape: the largest ratio, and the union bbox of changed
 * pairs scaled to viewport CSS px. Below the threshold: changed=false, no bbox (the raw ratio stays).
 */
export function summarizeFrameDiffPairs(
  pairs: readonly FrameDiffPair[],
  ctx: FrameDiffContext
): LiveMotionFrameDiff {
  const comparedPixels = finiteOrZero(ctx.comparedWidth) * finiteOrZero(ctx.comparedHeight);
  const changedRatio = largestChangedRatio(pairs, comparedPixels);
  const changed = changedRatio >= FRAME_DIFF_CHANGED_RATIO_THRESHOLD;
  const viewportWidth = finiteOrZero(ctx.viewportWidth);
  const viewportHeight = finiteOrZero(ctx.viewportHeight);
  return {
    frames: FRAME_DIFF_FRAME_COUNT,
    intervalMs: Math.round(finiteOrZero(ctx.intervalMs)),
    elapsedMs: Math.round(finiteOrZero(ctx.elapsedMs)),
    viewport: { width: Math.round(viewportWidth), height: Math.round(viewportHeight) },
    changedRatio,
    changed,
    bbox: changed ? scaleToViewport(unionBox(pairs), ctx) : null,
  };
}

/** 組ごとの変化の割合の最大（0-1、小数 6 桁）/ Largest changed ratio over the pairs (0-1, 6 decimals) */
function largestChangedRatio(pairs: readonly FrameDiffPair[], comparedPixels: number): number {
  if (comparedPixels <= 0) return 0;
  const largest = Math.max(0, ...pairs.map((p) => finiteOrZero(p.changedPixels) / comparedPixels));
  return Math.min(1, Math.round(largest * 1e6) / 1e6);
}

/** 変化した領域の和（比較した画像の px）。無ければ null / Union of the changed regions; null if none */
function unionBox(pairs: readonly FrameDiffPair[]): PixelBox | null {
  const boxes = pairs.flatMap((p) => (p.bbox ? [p.bbox] : []));
  if (boxes.length === 0) return null;
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.width));
  const maxY = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** 比較した画像の px をビューポートの CSS px に直す（範囲内に収める）/ Scales to viewport CSS px, clamped */
function scaleToViewport(box: PixelBox | null, ctx: FrameDiffContext): PixelBox | null {
  const comparedWidth = finiteOrZero(ctx.comparedWidth);
  const comparedHeight = finiteOrZero(ctx.comparedHeight);
  if (box === null || comparedWidth <= 0 || comparedHeight <= 0) return null;
  const viewportWidth = finiteOrZero(ctx.viewportWidth);
  const viewportHeight = finiteOrZero(ctx.viewportHeight);
  const sx = viewportWidth / comparedWidth;
  const sy = viewportHeight / comparedHeight;
  const x = Math.max(0, Math.floor(box.x * sx));
  const y = Math.max(0, Math.floor(box.y * sy));
  return {
    x,
    y,
    width: Math.max(0, Math.min(viewportWidth, Math.ceil((box.x + box.width) * sx)) - x),
    height: Math.max(0, Math.min(viewportHeight, Math.ceil((box.y + box.height) * sy)) - y),
  };
}

// =============================================
// 撮る / Capture
// =============================================

/** 撮った画像を縮めた RGBA にする。元の画像のバッファはここで手放す / Shrinks a shot; the full-size buffer is dropped */
async function toRawFrame(
  shot: Buffer
): Promise<{ frame: RawFrame; originalWidth: number; originalHeight: number }> {
  const image = sharp(shot);
  const meta = await image.metadata();
  const { data, info } = await image
    .resize({ width: FRAME_DIFF_COMPARE_MAX_WIDTH, withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    frame: { data, width: info.width, height: info.height },
    originalWidth: meta.width ?? info.width,
    originalHeight: meta.height ?? info.height,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 時間切れの後に撮影を続けないための印 / Flag so a timed-out run stops shooting */
interface RunState {
  aborted: boolean;
}

async function runFrameDiff(
  page: Page,
  endAt: number,
  intervalMs: number,
  run: RunState
): Promise<LiveMotionFrameDiff | null> {
  const startedAt = Date.now();
  const frames: RawFrame[] = [];
  let viewportWidth = 0;
  let viewportHeight = 0;
  for (let i = 0; i < FRAME_DIFF_FRAME_COUNT; i += 1) {
    if (run.aborted) return null;
    const remaining = endAt - Date.now();
    if (remaining <= 0) return null;
    // ビューポートだけ（fullPage ではない）。Playwright の timeout も残りに合わせる
    // Viewport only (never fullPage); Playwright's own timeout follows the remaining budget
    let shot: Buffer | null = await page.screenshot({
      type: "jpeg",
      quality: SHOT_JPEG_QUALITY,
      fullPage: false,
      timeout: remaining,
    });
    const decoded = await toRawFrame(shot);
    shot = null; // 撮った画像はここで手放す / drop the full-size shot at once
    frames.push(decoded.frame);
    viewportWidth = decoded.originalWidth;
    viewportHeight = decoded.originalHeight;
    if (i < FRAME_DIFF_FRAME_COUNT - 1) await sleep(Math.min(intervalMs, endAt - Date.now()));
  }
  const pairs: FrameDiffPair[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    pairs.push(diffRawFrames(frames[i - 1] as RawFrame, frames[i] as RawFrame));
  }
  const first = frames[0] as RawFrame;
  const summary = summarizeFrameDiffPairs(pairs, {
    comparedWidth: first.width,
    comparedHeight: first.height,
    viewportWidth,
    viewportHeight,
    elapsedMs: Date.now() - startedAt,
    intervalMs,
  });
  frames.length = 0; // 縮めた画像も手放す / drop the shrunken frames too
  return summary;
}

/**
 * ビューポートを時間をおいて 3 枚撮り、変化を要約する。時間が足りない・失敗・時間切れ・検証に落ちた
 * ときは null と logger.warn（fail-open）。
 * Shoots the viewport three times over time and summarizes the change. Null with a logger.warn on
 * too little time, failure or timeout (fail-open).
 */
export async function captureFrameDiff(
  page: Page,
  options: FrameDiffOptions = {}
): Promise<LiveMotionFrameDiff | null> {
  const timeoutMs = options.timeoutMs ?? FRAME_DIFF_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? FRAME_DIFF_INTERVAL_MS;
  const budgetMs =
    options.deadlineAt === undefined
      ? timeoutMs
      : Math.min(timeoutMs, options.deadlineAt - Date.now() - FRAME_DIFF_DEADLINE_MARGIN_MS);
  if (budgetMs <= intervalMs * (FRAME_DIFF_FRAME_COUNT - 1)) {
    logger.warn("[FrameDiff] No time left before the ingest deadline; frame-diff not captured");
    return null;
  }
  const run: RunState = { aborted: false };
  const outcome = await settleWithin(
    runFrameDiff(page, Date.now() + budgetMs, intervalMs, run),
    budgetMs
  );
  if ("error" in outcome) {
    run.aborted = true;
    logger.warn("[FrameDiff] Capture failed; continuing without frame-diff", {
      error: outcome.error.slice(0, 300),
    });
    return null;
  }
  if (outcome.value === null) {
    logger.warn("[FrameDiff] Capture ran out of time; continuing without frame-diff");
    return null;
  }
  logger.info("[FrameDiff] Captured", {
    changed: outcome.value.changed,
    changedRatio: outcome.value.changedRatio,
    elapsedMs: outcome.value.elapsedMs,
  });
  return outcome.value;
}
