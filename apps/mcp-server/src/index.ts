#!/usr/bin/env node
// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * @reftrixmcp/mcp-server
 * MCP Server for Reftrix - AI agent integration
 *
 * エントリポイント
 *
 * 認証ミドルウェア統合対応
 *
 * MCP-INIT-01: サービス初期化の一本化
 * - initializeAllServices() による統合初期化
 * - 起動ログの可視化（有効化されたカテゴリ表示）
 * - 配線漏れ検出（必須サービス未初期化の警告）
 */

// Node.js runtime floor guard: must stay the first statement (INV-SEC-NODE-RUNTIME-FLOOR-001)
import "@reftrixmcp/core/assert-node-runtime";
import { createServer, start, SERVER_CONFIG } from "./server";
import { createTransport, installStdioFailFast } from "./transport";
import { logger, validateEnvironment } from "./utils/logger";
// SEC-M1-02 (ADR-0016 § Test-only Env Var Guard, deadline 2026-05-15):
// production entry point の起動シーケンス冒頭で test-only env var leak を
// throw-on-detect する。idempotent なので server.ts start() / start-workers.ts
// main() でも独立に呼ばれる (3-entry-point defense in depth)。
// SEC-M1-02: enforce test-only env var guard at the production entry-point
// boot sequence; idempotent so it is also called from server.ts and
// start-workers.ts as defense in depth.
import { assertNoTestOnlyEnvLeak } from "./config/test-env-guard";
import { registerTool, setAuthMiddleware } from "./router";
import { toolHandlers, checkToolConsistency } from "./tools";
import { createAuthMiddleware, PUBLIC_TOOLS } from "./middleware/auth";
import {
  assertProductionAuthEnabled,
  ProductionAuthRequiredError,
  isProductionEnvironment,
} from "./services/production-guard";
import { embeddingService } from "@reftrixmcp/ml";
import { prisma, enableHnswIterativeScan } from "@reftrixmcp/database";
import { webPageService } from "./services/web-page.service";
import {
  initializeAllServices,
  type ServiceInitializerConfig,
} from "./services/service-initializer";
import { getWorkerSupervisor } from "./services/worker-supervisor.service";
import { getBullBoardConfig, startBullBoard } from "./admin/bull-board";
import { warnIfRemovedInternalApiEnv } from "./utils/removed-env-warning";
import { sweepStaleFrameDirsAtStart } from "./utils/frame-dir-guard";
import {
  closeEmbeddingCacheForShutdown,
  markEmbeddingCacheMcpServerProcess,
} from "./services/layout-embedding.service";
import type { Server } from "http";

/**
 * メイン関数
 * MCPサーバーを起動
 */
