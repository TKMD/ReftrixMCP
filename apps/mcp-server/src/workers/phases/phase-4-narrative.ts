// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 4: Narrative Analysis, Memory Cleanups, Ollama Unload,
 * and Phase 4.5: Responsive Analysis.
 *
 * Extracted from page-analyze-worker.ts (TDA-C1).
 *
 * @module workers/phases/phase-4-narrative
 */

import { logger, isDevelopment } from "../../utils/logger";

import type {
  NarrativeHandlerInput,
  NarrativeHandlerResult,
} from "../../tools/page/handlers/types";
import type { UrlValidationResult } from "../../utils/url-validator";
import type { RobotsTxtCheckResult } from "@reftrixmcp/core";

import type { ResponsiveAnalysisResult } from "../../services/responsive/types";

import {
  type PhaseContext,
  type PipelineState,
  PHASE_PROGRESS,
  extendJobLock,
  unloadOllamaVisionModel,
  tryGarbageCollect,
} from "./types";

import { loadPhase5Config } from "../../config/phase5-config";

// ============================================================================
// NarrativePhaseDeps
// ============================================================================

/**
 * Dependencies injected into processNarrativePhase.
 *
 * Callers provide concrete implementations; the phase function stays testable.
 */
export interface NarrativePhaseDeps {
  /** Narrative analysis handler (from narrative-handler.ts) */
  handleNarrativeAnalysis: (input: NarrativeHandlerInput) => Promise<NarrativeHandlerResult>;

  /** Responsive analysis service */
  responsiveAnalysisService: {
    analyze: (url: string, opts: unknown) => Promise<ResponsiveAnalysisResult>;
  };

  /** Responsive persistence service (DB save) */
  responsivePersistenceService: {
    save: (webPageId: string, result: unknown) => Promise<string>;
  };

  /** SSRF validation for external URLs */
  validateExternalUrl: (url: string) => UrlValidationResult;

  /** robots.txt permission check */
  isUrlAllowedByRobotsTxt: (
    url: string,
    respectRobotsTxt?: boolean
  ) => Promise<RobotsTxtCheckResult>;
}

// ============================================================================
// processNarrativePhase
// ============================================================================

/**
 * Execute Phase 4 (Narrative Analysis), post-narrative memory cleanups,
 * Ollama Vision unload (3rd point), pre-embedding buffer release,
 * and Phase 4.5 (Responsive Analysis).
 *
 * Mutates `state` in place — sets `results.narrative`, `results.responsive`,
 * pushes to `completedPhases` / `failedPhases`, nullifies `state.html`,
 * and trims `layoutResultForNarrative`.
 */
