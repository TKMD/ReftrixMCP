// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 1.5 (Scroll Vision Capture), Phase 2 (Motion Detection + DB saves),
 * Browser close cleanup, and Phase 2.5 (Scroll Vision Analysis).
 *
 * Extracted from page-analyze-worker.ts (TDA-C1) for phase-level modularity.
 *
 * Sub-phases:
 * 1. Phase 1.5: Scroll Vision Smart Capture (with sharedBrowser)
 * 2. GC cleanup after Layout + ScrollVision
 * 3. Phase 2: Motion Detection + DB saves (motion, jsAnimation, frameAnalysis)
 * 4. Browser close + GC
 * 5. Phase 2.5: Scroll Vision Analysis (GPU acquire, OllamaReadinessProbe, analyzeScrollCaptures, save)
 * 6. Release captures + GC
 * 7. Ollama Vision Unload (2nd point)
 *
 * @module workers/phases/phase-2-motion
 */

import type { Browser } from "playwright";

import { logger, isDevelopment } from "../../utils/logger";
import { truncateId } from "../../utils/truncate-id";
import {
  summarizeLiveMotion,
  type LiveMotionInventory,
} from "../../services/motion/live-motion-capture";
import type { LiveMotionFrameDiff } from "../../services/motion/live-motion-frame-diff";
import {
  buildMotionEvidence,
  type MotionEvidence,
} from "../../services/motion/live-motion-evidence";
import type { LiveMotionGpuObservation } from "../../services/motion/live-motion-gpu-probe";
import {
  saveLiveMotionInventory,
  type LiveMotionPrismaClient,
} from "../../services/motion/live-motion-persistence.service";
import {
  decideWebGLAnimationVisit,
  WEBGL_VISIT_SKIP_REASON,
} from "../../services/motion/live-motion-handoff";

// Scroll Vision Smart Capture
import type {
  captureScrollPositions,
  SectionBoundary,
} from "../../services/vision/scroll-vision-capture.service";
import type {
  analyzeScrollCaptures,
  ScrollVisionResult,
} from "../../services/vision/scroll-vision.analyzer";
import type {
  saveScrollVisionResults,
  ScrollVisionPrismaClient,
} from "../../services/vision/scroll-vision-persistence.service";
// P2-8: VRAM状態チェック（Phase 2.5実行前のReadiness Probe）
import { OllamaReadinessProbe } from "../../services/vision/ollama-readiness-probe";
// Frame Analysis DB保存ヘルパー（同期/非同期モード共有）
import type { saveFrameAnalysisToDb } from "../../services/motion/frame-analysis-save.helper";

// DB保存ロジック（MotionPattern, JSAnimationPattern）
import type {
  MotionPatternPrismaClient,
  JsAnimationPatternPrismaClient,
  SaveResult,
} from "../../services/worker-db-save.service";

// Handler types
import type {
  MotionServiceResult,
  MotionDetectionContext,
  MotionDetectionExtendedContext,
  IPageAnalyzePrismaClient,
  JSAnimationFullResult,
} from "../../tools/page/handlers/types";
import type { PageAnalyzeInput } from "../../tools/page/schemas";
import { withTimeout } from "../../tools/page/handlers/timeout-utils";
import type { MotionPatternInput } from "../../services/worker-db-save.service";

// GPU Resource Manager type
import type { GpuResourceManager } from "../../services/gpu-resource-manager";

// Shared types, constants, and helpers from types.ts
import {
  type PipelineState,
  type PhaseContext,
  PHASE_PROGRESS,
  tryGarbageCollect,
  extendJobLock,
  createPhaseProgressInterpolator,
  markJobProgress,
  unloadOllamaVisionModel,
} from "./types";
import { MOTION_DETECTION_TIMEOUT_CAP_MS } from "./phase-time-caps";

// ============================================================================
// Dependency Injection Interface
// ============================================================================

/**
 * Dependencies injected from the orchestrator (module-level singletons).
 *
 * processMotionPhase は元の page-analyze-worker.ts でモジュールレベルの
 * シングルトン (gpuResourceManager, pageIngestAdapter, prisma) を
 * 直接参照していた。Phase 抽出後はこのインターフェースを通じて注入する。
 *
 * Dependency injection interface for Phase 2 (Motion). The original code
 * referenced module-level singletons directly; after extraction, they are
 * injected via this interface.
 */
export interface MotionPhaseDeps {
  /**
   * Scroll Vision Smart Capture function.
   * Captures screenshots at section boundary scroll positions.
   */
  captureScrollPositions: typeof captureScrollPositions;