async function main(): Promise<void> {
  // embedding cache の `<root>/mcp-server/` を使うのはこのプロセスだけ (fork 先には引き継がない)
  // Only this process uses the embedding cache's `<root>/mcp-server/` (not inherited by forks)
  markEmbeddingCacheMcpServerProcess();

  // SEC-M1-02 (ADR-0016 § Test-only Env Var Guard): block production startup
  // when test-only env vars (e.g. EMBEDDING_MODEL_MOCK) are set in a non-test
  // runtime. Must be called BEFORE validateEnvironment() so that any leak fails
  // fast before service initialization begins.
  // SEC-M1-02: validateEnvironment() より前に呼び出し、test-only env var が
  // production にリークしている場合は service 初期化前に fail-fast する。
  assertNoTestOnlyEnvLeak();

  // 環境変数を検証（最優先で実行）
  // NODE_ENV が未設定/空の場合はエラーをスローしてサーバー起動を中止
  const environment = validateEnvironment();
  logger.info(`Environment validated: ${environment}`);

  // 古い frame 用の専用ディレクトリを回収（throw しない）
  sweepStaleFrameDirsAtStart();

  logger.info("Reftrix MCP Server starting...");
  logger.info(`Server: ${SERVER_CONFIG.name} v${SERVER_CONFIG.version}`);

  try {
    // =====================================================
    // サービス初期化（統合化: MCP-INIT-01）
    // =====================================================
    // 以前は個別に set*Factory() を呼び出していたが、
    // service-initializer.ts の initializeAllServices() に統合。
    // これにより配線漏れリスクを低減し、起動ログを可視化。
    const serviceConfig: ServiceInitializerConfig = {
      embeddingService,
      prisma,
      webPageService,
    };

    const initResult = initializeAllServices(serviceConfig);

    if (!initResult.success) {
      logger.error("[Main] Service initialization failed", { error: initResult.error });
      throw new Error(`Service initialization failed: ${initResult.error}`);
    }

    logger.info("[Main] Service factories registered via initializeAllServices()");

    // pgvector 0.8 HNSW iterative scan 有効化
    // Reduces search latency P95 by ~50% with 95-99% result quality
    await enableHnswIterativeScan(prisma);
    logger.info("[Main] pgvector HNSW iterative scan enabled (relaxed_order)");

    // 本番環境では認証を強制（MCP-AUTH-01）
    // NODE_ENV=production かつ MCP_AUTH_ENABLED!==true の場合、起動を失敗させる
    // 回避オプション: MCP_ALLOW_INSECURE_PRODUCTION=true（非推奨）
    assertProductionAuthEnabled();

    // 認証ミドルウェアを設定（環境変数で制御）
    const authEnabled = process.env.MCP_AUTH_ENABLED === "true";
    if (authEnabled) {
      const authMiddleware = createAuthMiddleware({
        enabled: true,
        publicTools: PUBLIC_TOOLS,
      });
      setAuthMiddleware(authMiddleware);
      logger.info("[Main] Authentication middleware enabled");
      logger.info(`[Main] Public tools: ${PUBLIC_TOOLS.join(", ")}`);
    } else {
      logger.info(
        "[Main] Authentication middleware disabled (set MCP_AUTH_ENABLED=true to enable)"
      );
    }

    // =====================================================
    // ツール定義一致チェック（MCP-SSoT-02）
    // =====================================================
    // allToolDefinitions と toolHandlers の間で不一致がないか検証
    // 手動二重管理による登録漏れを起動時に検出
    const toolCheck = checkToolConsistency();
    if (!toolCheck.isConsistent) {
      const errorMsgParts: string[] = ["Tool definition mismatch detected:"];
      if (toolCheck.missingHandlers.length > 0) {
        errorMsgParts.push(`Missing handlers: ${toolCheck.missingHandlers.join(", ")}`);
      }
      if (toolCheck.extraHandlers.length > 0) {
        errorMsgParts.push(`Extra handlers: ${toolCheck.extraHandlers.join(", ")}`);
      }
      const errorMsg = errorMsgParts.join(" ");

      if (isProductionEnvironment()) {
        logger.error(`FATAL: ${errorMsg}`);
        process.exit(1);
      } else {
        logger.warn(`[MCP-SSoT-02] ${errorMsg}`);
      }
    }
    logger.info(
      `[MCP-SSoT-02] Tool consistency check passed: ${toolCheck.definedTools.length} tools registered`
    );

    // ツールハンドラーを登録
    for (const [name, handler] of Object.entries(toolHandlers)) {
      registerTool(name, handler);
    }

    logger.info(`Registered ${Object.keys(toolHandlers).length} tools`);

    // サーバーを作成
    const server = createServer();

    // トランスポートを作成（StdIO）
    const transport = createTransport();

    // stdio の error を記録し、想定外の close（受信上限 10 MiB 超過など）では fail-fast する
    // （CO-R2-99）。server.connect() より前に呼ぶ。
    // Log stdio errors and fail fast on an unexpected close (CO-R2-99); before connect().
    // handleShutdown は後で定義されるため、定義前の close は即時に非 0 終了する
    // handleShutdown is defined later; a close before then exits non-zero right away
    let shutdownHandler: ((exitCode: number) => Promise<void>) | undefined;
    const failFast = installStdioFailFast(server, transport, () => {
      if (shutdownHandler) {
        void shutdownHandler(1);
      } else {
        process.exit(1);
      }
    });

    // サーバーを起動（StdIO）
    await start(server, transport);

    logger.info("StdIO transport is ready to accept connections");
    logger.info("MCP Server is ready (StdIO Mode)");

    // =====================================================
    // BullMQ Board UI（オプション）
    // =====================================================
    // BULLMQ_UI_ENABLED=true かつ認証情報設定時のみ起動
    let bullBoardServer: Server | null = null;
    if (process.env.BULLMQ_UI_ENABLED === "true") {
      const bullBoardConfig = getBullBoardConfig();
      if (bullBoardConfig) {
        bullBoardServer = await startBullBoard(bullBoardConfig);
      } else {
        logger.warn(
          "[Main] BullMQ UI enabled but BULLMQ_UI_USER/BULLMQ_UI_PASSWORD not set — UI disabled"
        );
      }
    }

    // 撤去済みの WebUI 内部 read HTTP API の env が残っていれば [DEPRECATION] を 1 本出す
    // Warn once if the env of the removed WebUI internal read HTTP API is still set
    warnIfRemovedInternalApiEnv();

    // プロセス終了シグナルのハンドリング
    const handleShutdown = async (exitCode: number = 0): Promise<void> => {
      failFast.beginShutdown();
      logger.info("Shutting down server...");
      // embedding cache の close (hit の LRU 情報の flush) を他の停止処理と並行に始め、
      // exit の前に上限付きで待つ。失敗・timeout は warn で、shutdown は止めない。
      // Start the embedding cache close (flushes hit bookkeeping) alongside the other
      // shutdown steps and wait for it, bounded, before exit; failures only warn.
      const embeddingCacheClosed = closeEmbeddingCacheForShutdown();

      try {
        // WorkerSupervisor を先にシャットダウン（3-Phase Shutdown Protocol）
        // server.close() より前に実行し、ワーカーの graceful shutdown を確保する
        try {
          const supervisor = getWorkerSupervisor();
          await supervisor.shutdown();
          logger.info("WorkerSupervisor shutdown complete");
        } catch (supervisorError: unknown) {
          // WorkerSupervisor が未初期化（page.analyze未実行）の場合はエラーではない
          logger.warn("WorkerSupervisor shutdown skipped or failed", {
            error:
              supervisorError instanceof Error ? supervisorError.message : String(supervisorError),
          });
        }

        // Bull Board UI を停止
        if (bullBoardServer) {
          await new Promise<void>((resolve) => {
            bullBoardServer!.close(() => resolve());
          });
          logger.info("BullBoard UI shutdown complete");
        }

        // StdIO Serverを停止
        await server.close();
        logger.info("StdIO transport shutdown complete");

        await embeddingCacheClosed;
        logger.info("MCP Server shutdown complete");
        process.exit(exitCode);
      } catch (error) {
        logger.error("Error during shutdown", error);
        process.exit(1);
      }
    };

    shutdownHandler = handleShutdown;
    process.on("SIGINT", () => void handleShutdown(0));
    process.on("SIGTERM", () => void handleShutdown(0));
  } catch (error) {
    // ProductionAuthRequiredErrorの場合は既にログ出力済み
    if (error instanceof ProductionAuthRequiredError) {
      process.exit(1);
    }
    logger.error("Failed to start MCP server", error);
    process.exit(1);
  }
}

