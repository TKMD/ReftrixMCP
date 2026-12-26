// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 (Ingest) & Phase 0.5 (WebPage DB save)
 *
 * Extracted from page-analyze-worker.ts (TDA-C1) for phase-level modularity.
 *
 * Phase 0: HTML Ingest via PageIngestAdapter (Playwright-based)
 * Phase 0.5: WebPage DB upsert (sanitizedHtml, htmlHash, normalizedUrl)
 *
 * @module workers/phases/phase-0-ingest
 */

import { createHash } from "crypto";
import type { Browser } from "playwright";

import type { IngestAdapterOptions, IngestResult } from "../../services/page-ingest-adapter";
import { sanitizeHtml } from "../../utils/html-sanitizer";
import { stripPartPids } from "../../utils/part-pid";
import { isPartLiveGeometryEnabled } from "../../services/part/part-live-geometry";
import { sanitizedPageMeta } from "../../utils/page-meta-text";
import {
  isLiveMotionGpuModeEnabled,
  observeLiveMotionWithGpu,
  shouldObserveWithGpu,
  type GpuObservationOptions,
  type LiveMotionGpuObservation,
} from "../../services/motion/live-motion-gpu-probe";
import { logger, isDevelopment } from "../../utils/logger";
import { JobFailureError } from "../../utils/job-failure";
import { normalizeUrlForStorage } from "../../utils/url-normalizer";
import { buildPhase05UpsertArgs } from "./web-page-ingest-writes";
import type { IScreenshotPersistenceService } from "../../services/screenshot-persistence.service";

import {
  type PipelineState,
  type PhaseContext,
  PHASE_PROGRESS,
  HTML_LARGE_THRESHOLD,
  HTML_HUGE_THRESHOLD,
  tryGarbageCollect,
} from "./types";

// ============================================================================
// Helpers
// ============================================================================

/**
 * 番号付き HTML と実測（パーツ・セクション、ADR-0056）を state に移し、他のフェーズと保存に使う
 * 番号なしの HTML を返す。番号付き HTML はレイアウト解析とパーツ抽出だけが使う。
 * Moves the numbered HTML and the part / section geometry (ADR-0056) into the state and returns
 * the unnumbered HTML every other phase and every persisted string uses. Only layout analysis and
 * part extraction see the numbered HTML.
 */
export function takeIngestGeometry(state: PipelineState, ingestResult: IngestResult): string {
  const partGeometry = ingestResult.partGeometry ?? null;
  const sectionGeometry = ingestResult.sectionGeometry ?? null;
  const partStyles = ingestResult.partStyles ?? null;
  if (partGeometry === null && sectionGeometry === null && partStyles === null) {
    return ingestResult.html;
  }
  state.layoutHtml = ingestResult.html;
  state.partGeometry = partGeometry;
  state.partStyles = partStyles;
  state.sectionGeometry = sectionGeometry;
  return stripPartPids(ingestResult.html);
}

/** Motion が有効か（無効にされていなければ有効）/ Whether motion is enabled (unless disabled) */
function isMotionEnabled(options: PhaseContext["options"]): boolean {
  return options.features?.motion !== false;
}

/**
 * 実ブラウザでの動きの記録（ADR-0057）を state に移す。Phase 2 が要約して結果に載せる。
 * Moves the live motion record (ADR-0057) into the state; Phase 2 summarizes it into the result.
 */
function takeLiveMotion(state: PipelineState, ingestResult: IngestResult): void {
  state.liveMotion = ingestResult.liveMotion ?? null;
  // 取り込み時の WebGL 判定は捨てず、Phase 2 が専用ブラウザでのアクセスを省くかの判断に使う
  // The ingest-time WebGL check is kept for Phase 2's decision on skipping the dedicated visit
  state.ingestWebglDetection = ingestResult.webglDetection ?? null;
  // ADR-0057 Amendment 3: 時間をおいた画面の差分。Phase 2 が結果に載せる
  // ADR-0057 Amendment 3: the timed frame-diff; Phase 2 puts it in the results
  state.liveMotionFrameDiff = ingestResult.frameDiff ?? null;
}