  /**
   * Default motion detection function (CSS + JS + WebGL hybrid detection).
   * Signature matches defaultDetectMotion from motion-handler.ts.
   */
  defaultDetectMotion: (
    html: string,
    url: string,
    options?: PageAnalyzeInput["motionOptions"],
    dbContext?: MotionDetectionContext,
    extendedContext?: MotionDetectionExtendedContext,
    preExtractedCssUrls?: string[],
    sharedBrowser?: Browser
  ) => Promise<MotionServiceResult>;

  /**
   * Scroll Vision analysis function (Ollama Vision LLM).
   * Deferred from Phase 1.5 to Phase 2.5 to avoid VRAM conflict.
   */
  analyzeScrollCaptures: typeof analyzeScrollCaptures;

  /** Save motion patterns to DB */
  saveMotionPatterns: (
    prisma: MotionPatternPrismaClient,
    webPageId: string,
    patterns: MotionPatternInput[],
    sourceUrl: string
  ) => Promise<SaveResult>;

  /** Save JS animation patterns to DB */
  saveJsAnimationPatterns: (
    prisma: JsAnimationPatternPrismaClient,
    webPageId: string,
    jsAnimations: JSAnimationFullResult,
    sourceUrl: string
  ) => Promise<SaveResult>;

  /** Save scroll vision results to DB */
  saveScrollVisionResults: typeof saveScrollVisionResults;

  /** Save frame analysis results to DB */
  saveFrameAnalysisToDb: typeof saveFrameAnalysisToDb;

  /** GPU Resource Manager singleton for Vision/Embedding GPU switching */
  gpuResourceManager: GpuResourceManager;

  /**
   * PageIngestAdapter instance — only close() is used in this phase.
   * close() sets this.browser = null after closing.
   */
  pageIngestAdapter: {
    close: () => Promise<void>;
  };

  /**
   * Prisma client for DB operations.
   * 複数の Prisma サブタイプ（MotionPatternPrismaClient, JsAnimationPatternPrismaClient,
   * ScrollVisionPrismaClient, IPageAnalyzePrismaClient）として使用されるため、
   * 呼び出し側で `as unknown as SpecificType` でキャストする。
   */
  prisma: unknown;
}

// ============================================================================
// Phase 2: Motion (Phase 1.5 + Phase 2 + Phase 2.5)
// ============================================================================

/**
 * Phase 2 の結果の要約（`results.motion`）を作る。Phase 0 の動きの記録があれば要約を `live` に
 * 載せる（ADR-0057）。/ Builds `results.motion`; adds the live summary when Phase 0 recorded one
 * (ADR-0057).
 */
export function buildMotionPhaseResults(
  motionResult: MotionServiceResult,
  liveMotion: LiveMotionInventory | null,
  webglVisitContext?: MotionDetectionExtendedContext | undefined,
  liveExtras: LiveMotionExtras = {}
): NonNullable<NonNullable<PipelineState["results"]>["motion"]> {
  const webglCount = motionResult.webgl_animation_summary?.totalPatterns ?? 0;
  const liveFields = liveMotionResultFields(liveMotion, webglVisitContext);
  const extraFields = liveExtrasResultFields(liveExtras);
  return {
    patternsDetected: motionResult.patterns?.length ?? 0,
    jsAnimationsDetected: motionResult.js_animations?.totalDetected ?? 0,
    webglAnimationsDetected: webglCount > 0 ? webglCount : undefined,
    ...liveFields,
    ...extraFields,
    ...motionEvidenceField(liveFields.live, extraFields.frameDiff),
  };
}

/**
 * Phase 0 で集めた、記録とは別の観測（ADR-0057 Amendment 3）。
 * Phase 0 observations kept apart from the live record (ADR-0057 Amendment 3).
 */
export interface LiveMotionExtras {
  frameDiff?: LiveMotionFrameDiff | null | undefined;
  gpu?: LiveMotionGpuObservation | null | undefined;
}

/** state から Phase 0 の観測を取り出す / Takes the Phase 0 observations out of the state */
function liveExtrasOf(state: PipelineState): LiveMotionExtras {
  return { frameDiff: state.liveMotionFrameDiff, gpu: state.liveMotionGpu };
}

/**
 * `results.motion` の、記録とは独立に載せる項目（ADR-0057 Amendment 3）。観測が無いときは項目を作らない。
 * The `results.motion` fields carried independently of the live record (ADR-0057 Amendment 3); no
 * field is created when there is no observation.
 */