// エントリポイント
main().catch((error) => {
  logger.error("Unhandled error in main", error);
  process.exit(1);
});

// 公開API
export { createServer, start } from "./server";
export { createTransport } from "./transport";
export { ErrorCode, McpError } from "./utils/errors";
export { Logger, logger, createLogger } from "./utils/logger";
export type { ILogger } from "./utils/logger";
export {
  registerTool,
  handleToolCall,
  getRegisteredTools,
  setAuthMiddleware,
  clearAuthMiddleware,
  getAuthMiddleware,
  TOOL_NAMES,
  ALL_TOOL_NAMES,
} from "./router";
export type { ToolHandler, ToolCallResult } from "./router";
export {
  createAuthMiddleware,
  validateApiKey,
  checkPermission,
  PERMISSIONS,
  ROLES,
  TOOL_PERMISSIONS,
  PUBLIC_TOOLS,
} from "./middleware/auth";
export type {
  AuthContext,
  AuthMiddlewareOptions,
  AuthResult,
  AuthMiddlewareInstance,
  Role,
} from "./middleware/auth";
// service-client.ts exports removed: project.get/project.list tools unregistered (backend API未実装)
// ServiceClient, serviceClient, API_BASE_URL, Project* types は現在未使用
export { webPageService, createWebPageService } from "./services/web-page.service";
export type { IWebPageService, WebPageResult } from "./services/web-page.service";
export {
  assertProductionAuthEnabled,
  isMcpAuthEnabled,
  isInsecureProductionAllowed,
  isProductionEnvironment,
  ProductionAuthRequiredError,
  ProductionGuardError,
} from "./services/production-guard";