/**
 * GPU mode（opt-in、ADR-0057 Amendment 3）の観測の条件。環境変数 `LIVE_MOTION_GPU_MODE=true`、Motion が
 * 有効、記録が WebGL の関与を示し hardware が見えていない、のすべてを満たすときだけ観測のオプション
 * （取り込みと同じ viewport）を返す。それ以外は null で、既定では常に null。
 * Conditions for the opt-in GPU-mode observation (ADR-0057 Amendment 3): returns the observation options
 * (the ingest's viewport) only when `LIVE_MOTION_GPU_MODE=true`, Motion is on, and the record shows
 * WebGL involvement without a hardware renderer; otherwise null (always null by default).
 */
function gpuObservationOptions(
  state: PipelineState,
  ingestResult: IngestResult,
  options: PhaseContext["options"],
  deadlineAt: number
): GpuObservationOptions | null {
  if (!isMotionEnabled(options) || !isLiveMotionGpuModeEnabled()) return null;
  const decision = shouldObserveWithGpu(state.liveMotion ?? null);
  logger.info("[PageAnalyzeWorker] Live motion GPU mode decision", {
    observe: decision.observe,
    reason: decision.reason,
  });
  if (!decision.observe) return null;
  return { ...gpuViewportOptions(ingestResult), deadlineAt };
}

/** 取り込みと同じ viewport を観測に渡す（取れなければ既定）/ The ingest's viewport for the observation (default when unknown) */
function gpuViewportOptions(ingestResult: IngestResult): GpuObservationOptions {
  const width = ingestResult.viewportInfo?.viewportWidth ?? 0;
  const height = ingestResult.viewportInfo?.viewportHeight ?? 0;
  return width > 0 && height > 0 ? { viewport: { width, height } } : {};
}

/**
 * GPU mode の観測を state に移す。既定では何もしない。どの失敗も Phase 0 を止めない（fail-open）。
 * Moves the GPU-mode observation into the state. Does nothing by default; no failure stops Phase 0
 * (fail-open).
 */
async function takeLiveMotionGpu(
  state: PipelineState,
  url: string,
  ingestResult: IngestResult,
  options: PhaseContext["options"],
  deps: Pick<IngestPhaseDeps, "observeLiveMotionGpu">,
  deadlineAt: number
): Promise<void> {
  state.liveMotionGpu = null;
  const observation = gpuObservationOptions(state, ingestResult, options, deadlineAt);
  if (observation === null) return;
  try {
    const observe = deps.observeLiveMotionGpu ?? observeLiveMotionWithGpu;
    state.liveMotionGpu = await observe(url, observation);
  } catch (error) {
    logger.warn("[PageAnalyzeWorker] Live motion GPU observation failed (non-fatal)", {
      error: error instanceof Error ? error.message : String(error),
    });
    state.liveMotionGpu = null;
  }
}

// ============================================================================
// Types
// ============================================================================

/**
 * Phase 0 (Ingest) の依存注入インターフェース
 *
 * テスト容易性のため、pageIngestAdapter と prisma を外部から注入する。
 * Dependency injection interface for Phase 0 (Ingest) to enable testability.
 */