export async function processNarrativePhase(
  state: PipelineState,
  ctx: PhaseContext,
  deps: NarrativePhaseDeps
): Promise<void> {
  const { job, options, url, effectiveToken, effectiveLockDuration, statusTracker } = ctx;

  const {
    actualWebPageId,
    completedPhases,
    failedPhases,
    layoutResultForNarrative,
    screenshotBase64,
    memoryAborted,
    narrativePreDisabled,
    visionPreDisabled,
  } = state;

  // results is always initialized to {} before phase functions are called
  const results = state.results!;

  // =====================================================
  // Phase 4: Narrative Analysis
  // =====================================================
  // Extend lock before potentially long-running Narrative/Vision phase
  await extendJobLock(job, effectiveToken, effectiveLockDuration, "narrative");

  // Narrative is disabled if: user opt-out, memory aborted, or pre-degradation disabled it
  const narrativeEnabled =
    !memoryAborted && !narrativePreDisabled && options.narrativeOptions?.enabled !== false;
  if (narrativeEnabled) {
    statusTracker.startPhase("narrative");
    await job.updateProgress(PHASE_PROGRESS.NARRATIVE_START);
    await job.log("[Phase 4] Narrative analysis started");

    try {
      if (isDevelopment()) {
        logger.info("[PageAnalyzeWorker] Starting narrative analysis", {
          includeVision: options.narrativeOptions?.includeVision ?? true,
          saveToDb: options.narrativeOptions?.saveToDb ?? true,
        });
      }

      // Narrative分析入力を構築
      // visionPreDisabled が true の場合、vision を強制無効化（HTMLサイズ or メモリ圧迫）
      const effectiveIncludeVision = visionPreDisabled
        ? false
        : (options.narrativeOptions?.includeVision ?? true);
      const narrativeInput: NarrativeHandlerInput = {
        html: state.html!,
        narrativeOptions: {
          enabled: true,
          saveToDb: options.narrativeOptions?.saveToDb ?? true,
          includeVision: effectiveIncludeVision,
          visionTimeoutMs: options.narrativeOptions?.visionTimeoutMs ?? 300000,
          generateEmbedding: options.narrativeOptions?.generateEmbedding ?? true,
        },
      };

      // スクリーンショットがある場合は渡す（Vision分析用）
      if (screenshotBase64) {
        narrativeInput.screenshot = screenshotBase64;
      }

      // webPageIdがある場合は渡す（DB保存用）
      if (actualWebPageId) {
        narrativeInput.webPageId = actualWebPageId;
      }

      // 既存分析結果を渡す（Narrative分析の精度向上）
      if (layoutResultForNarrative) {
        narrativeInput.existingAnalysis = {};
        if (layoutResultForNarrative.cssVariables) {
          narrativeInput.existingAnalysis.cssVariables = layoutResultForNarrative.cssVariables;
        }
        if (layoutResultForNarrative.sections) {
          narrativeInput.existingAnalysis.sections = layoutResultForNarrative.sections;
        }
        // visualFeatures = スクリーンショットから決定論的に抽出した色・テーマ（Narrative の色彩印象の根拠）。
        // visionFeatures（Vision API の解析結果）とは別物で、以前は後者が誤ってここに渡されていた。
        // visualFeatures = colours / theme extracted deterministically from the screenshot (evidence for
        // the colour impression). Not the Vision API's `visionFeatures`, which used to be passed here.
        if (layoutResultForNarrative.visualFeatures) {
          narrativeInput.existingAnalysis.visualFeatures = layoutResultForNarrative.visualFeatures;
        }
        if (layoutResultForNarrative.externalCssContent) {
          narrativeInput.externalCss = layoutResultForNarrative.externalCssContent;
        }
      }

      const narrativeHandlerResult = await deps.handleNarrativeAnalysis(narrativeInput);

      if (narrativeHandlerResult.success && narrativeHandlerResult.narrative) {
        statusTracker.completePhase("narrative");
        completedPhases.push("narrative");
        results.narrative = {
          moodCategory: narrativeHandlerResult.narrative.worldView.moodCategory,
          confidence: narrativeHandlerResult.narrative.confidence ?? 0,
          visionUsed: options.narrativeOptions?.includeVision ?? true,
        };

        if (isDevelopment()) {
          logger.info("[PageAnalyzeWorker] Narrative analysis completed", {
            moodCategory: results.narrative.moodCategory,
            confidence: results.narrative.confidence,
            processingTimeMs: narrativeHandlerResult.processingTimeMs,
            savedId: narrativeHandlerResult.savedId,
          });
        }
      } else if (narrativeHandlerResult.error) {
        throw new Error(narrativeHandlerResult.error.message);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      statusTracker.failPhase("narrative", errorMessage);
      failedPhases.push("narrative");

      logger.warn("[PageAnalyzeWorker] Narrative analysis failed", { error: errorMessage });
      await job.log(`[Phase 4] Narrative FAILED: ${errorMessage}`);
    }
    await job.updateProgress(PHASE_PROGRESS.NARRATIVE_COMPLETE);
    if (!failedPhases.includes("narrative")) {
      await job.log("[Phase 4] Narrative complete");
    }
  } else if (memoryAborted || narrativePreDisabled) {
    const reason = memoryAborted ? "memory pressure" : "large HTML pre-degradation";
    statusTracker.skipPhase(
      "narrative",
      memoryAborted ? "Skipped due to memory pressure" : "Skipped due to large HTML pre-degradation"
    );
    await job.log(`[Phase 4] Narrative skipped (${reason})`);
  } else {
    statusTracker.skipPhase("narrative", "Disabled by options");
    await job.log("[Phase 4] Narrative skipped (disabled)");
  }

  // =====================================================
  // Memory Cleanup: GC after Narrative phase
  // narrativeInput and narrativeHandlerResult are block-scoped.
  // This cleanup prepares for the Embedding phase.
  // =====================================================
  {
    const beforeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    tryGarbageCollect();
    if (isDevelopment()) {
      const afterRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
      logger.debug("[PageAnalyzeWorker] [MemCleanup] Post-Narrative GC", {
        beforeRssMb: beforeRss,
        afterRssMb: afterRss,
        reclaimedMb: beforeRss - afterRss,
      });
    }
  }

  // =====================================================
  // Ollama Vision Unload (3rd point): Free RAM before Embedding phase
  // CPU-only環境(16GB RAM)でOllama Vision(~10.6GB)がembeddingメモリを圧迫するのを防止。
  // GpuResourceManager.acquireForEmbedding()はGPU無し環境でunloadをスキップするため、
  // ここで明示的にアンロードする。失敗してもnon-fatalで続行。
  // Phase 4 (Narrative) でVisionが再ロードされるため、Embedding前に再度アンロードが必要。
  // 冪等なので多重呼び出しも安全。
  // 3箇所戦略: 1st=Phase 1完了後, 2nd=Phase 2.5完了後, 3rd=ここ(Phase 4完了後)
  // =====================================================
  await unloadOllamaVisionModel();

  // =====================================================
  // Memory Cleanup: Release large buffers before Phase 5 (Embedding)
  // html (15-50MB per large site) is no longer needed after Phase 4 (Narrative).
  // screenshotBase64 (5-15MB) is retained for Phase 5 DINOv2 visual embedding
  // and released after Phase 5 completes.
  // layoutResultForNarrative is trimmed to keep only sections and
  // backgroundDesigns needed for embedding generation.
  // =====================================================
  {
    const beforeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    state.html = null;

    // OOM-5: screenshotBase64 の早期解放
    // Phase 5 は screenshotPngPath 経由で PNG を読み込むため、
    // 親プロセスの screenshotBase64 (100-400MB) は不要。
    // OOM-5: Early release of screenshotBase64.
    // Phase 5 reads PNG via screenshotPngPath in child,
    // so parent's screenshotBase64 (100-400MB) is unnecessary.
    if (state.screenshotPngPath) {
      state.screenshotBase64 = undefined;
    }

    // Trim layoutResultForNarrative: keep only sections + backgroundDesigns for embedding
    // Release large fields: externalCssContent, cssSnippet, visionFeatures, cssVariables, etc.
    // Also strip htmlSnippet from each section — it is no longer needed after Phase 4
    // and can be 10-50KB per section, adding up to significant memory on large pages.
    if (state.layoutResultForNarrative) {
      delete state.layoutResultForNarrative.html;
      delete state.layoutResultForNarrative.cssSnippet;
      delete state.layoutResultForNarrative.externalCssContent;
      delete state.layoutResultForNarrative.externalCssMeta;
      delete state.layoutResultForNarrative.screenshot;
      delete state.layoutResultForNarrative.visionFeatures;
      delete state.layoutResultForNarrative.textRepresentation;
      delete state.layoutResultForNarrative.visualFeatures;
      delete state.layoutResultForNarrative.cssVariables;
      delete state.layoutResultForNarrative.cssFramework;

      // Release per-section htmlSnippet to reduce heap before Phase 5 fork JSON.stringify
      if (state.layoutResultForNarrative.sections) {
        for (const section of state.layoutResultForNarrative.sections) {
          delete section.htmlSnippet;
        }
      }

      // PR7e-β1: Phase 4 → Phase 5 sections 件数上限 (ADR-0012 §3 BLOCKER 4)
      // 大量セクション (例: Stripe 697 parts / ~100 sections) で Phase 5 の
      // DINOv2 Visual Embedding 生成時の RSS 急増を防ぐ。
      //
      // PR7e-β1: Phase 4 → Phase 5 sections cap (ADR-0012 §3 BLOCKER 4)
      // Prevents RSS spikes during per-section DINOv2 Visual Embedding on
      // section-heavy pages (e.g. Stripe 697 parts / ~100 sections).
      if (
        Array.isArray(state.layoutResultForNarrative.sections) &&
        state.layoutResultForNarrative.sections.length > 0
      ) {
        const { maxSectionsInput } = loadPhase5Config();
        const originalCount = state.layoutResultForNarrative.sections.length;
        if (originalCount > maxSectionsInput) {
          state.layoutResultForNarrative.sections = state.layoutResultForNarrative.sections.slice(
            0,
            maxSectionsInput
          );
          logger.warn("[PageAnalyzeWorker] Phase 5 sections capped", {
            originalCount,
            cappedCount: maxSectionsInput,
            dropped: originalCount - maxSectionsInput,
            envVar: "PHASE5_MAX_SECTIONS_INPUT",
          });
        } else if (isDevelopment()) {
          logger.debug("[PageAnalyzeWorker] Phase 5 sections within cap", {
            sectionCount: originalCount,
            cap: maxSectionsInput,
          });
        }
      }
    }

    tryGarbageCollect();
    if (isDevelopment()) {
      const afterRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
      logger.debug("[PageAnalyzeWorker] [MemCleanup] Pre-Embedding buffer release", {
        beforeRssMb: beforeRss,
        afterRssMb: afterRss,
        reclaimedMb: beforeRss - afterRss,
        releasedRefs: ["html", "screenshotBase64 (released if screenshotPngPath exists)"],
        trimmedRefs: [
          "layoutResultForNarrative (kept: sections, backgroundDesigns; stripped: htmlSnippet)",
        ],
      });
    }
  }

  // =====================================================
  // Phase 4.5: Responsive Analysis
  // =====================================================
  const responsiveEnabled = options.responsiveOptions?.enabled !== false;
  if (responsiveEnabled && actualWebPageId && !memoryAborted) {
    statusTracker.startPhase("responsive");
    await job.log("[Phase 4.5] Responsive analysis started");
    await job.updateProgress(PHASE_PROGRESS.RESPONSIVE_START);
    await extendJobLock(job, effectiveToken, effectiveLockDuration, "responsive");

    try {
      // SSRF対策: URLを検証
      const urlValidation = deps.validateExternalUrl(url);
      if (!urlValidation.valid) {
        logger.warn("[PageAnalyzeWorker] Responsive SSRF blocked", {
          url,
          error: urlValidation.error,
        });
        statusTracker.skipPhase("responsive", `SSRF blocked: ${urlValidation.error}`);
      } else {
        // robots.txt チェック（respect_robots_txt パラメータを伝搬）
        const robotsResult = await deps.isUrlAllowedByRobotsTxt(url, options.respectRobotsTxt);
        if (!robotsResult.allowed) {
          logger.warn("[PageAnalyzeWorker] Responsive blocked by robots.txt", {
            url,
            reason: robotsResult.reason,
          });
          statusTracker.skipPhase(
            "responsive",
            `Robots.txt blocked: ${robotsResult.reason}. ` +
              `Use respect_robots_txt: false to override. ` +
              `Note: Overriding may have legal implications (e.g., EU DSM Directive Article 4).`
          );
        } else {
          // crawl-delay を取得（秒→ミリ秒変換、上限30秒）
          const MAX_CRAWL_DELAY_MS = 30000;
          const crawlDelayMs =
            robotsResult.crawlDelay !== undefined
              ? Math.min(robotsResult.crawlDelay * 1000, MAX_CRAWL_DELAY_MS)
              : undefined;

          const responsiveOpts: {
            enabled: boolean;
            viewports?: Array<{ name: string; width: number; height: number }>;
            include_screenshots?: boolean;
            include_diff_images?: boolean;
            diff_threshold?: number;
            detect_navigation?: boolean;
            detect_visibility?: boolean;
            detect_layout?: boolean;
            crawlDelayMs?: number;
          } = { enabled: true };

          const rOpts = options.responsiveOptions;
          if (rOpts?.viewports !== undefined) responsiveOpts.viewports = rOpts.viewports;
          if (rOpts?.include_screenshots !== undefined)
            responsiveOpts.include_screenshots = rOpts.include_screenshots;
          if (rOpts?.include_diff_images !== undefined)
            responsiveOpts.include_diff_images = rOpts.include_diff_images;
          if (rOpts?.diff_threshold !== undefined)
            responsiveOpts.diff_threshold = rOpts.diff_threshold;
          if (rOpts?.detect_navigation !== undefined)
            responsiveOpts.detect_navigation = rOpts.detect_navigation;
          if (rOpts?.detect_visibility !== undefined)
            responsiveOpts.detect_visibility = rOpts.detect_visibility;
          if (rOpts?.detect_layout !== undefined)
            responsiveOpts.detect_layout = rOpts.detect_layout;
          if (crawlDelayMs !== undefined) responsiveOpts.crawlDelayMs = crawlDelayMs;

          // 最大2分のタイムアウト（clearTimeout でタイマーリーク防止）
          const responsiveTimeout = 120000;
          let responsiveTimerId: ReturnType<typeof setTimeout> | undefined;
          const responsiveResult = await Promise.race([
            deps.responsiveAnalysisService.analyze(url, responsiveOpts),
            new Promise<never>((_, reject) => {
              responsiveTimerId = setTimeout(
                () => reject(new Error("Responsive analysis timeout")),
                responsiveTimeout
              );
            }),
          ]).finally(() => {
            if (responsiveTimerId) clearTimeout(responsiveTimerId);
          });

          // DB保存
          const saveToDb = options.responsiveOptions?.save_to_db !== false;
          let responsiveAnalysisId: string | undefined;
          if (saveToDb && responsiveResult) {
            try {
              responsiveAnalysisId = await deps.responsivePersistenceService.save(
                actualWebPageId,
                responsiveResult
              );
            } catch (saveError) {
              logger.warn("[PageAnalyzeWorker] Responsive DB save failed", {
                error: saveError instanceof Error ? saveError.message : String(saveError),
              });
            }
          }

          results.responsive = {
            differencesDetected: responsiveResult.differences.length,
            breakpointsDetected: responsiveResult.breakpoints.length,
            viewportsAnalyzed: responsiveResult.viewportsAnalyzed.map((v) => ({
              name: v.name,
              width: v.width,
              height: v.height,
            })),
            analysisTimeMs: responsiveResult.analysisTimeMs,
            ...(responsiveAnalysisId ? { responsiveAnalysisId } : {}),
          };

          statusTracker.completePhase("responsive");
          completedPhases.push("responsive");
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      statusTracker.failPhase("responsive", errorMessage);
      logger.warn("[PageAnalyzeWorker] Responsive analysis failed (graceful degradation)", {
        error: errorMessage,
      });
      await job.log(`[Phase 4.5] Responsive FAILED: ${errorMessage}`);
      // Graceful degradation: メイン結果に影響しない
    }
    await job.updateProgress(PHASE_PROGRESS.RESPONSIVE_COMPLETE);
    if (completedPhases.includes("responsive")) {
      await job.log("[Phase 4.5] Responsive complete");
    }
  } else if (!responsiveEnabled) {
    statusTracker.skipPhase("responsive", "Disabled by options");
  } else if (memoryAborted) {
    statusTracker.skipPhase("responsive", "Skipped due to memory pressure");
  }
}
