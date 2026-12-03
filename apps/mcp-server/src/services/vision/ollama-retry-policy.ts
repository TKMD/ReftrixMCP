// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Default retry policy of `OllamaVisionClient` (imports nothing, so the worker's phase caps can read it).
 * `OllamaVisionClient` の既定のリトライ方針（何も import しないので、worker の段の上限から読める）。
 *
 * @module services/vision/ollama-retry-policy
 */

/** Retries after the first attempt (4 attempts in total) / 最初の試行の後のリトライ回数（計 4 回） */
export const OLLAMA_VISION_MAX_RETRIES = 3;

/**
 * Base of the exponential backoff between attempts: 5 s → 10 s → 20 s (lets GPU VRAM recover).
 * 試行の間の指数バックオフの基準: 5 秒 → 10 秒 → 20 秒（GPU VRAM の回復を待つ）。
 */
export const OLLAMA_VISION_RETRY_BASE_DELAY_MS = 5000;

/** Backoff before retry `attempt` (0-based) / `attempt` 回目（0 起点）のリトライ前の待ち */
export function ollamaVisionRetryDelayMs(attempt: number): number {
  return OLLAMA_VISION_RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
}

/**
 * Longest backoff of the default policy (before the last retry: 20 s). With per-attempt progress the
 * idle gap of one Vision call is at most this plus one attempt's timeout.
 * 既定の方針で最長のバックオフ（最後のリトライの前、20 秒）。試行ごとに進捗を記録すると、1 回の Vision
 * 呼び出しで進捗の無い間は最大でこれと 1 回の試行のタイムアウトの和になる。
 */
export const OLLAMA_VISION_MAX_RETRY_BACKOFF_MS = ollamaVisionRetryDelayMs(
  OLLAMA_VISION_MAX_RETRIES - 1
);
