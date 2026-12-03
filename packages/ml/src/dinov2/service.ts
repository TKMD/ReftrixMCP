// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * DINOv2 Embedding Service
 *
 * Generates visual embeddings using DINOv2 ViT-B/14 via ONNX Runtime.
 * Inference is offloaded to a Worker Thread by default to keep the main
 * event loop responsive for BullMQ heartbeats and IPC messages.
 *
 * Usage:
 *   const service = new DINOv2Service({ modelPath: '/path/to/model.onnx' });
 *   await service.initialize();
 *   const embedding = await service.generateEmbedding(imageBuffer);
 *   await service.dispose();
 *
 * Set env DINOV2_WORKER_THREAD=false to run inference in-process (for testing).
 *
 * @module dinov2/service
 */

import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { DINOv2WorkerMessage, DINOv2WorkerResponse } from "./worker-thread-types.js";
import { safeImportOnnx } from "../onnx-availability.js";
import { detectExecutionProvider, isLdLibraryPathSetAtOsLevel } from "../onnx-provider-detect.js";
import { getMLWorkerThreadOptions } from "../config/worker-resource-limits.js";

// =====================================================
// Constants
// =====================================================

/** DINOv2 ViT-B/14 output dimension */
export const DINOV2_EMBEDDING_DIMENSION = 768;

/** Expected input image size (width and height) */
export const DINOV2_INPUT_SIZE = 224;

/** Maximum number of automatic worker thread restarts after crash. */
const MAX_WORKER_RESTARTS = 5;

/** Timeout for worker thread responses (ms). Covers model loading + inference. */
const WORKER_RESPONSE_TIMEOUT_MS = 30_000;

// =====================================================
// Configuration
// =====================================================

/**
 * Configuration for DINOv2Service
 */
export interface DINOv2ServiceConfig {
  /**
   * Path to the ONNX model file.
   * Can also be set via env var DINOV2_MODEL_PATH.
   */
  modelPath: string;
}

// =====================================================
// Pending request tracking
// =====================================================

interface PendingRequest {
  resolve: (response: DINOv2WorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

// =====================================================
// Helper: request ID generation
// =====================================================

let requestIdCounter = 0;
function generateRequestId(): string {
  return `dinov2_${Date.now()}_${++requestIdCounter}`;
}

/**
 * Resolve the path to the DINOv2 worker thread script.
 */
function resolveWorkerScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "worker-thread.js");
}

/**
 * Whether to use worker thread for ONNX inference.
 * Disabled by env var DINOV2_WORKER_THREAD=false or in test environments.
 */
function isWorkerThreadEnabled(): boolean {
  const envVal = process.env.DINOV2_WORKER_THREAD;
  if (envVal === "false" || envVal === "0") return false;
  // Disable in Vitest to avoid worker thread complications in test harness
  if (process.env.VITEST === "true" || process.env.VITEST_WORKER_ID !== undefined) return false;
  return true;
}

// =====================================================
// DINOv2Service
// =====================================================

/**
 * Validate the raw RGB buffer and convert HWC uint8 -> CHW float32 with ImageNet normalization.
 * 生 RGB バッファを検証し、HWC uint8 を ImageNet 正規化の CHW float32 に変換する。
 */
function preprocessDinov2Pixels(imageBuffer: Buffer): Float32Array {
  const width = DINOV2_INPUT_SIZE;
  const height = DINOV2_INPUT_SIZE;
  const expectedSize = width * height * 3;
  if (imageBuffer.length !== expectedSize) {
    throw new Error(`Invalid buffer size: expected ${expectedSize}, got ${imageBuffer.length}`);
  }

  const MEAN = [0.485, 0.456, 0.406] as const;
  const STD = [0.229, 0.224, 0.225] as const;
  const float32 = new Float32Array(3 * width * height);
  for (let c = 0; c < 3; c++) {
    for (let h = 0; h < height; h++) {
      for (let w = 0; w < width; w++) {
        const srcIdx = (h * width + w) * 3 + c;
        const dstIdx = c * height * width + h * width + w;
        float32[dstIdx] = (imageBuffer[srcIdx]! / 255.0 - MEAN[c]!) / STD[c]!;
      }
    }
  }
  return float32;
}

