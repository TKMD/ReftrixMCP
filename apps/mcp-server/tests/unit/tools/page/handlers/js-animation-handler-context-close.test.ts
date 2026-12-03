// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * js-animation-handler: 共有ブラウザの context は成功時も失敗時も閉じる（貸し出しを戻す、ADR-0058 Amendment 3）
 *
 * @module tests/unit/tools/page/handlers/js-animation-handler-context-close
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPage = { goto: vi.fn(), waitForTimeout: vi.fn(), close: vi.fn() };
const mockContext = { newPage: vi.fn(), close: vi.fn() };
const mockBrowser = { newContext: vi.fn(), close: vi.fn() };

vi.mock("playwright", () => ({ chromium: { launch: vi.fn() } }));

const mockDetect = vi.fn();
const mockCleanup = vi.fn();
vi.mock("../../../../../src/tools/motion/di-factories", () => ({
  getJSAnimationDetectorService: vi.fn(() => ({ detect: mockDetect, cleanup: mockCleanup })),
}));
vi.mock("../../../../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  isDevelopment: () => false,
}));

import { executeJSAnimationMode } from "../../../../../src/tools/page/handlers/js-animation-handler";

const detection = {
  cdpAnimations: [],
  webAnimations: [],
  libraries: {
    gsap: { detected: false },
    framerMotion: { detected: false },
    anime: { detected: false },
    three: { detected: false },
    lottie: { detected: false },
  },
  detectionTimeMs: 1,
  totalDetected: 0,
};

describe("js-animation-handler: shared browser context lifetime", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockContext.newPage.mockResolvedValue(mockPage);
    mockContext.close.mockResolvedValue(undefined);
    mockBrowser.newContext.mockResolvedValue(mockContext);
    mockPage.goto.mockResolvedValue(undefined);
    mockPage.waitForTimeout.mockResolvedValue(undefined);
    mockDetect.mockResolvedValue(detection);
    mockCleanup.mockResolvedValue(undefined);
  });

  it("closes the context but not the shared browser on success", async () => {
    await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      mockBrowser as never
    );
    expect(mockBrowser.newContext).toHaveBeenCalledTimes(1);
    expect(mockContext.close).toHaveBeenCalledTimes(1);
    expect(mockBrowser.close).not.toHaveBeenCalled();
  });

  it("closes the context when navigation throws", async () => {
    mockPage.goto.mockRejectedValue(new Error("boom"));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      mockBrowser as never
    );
    expect(result.js_animation_error).toBeDefined();
    expect(mockContext.close).toHaveBeenCalledTimes(1);
    expect(mockBrowser.close).not.toHaveBeenCalled();
  });

  it("closes the context when newPage throws, and a failing close does not mask the result", async () => {
    mockContext.newPage.mockRejectedValue(new Error("no page"));
    mockContext.close.mockRejectedValue(new Error("close failed"));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      mockBrowser as never
    );
    expect(result.js_animation_error).toBeDefined();
    expect(mockContext.close).toHaveBeenCalledTimes(1);
  });
});