function liveExtrasResultFields(extras: LiveMotionExtras): {
  frameDiff?: LiveMotionFrameDiff;
  liveGpu?: LiveMotionGpuObservation;
} {
  return {
    ...(extras.frameDiff ? { frameDiff: extras.frameDiff } : {}),
    ...(extras.gpu ? { liveGpu: extras.gpu } : {}),
  };
}

/**
 * `results.motion` の、Phase 0 の記録に由来する項目（ADR-0057）。ワーカーは検出の warnings を結果に
 * 載せないので、専用ブラウザでのアクセスを省いたことは `webglVisitSkipped` で示す（Amendment 1）。
 * The Phase 0-derived fields of `results.motion` (ADR-0057). The worker drops detector warnings, so a
 * skipped dedicated-browser visit is reported as `webglVisitSkipped` (Amendment 1).
 */
function liveMotionResultFields(
  liveMotion: LiveMotionInventory | null,
  webglVisitContext: MotionDetectionExtendedContext | undefined
): {
  live?: ReturnType<typeof summarizeLiveMotion>;
  webglVisitSkipped?: { reason: typeof WEBGL_VISIT_SKIP_REASON };
} {
  return {
    ...(liveMotion ? { live: summarizeLiveMotion(liveMotion) } : {}),
    ...(webglVisitContext?.webglAnimationSkip
      ? { webglVisitSkipped: { reason: WEBGL_VISIT_SKIP_REASON } }
      : {}),
  };
}

/**
 * hook の記録と画素の差分を合わせた判定（ADR-0057 Amendment 5）。どちらも無ければ項目を作らない。
 * The verdict combining the hook record and the pixel diff (ADR-0057 Amendment 5); no field without either.
 */
function motionEvidenceField(
  live: ReturnType<typeof summarizeLiveMotion> | undefined,
  frameDiff: LiveMotionFrameDiff | undefined
): { motionEvidence?: MotionEvidence } {
  const evidence = buildMotionEvidence(live, frameDiff);
  return evidence ? { motionEvidence: evidence } : {};
}

/**
 * Phase 0 の動きの記録を保存する（`motionOptions.saveToDb` が false なら保存しない）。Motion が
 * 失敗しても記録は Phase 0 で集めたものなので、検出より前に保存する。失敗はジョブを止めない。
 * Persists the Phase 0 live-motion record (skipped when `motionOptions.saveToDb` is false). It runs
 * before detection because the record was collected in Phase 0 and must survive a Motion failure;
 * a failure never stops the job.
 */
async function persistLiveMotion(
  state: PipelineState,
  options: PhaseContext["options"],
  prisma: unknown
): Promise<void> {
  const liveMotion = state.liveMotion ?? null;
  if (liveMotion === null || options.motionOptions?.saveToDb === false) return;
  const saved = await saveLiveMotionInventory(
    prisma as LiveMotionPrismaClient,
    state.actualWebPageId,
    liveMotion
  );
  if (saved.saved) {
    logger.info("[PageAnalyzeWorker] Live motion inventory saved", {
      webPageId: truncateId(state.actualWebPageId),
    });
  }
}

/**
 * Phase 0 の記録から、WebGL 検出用の専用ブラウザでのアクセスを省くかを決め、省くときだけ検出に
 * 渡す拡張コンテキストを返す（省かないときは undefined で、従来と同じ呼び出しになる）。
 * Decides from the Phase 0 record whether to skip the dedicated WebGL-animation browser visit and
 * returns the extended context for the detector only when skipping (undefined otherwise, which
 * keeps the call identical to before).
 */
function buildWebglVisitContext(
  state: PipelineState,
  options: PhaseContext["options"]
): MotionDetectionExtendedContext | undefined {
  // 検出が無効なら省く対象が無い / nothing to skip when the detection is off
  if (options.motionOptions?.detectWebglAnimations === false) return undefined;
  const decision = decideWebGLAnimationVisit(
    state.liveMotion ?? null,
    state.ingestWebglDetection ?? null
  );
  logger.info("[PageAnalyzeWorker] WebGL animation visit decision", {
    skip: decision.skip,
    reason: decision.reason,
  });
  return decision.skip ? { webglAnimationSkip: { reason: decision.reason } } : undefined;
}

/**
 * スクロール Vision の結果をジョブ結果の layout に載せる（layout が無ければ何もしない）。打ち切りは
 * `scrollVisionStoppedEarly` として載せる。
 * Merges the scroll vision result into the job result's layout (no-op without a layout); a stop
 * is carried as `scrollVisionStoppedEarly`.
 */