export interface IngestPhaseDeps {
  pageIngestAdapter: {
    ingest: (options: IngestAdapterOptions & { url: string }) => Promise<IngestResult>;
    getSharedBrowser: () => Promise<Browser>;
  };
  prisma: {
    webPage: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma upsert args use SelectSubset<T> generics incompatible with structural types
      upsert: (args: any) => Promise<{ id: string }>;
    };
  };
  /**
   * GPU mode の観測（テスト用の差し替え。既定は `observeLiveMotionWithGpu`、ADR-0057 Amendment 3）。
   * GPU-mode observation (a test seam; defaults to `observeLiveMotionWithGpu`, ADR-0057 Amendment 3).
   */
  observeLiveMotionGpu?: (
    url: string,
    options?: GpuObservationOptions
  ) => Promise<LiveMotionGpuObservation | null>;
  /**
   * Screenshot 永続化サービス（v0.4.0）
   * Screenshot persistence service (v0.4.0)
   *
   * Phase 0 で取得した fullPage screenshot を `<REFTRIX_SCREENSHOT_ROOT>/phase5/`
   * に保存し、Phase 5 Queue-based Backfill から参照可能にする。
   *
   * Persists the fullPage screenshot to `<REFTRIX_SCREENSHOT_ROOT>/phase5/`
   * so Phase 5 Queue-based Backfill jobs can access it asynchronously.
   */
  screenshotPersistenceService: IScreenshotPersistenceService;
  /**
   * Phase 0 Early INSERT (PR-B / v0.4.0 PR7e P4) flag.
   *
   * When `true`, the orchestrator has already upserted a minimal
   * `web_pages` row before Phase 0 starts (W0). This phase must therefore
   * NOT overwrite `analysisStatus` in its own upsert (W1) — otherwise the
   * failure-path `markAnalysisFailed` would race with Phase 0.5's "pending"
   * write and the row could end up stuck in the wrong terminal state.
   *
   * `true` の場合、オーケストレーター側で Phase 0 開始前に `web_pages` 行が
   * 先行 INSERT 済み (W0)。Phase 0.5 は自身の upsert (W1) で
   * `analysisStatus` を再度書き換えてはならない (失敗パスの
   * `markAnalysisFailed` と競合するため)。
   *
   * @default false
   */
  phase0EarlyInsertEnabled?: boolean;
}

// ============================================================================
// Phase 0: Ingest + Phase 0.5: WebPage DB Save
// ============================================================================

/**
 * Phase 0 (HTML Ingest) および Phase 0.5 (WebPage DB save) を実行する。
 *
 * 1. PageIngestAdapter 経由で HTML + スクリーンショットを取得
 * 2. 共有ブラウザインスタンスを取得
 * 3. HTML サイズに基づく事前劣化判定（narrative/vision の無効化）
 * 4. saveToDb !== false の場合、サニタイズ済み HTML を WebPage テーブルに upsert
 * 5. メモリクリーンアップ（tryGarbageCollect）
 *
 * Executes Phase 0 (HTML Ingest) and Phase 0.5 (WebPage DB save).
 *
 * @param state  - Mutable pipeline state (html, screenshotBase64, etc. are written here)
 * @param ctx    - Immutable phase context (job, options, url, webPageId, statusTracker)
 * @param deps   - Injected dependencies (pageIngestAdapter, prisma)
 * @returns The shared Browser instance for subsequent phases
 */
