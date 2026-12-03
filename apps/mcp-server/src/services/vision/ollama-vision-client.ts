// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * OllamaVisionClient - Vision API呼び出しの共通クライアント
 *
 * Phase 5 REFACTOR: MoodAnalyzerとBrandToneAnalyzerのOllama API呼び出しロジックを統合
 * Phase 1 完走保証: HardwareDetectorとTimeoutCalculatorによる動的タイムアウト対応
 *
 * 機能:
 * - Ollama Vision API呼び出し（タイムアウト付き）
 * - リトライロジック（指数バックオフ）
 * - 動的タイムアウト（GPU/CPUおよび画像サイズに基づく）
 * - 監査ログ
 * - 接続チェック
 *
 * 参照:
 * - apps/mcp-server/src/services/vision/mood.analyzer.ts
 * - apps/mcp-server/src/services/vision/brandtone.analyzer.ts
 * - apps/mcp-server/src/services/vision/hardware-detector.ts
 * - apps/mcp-server/src/services/vision/timeout-calculator.ts
 */

import { VisionAnalysisError } from "./vision.errors.js";
import { type HardwareInfo } from "./hardware-detector.js";
import { TimeoutCalculator } from "./timeout-calculator.js";
import { logger } from "../../utils/logger";
import { OLLAMA_VISION_MAX_RETRIES, ollamaVisionRetryDelayMs } from "./ollama-retry-policy.js";
import {
  isUndiciTimeoutError,
  OllamaStreamError,
  readOllamaGenerateStream,
} from "./ollama-generate-stream.js";

// =============================================================================
// 定数
// =============================================================================

/**
 * デフォルトタイムアウト（60秒）
 *
 * Vision分析は画像処理を含むため、30秒では不足する場合がある。
 * LlamaVisionAdapterと同じ60秒に設定。
 *
 * @see apps/mcp-server/src/services/vision/llama-vision.adapter.ts
 */
const DEFAULT_TIMEOUT_MS = 60000;

/**
 * デフォルトモデル
 */
const DEFAULT_MODEL = "llama3.2-vision";

/**
 * 最大リトライ回数（既定の方針は ollama-retry-policy.ts）
 * Max retries (the default policy lives in ollama-retry-policy.ts)
 */
const MAX_RETRIES = OLLAMA_VISION_MAX_RETRIES;

// =============================================================================
// 型定義
// =============================================================================

/**
 * HardwareDetectorインターフェース（動的タイムアウト用）
 */
export interface HardwareDetectorLike {
  detect(): Promise<HardwareInfo>;
  clearCache(): void;
}

/**
 * OllamaVisionClient設定
 */
export interface OllamaVisionClientConfig {
  /** Ollama API URL */
  ollamaUrl?: string | undefined;
  /** タイムアウト（ミリ秒） */
  timeout?: number | undefined;
  /** モデル名 */
  model?: string | undefined;
  /** リトライ有効化 */
  enableRetry?: boolean | undefined;
  /** 最大リトライ回数 */
  maxRetries?: number | undefined;
  /** HardwareDetector（動的タイムアウト用、Phase 1完走保証） */
  hardwareDetector?: HardwareDetectorLike | undefined;
}

/**
 * Per-call options of the dynamic-timeout calls.
 * 動的タイムアウトの呼び出しごとのオプション。
 */
export interface VisionCallOptions {
  /**
   * Called (fire-and-forget) at the start of every attempt, including retries. The page.analyze
   * worker records job progress here, so the progress watchdog sees one attempt, not the whole retry
   * chain (INV-WORKER-PROGRESS-WATCHDOG-001).
   * 各試行（リトライを含む）の開始時に呼ぶ（fire-and-forget）。page.analyze の worker はここで job の
   * 進捗を記録し、進捗 watchdog が見るのはリトライの連鎖全体ではなく 1 回の試行になる。
   */
  onAttempt?: (() => void) | undefined;
}