function mergeScrollVisionIntoLayout(
  layout: NonNullable<PipelineState["results"]>["layout"],
  visionResult: ScrollVisionResult
): void {
  if (!layout) return;
  layout.scrollVisionAnalyzed = true;
  layout.scrollTriggeredAnimations = visionResult.scrollTriggeredAnimations.length;
  if (visionResult.stoppedEarly) {
    layout.scrollVisionStoppedEarly = visionResult.stoppedEarly;
  }
}

/**
 * Phase 1.5 (Scroll Vision Capture), Phase 2 (Motion Detection + DB saves),
 * browser close cleanup, and Phase 2.5 (Scroll Vision Analysis).
 *
 * Mutates `state` with:
 * - motionResultForEmbedding, jsAnimationsForEmbedding
 * - motionSaveResult, jsSaveResult, scrollVisionSaveResult
 * - scrollVisionResultForEmbedding, scrollVisionCapturesForDeferred
 * - completedPhases / failedPhases
 * - results.motion, results.layout (scrollVision merge)
 *
 * @param state   Mutable pipeline state shared across phases
 * @param ctx     Immutable phase context (job, options, url, etc.)
 * @param sharedBrowser  Playwright Browser instance (shared with Phase 0/1)
 * @param deps    Injected dependencies (service functions, singletons)
 */