export async function processIngestPhase(
  state: PipelineState,
  ctx: PhaseContext,
  deps: IngestPhaseDeps
): Promise<Browser> {
  const { job, options, url, webPageId, statusTracker } = ctx;
  const phase0EarlyInsertEnabled = deps.phase0EarlyInsertEnabled === true;

  // =====================================================
  // Phase 0: Ingest (HTML取得)
  // =====================================================
  statusTracker.startPhase("initializing");
  await job.updateProgress(PHASE_PROGRESS.INGEST_START);
  await job.log(`[Phase 0] Ingest started: ${url}`);

  if (isDevelopment()) {
    logger.debug("[PageAnalyzeWorker] Starting HTML fetch", { url });
  }

  const fetchTimeout = options.timeout ?? 60000;
  const ingestOptions: IngestAdapterOptions & { url: string } = {
    url,
    timeout: fetchTimeout,
    // PageIngestAdapter features: DOM stability, WebGL detection, user interaction
    waitForDomStable: true,
    simulateUserInteraction: true,
    skipScreenshot: false,
    capturePartGeometry: isPartLiveGeometryEnabled(),
    // パーツ実測が無効でも、パーツの computed style だけは測る（無効だと computed_styles が空になる）
    // Even with part live geometry off, read the parts' computed styles (off left computed_styles empty)
    capturePartStyles: true,
    // ADR-0056: セクションの実測は常に取る（パーツ実測の設定とは独立）
    // ADR-0056: section geometry is always captured (independent of part live geometry)
    captureSectionGeometry: true,
    // ADR-0057: 実ブラウザでの動きを集める（Motion を無効にしたときは集めない）
    // ADR-0057: collect live motion (not when motion is disabled)
    captureLiveMotion: isMotionEnabled(options),
    // ADR-0057 Amendment 3 / 5: 時間をおいた画面の差分（最後に撮る、2.8 秒以内。動いていればおよそ 0.7 秒）
    // ADR-0057 Amendment 3 / 5: timed frame-diff (taken last, within 2.8 s; about 0.7 s when moving)
    captureFrameDiff: isMotionEnabled(options),
    ...(options.layoutOptions?.viewport
      ? {
          viewport: {
            width: options.layoutOptions.viewport.width,
            height: options.layoutOptions.viewport.height,
          },
        }
      : {}),
  };
  // 取り込みの締め切り（ジョブの timeout）。GPU の観測はこの残りの中に収める
  // The ingest deadline (the job's timeout); the GPU observation must fit in what remains of it
  const ingestDeadlineAt = Date.now() + fetchTimeout;
  const ingestResult = await deps.pageIngestAdapter.ingest(ingestOptions);

  if (!ingestResult.success || !ingestResult.html) {
    throw new JobFailureError(ingestResult.failure ?? { code: "FETCH_HTML_FAILED" });
  }

  // 番号付き HTML はレイアウト解析とパーツ抽出だけに渡す。他の全フェーズと保存は従来と同じ HTML を使う。
  // Numbered HTML goes only to layout analysis and part extraction; every other phase and every
  // persisted string keeps the usual (unnumbered) HTML.
  const html = takeIngestGeometry(state, ingestResult);
  takeLiveMotion(state, ingestResult);
  await takeLiveMotionGpu(state, url, ingestResult, options, deps, ingestDeadlineAt);
  // Extract screenshot reference early; ingestResult will be released after Phase 0.5
  const screenshotBase64: string | undefined = ingestResult.screenshots?.[0]?.data;
  statusTracker.completePhase("initializing");
  state.completedPhases.push("ingest");
  await job.updateProgress(PHASE_PROGRESS.INGEST_COMPLETE);
  await job.log(
    `[Phase 0] Ingest complete: HTML ${html ? `${Math.round(html.length / 1024)}KB` : "empty"}, screenshot ${screenshotBase64 ? "captured" : "none"}`
  );

  // Store in pipeline state
  state.html = html;
  state.screenshotBase64 = screenshotBase64;

  // =====================================================
  // Browser sharing: PageIngestAdapterのブラウザを再利用（4→1プロセス削減）
  // ScrollVision, JSAnimation, WebGL検出で共有し、OOMクラッシュを防止
  // =====================================================
  const sharedBrowser = await deps.pageIngestAdapter.getSharedBrowser();

  if (isDevelopment()) {
    logger.debug("[PageAnalyzeWorker] HTML fetch completed", {
      htmlLength: html.length,
      hasScreenshot: !!screenshotBase64,
      sharedBrowserConnected: sharedBrowser.isConnected(),
    });
  }

  // =====================================================
  // HTML size pre-degradation check
  // =====================================================
  // Heavy JS sites produce large HTML; preemptively disable expensive phases
  // to prevent OOM before memory pressure actually builds up
  if (html.length > HTML_HUGE_THRESHOLD) {
    logger.warn("[PageAnalyzeWorker] [Large HTML] Disabling narrative+vision", {
      htmlLength: html.length,
      threshold: HTML_HUGE_THRESHOLD,
      url,
    });
    state.narrativePreDisabled = true;
    state.visionPreDisabled = true;
  } else if (html.length > HTML_LARGE_THRESHOLD) {
    logger.warn("[PageAnalyzeWorker] [Large HTML] Disabling vision LLM", {
      htmlLength: html.length,
      threshold: HTML_LARGE_THRESHOLD,
      url,
    });
    state.visionPreDisabled = true;
  }

  // =====================================================
  // Phase 0.5: WebPage DB保存（async mode固有）
  // =====================================================
  // saveToDb が明示的に false でない限り、WebPageレコードを保存
  // これにより layout.inspect(pageId=webPageId) でのNOT_FOUNDを防止
  //
  // SAVETODB SEMANTICS — UNIFIED CONTRACT (FIND-PR-B-009):
  // `options.layoutOptions?.saveToDb !== false` is the canonical gate
  // (symmetric with W0 at `page-analyze-worker.ts:~1192`). See the full
  // contract comment at the W0 site for the authoritative specification.
  // Summary:
  //   - `saveToDb === undefined` (default) → PERSIST
  //   - `saveToDb === true` → PERSIST
  //   - `saveToDb === false` → SKIP (explicit opt-out)
  // Both sites MUST use `!== false` to preserve default behavior and keep
  // W0/W1 in sync. See ADR-0016 Amendment 4 item (d).
  if (options.layoutOptions?.saveToDb !== false) {
    try {
      // HTMLをサニタイズ（XSS対策 - DB保存用）
      // preserveDocumentStructure: true でドキュメント構造を保持
      // aXeアクセシビリティ検証で<html lang>と<title>が必要
      // セキュリティ契約: 1.5MB超のHTMLではDOMPurifyがバイパスされ、
      // preStripDangerousTagsのみ適用される。この場合、属性ベースXSS
      // (onerror, javascript:URL等)が残存する。このHTMLはDB保存専用であり、
      // ブラウザで直接レンダリングしてはならない。
      const sanitizedHtml = sanitizeHtml(html, { preserveDocumentStructure: true });
      const htmlHash = createHash("sha256").update(sanitizedHtml).digest("hex");

      // URLを正規化（末尾スラッシュ除去等）して重複を防止
      const normalizedUrl = normalizeUrlForStorage(url);

      // WebPageテーブルに保存（upsert: URLが重複する場合は更新）
      // v0.1.0: upsertの結果から実際のIDを取得（既存レコードの場合は既存IDが返される）
      //
      // PR-B (v0.4.0 PR7e P4): `phase0EarlyInsertEnabled=true` のとき、
      // オーケストレーターが W0 で既に `analysisStatus='pending'` を書き込み済み
      // のため、ここでは `analysisStatus` を再度上書きしない (W1 の書込は
      // `htmlContent` / `htmlHash` / `crawledAt` のみに限定)。
      // これにより Phase 0 で例外が throw された直後に failure-path が
      // `markAnalysisFailed` を呼んでも W1 と競合しない。
      //
      // PR-B (v0.4.0 PR7e P4): When `phase0EarlyInsertEnabled=true`, the
      // orchestrator already wrote `analysisStatus='pending'` in W0, so this
      // upsert must NOT overwrite `analysisStatus` (W1 now only writes
      // `htmlContent` / `htmlHash` / `crawledAt`). This prevents W1 from
      // racing with the failure-path `markAnalysisFailed` write.
      // 引数は web-page-ingest-writes.ts で組み立てる（常設テストも同じ関数を使う、§58 L-3）
      // Arguments are built in web-page-ingest-writes.ts (the standing test uses the same function)
      const upsertResult = await deps.prisma.webPage.upsert(
        buildPhase05UpsertArgs({
          webPageId,
          normalizedUrl,
          sanitizedHtml,
          htmlHash,
          // ページが返した title / description は信用せず Node 側で整形して保存する
          // The page's own title / description are untrusted; sanitized in Node before saving
          ...sanitizedPageMeta(ingestResult.metadata),
          phase0EarlyInsertEnabled,
        })
      );

      // v0.1.0: actualWebPageIdを更新（layout.inspect等で正しいIDを使用するため）
      state.actualWebPageId = upsertResult.id;

      if (isDevelopment()) {
        logger.debug("[PageAnalyzeWorker] WebPage saved to DB", {
          requestedWebPageId: webPageId,
          actualWebPageId: state.actualWebPageId,
          isExistingRecord: webPageId !== state.actualWebPageId,
          url,
          htmlLength: sanitizedHtml.length,
        });
      }
    } catch (dbError) {
      // DB保存失敗時は警告ログのみ出力し、ジョブは続行
      // Graceful Degradation: DB保存は失敗してもLayout/Motion/Quality解析は実行可能
      const errorMessage = dbError instanceof Error ? dbError.message : String(dbError);
      logger.warn("[PageAnalyzeWorker] WebPage DB save failed (continuing job)", {
        webPageId,
        url,
        error: errorMessage,
      });
    }
  }

  // =====================================================
  // Phase 0.7: Screenshot 永続化（v0.4.0）
  // =====================================================
  // Screenshot を `<REFTRIX_SCREENSHOT_ROOT>/phase5/<webPageId>.png` に保存。
  // Phase 5 Queue-based Backfill が非同期に参照できるよう、page.analyze 完了後も保持する。
  // actualWebPageId (Phase 0.5 upsert 結果) を使うことで FK 整合性を保証する。
  // state.screenshotPngPath は永続化パスを指す（Phase 5 RAW decode もこれを読む）。
  // screenshotBase64 は Phase 2/2.5 で使用されるため、このタイミングでは解放しない。
  //
  // Persist screenshot to `<REFTRIX_SCREENSHOT_ROOT>/phase5/<webPageId>.png` so that
  // Phase 5 Queue-based Backfill jobs can access it asynchronously (preserved beyond
  // page.analyze completion). Using actualWebPageId (Phase 0.5 upsert result)
  // guarantees FK integrity. state.screenshotPngPath points to this persisted path
  // (Phase 5 RAW decode reads from the same location). screenshotBase64 stays in
  // memory because Phases 2/2.5 still need it.
  //
  // 保持期限削除との関係 (ADR-0041 Amendment 3): `analysis_status` は上の Phase 0.5 / W0 で
  // 既に `pending` に戻っている。保持期限削除 (`screenshot-retention.service.ts`) は
  // `analysis_status IN (completed, failed)` の行だけを対象にし、行ロックで再確認するので、
  // 再解析中のページの新しい screenshot をここで保存した後に消すことはない。
  // Relation to the retention expiry (ADR-0041 Amendment 3): `analysis_status` was already reset
  // to `pending` in Phase 0.5 / W0 above. The expiry only selects `analysis_status IN
  // (completed, failed)` and re-checks under a row lock, so the new screenshot of a page being
  // re-analyzed is never deleted after it is saved here.
  if (screenshotBase64) {
    try {
      const pngBuffer = Buffer.from(screenshotBase64, "base64");
      const persistedPath = await deps.screenshotPersistenceService.saveScreenshot(
        state.actualWebPageId,
        pngBuffer
      );
      state.screenshotPngPath = persistedPath;

      if (isDevelopment()) {
        logger.debug("[PageAnalyzeWorker] Screenshot persisted for Phase 5 and backfill", {
          webPageId: state.actualWebPageId,
          persistedPath,
          bytes: pngBuffer.length,
        });
      }
    } catch (persistError) {
      // Graceful Degradation: 永続化失敗時は Phase 5 visual embedding は
      // backfill 側で再キャプチャされる前提でスキップする。
      // Graceful Degradation: on persistence failure, Phase 5 visual embedding
      // is skipped; backfill will recapture the screenshot later.
      logger.warn(
        "[PageAnalyzeWorker] Failed to persist screenshot (non-fatal, Phase 5 visual skipped)",
        {
          webPageId: state.actualWebPageId,
          error: persistError instanceof Error ? persistError.message : String(persistError),
        }
      );
    }
  }

  // =====================================================
  // Memory Cleanup: Release ingestResult after Phase 0.5
  // html content is held in `html` variable, screenshot in `screenshotBase64`
  // =====================================================
  {
    const beforeRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
    tryGarbageCollect();
    if (isDevelopment()) {
      const afterRss = Math.round(process.memoryUsage().rss / 1024 / 1024);
      logger.debug("[PageAnalyzeWorker] [MemCleanup] ingestResult released", {
        beforeRssMb: beforeRss,
        afterRssMb: afterRss,
        reclaimedMb: beforeRss - afterRss,
      });
    }
  }

  return sharedBrowser;
}