/** Run the per-attempt callback; it must never break the call / 試行ごとの callback を呼ぶ（失敗させない） */
function notifyAttempt(onAttempt: (() => void) | undefined): void {
  try {
    onAttempt?.();
  } catch {
    /* fire-and-forget */
  }
}

// =============================================================================
// OllamaVisionClient クラス
// =============================================================================

/**
 * Ollama Vision API呼び出しを統合したクライアント
 */
export class OllamaVisionClient {
  private readonly ollamaUrl: string;
  private readonly timeout: number;
  private readonly model: string;
  private readonly enableRetry: boolean;
  private readonly maxRetries: number;
  private readonly hardwareDetector: HardwareDetectorLike | null;
  private readonly timeoutCalculator: TimeoutCalculator;

  constructor(config?: OllamaVisionClientConfig) {
    this.ollamaUrl = config?.ollamaUrl ?? "http://localhost:11434";
    this.timeout = config?.timeout ?? DEFAULT_TIMEOUT_MS;
    this.model = config?.model ?? DEFAULT_MODEL;
    // P2タスク: リトライをデフォルトで有効化（Graceful Degradation対応）
    // Vision APIは一時的な接続問題やタイムアウトが発生しやすいため、
    // デフォルトでリトライを有効にして信頼性を向上させる
    this.enableRetry = config?.enableRetry ?? true;
    this.maxRetries = config?.maxRetries ?? MAX_RETRIES;
    // Phase 1完走保証: HardwareDetectorとTimeoutCalculator
    this.hardwareDetector = config?.hardwareDetector ?? null;
    this.timeoutCalculator = new TimeoutCalculator();
  }

  // ===========================================================================
  // パブリックメソッド
  // ===========================================================================

