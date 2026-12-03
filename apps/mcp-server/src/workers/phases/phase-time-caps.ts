// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Per-phase time caps of the page.analyze pipeline (imports only leaf tables: the vision timeout
 * table, the Ollama retry policy and the vision adapter defaults; none imports the worker).
 * page.analyze パイプラインの段ごとの時間上限（import は葉の表だけ: Vision のタイムアウト表、Ollama の
 * リトライ方針、Vision adapter の既定値。どれも worker を import し返さない）。
 *
 * A cap is the longest stretch a phase can run between two progress marks (one call or one attempt),
 * NOT the phase total: a phase that makes many calls marks progress between them. The standing test
 * INV-WORKER-PROGRESS-WATCHDOG-001 checks that the progress watchdog (`PROGRESS_WATCHDOG_MS`, 30 min)
 * is longer than every cap, so a phase that is still inside its own cap is never failed as stalled.
 * Kept apart from `types.ts` to avoid an import cycle with the phases.
 * 上限は段の合計ではなく、2 つの進捗の記録の間に段が走りうる最長（1 回の呼び出し、または 1 回の試行）。
 * 呼び出しを繰り返す段はその間に進捗を記録する。常設テスト INV-WORKER-PROGRESS-WATCHDOG-001 は進捗の
 * watchdog（`PROGRESS_WATCHDOG_MS`、30 分）がどの上限よりも長いことを確かめる（自分の上限内の段を停止
 * 扱いにしない）。`types.ts` と各段の import 循環を避けるため分けている。
 *
 * @module workers/phases/phase-time-caps
 */

import { OLLAMA_VISION_MAX_RETRY_BACKOFF_MS } from "../../services/vision/ollama-retry-policy";
import { VisionTimeouts } from "../../services/vision/timeout-calculator";
import { DEFAULT_CONFIG as VISION_ADAPTER_DEFAULTS } from "../../services/vision-adapter/llama-vision.types";

/**
 * Phase 1: worst case of the section-boundary detection, which starts with its own progress mark
 * (layout-handler `markVisionProgress`): every attempt (1 + maxRetries) times out at the adapter's
 * request timeout, with the retry delay between them (4 × 60 s + 3 × 1 s = 243 s). The request
 * timeout covers the streamed body read too (the abort timer is cleared only after the stream is read).
 * Phase 1: セクション境界検出の最悪値。境界検出は自分の進捗の記録で始まる（layout-handler の
 * `markVisionProgress`）。全試行（1 + maxRetries）が adapter の request timeout で切れ、その間にリトライの
 * 待ちが入る（4 × 60 秒 + 3 × 1 秒 = 243 秒）。request timeout は stream の本文の読み取りも覆う（abort の
 * timer は stream を読み終えてから外す）。
 */
export const PHASE1_BOUNDARY_DETECTION_MAX_MS: number =
  (VISION_ADAPTER_DEFAULTS.maxRetries + 1) * VISION_ADAPTER_DEFAULTS.requestTimeout +
  VISION_ADAPTER_DEFAULTS.maxRetries * VISION_ADAPTER_DEFAULTS.retryDelay;

/**
 * Phase 1: the page Vision call, which starts with its own progress mark (layout-handler
 * `markVisionProgress`). It (its retries included) is raced against one overall timeout, the
 * `TimeoutCalculator` value, at most CPU_LARGE (20 min, layout-handler `analyzeWithTimeout`; the
 * worker passes no `visionTimeoutMs` override). Section-boundary detection after it is a separate
 * stretch ({@link PHASE1_BOUNDARY_DETECTION_MAX_MS}).
 * Phase 1: ページの Vision 呼び出し。自分の進捗の記録で始まる（layout-handler の `markVisionProgress`）。
 * リトライを含めて全体タイムアウト 1 つ（`TimeoutCalculator` の値、最大 CPU_LARGE の 20 分）と race する
 * （layout-handler の `analyzeWithTimeout`。worker は `visionTimeoutMs` を上書きしない）。その後の
 * セクション境界検出は別の区間（{@link PHASE1_BOUNDARY_DETECTION_MAX_MS}）。
 */
export const PHASE1_PAGE_VISION_CAP_MS: number = VisionTimeouts.CPU_LARGE;

/** Phase 2: upper bound of `motionOptions.timeout` (10 min) / Phase 2 の motion 検出の上限（10 分） */
export const MOTION_DETECTION_TIMEOUT_CAP_MS = 600000;

/**
 * Phase 2.5: per ATTEMPT, not per capture. Each Ollama attempt of a scroll capture marks progress
 * when it starts (`onAttempt`), so the longest stretch is one attempt (at most CPU_LARGE, 20 min)
 * plus the backoff before it (at most 20 s). A capture's whole retry chain (4 attempts + backoff)
 * may exceed the watchdog and that is fine.
 * Phase 2.5: 1 枚ごとではなく 1 回の試行ごと。スクロールの 1 枚の Ollama の各試行は開始時に進捗を記録
 * する（`onAttempt`）ので、最長は 1 回の試行（最大 CPU_LARGE の 20 分）とその前のバックオフ（最大 20 秒）。
 * 1 枚のリトライ連鎖全体（4 回の試行 + バックオフ）は watchdog を超えてよい。
 */
export const PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS: number =
  VisionTimeouts.CPU_LARGE + OLLAMA_VISION_MAX_RETRY_BACKOFF_MS;

/**
 * Phase 5: default timeout of the visual embedding child (10 min; `PHASE5_VISUAL_TIMEOUT_MS` overrides it).
 * Phase 5: visual embedding 子プロセスの既定タイムアウト（10 分、`PHASE5_VISUAL_TIMEOUT_MS` で上書き可）。
 */
export const PHASE5_VISUAL_CHILD_TIMEOUT_DEFAULT_MS = 600_000;
