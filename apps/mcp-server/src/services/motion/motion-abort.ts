// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * motion 検出を途中で止めるための helper。Phase 2 は motionTimeout が切れたら abort し、
 * 検出は CSS 解析と各段（JS / WebGL / Vision）の前で確かめる。JS・WebGL・runtime の各段は abort で
 * context やブラウザを閉じ、保存の前と保存の 1 件ごとにも確かめる。締め切りの後も検出が裏で動き続け、
 * GPU 用の専用ブラウザを新しく起動し、結果を保存していた（#336 の監査 M-1、internal task 01a20e04）。
 * 保存を始める前に中断されれば保存しない。すでに始まった保存（JS のパターンの transaction、Embedding の
 * 生成、1 件の書き込み）は終わり、作られなかった JS の Embedding は後で backfill が埋める。
 * 中断は保存の失敗として記録しない（各 catch は {@link rethrowIfMotionAborted} で先に投げ直す）。
 *
 * Helpers to stop a motion detection midway. Phase 2 aborts when motionTimeout expires; the
 * detection checks before the CSS analysis and before each step (JS / WebGL / Vision). The JS,
 * WebGL and runtime steps close their context or browser on abort and also check before saving
 * and per saved item. Without them a timed-out detection kept running, could launch a new GPU
 * browser and saved its results (#336 audit M-1, internal task 01a20e04). Nothing is saved when
 * the abort comes before the save starts; a save already in progress (the JS pattern transaction,
 * the embedding generation, one write) completes, and JS embeddings it did not create are filled
 * later by the backfill. An abort is not logged as a save failure: each catch rethrows it first
 * via {@link rethrowIfMotionAborted}.
 *
 * 依存の無い helper なので services/motion に置き、tools/motion と tools/page の両方から使う。
 * Dependency-free, so it lives in services/motion and both tools/motion and tools/page use it.
 */

/** 中断されたときのエラー（固定文言）/ Thrown when the detection was aborted (fixed message). */
export class MotionDetectionAbortedError extends Error {
  constructor() {
    super("Motion detection was aborted");
    this.name = "MotionDetectionAbortedError";
  }
}

/** context の信号を取り出す / Reads the signal from a detection context. */
export function abortSignalOf(
  context: { abortSignal?: AbortSignal | undefined } | undefined
): AbortSignal | undefined {
  return context === undefined ? undefined : context.abortSignal;
}

/** signal が abort 済みなら投げる / Throws when the signal is already aborted. */
export function throwIfMotionAborted(
  source: AbortSignal | { abortSignal?: AbortSignal | undefined } | undefined
): void {
  const signal = source instanceof AbortSignal ? source : abortSignalOf(source);
  if (signal !== undefined && signal.aborted) {
    throw new MotionDetectionAbortedError();
  }
}

/**
 * abort されたら onAbort を 1 回呼ぶ。戻り値で購読をやめる。すでに abort 済みならすぐ呼ぶ。
 * Calls onAbort once when the signal aborts (immediately if it already has); returns a disposer.
 */
export function onMotionAbort(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (signal === undefined) return () => undefined;
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** 中断のエラーか / Whether the error is a motion-detection abort. */
export function isMotionAbortedError(error: unknown): error is MotionDetectionAbortedError {
  return error instanceof MotionDetectionAbortedError;
}

/**
 * 中断のエラーならそのまま投げ直す。保存の catch の先頭で呼び、中断を保存の失敗として記録しない。
 * Rethrows the error when it is an abort; call it first in a save's catch so an abort is not
 * logged as a save failure.
 */
export function rethrowIfMotionAborted(error: unknown): void {
  if (isMotionAbortedError(error)) {
    throw error;
  }
}
