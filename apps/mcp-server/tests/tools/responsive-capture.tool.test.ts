// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * responsive.capture MCPツール テスト
 * 3ビューポート同時キャプチャ+レスポンシブ差分分析ツールのテスト
 *
 * @module tests/tools/responsive-capture.tool.test
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock logger
vi.mock("../../src/utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  isDevelopment: () => true,
}));

// Mock url-validator
vi.mock("../../src/utils/url-validator", () => ({
  validateExternalUrl: vi
    .fn()
    .mockReturnValue({ valid: true, normalizedUrl: "https://example.com" }),
}));

import { validateExternalUrl } from "../../src/utils/url-validator";
const mockValidateExternalUrl = vi.mocked(validateExternalUrl);

// Mock checkMemoryPressure
vi.mock("../../src/workers/phases/types", () => ({
  checkMemoryPressure: vi.fn().mockReturnValue({
    shouldDegrade: false,
    shouldAbort: false,
    rssMb: 500,
  }),
}));

// Mock SharedBrowserManager
vi.mock("../../src/services/responsive/shared-browser-manager", () => ({
  SharedBrowserManager: vi.fn().mockImplementation(() => ({
    resolveOrLaunch: vi.fn().mockResolvedValue({
      newContext: vi.fn().mockResolvedValue({
        newPage: vi.fn().mockResolvedValue({
          setDefaultTimeout: vi.fn(),
          goto: vi.fn().mockResolvedValue(undefined),
          content: vi.fn().mockResolvedValue("<html></html>"),
          evaluate: vi.fn().mockResolvedValue({
            sections: [],
            documentHeight: 1000,
            viewportWidth: 1920,
            viewportHeight: 1080,
          }),
          screenshot: vi.fn().mockResolvedValue(Buffer.alloc(100)),
          close: vi.fn().mockResolvedValue(undefined),
        }),
        close: vi.fn().mockResolvedValue(undefined),
      }),
      isConnected: vi.fn().mockReturnValue(true),
    }),
    close: vi.fn().mockResolvedValue(undefined),
    isUsingSharedBrowser: false,
  })),
}));

import {
  responsiveCaptureHandler,
  responsiveCaptureToolDefinition,
  setResponsiveCaptureServiceFactory,
  resetResponsiveCaptureServiceFactory,
  RESPONSIVE_CAPTURE_ERROR_CODES,
  type ResponsiveCaptureOutput,
} from "../../src/tools/responsive/capture.tool";

// ============================================================================
// Tests
// ============================================================================