  /**
   * Ollama Vision APIでテキスト生成
   *
   * @param image - Base64エンコードされた画像
   * @param prompt - プロンプト文字列
   * @returns 生成されたテキスト
   * @throws VisionAnalysisError - タイムアウト、接続エラー、無効なレスポンス
   */
  async generate(image: string, prompt: string): Promise<string> {
    const startTime = Date.now();

    try {
      const response = await this.executeWithRetry(async () => {
        return this.callOllamaAPI(image, prompt);
      });

      // 成功時のログ
      logger.debug("[OllamaVisionClient] Vision API call success", {
        duration_ms: Date.now() - startTime,
        response_length: response.length,
        model: this.model,
      });

      return response;
    } catch (error) {
      // エラー時のログ
      console.error("[OllamaVisionClient] Vision API call failed", {
        duration_ms: Date.now() - startTime,
        error_code: error instanceof VisionAnalysisError ? error.code : "UNKNOWN",
        error_message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Ollama Vision APIでJSON生成（パース付き）
   *
   * @param image - Base64エンコードされた画像
   * @param prompt - プロンプト文字列
   * @returns パースされたJSONオブジェクト
   * @throws VisionAnalysisError - タイムアウト、接続エラー、無効なレスポンス、JSON パースエラー
   */
  async generateJSON<T = unknown>(image: string, prompt: string): Promise<T> {
    const response = await this.generate(image, prompt);

    // JSONを抽出（括弧バランスを追跡して完全なJSONオブジェクトを取得）
    const jsonString = this.extractFirstJSON(response);
    if (!jsonString) {
      // デバッグログ追加
      if (process.env.NODE_ENV === "development") {
        console.warn("[OllamaVisionClient] No JSON found in response", {
          responseLength: response.length,
          responsePreview: response.substring(0, 500),
        });
      }
      throw new VisionAnalysisError(
        "Response does not contain valid JSON",
        "INVALID_RESPONSE",
        false
      );
    }

    try {
      return JSON.parse(jsonString) as T;
    } catch {
      throw new VisionAnalysisError("Failed to parse JSON response", "INVALID_RESPONSE", false);
    }
  }

  /**
   * Ollama Vision APIでテキスト生成（動的タイムアウト対応）
   *
   * Phase 1完走保証: HardwareDetectorを使用してGPU/CPUを検出し、
   * 画像サイズに基づいて適切なタイムアウトを動的に計算する。
   *
   * タイムアウト値:
   * - GPU: 60秒（画像サイズに関係なく）
   * - CPU小画像（<100KB）: 180秒
   * - CPU中画像（100KB-500KB）: 600秒
   * - CPUフルページ（>=500KB）: 1200秒
   *
   * @param image - Base64エンコードされた画像
   * @param prompt - プロンプト文字列
   * @param imageSizeBytes - 画像サイズ（バイト）
   * @param callOptions - 呼び出しごとのオプション（試行ごとの callback） / per-call options
   * @returns 生成されたテキスト
   * @throws VisionAnalysisError - タイムアウト、接続エラー、無効なレスポンス
   */
  async generateWithImageSize(
    image: string,
    prompt: string,
    imageSizeBytes: number,
    callOptions?: VisionCallOptions
  ): Promise<string> {
    const startTime = Date.now();

    try {
      // 動的タイムアウトを計算
      const dynamicTimeout = await this.calculateDynamicTimeout(imageSizeBytes);

      const response = await this.executeWithRetry(async () => {
        return this.callOllamaAPIWithTimeout(image, prompt, dynamicTimeout);
      }, callOptions?.onAttempt);

      // 成功時のログ
      logger.debug("[OllamaVisionClient] Vision API call success (dynamic timeout)", {
        duration_ms: Date.now() - startTime,
        response_length: response.length,
        model: this.model,
        dynamic_timeout_ms: dynamicTimeout,
        image_size_bytes: imageSizeBytes,
      });

      return response;
    } catch (error) {
      // エラー時のログ
      console.error("[OllamaVisionClient] Vision API call failed (dynamic timeout)", {
        duration_ms: Date.now() - startTime,
        error_code: error instanceof VisionAnalysisError ? error.code : "UNKNOWN",
        error_message: error instanceof Error ? error.message : String(error),
        image_size_bytes: imageSizeBytes,
      });
      throw error;
    }
  }

  /**
   * Ollama Vision APIでJSON生成（動的タイムアウト対応、パース付き）
   *
   * @param image - Base64エンコードされた画像
   * @param prompt - プロンプト文字列
   * @param imageSizeBytes - 画像サイズ（バイト）
   * @param callOptions - 呼び出しごとのオプション（試行ごとの callback） / per-call options
   * @returns パースされたJSONオブジェクト
   * @throws VisionAnalysisError - タイムアウト、接続エラー、無効なレスポンス、JSONパースエラー
   */
  async generateJSONWithImageSize<T = unknown>(
    image: string,
    prompt: string,
    imageSizeBytes: number,
    callOptions?: VisionCallOptions
  ): Promise<T> {
    const response = await this.generateWithImageSize(image, prompt, imageSizeBytes, callOptions);

    // JSONを抽出（括弧バランスを追跡して完全なJSONオブジェクトを取得）
    const jsonString = this.extractFirstJSON(response);
    if (!jsonString) {
      // デバッグログ追加
      if (process.env.NODE_ENV === "development") {
        console.warn("[OllamaVisionClient] No JSON found in response (with image size)", {
          responseLength: response.length,
          responsePreview: response.substring(0, 500),
          imageSizeBytes,
        });
      }
      throw new VisionAnalysisError(
        "Response does not contain valid JSON",
        "INVALID_RESPONSE",
        false
      );
    }

    try {
      return JSON.parse(jsonString) as T;
    } catch {
      throw new VisionAnalysisError("Failed to parse JSON response", "INVALID_RESPONSE", false);
    }
  }

  /**
   * Ollama サービスの接続チェック
   *
   * @returns 接続可能な場合はtrue
   */
  async isAvailable(): Promise<boolean> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${this.ollamaUrl}/api/tags`, {
        method: "GET",
        signal: controller.signal,
      });

      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // ===========================================================================
  // プライベートメソッド
  // ===========================================================================

  /**
   * Ollama API呼び出し（既定タイムアウト付き）
   */
  private async callOllamaAPI(image: string, prompt: string): Promise<string> {
    return this.callOllamaAPIWithTimeout(image, prompt, this.timeout);
  }

  /**
   * リトライロジック（指数バックオフ）。`onAttempt` は各試行の開始時に呼ぶ。
   * Retry with exponential backoff; `onAttempt` is called at the start of every attempt.
   */
  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    onAttempt?: (() => void) | undefined
  ): Promise<T> {
    let lastError: Error | undefined;
    const effectiveMaxRetries = this.enableRetry ? this.maxRetries : 0;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      try {
        notifyAttempt(onAttempt);
        return await fn();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // リトライ不可能なエラーは即座に再throw
        if (error instanceof VisionAnalysisError && !error.isRetryable) {
          throw error;
        }

        // 接続拒否エラーはリトライしても復旧しないため即座にthrow
        if (
          error instanceof VisionAnalysisError &&
          error.code === "OLLAMA_UNAVAILABLE" &&
          error.message.includes("Cannot connect")
        ) {
          throw error;
        }

        // 最後の試行でも失敗した場合
        if (attempt >= effectiveMaxRetries) {
          break;
        }

        // 指数バックオフで待機
        const delay = ollamaVisionRetryDelayMs(attempt);
        logger.debug(
          `[OllamaVisionClient] Retry ${attempt + 1}/${this.maxRetries} after ${delay}ms`
        );
        await this.sleep(delay);
      }
    }

    throw lastError ?? new VisionAnalysisError("Unknown error", "OLLAMA_UNAVAILABLE", false);
  }

  /**
   * 待機
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * レスポンスから最初の完全なJSONオブジェクトを抽出
   *
   * 括弧のバランスを追跡し、ネストされたオブジェクトも正しく処理する。
   * 文字列内の括弧は無視する。
   *
   * @param text - 抽出元のテキスト
   * @returns 抽出されたJSON文字列、見つからない場合はnull
   */
  private extractFirstJSON(text: string): string | null {
    const startIndex = text.indexOf("{");
    if (startIndex === -1) {
      return null;
    }

    let depth = 0;
    let inString = false;
    let escapeNext = false;

    for (let i = startIndex; i < text.length; i++) {
      const char = text[i];

      if (escapeNext) {
        escapeNext = false;
        continue;
      }

      if (char === "\\" && inString) {
        escapeNext = true;
        continue;
      }

      if (char === '"') {
        inString = !inString;
        continue;
      }

      if (inString) {
        continue;
      }

      if (char === "{") {
        depth++;
      } else if (char === "}") {
        depth--;
        if (depth === 0) {
          return text.substring(startIndex, i + 1);
        }
      }
    }

    return null;
  }

  /**
   * 動的タイムアウトを計算
   *
   * HardwareDetectorを使用してGPU/CPUを検出し、
   * TimeoutCalculatorで適切なタイムアウトを計算する。
   * HardwareDetectorがない場合や検出に失敗した場合はデフォルトタイムアウトを返す。
   *
   * @param imageSizeBytes - 画像サイズ（バイト）
   * @returns タイムアウト（ミリ秒）
   */
  private async calculateDynamicTimeout(imageSizeBytes: number): Promise<number> {
    // HardwareDetectorがない場合はデフォルトタイムアウト
    if (!this.hardwareDetector) {
      return this.timeout;
    }

    try {
      const hardwareInfo = await this.hardwareDetector.detect();
      const dynamicTimeout = this.timeoutCalculator.calculateFromHardwareInfo(
        hardwareInfo,
        imageSizeBytes
      );

      logger.debug("[OllamaVisionClient] Dynamic timeout calculated", {
        hardware_type: hardwareInfo.type,
        is_gpu_available: hardwareInfo.isGpuAvailable,
        vram_bytes: hardwareInfo.vramBytes,
        image_size_bytes: imageSizeBytes,
        image_size_class: this.timeoutCalculator.classifyImageSize(imageSizeBytes),
        timeout_ms: dynamicTimeout,
        timeout_formatted: this.timeoutCalculator.formatTimeout(dynamicTimeout),
      });

      return dynamicTimeout;
    } catch (error) {
      // HardwareDetectorエラー時はデフォルトタイムアウト（Graceful Degradation）
      if (process.env.NODE_ENV === "development") {
        console.warn("[OllamaVisionClient] HardwareDetector failed, using default timeout", {
          error: error instanceof Error ? error.message : String(error),
          default_timeout_ms: this.timeout,
        });
      }
      return this.timeout;
    }
  }

  /**
   * Ollama API呼び出し（指定タイムアウト付き）。
   * `stream: true` で受け、NDJSON を連結する。header は生成の開始とともに届くので、undici の
   * headersTimeout（300 秒）に掛からない。timeout は本文を読み終えるまでを覆う。
   *
   * Calls Ollama with the given timeout. Uses `stream: true` and joins the NDJSON chunks, so the
   * headers arrive when generation starts and undici's 300 s headersTimeout no longer applies; the
   * timeout covers the whole body read.
   */
  private async callOllamaAPIWithTimeout(
    image: string,
    prompt: string,
    timeoutMs: number
  ): Promise<string> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${this.ollamaUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          prompt,
          images: [image],
          stream: true,
          format: "json",
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw this.httpError(response);
      }

      const data = await readOllamaGenerateStream(response);

      if (!data.response) {
        throw new VisionAnalysisError("Empty response from Ollama", "INVALID_RESPONSE", false);
      }

      return data.response;
    } catch (error) {
      throw toVisionAnalysisError(error, timeoutMs);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /** HTTP エラー応答を VisionAnalysisError にする / Map an HTTP error response */
  private httpError(response: Response): VisionAnalysisError {
    if (response.status === 404) {
      return new VisionAnalysisError(`Model ${this.model} not found`, "OLLAMA_UNAVAILABLE", false);
    }
    return new VisionAnalysisError(
      `Ollama API error: ${response.statusText}`,
      "OLLAMA_UNAVAILABLE",
      true
    );
  }
}

const CONNECTION_ERROR_MARKERS = [
  "econnrefused",
  "connection refused",
  "fetch failed",
  "network",
  "socket",
] as const;

/**
 * Ollama 呼び出しで起きたエラーを VisionAnalysisError にする（従来と同じ対応付け）。
 * stream の失敗は、壊れた行・上限超えなら INVALID_RESPONSE（リトライしない）、それ以外はリトライ可能。
 *
 * Maps an error of an Ollama call to a VisionAnalysisError (same mapping as before). A stream
 * failure is INVALID_RESPONSE (not retried) for a malformed line or an over-cap stream, otherwise
 * retryable.
 */
function toVisionAnalysisError(error: unknown, timeoutMs: number): VisionAnalysisError {
  if (error instanceof VisionAnalysisError) {
    return error;
  }
  if (error instanceof OllamaStreamError) {
    return !error.retryable
      ? new VisionAnalysisError(error.message, "INVALID_RESPONSE", false)
      : new VisionAnalysisError(error.message, "OLLAMA_UNAVAILABLE", true);
  }
  if (isUndiciTimeoutError(error)) {
    // 最初の token や次の chunk が 300 秒来ない（undici の headersTimeout / bodyTimeout）
    // No first token or next chunk for 300 s (undici headersTimeout / bodyTimeout)
    return new VisionAnalysisError(
      "Ollama response timed out (no data for 300 s)",
      "TIMEOUT",
      true
    );
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") {
      return new VisionAnalysisError(`Request timeout after ${timeoutMs}ms`, "TIMEOUT", true);
    }
    const lowerMessage = error.message.toLowerCase();
    if (CONNECTION_ERROR_MARKERS.some((marker) => lowerMessage.includes(marker))) {
      return new VisionAnalysisError(
        "Cannot connect to Ollama service",
        "OLLAMA_UNAVAILABLE",
        true
      );
    }
  }
  return new VisionAnalysisError(
    `Unknown error: ${error instanceof Error ? error.message : String(error)}`,
    "OLLAMA_UNAVAILABLE",
    true
  );
}