export async function processMotionPhase(
  state: PipelineState,
  ctx: PhaseContext,
  sharedBrowser: Browser,
  deps: MotionPhaseDeps
): Promise<void> {
  const { job, options, url, effectiveToken, effectiveLockDuration, statusTracker } = ctx;
  const {
    defaultDetectMotion,
    captureScrollPositions: captureScrollPositionsFn,
    analyzeScrollCaptures: analyzeScrollCapturesFn,
    saveMotionPatterns,
    saveJsAnimationPatterns,
    saveScrollVisionResults: saveScrollVisionResultsFn,
    saveFrameAnalysisToDb: saveFrameAnalysisToDbFn,
    gpuResourceManager,
    pageIngestAdapter,
    prisma,
  } = deps;
  const { actualWebPageId, completedPhases, failedPhases, layoutResultForNarrative } = state;
  // results is always initialized to {} by the orchestrator, but the type is optional.
  // Use non-null assertion via fallback to satisfy strict type checking.
  const results = state.results ?? {};

  // =====================================================
  // Phase 1.5: Scroll Vision Smart Capture
  // =====================================================
  // Extend lock before potentially long-running Scroll Vision phase
  await extendJobLock(job, effectiveToken, effectiveLockDuration, "scroll-vision");

  // Runs after layout analysis to use section boundary positions.
  // Only when: useVision=true AND scrollVision !== false AND layout succeeded with sections.
  const scrollVisionEnabled =
    options.layoutOptions?.useVision !== false &&
    options.layoutOptions?.scrollVision !== false &&
    completedPhases.includes("layout") &&
    layoutResultForNarrative?.sections &&
    Array.isArray(layoutResultForNarrative.sections) &&
    layoutResultForNarrative.sections.length > 0;

  if (scrollVisionEnabled) {
    await job.updateProgress(PHASE_PROGRESS.SCROLL_VISION_CAPTURE_START);

    try {
      const layoutSections = layoutResultForNarrative?.sections ?? [];

      if (isDevelopment()) {
        logger.debug("[PageAnalyzeWorker] Starting scroll vision capture (Phase 1.5)", {
          sectionCount: layoutSections.length,
          maxCaptures: options.layoutOptions?.scrollVisionMaxCaptures ?? 10,
        });
      }

      // Extract section boundaries from layout result
      const sectionBoundaries: SectionBoundary[] = layoutSections
        .filter(
          (s: { position?: { startY: number; endY: number } }) =>
            s.position?.startY !== undefined && s.position?.endY !== undefined
        )
        .map((s: { position?: { startY: number; endY: number }; type?: string }, i: number) => ({
          sectionIndex: i,
          startY: s.position?.startY ?? 0,
          endY: s.position?.endY ?? 0,
          sectionType: s.type,
        }));

      if (sectionBoundaries.length >= 2) {
        // P0-2: Phase 1.5 captures only (browser required).
        // Vision analysis (Ollama) is deferred to Phase 2.5 after browser close
        // to avoid VRAM conflict (Chromium 2-4GB + Ollama 7.8GB > RTX 3060 12GB).
        const captureResult = await captureScrollPositionsFn(url, sectionBoundaries, {
          maxCaptures: options.layoutOptions?.scrollVisionMaxCaptures ?? 10,
          waitAfterScrollMs: 800,
          viewport: options.layoutOptions?.viewport,
          sharedBrowser,
        });

        // Store captures for deferred analysis in Phase 2.5
        state.scrollVisionCapturesForDeferred = captureResult.captures;

        if (isDevelopment()) {
          logger.debug(
            "[PageAnalyzeWorker] Scroll vision capture completed (analysis deferred to Phase 2.5)",
            {
              capturedPositions: captureResult.captures.length,
            }
          );
        }
      } else {
        if (isDevelopment()) {
          logger.debug(
            "[PageAnalyzeWorker] Scroll vision skipped: insufficient section boundaries",
            {
              boundaryCount: sectionBoundaries.length,
            }
          );
        }
      }
    } catch (scrollVisionError) {
      // Graceful Degradation: Scroll Vision capture failure does NOT fail the overall job
      const errorMessage =
        scrollVisionError instanceof Error ? scrollVisionError.message : String(scrollVisionError);

      logger.warn("[PageAnalyzeWorker] Scroll vision capture failed (non-fatal)", {
        error: errorMessage,
      });
    }

    await job.updateProgress(PHASE_PROGRESS.SCROLL_VISION_CAPTURE_COMPLETE);
  }

  // =====================================================
  // Memory Cleanup: GC after Layout + ScrollVision phases
  // Layout/ScrollVision local variables (layoutResult, captureResult) are
  // block-scoped and already eligible for GC. Trigger collection now
  // before Motion phase allocates new buffers.
  // =====================================================
  {
    const beforeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    tryGarbageCollect();
    if (isDevelopment()) {
      const afterRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
      logger.debug("[PageAnalyzeWorker] [MemCleanup] Post-Layout/ScrollVision GC", {
        beforeRssMb: beforeRss,
        afterRssMb: afterRss,
        reclaimedMb: beforeRss - afterRss,
      });
    }
  }

  // =====================================================
  // Phase 2: Motion Detection
  // =====================================================
  if (options.features?.motion !== false) {
    statusTracker.startPhase("motion");
    await job.updateProgress(PHASE_PROGRESS.MOTION_START);
    await job.log("[Phase 2] Motion detection started");

    // ADR-0057: Phase 0 の記録は検出が失敗しても残すため、検出の前に保存する（失敗は無視して続行）
    // ADR-0057: saved before detection so a Motion failure keeps it (a failure here is non-fatal)
    await persistLiveMotion(state, options, prisma);

    try {
      if (isDevelopment()) {
        logger.debug("[PageAnalyzeWorker] Starting motion detection");
      }

      // Motion detection timeout: デフォルト3分、最大10分
      // MCP Protocol 60秒制限は async worker 内では適用されないため、長時間検出が可能
      const motionTimeout = Math.min(
        options.motionOptions?.timeout ?? 180000,
        MOTION_DETECTION_TIMEOUT_CAP_MS // 最大10分（進捗 watchdog より短いことを types.ts が確かめる）
      );

      const html = state.html ?? "";

      const webglVisitContext = buildWebglVisitContext(state, options);
      // 締め切りが切れたら検出を止める信号 / Signal that stops the detection when the deadline expires
      const motionAbort = new AbortController();
      const detectionContext: MotionDetectionExtendedContext = {
        ...webglVisitContext,
        abortSignal: motionAbort.signal,
      };

      // 検出全体に motionTimeout の締め切りを効かせる。中の page.evaluate には上限が無く、
      // 締め切りが無いと返らないページで job が止まり続ける（lock は延長され続ける）。
      // 切れたら下の catch で motion を失敗にして次の段へ進み、motionAbort で検出を止める
      // （JS・WebGL・runtime の各段は context やブラウザを閉じ、保存の前と保存の 1 件ごとに
      // 確かめて止まる。internal task 01a20e04）。
      // Enforce motionTimeout on the whole detection: its page.evaluate calls have no
      // bound, so a page that never returns would hold the job forever (the lock keeps
      // being extended). On expiry the catch below fails the motion phase, the pipeline
      // moves on and motionAbort stops the detection: the JS, WebGL and runtime steps close
      // their context or browser and check before each save and per saved item (01a20e04).
      const motionResult = await withTimeout(
        defaultDetectMotion(
          html,
          url,
          {
            fetchExternalCss: true,
            maxPatterns: options.motionOptions?.maxPatterns ?? 100,
            // v0.1.0: WebGLサイト対応 - hybrid modeでCSS+ランタイム検出を実行
            detection_mode: "hybrid" as const,
            minDuration: 0,
            includeWarnings: true,
            enable_frame_capture: options.motionOptions?.enableFrameCapture ?? false,
            analyze_frames:
              (options.motionOptions?.enableFrameCapture ?? false) &&
              (options.motionOptions?.analyzeFrames ?? false),
            // v0.1.0: JSアニメーション検出を有効化
            detect_js_animations: options.motionOptions?.detectJsAnimations ?? true,
            // v0.1.0: WebGLアニメーション検出を有効化
            detect_webgl_animations: options.motionOptions?.detectWebglAnimations ?? true,
            saveToDb: options.motionOptions?.saveToDb ?? true,
            // v0.1.0: Motion検出タイムアウト（async workerでは長時間検出可能）
            timeout: motionTimeout,
            // video_options は完全なオブジェクトとして渡す（Zod output型に合わせる）
            video_options: {
              timeout: motionTimeout,
              record_duration: 5000,
              scroll_page: true,
              move_mouse: true,
              wait_until: "domcontentloaded" as const,
            },
          },
          {
            prisma: prisma as unknown as IPageAnalyzePrismaClient,
            webPageId: actualWebPageId,
            sourceUrl: url,
          } satisfies MotionDetectionContext,
          detectionContext,
          undefined,
          sharedBrowser
        ),
        motionTimeout,
        "motion"
      ).catch((error: unknown) => {
        motionAbort.abort();
        throw error;
      });

      state.motionResultForEmbedding = motionResult;

      // Granular progress: motion detection complete (halfway through motion phase)
      await job.updateProgress(55);

      statusTracker.completePhase("motion");
      completedPhases.push("motion");
      results.motion = buildMotionPhaseResults(
        motionResult,
        state.liveMotion ?? null,
        webglVisitContext,
        liveExtrasOf(state)
      );
      const { patternsDetected, jsAnimationsDetected } = results.motion;
      const webglCount = results.motion.webglAnimationsDetected ?? 0;

      if (isDevelopment()) {
        logger.debug("[PageAnalyzeWorker] Motion detection completed", {
          patternsDetected,
          jsAnimationsDetected,
          webglAnimationsDetected: webglCount > 0 ? webglCount : undefined,
        });
      }

      // MotionPattern DB保存
      if (actualWebPageId && motionResult.patterns && motionResult.patterns.length > 0) {
        try {
          state.motionSaveResult = await saveMotionPatterns(
            prisma as unknown as MotionPatternPrismaClient,
            actualWebPageId,
            motionResult.patterns,
            url
          );

          if (isDevelopment()) {
            logger.info("[PageAnalyzeWorker] MotionPatterns saved", {
              count: state.motionSaveResult.count,
              webPageId: actualWebPageId,
            });
          }
        } catch (motionSaveError) {
          // Graceful Degradation: MotionPattern保存失敗はジョブを中断しない
          logger.warn("[PageAnalyzeWorker] MotionPattern save failed", {
            error:
              motionSaveError instanceof Error ? motionSaveError.message : String(motionSaveError),
          });
        }
      }

      // JSAnimationPattern DB保存
      if (
        actualWebPageId &&
        motionResult.js_animations &&
        motionResult.js_animations.totalDetected > 0
      ) {
        state.jsAnimationsForEmbedding = motionResult.js_animations;

        // Path A (handler) で既に保存済みの場合はスキップ（double-save防止）
        // Path A は CDP + Web + Library パターンを保存するため、Path B より完全
        if (
          motionResult.jsSavedPatternCount !== undefined &&
          motionResult.jsSavedPatternCount > 0
        ) {
          state.jsSaveResult = {
            success: true,
            count: motionResult.jsSavedPatternCount,
            ids: [],
            idMapping: new Map(),
          };

          if (isDevelopment()) {
            logger.info(
              "[PageAnalyzeWorker] JSAnimationPatterns already saved by handler (Path A), skipping worker save",
              {
                savedCount: motionResult.jsSavedPatternCount,
                webPageId: actualWebPageId,
              }
            );
          }
        } else {
          // Path A が保存しなかった場合のフォールバック（Path B）
          try {
            state.jsSaveResult = await saveJsAnimationPatterns(
              prisma as unknown as JsAnimationPatternPrismaClient,
              actualWebPageId,
              motionResult.js_animations,
              url
            );

            if (isDevelopment()) {
              logger.info("[PageAnalyzeWorker] JSAnimationPatterns saved (Path B fallback)", {
                count: state.jsSaveResult.count,
                webPageId: actualWebPageId,
                cdpCount: motionResult.js_animations.cdpAnimations.length,
                webAnimCount: motionResult.js_animations.webAnimations.length,
              });
            }
          } catch (jsSaveError) {
            // Graceful Degradation: JSAnimationPattern保存失敗はジョブを中断しない
            logger.warn("[PageAnalyzeWorker] JSAnimationPattern save failed", {
              error: jsSaveError instanceof Error ? jsSaveError.message : String(jsSaveError),
            });
          }
        }
      }

      // Frame Analysis DB保存（analyze_frames=true かつ frame_analysis結果がある場合）
      if (actualWebPageId && motionResult.frame_analysis) {
        const frameAnalysisSaveResult = await saveFrameAnalysisToDbFn({
          frameAnalysis: motionResult.frame_analysis,
          frameCapture: motionResult.frame_capture,
          webPageId: actualWebPageId,
          sourceUrl: url,
        });

        if (isDevelopment()) {
          logger.info("[PageAnalyzeWorker] Frame analysis DB save result", {
            saved: frameAnalysisSaveResult.saved,
            error: frameAnalysisSaveResult.error,
            skipped: frameAnalysisSaveResult.skipped,
          });
        }
      }

      // Granular progress: motion DB saves complete
      await job.updateProgress(60);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      statusTracker.failPhase("motion", errorMessage);
      failedPhases.push("motion");

      logger.warn("[PageAnalyzeWorker] Motion detection failed", { error: errorMessage });
      await job.log(`[Phase 2] Motion FAILED: ${errorMessage}`);
    }
    await job.updateProgress(PHASE_PROGRESS.MOTION_COMPLETE);
    if (!failedPhases.includes("motion")) {
      const patternCount = state.motionResultForEmbedding?.patterns?.length ?? 0;
      await job.log(`[Phase 2] Motion complete: ${patternCount} patterns detected`);
    }
  } else {
    statusTracker.skipPhase("motion", "Disabled by options");
    await job.log("[Phase 2] Motion skipped (disabled)");
  }

  // ADR-0057: 要約は結果に載せたので記録を捨てる / the summary is in the results; drop the record
  state.liveMotion = null;
  state.liveMotionFrameDiff = null;
  state.liveMotionGpu = null;
  state.ingestWebglDetection = null;

  // =====================================================
  // Memory Cleanup: Close shared browser + GC after Motion phase
  // Chromium consumes 2-6GB RSS; releasing it before Phase 3+
  // prevents OOM during Quality/Narrative/Embedding phases.
  // motionResult (block-scoped) holds HTML buffers and intermediate detection data.
  // motionResultForEmbedding retains only patterns needed for embedding.
  // =====================================================
  {
    const beforeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);

    // Close shared browser to reclaim Chromium memory (2-6GB)
    // pageIngestAdapter.close() sets this.browser = null after closing
    try {
      logger.info("[PageAnalyzeWorker] [MemCleanup] Closing shared browser after Motion phase");
      await pageIngestAdapter.close();
    } catch (browserCloseError) {
      // Browser close failure must not crash the worker
      logger.warn("[PageAnalyzeWorker] [MemCleanup] Failed to close shared browser (non-fatal)", {
        error:
          browserCloseError instanceof Error
            ? browserCloseError.message
            : String(browserCloseError),
      });
    }

    tryGarbageCollect();
    if (isDevelopment()) {
      const afterRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
      logger.debug("[PageAnalyzeWorker] [MemCleanup] Post-Motion GC (browser closed)", {
        beforeRssMb: beforeRss,
        afterRssMb: afterRss,
        reclaimedMb: beforeRss - afterRss,
      });
    }
  }

  // =====================================================
  // Phase 2.5: Scroll Vision Analysis (deferred from Phase 1.5)
  // P0-2: Ollama Vision analysis runs AFTER browser close to avoid
  // VRAM conflict (Chromium 2-4GB + Ollama llama3.2-vision 7.8GB > RTX 3060 12GB).
  // Captures were stored in scrollVisionCapturesForDeferred during Phase 1.5.
  // =====================================================
  if (state.scrollVisionCapturesForDeferred && state.scrollVisionCapturesForDeferred.length > 0) {
    await extendJobLock(job, effectiveToken, effectiveLockDuration, "scroll-vision-analysis");

    try {
      // GPU Resource Manager: Acquire GPU for Vision analysis (unloads ONNX if on GPU)
      try {
        const visionAcquireResult = await gpuResourceManager.acquireForVision();
        logger.debug("[PageAnalyzeWorker] GPU acquired for vision", {
          result: visionAcquireResult,
        });
      } catch (gpuError) {
        logger.warn(
          "[PageAnalyzeWorker] GPU acquire for vision failed, continuing with default mode",
          {
            error: gpuError instanceof Error ? gpuError.message : String(gpuError),
          }
        );
        // Continue without GPU management - Ollama will use whatever resources are available
      }

      // P2-8: VRAM Readiness Probe - Ollama Vision実行前にGPU VRAM空き容量を確認
      const readinessProbe = new OllamaReadinessProbe();
      const probeResult = await readinessProbe.check();

      if (!probeResult.ready) {
        logger.warn(
          "[PageAnalyzeWorker] Ollama readiness probe failed, skipping scroll vision analysis",
          {
            reason: probeResult.reason,
            vram: probeResult.vram,
            waitRetries: probeResult.waitRetries,
            totalWaitMs: probeResult.totalWaitMs,
          }
        );
        // Graceful Degradation: VRAM不足時はVision分析をスキップ（ジョブは継続）
        state.scrollVisionCapturesForDeferred = null;
      }

      if (
        state.scrollVisionCapturesForDeferred &&
        state.scrollVisionCapturesForDeferred.length > 0
      ) {
        if (isDevelopment()) {
          logger.debug("[PageAnalyzeWorker] Starting deferred scroll vision analysis (Phase 2.5)", {
            captureCount: state.scrollVisionCapturesForDeferred.length,
            vramFreeMb: probeResult.vram?.freeMb,
            probeWaitRetries: probeResult.waitRetries,
          });
        }

        const visionResult: ScrollVisionResult = await analyzeScrollCapturesFn(
          state.scrollVisionCapturesForDeferred,
          {
            onProgress: createPhaseProgressInterpolator(
              job,
              PHASE_PROGRESS.SCROLL_VISION_ANALYSIS_START,
              PHASE_PROGRESS.SCROLL_VISION_ANALYSIS_COMPLETE
            ),
            // Each Ollama attempt (retries included) is progress, so the watchdog bounds one attempt,
            // not a capture's whole retry chain (PHASE25_CAPTURE_VISION_TIMEOUT_CAP_MS).
            // Ollama の各試行（リトライを含む）を進捗にする。watchdog が見るのは 1 枚のリトライ連鎖
            // 全体ではなく 1 回の試行になる。
            onAttempt: () => markJobProgress(job),
          }
        );
        state.scrollVisionResultForEmbedding = visionResult;

        // Merge scroll vision results into layout results
        mergeScrollVisionIntoLayout(results.layout, visionResult);

        // Save scroll vision results to DB (MotionPattern table)
        if (visionResult.scrollTriggeredAnimations.length > 0) {
          state.scrollVisionSaveResult = await saveScrollVisionResultsFn(
            prisma as unknown as ScrollVisionPrismaClient,
            actualWebPageId,
            visionResult,
            url
          );

          if (isDevelopment()) {
            logger.debug("[PageAnalyzeWorker] Scroll vision DB save", {
              success: state.scrollVisionSaveResult.success,
              count: state.scrollVisionSaveResult.count,
              idMappingSize: state.scrollVisionSaveResult.idMapping.size,
              error: state.scrollVisionSaveResult.error,
            });
          }
        }

        if (isDevelopment()) {
          logger.debug(
            "[PageAnalyzeWorker] Deferred scroll vision analysis completed (Phase 2.5)",
            {
              scrollTriggeredAnimations: visionResult.scrollTriggeredAnimations.length,
            }
          );
        }
      }
    } catch (scrollVisionError) {
      // Graceful Degradation: Scroll Vision analysis failure does NOT fail the overall job
      const errorMessage =
        scrollVisionError instanceof Error ? scrollVisionError.message : String(scrollVisionError);

      logger.warn("[PageAnalyzeWorker] Deferred scroll vision analysis failed (non-fatal)", {
        error: errorMessage,
      });
    }

    // Release capture buffers after analysis (PNG screenshots can be 5-20MB total)
    state.scrollVisionCapturesForDeferred = null;
    tryGarbageCollect();
  }

  // =====================================================
  // Ollama Vision Unload (2nd point): Free RAM after Phase 2.5 (Scroll Vision Analysis)
  // Phase 2.5でOllama Visionを使用した場合、Phase 3 (Quality) に向けてメモリを解放。
  // CPU-only環境(16GB RAM)ではPhase 3実行時のOOM回避に寄与する。
  // Phase 4 (Narrative) でVisionが必要な場合はOllamaが自動再ロードする。
  // 冪等: Phase 2.5でVisionを使わなかった場合もno-opで安全。
  // Note: GpuResourceManager.currentOwnerは'vision'のまま残るが、
  // Phase 5のacquireForEmbedding()で再度unloadが呼ばれても冪等のため実害なし。
  // 3箇所戦略: 1st=Phase 1完了後, 2nd=ここ(Phase 2.5完了後), 3rd=Phase 4完了後
  // =====================================================
  await unloadOllamaVisionModel();
}