// ====================================================
// Service Export Layer（外部モジュールから利用可能）
// ====================================================
export {
  // Page Analyze
  executePageAnalyze,
  type PageAnalyzeInput,
  type PageAnalyzeOutput,
  type PageAnalyzeData,
  type PageAnalyzeError,
  type LayoutResult,
  type MotionResult,
  type QualityResult,
  type PageMetadata,
  type AnalysisWarning,
  sourceTypeSchema,
  usageScopeSchema,
  waitUntilSchema,
  gradeSchema,
  type SourceType,
  type UsageScope,
  type WaitUntil,
  type Grade,
  pageAnalyzeInputSchema,
  pageAnalyzeOutputSchema,
  analysisFeaturesSchema,
  viewportSchema,
  layoutOptionsSchema,
  motionOptionsSchema,
  qualityOptionsSchema,
  type AnalysisFeatures,
  type Viewport,
  type LayoutOptions,
  type MotionOptions,
  type QualityOptions,
  PAGE_ANALYZE_ERROR_CODES,
  type PageAnalyzeErrorCode,
  // Layout Search
  executeLayoutSearch,
  type LayoutSearchInput,
  type LayoutSearchOutput,
  type LayoutSearchData,
  type LayoutSearchErrorInfo,
  type LayoutSearchResultItem,
  type LayoutSearchFilters,
  type LayoutSearchPreview,
  type LayoutSearchSource,
  // Motion Search
  executeMotionSearch,
  type MotionSearchInput,
  type MotionSearchOutput,
  type MotionSearchParams,
  type MotionSearchResult,
  type MotionSearchData,
  type MotionSearchError,
  type MotionSearchResultItem,
  type MotionSearchFilters,
  type MotionSearchType,
  type MotionSearchTrigger,
  type MotionSearchSource,
  type MotionSearchQueryInfo,
  // Motion Detect
  executeMotionDetect,
  resetMotionDetectService,
  type MotionDetectInput,
  type MotionDetectOutput,
  type MotionDetectData,
  type MotionDetectOptions,
  type MotionDetectErrorInfo,
  type MotionPatternApi,
  type MotionWarningApi,
  type MotionPattern,
  type MotionWarning,
  type MotionDetectionResult,
  type MotionDetectionOptions,
  // Quality Evaluate
  executeQualityEvaluate,
  resetQualityEvaluateService,
  type QualityEvaluateInput,
  type QualityEvaluateOutput,
  type QualityEvaluateData,
  type QualityEvaluateErrorInfo,
  type QualityEvaluatorOptions,
  type QualityEvaluatorResult,
  // Layout Generate Code
  executeLayoutGenerateCode,
  setPrismaClientFactory,
  type LayoutToCodeInput,
  type LayoutToCodeOutput,
  type LayoutToCodeData,
  type LayoutToCodeOptions,
  type LayoutToCodeErrorInfo,
  type Framework,
} from "./services";

// ====================================================
// Service Initializer Export（統合初期化API）
// ====================================================
export {
  initializeAllServices,
  initializeMotionServices,
  initializeLayoutServices,
  initializeQualityServices,
  type ServiceInitializerConfig,
  type ServiceInitializerResult,
  type IEmbeddingService,
  type IWebPageService as IWebPageServiceInitializer,
  type IPrismaClientMinimal,
} from "./services/service-initializer";