/** Dispose every ONNX output tensor (native memory V8 GC cannot reclaim). */
function disposeOutputTensors(output: Record<string, unknown>): void {
  for (const key of Object.keys(output)) {
    const tensor = output[key] as { dispose?: () => void } | null | undefined;
    if (typeof tensor?.dispose === "function") {
      tensor.dispose();
    }
  }
}

/**
 * L2-normalize an embedding, rejecting NaN/Infinity and the zero vector.
 * 埋め込みを L2 正規化する。NaN/Infinity とゼロベクトルは例外。
 */
function l2NormalizeEmbedding(clsToken: Float32Array): number[] {
  let norm = 0;
  for (let i = 0; i < clsToken.length; i++) {
    const v = clsToken[i]!;
    if (!Number.isFinite(v)) {
      throw new Error(`NaN/Infinity detected at index ${i}`);
    }
    norm += v * v;
  }
  norm = Math.sqrt(norm);
  if (norm === 0) {
    throw new Error("Zero vector: L2 norm is 0");
  }
  const normalized = new Float32Array(DINOV2_EMBEDDING_DIMENSION);
  for (let i = 0; i < DINOV2_EMBEDDING_DIMENSION; i++) {
    normalized[i] = clsToken[i]! / norm;
  }
  return Array.from(normalized);
}

/**
 * DINOv2Service - Generates visual embeddings using DINOv2 ViT-B/14
 *
 * ONNX inference is offloaded to a Worker Thread by default.
 * The main thread manages the Worker lifecycle; the worker owns
 * the ONNX InferenceSession lifecycle (init, inference, dispose).
 */
export class DINOv2Service {
  private modelPath: string;
  private useWorkerThread: boolean;

  // --- Worker Thread state ---
  private worker: Worker | null = null;
  private workerInitPromise: Promise<void> | null = null;
  private workerReady = false;
  /**
   * Whether the live worker thread holds an ONNX session. `dispose()` releases
   * the session but keeps the thread, so the next `initialize()` must send
   * `init` again instead of returning on `workerReady` (2026-11-09: recycle and
   * the dynamic-fallback dispose/re-init left every later inference failing with
   * "DINOv2 session not initialized").
   * worker thread がセッションを持っているか。dispose は thread を残すため、
   * 次の initialize で init を送り直す。
   */
  private workerSessionLoaded = false;
  private workerSessionReloadPromise: Promise<void> | null = null;
  private workerRestartCount = 0;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private lastCrashTime = 0;

  // --- In-process fallback state ---
  private inProcessSession: unknown | null = null;

  private _isInitialized = false;

  constructor(config: DINOv2ServiceConfig) {
    this.modelPath = config.modelPath;
    this.useWorkerThread = isWorkerThreadEnabled();
  }

  // =====================================================
  // Worker Thread management
  // =====================================================

  /**
   * Initialize the service. Spawns the worker thread and loads the model.
   * Must be called before generateEmbedding().
   */
  async initialize(): Promise<void> {
    if (this._isInitialized) return;

    if (this.useWorkerThread) {
      await this.ensureWorkerReady();
    } else {
      await this.initializeInProcess();
    }

    this._isInitialized = true;
  }

  /**
   * Ensure the worker thread is spawned and initialized.
   */
  private async ensureWorkerReady(): Promise<void> {
    if (this.workerReady && this.worker) {
      if (!this.workerSessionLoaded) await this.reloadWorkerSession();
      return;
    }
    if (this.workerInitPromise) return this.workerInitPromise;

    // Cooldown after crashes to prevent rapid spawn-crash cycles
    if (this.lastCrashTime > 0) {
      const CRASH_COOLDOWN_MS = 3_000;
      const elapsed = Date.now() - this.lastCrashTime;
      if (elapsed < CRASH_COOLDOWN_MS) {
        const waitMs = CRASH_COOLDOWN_MS - elapsed;
        await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      }
    }

    this.workerInitPromise = this.spawnAndInitWorker();
    return this.workerInitPromise;
  }