describe("responsive.capture MCPツール", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetResponsiveCaptureServiceFactory();
  });

  afterEach(() => {
    resetResponsiveCaptureServiceFactory();
  });

  // ============================================================================
  // ツール定義の検証
  // ============================================================================
  describe("ツール定義", () => {
    it("ツール名が 'responsive.capture' である", () => {
      expect(responsiveCaptureToolDefinition.name).toBe("responsive.capture");
    });

    it("descriptionが定義されている", () => {
      expect(responsiveCaptureToolDefinition.description).toBeDefined();
      expect(responsiveCaptureToolDefinition.description.length).toBeGreaterThan(0);
    });

    it("inputSchemaがobject型である", () => {
      expect(responsiveCaptureToolDefinition.inputSchema.type).toBe("object");
    });

    it("urlが必須パラメータである", () => {
      expect(responsiveCaptureToolDefinition.inputSchema.required).toContain("url");
    });

    it("annotationsが定義されている", () => {
      expect(responsiveCaptureToolDefinition.annotations).toBeDefined();
    });
  });

  // ============================================================================
  // 入力バリデーションの検証
  // ============================================================================
  describe("入力バリデーション", () => {
    it("urlが未指定の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({})) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.VALIDATION_ERROR);
      }
    });

    it("urlが空文字の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({ url: "" })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.VALIDATION_ERROR);
      }
    });

    it("urlが不正な形式の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({
        url: "not-a-url",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.VALIDATION_ERROR);
      }
    });

    it("viewportsが4つ以上の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
        viewports: [
          { name: "a", width: 100, height: 100 },
          { name: "b", width: 200, height: 200 },
          { name: "c", width: 300, height: 300 },
          { name: "d", width: 400, height: 400 },
          { name: "e", width: 500, height: 500 },
        ],
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.VALIDATION_ERROR);
      }
    });

    it("viewport width が 0 以下の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
        viewports: [{ name: "invalid", width: 0, height: 100 }],
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
    });

    it("viewport height が 0 以下の場合はバリデーションエラー", async () => {
      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
        viewports: [{ name: "invalid", width: 100, height: 0 }],
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
    });
  });

  // ============================================================================
  // サービスファクトリーの検証
  // ============================================================================
  describe("サービスファクトリー", () => {
    it("サービスファクトリー未設定時はエラーを返す", async () => {
      resetResponsiveCaptureServiceFactory();

      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SERVICE_UNAVAILABLE);
      }
    });

    it("サービスファクトリー設定後は正常に実行できる", async () => {
      const mockService = {
        captureAllDevices: vi.fn().mockResolvedValue({
          url: "https://example.com",
          captures: [
            {
              viewport: { name: "desktop", width: 1920, height: 1080 },
              sections: [],
              documentHeight: 1000,
              viewportWidth: 1920,
              viewportHeight: 1080,
              screenshotSize: 0,
            },
            {
              viewport: { name: "tablet", width: 768, height: 1024 },
              sections: [],
              documentHeight: 1200,
              viewportWidth: 768,
              viewportHeight: 1024,
              screenshotSize: 0,
            },
            {
              viewport: { name: "mobile", width: 375, height: 812 },
              sections: [],
              documentHeight: 1500,
              viewportWidth: 375,
              viewportHeight: 812,
              screenshotSize: 0,
            },
          ],
          captureTimeMs: 3000,
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const mockDiffService = {
        computeDiff: vi.fn().mockReturnValue({
          score: 75,
          changes: [
            {
              element: "aside",
              type: "visibility",
              description: "Hidden on mobile",
              details: { desktop: "visible", mobile: "hidden" },
            },
          ],
        }),
      };

      setResponsiveCaptureServiceFactory(
        () => mockService as never,
        () => mockDiffService as never
      );

      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.url).toBe("https://example.com");
        expect(result.data.captures).toHaveLength(3);
        expect(result.data.diff.score).toBe(75);
        expect(result.data.diff.changes).toHaveLength(1);
      }
    });
  });

  // ============================================================================
  // エラーメッセージサニタイズの検証
  // ============================================================================
  describe("エラーメッセージサニタイズ", () => {
    it("内部エラーはサニタイズされる", async () => {
      const mockService = {
        captureAllDevices: vi
          .fn()
          .mockRejectedValue(
            new Error("Prisma query failed: P2002 on section_patterns.unique_constraint")
          ),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const mockDiffService = {
        computeDiff: vi.fn(),
      };

      setResponsiveCaptureServiceFactory(
        () => mockService as never,
        () => mockDiffService as never
      );

      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        // 内部構造が漏洩していないことを確認
        expect(result.error.message).not.toContain("Prisma");
        expect(result.error.message).not.toContain("section_patterns");
      }
    });
  });

  describe("viewport ごとの error のサニタイズ / per-viewport error sanitisation", () => {
    it("Playwright の生エラー（Call log・redirect 先 URL・path）は応答に出ない", async () => {
      const raw =
        'page.goto: net::ERR_CONNECTION_REFUSED at https://internal.corp.example/admin\nCall log:\n  - navigating to "https://internal.corp.example/admin"\n  at node_modules/playwright-core/lib/page.js:55';
      const emptyCapture = (
        name: string,
        width: number,
        error?: string
      ): Record<string, unknown> => ({
        viewport: { name, width, height: 800 },
        sections: [],
        documentHeight: 0,
        viewportWidth: width,
        viewportHeight: 800,
        screenshotSize: 0,
        ...(error ? { error } : {}),
      });
      const mockService = {
        captureAllDevices: vi.fn().mockResolvedValue({
          url: "https://example.com",
          captures: [
            emptyCapture("desktop", 1920),
            emptyCapture("tablet", 768, raw),
            emptyCapture("mobile", 375, raw),
          ],
          captureTimeMs: 10,
        }),
        close: vi.fn().mockResolvedValue(undefined),
      };
      setResponsiveCaptureServiceFactory(
        () => mockService as never,
        () => ({ computeDiff: vi.fn().mockReturnValue({ score: 0, changes: [] }) }) as never
      );

      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(true);
      const serialised = JSON.stringify(result);
      expect(serialised).not.toMatch(/internal\.corp|Call log|\/home\/|playwright-core/);
      if (result.success) {
        const failed = result.data.captures.filter((c) => c.error);
        expect(failed).toHaveLength(2);
        for (const c of failed) expect(typeof c.error).toBe("string");
        // net::ERR のコードは取り込みと同じ固定文言で残る / the net::ERR code survives as the ingest message
        for (const c of failed)
          expect(c.error).toBe("Navigation failed (net::ERR_CONNECTION_REFUSED)");
      }
    });
  });

  // ============================================================================
  // SSRF防御の検証（Defense-in-Depth: ツールハンドラー層）
  // ============================================================================
  describe("SSRF防御（ツールハンドラー層）", () => {
    it("プライベートIP（127.0.0.1）をブロックする", async () => {
      mockValidateExternalUrl.mockReturnValueOnce({
        valid: false,
        error: "Blocked host: IP address 127.0.0.1 is in a private/reserved range",
      });

      const result = (await responsiveCaptureHandler({
        url: "http://127.0.0.1:8080",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
        expect(result.error.message).toContain("Blocked host");
      }
      expect(mockValidateExternalUrl).toHaveBeenCalledWith("http://127.0.0.1:8080");
    });

    it("プライベートIP（10.x）をブロックする", async () => {
      mockValidateExternalUrl.mockReturnValueOnce({
        valid: false,
        error: "Blocked host: IP address 10.0.0.1 is in a private/reserved range",
      });

      const result = (await responsiveCaptureHandler({
        url: "http://10.0.0.1",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
      }
    });

    it("プライベートIP（172.16.x）をブロックする", async () => {
      mockValidateExternalUrl.mockReturnValueOnce({
        valid: false,
        error: "Blocked host: IP address 172.16.0.1 is in a private/reserved range",
      });

      const result = (await responsiveCaptureHandler({
        url: "http://172.16.0.1",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
      }
    });

    it("プライベートIP（192.168.x）をブロックする", async () => {
      mockValidateExternalUrl.mockReturnValueOnce({
        valid: false,
        error: "Blocked host: IP address 192.168.1.1 is in a private/reserved range",
      });

      const result = (await responsiveCaptureHandler({
        url: "http://192.168.1.1",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
      }
    });

    it("メタデータサービス（169.254.169.254）をブロックする", async () => {
      mockValidateExternalUrl.mockReturnValueOnce({
        valid: false,
        error: "Blocked host: IP address 169.254.169.254 is in a private/reserved range",
      });

      const result = (await responsiveCaptureHandler({
        url: "http://169.254.169.254/latest/meta-data/",
      })) as ResponsiveCaptureOutput;

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.code).toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
      }
    });

    it("有効な外部URLは通過する", async () => {
      // デフォルトモックは valid: true なので追加設定不要
      // ただしサービスファクトリー未設定のため SERVICE_UNAVAILABLE になる
      const result = (await responsiveCaptureHandler({
        url: "https://example.com",
      })) as ResponsiveCaptureOutput;

      expect(mockValidateExternalUrl).toHaveBeenCalledWith("https://example.com");
      // SSRF_BLOCKED ではないことを確認（サービスファクトリー未設定による別エラー）
      if (!result.success) {
        expect(result.error.code).not.toBe(RESPONSIVE_CAPTURE_ERROR_CODES.SSRF_BLOCKED);
      }
    });
  });
});