  private async spawnAndInitWorker(): Promise<void> {
    try {
      const scriptPath = resolveWorkerScriptPath();

      // Worker threads inherit the parent's execArgv by default.
      // Pass empty array to prevent parent flags from propagating.
      //
      // PR7e-β1: Add explicit resourceLimits to prevent OOM when ONNX
      // falls back to CPU (onnxruntime-node). DINOv2 ViT-B/14 arena is
      // ~800MB; without resourceLimits V8 old-space < 4GB triggers OOM
      // during CPU inference. See ADR-0012 §3 BLOCKER 4.
      const workerOptions = { execArgv: [], ...getMLWorkerThreadOptions() };
      this.worker = new Worker(scriptPath, workerOptions);

      this.worker.on("message", (response: DINOv2WorkerResponse) => {
        this.handleWorkerResponse(response);
      });

      this.worker.on("error", (error: Error) => {
        console.warn("[DINOv2] Worker Thread error:", error.message);
        this.handleWorkerCrash(error);
      });

      this.worker.on("exit", (code: number) => {
        if (code !== 0) {
          console.warn("[DINOv2] Worker Thread exited with code:", code);
          this.handleWorkerCrash(new Error(`Worker thread exited with code ${code}`));
        }
        this.workerReady = false;
        this.worker = null;
      });

      const response = await this.sendWorkerMessage({
        type: "init",
        requestId: generateRequestId(),
        modelPath: this.modelPath,
      });

      if (response.type === "error") {
        throw new Error(`Worker init failed: ${response.error}`);
      }

      this.workerReady = true;
      this.workerSessionLoaded = true;

      if (response.type === "init") {
        // eslint-disable-next-line no-console
        console.error("[DINOv2] Worker Thread initialized in %dms", response.loadTimeMs);
      }
    } catch (error) {
      this.workerInitPromise = null;
      this.workerReady = false;
      const message = error instanceof Error ? error.message : "Unknown error";
      throw new Error(`Failed to initialize DINOv2 Worker Thread: ${message}`);
    }
  }

  /**
   * Load the ONNX session again in the live worker thread after `dispose()`.
   * One shared promise so concurrent callers send a single `init`.
   * dispose 後に、生きている worker thread でセッションを読み込み直す。
   */
  private reloadWorkerSession(): Promise<void> {
    if (this.workerSessionReloadPromise) return this.workerSessionReloadPromise;
    this.workerSessionReloadPromise = (async (): Promise<void> => {
      const response = await this.sendWorkerMessage({
        type: "init",
        requestId: generateRequestId(),
        modelPath: this.modelPath,
      });
      if (response.type === "error") {
        throw new Error(`Failed to re-initialize DINOv2 Worker Thread session: ${response.error}`);
      }
      this.workerSessionLoaded = true;
    })().finally(() => {
      this.workerSessionReloadPromise = null;
    });
    return this.workerSessionReloadPromise;
  }

  /**
   * Send a message to the worker and return a Promise for the response.
   */
  private sendWorkerMessage(message: DINOv2WorkerMessage): Promise<DINOv2WorkerResponse> {
    if (!this.worker) {
      return Promise.reject(new Error("Worker thread not available"));
    }

    return new Promise<DINOv2WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(message.requestId);
        reject(
          new Error(
            `Worker thread response timeout (${WORKER_RESPONSE_TIMEOUT_MS}ms) for ${message.type}`
          )
        );
      }, WORKER_RESPONSE_TIMEOUT_MS);

      this.pendingRequests.set(message.requestId, { resolve, reject, timer });
      this.worker!.postMessage(message);
    });
  }

  /**
   * Route a response from the worker to the pending request's promise.
   */
  private handleWorkerResponse(response: DINOv2WorkerResponse): void {
    const pending = this.pendingRequests.get(response.requestId);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pendingRequests.delete(response.requestId);
    pending.resolve(response);
  }

  /**
   * Handle worker thread crash: reject all pending requests, track restart count.
   */
  private handleWorkerCrash(error: Error): void {
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Worker thread crashed: ${error.message}`));
      this.pendingRequests.delete(id);
    }

    this.workerReady = false;
    this.worker = null;
    this.workerInitPromise = null;
    this._isInitialized = false;
    this.workerRestartCount++;
    this.lastCrashTime = Date.now();
  }

  private canRestartWorker(): boolean {
    return this.workerRestartCount < MAX_WORKER_RESTARTS;
  }

  // =====================================================
  // In-process fallback (for testing / debugging)
  // =====================================================

  private async initializeInProcess(): Promise<void> {
    const provider = detectExecutionProvider("DINOv2");

    // Safety check: LD_LIBRARY_PATH must be set at OS level for CUDA
    let effectiveProvider = provider;
    if (effectiveProvider === "cuda" && !isLdLibraryPathSetAtOsLevel()) {
      console.warn(
        "[DINOv2] CUDA requested but LD_LIBRARY_PATH not set at OS level. " + "Falling back to CPU."
      );
      effectiveProvider = "cpu";
    }

    const sessionOptions =
      effectiveProvider === "cuda"
        ? {
            executionProviders: ["CUDAExecutionProvider", "CPUExecutionProvider"],
            enableMemPattern: false,
          }
        : {
            executionProviders: ["cpu"],
            enableCpuMemArena: false,
            enableMemPattern: false,
          };

    const ortModule = await safeImportOnnx();

    // Attempt session creation with resolved provider.
    // If CUDA init fails, catch and retry with CPU.
    try {
      this.inProcessSession = await ortModule.InferenceSession.create(
        this.modelPath,
        sessionOptions
      );
    } catch (providerError) {
      if (effectiveProvider !== "cpu") {
        const errorMsg =
          providerError instanceof Error ? providerError.message : String(providerError);
        console.warn(
          "[DINOv2] CUDA in-process session creation failed, falling back to CPU: %s",
          errorMsg
        );
        this.inProcessSession = await ortModule.InferenceSession.create(this.modelPath, {
          executionProviders: ["cpu"],
          enableCpuMemArena: false,
          enableMemPattern: false,
        });
        effectiveProvider = "cpu";
      } else {
        throw providerError;
      }
    }

    // eslint-disable-next-line no-console
    console.error(
      "[DINOv2] Session initialized in-process (provider: %s):",
      effectiveProvider,
      this.modelPath
    );
  }

  private async generateInProcess(imageBuffer: Buffer): Promise<number[]> {
    const ortModule = await safeImportOnnx();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sess = this.inProcessSession as any;
    if (!sess) throw new Error("DINOv2 in-process session not initialized");

    const width = DINOV2_INPUT_SIZE;
    const height = DINOV2_INPUT_SIZE;
    const float32 = preprocessDinov2Pixels(imageBuffer);

    const inputTensor = new ortModule.Tensor("float32", float32, [1, 3, height, width]);

    // OOM-FIX-1: Use try/finally to ensure ONNX tensor disposal.
    // ONNX Tensor holds native C++ memory that V8 GC cannot reclaim.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let output: any;
    try {
      output = await sess.run({ pixel_values: inputTensor });
    } finally {
      if (typeof inputTensor.dispose === "function") {
        inputTensor.dispose();
      }
    }

    const lastHiddenState = output.last_hidden_state;
    if (!lastHiddenState) {
      throw new Error("Model output missing last_hidden_state");
    }

    const data = lastHiddenState.data as Float32Array;

    // Extract CLS token (first token)
    const clsToken = new Float32Array(DINOV2_EMBEDDING_DIMENSION);
    for (let i = 0; i < DINOV2_EMBEDDING_DIMENSION; i++) {
      clsToken[i] = data[i]!;
    }

    // OOM-FIX-1: Dispose output tensors after data extraction
    disposeOutputTensors(output);

    return l2NormalizeEmbedding(clsToken);
  }

  // =====================================================
  // Public API
  // =====================================================

  /**
   * Generate a visual embedding for a single image.
   *
   * The imageBuffer must contain raw 224x224x3 RGB pixel data (150,528 bytes).
   * The caller is responsible for resizing/cropping to 224x224 via Sharp.
   *
   * @param imageBuffer - Raw 224x224x3 RGB pixel buffer
   * @returns 768-dimensional L2-normalized embedding vector
   */
  async generateEmbedding(imageBuffer: Buffer): Promise<number[]> {
    if (!this._isInitialized) {
      await this.initialize();
    }

    const expectedSize = DINOV2_INPUT_SIZE * DINOV2_INPUT_SIZE * 3;
    if (imageBuffer.length !== expectedSize) {
      throw new Error(
        `Invalid image buffer size: expected ${expectedSize} (224x224x3 RGB), got ${imageBuffer.length}`
      );
    }

    if (this.useWorkerThread) {
      return this.generateViaWorker(imageBuffer);
    }
    return this.generateInProcess(imageBuffer);
  }

  /**
   * Generate embeddings for multiple images sequentially.
   *
   * DINOv2 processes one image at a time (no native batching for ViT),
   * so this runs inference sequentially through the single Worker Thread.
   *
   * @param imageBuffers - Array of raw 224x224x3 RGB pixel buffers
   * @returns Array of 768-dimensional L2-normalized embedding vectors
   */
  async generateBatchEmbeddings(imageBuffers: Buffer[]): Promise<number[][]> {
    const results: number[][] = [];
    for (const buffer of imageBuffers) {
      const embedding = await this.generateEmbedding(buffer);
      results.push(embedding);
    }
    return results;
  }

  /**
   * Generate embedding via Worker Thread with crash recovery.
   */
  private async generateViaWorker(imageBuffer: Buffer): Promise<number[]> {
    if (!this.workerReady || !this.worker) {
      if (!this.canRestartWorker() && this.workerRestartCount > 0) {
        throw new Error(`Worker thread exceeded max restarts (${MAX_WORKER_RESTARTS})`);
      }
      await this.ensureWorkerReady();
    }

    // Copy to a fresh ArrayBuffer for structured clone transfer
    const arrayBuffer = new ArrayBuffer(imageBuffer.byteLength);
    new Uint8Array(arrayBuffer).set(
      new Uint8Array(imageBuffer.buffer, imageBuffer.byteOffset, imageBuffer.byteLength)
    );

    const response = await this.sendWorkerMessage({
      type: "infer",
      requestId: generateRequestId(),
      imageBuffer: arrayBuffer,
      width: DINOV2_INPUT_SIZE,
      height: DINOV2_INPUT_SIZE,
    });

    if (response.type === "error") {
      throw new Error(`DINOv2 inference failed: ${response.error}`);
    }

    if (response.type !== "infer") {
      throw new Error(`Unexpected worker response type: ${response.type}`);
    }

    return response.embedding;
  }

  /**
   * Dispose the ONNX session to free native memory.
   * After disposal, the next generateEmbedding() call will re-initialize.
   */
  async dispose(): Promise<void> {
    if (this.useWorkerThread) {
      // Mark before sending, so an initialize() during the dispose round trip
      // reloads instead of trusting a session that is being released.
      // 送信前に印を付け、dispose 中の initialize が読み込み直すようにする。
      this.workerSessionLoaded = false;
      if (this.worker && this.workerReady) {
        try {
          await this.sendWorkerMessage({
            type: "dispose",
            requestId: generateRequestId(),
          });
        } catch {
          // Disposal failure should not break the workflow
        }
      }
      // The thread stays alive without a session; initialize() reloads it.
    } else {
      if (this.inProcessSession) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (this.inProcessSession as any).release();
        } catch {
          // Disposal failure should not break the workflow
        }
        this.inProcessSession = null;
      }
    }

    this._isInitialized = false;
  }

  /**
   * Recycle the ONNX session to free accumulated native memory.
   *
   * Performs dispose() followed by initialize() to reset the ONNX Runtime
   * internal memory allocations. The modelPath is reused from the original
   * configuration (DINO-3: no re-read of process.env["DINOV2_MODEL_PATH"]).
   *
   * If re-initialization fails, the service is left in a disposed state.
   * Callers should handle this gracefully (Graceful Degradation).
   *
   * @throws {Error} If re-initialization fails after disposal
   */
  async recycle(): Promise<void> {
    await this.dispose();
    await this.initialize();
  }

  /**
   * Terminate the worker thread completely and clean up.
   * After this, the service cannot be used until a new instance is created.
   */
  async terminate(): Promise<void> {
    if (this.worker) {
      try {
        await this.sendWorkerMessage({
          type: "dispose",
          requestId: generateRequestId(),
        });
      } catch {
        // May fail if worker already exited
      }

      try {
        await this.worker.terminate();
      } catch {
        // Already terminated
      }

      this.worker = null;
      this.workerReady = false;
      this.workerInitPromise = null;
    }

    // Also dispose in-process session if present
    if (this.inProcessSession) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (this.inProcessSession as any).release();
      } catch {
        // Disposal failure should not break the workflow
      }
      this.inProcessSession = null;
    }

    this._isInitialized = false;

    // Reject any remaining pending requests
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Service terminated"));
      this.pendingRequests.delete(id);
    }
  }

  /**
   * Whether the service is initialized and ready for inference.
   */
  get initialized(): boolean {
    return this._isInitialized;
  }

  /**
   * Whether this service is using a Worker Thread for inference.
   */
  isUsingWorkerThread(): boolean {
    return this.useWorkerThread;
  }

  /**
   * Get the number of worker thread restarts that have occurred.
   */
  getWorkerRestartCount(): number {
    return this.workerRestartCount;
  }
}
