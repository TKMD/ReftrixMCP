// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A timed-out motion detection stops: the WebGL step closes its dedicated browser on abort
 * and does not save the result (#336 audit M-1 / L-1).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchMock, browserClose, gotoMock, embeddingSave, webglDetect } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  browserClose: vi.fn(),
  gotoMock: vi.fn(),
  embeddingSave: vi.fn(),
  webglDetect: vi.fn(),
}));

vi.mock("../../../../../src/utils/launch-chromium", () => ({ launchChromium: launchMock }));
vi.mock("../../../../../src/services/shared-browser-manager", () => ({
  newLeasedContext: vi.fn(async () => ({
    newPage: async () => ({ goto: gotoMock, close: vi.fn(async () => undefined) }),
  })),
}));
vi.mock("../../../../../src/utils/browser-user-agent", () => ({ browserUserAgent: () => "ua" }));
vi.mock("../../../../../src/services/motion/live-motion-capture", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  installLiveMotionHook: vi.fn(async () => undefined),
}));
vi.mock("../../../../../src/services/motion/webgl-animation-embedding.service", () => ({
  WebGLAnimationEmbeddingService: class {
    generateAndSave = embeddingSave;
  },
}));
vi.mock("../../../../../src/services/motion/webgl-animation-detector.service", () => ({
  WebGLAnimationDetectorService: class {
    detect = webglDetect;
  },
}));

/** 検出された WebGL パターン（保存ループが回る最小の形）/ A detected WebGL pattern (minimal shape for the save loop) */
function webglPattern(selector: string): Record<string, unknown> {
  return {
    name: `canvas ${selector}`,
    category: "particle",
    detectedLibraries: ["three.js"],
    canvasSelector: selector,
    description: "animated canvas",
    visualFeatures: {
      avgChangeRatio: 0.2,
      maxChangeRatio: 0.4,
      periodicityScore: 0.1,
      stdDeviation: 0.05,
      estimatedPeriodMs: 0,
    },
    confidence: 0.9,
    canvasWidth: 800,
    canvasHeight: 600,
    webglVersion: 2,
    frameAnalysis: { frameCount: 20 },
  };
}

import { executeWebGLAnimationDetection } from "../../../../../src/tools/page/handlers/webgl-animation-handler";
import {
  isMotionAbortedError,
  MotionDetectionAbortedError,
  onMotionAbort,
  rethrowIfMotionAborted,
  throwIfMotionAborted,
} from "../../../../../src/services/motion/motion-abort";
import { logger } from "../../../../../src/utils/logger";

describe("motion-abort helpers", () => {
  it("throwIfMotionAborted throws only for an aborted signal or context", () => {
    const ac = new AbortController();
    expect(() => throwIfMotionAborted(undefined)).not.toThrow();
    expect(() => throwIfMotionAborted(ac.signal)).not.toThrow();
    expect(() => throwIfMotionAborted({ abortSignal: ac.signal })).not.toThrow();
    ac.abort();
    expect(() => throwIfMotionAborted(ac.signal)).toThrow(MotionDetectionAbortedError);
    expect(() => throwIfMotionAborted({ abortSignal: ac.signal })).toThrow(
      MotionDetectionAbortedError
    );
  });

  it("onMotionAbort calls once, immediately when already aborted, and can be disposed", () => {
    const ac = new AbortController();
    const fn = vi.fn();
    const dispose = onMotionAbort(ac.signal, fn);
    ac.abort();
    ac.abort();
    expect(fn).toHaveBeenCalledTimes(1);
    dispose();
    const fn2 = vi.fn();
    onMotionAbort(ac.signal, fn2);
    expect(fn2).toHaveBeenCalledTimes(1);
    const ac3 = new AbortController();
    const fn3 = vi.fn();
    onMotionAbort(ac3.signal, fn3)();
    ac3.abort();
    expect(fn3).not.toHaveBeenCalled();
  });

  // 保存の catch が中断を先に投げ直すための helper（#347 の TDA L-2）
  // Helpers a save's catch uses to rethrow an abort first (#347 TDA L-2)
  it("rethrowIfMotionAborted rethrows only an abort", () => {
    const aborted = new MotionDetectionAbortedError();
    expect(isMotionAbortedError(aborted)).toBe(true);
    expect(isMotionAbortedError(new Error("Motion detection was aborted"))).toBe(false);
    expect(isMotionAbortedError(undefined)).toBe(false);
    expect(() => rethrowIfMotionAborted(aborted)).toThrow(aborted);
    expect(() => rethrowIfMotionAborted(new Error("db down"))).not.toThrow();
    expect(() => rethrowIfMotionAborted("x")).not.toThrow();
  });
});

describe("WebGL detection on abort", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    launchMock.mockReset();
    browserClose.mockReset();
    gotoMock.mockReset();
    embeddingSave.mockReset();
    webglDetect.mockReset();
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });

  // 保存ループは 1 件ごとに中断を確かめる（internal task 01a20e04 L-1b）
  // The save loop checks the abort per pattern (internal task 01a20e04 L-1b)
  it("stops saving embeddings once aborted mid-loop and reports the detection as failed", async () => {
    browserClose.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({ close: browserClose });
    gotoMock.mockResolvedValue(null);
    webglDetect.mockResolvedValue({
      patterns: [webglPattern("#a"), webglPattern("#b"), webglPattern("#c")],
      summary: { totalPatterns: 3, detectionTimeMs: 5 },
    });
    const ac = new AbortController();
    embeddingSave.mockImplementation(async () => {
      ac.abort();
      return "saved";
    });
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      { prisma: {} as never, sourceUrl: "https://example.com", saveToDb: true },
      undefined,
      ac.signal
    );
    expect(embeddingSave).toHaveBeenCalledTimes(1);
    expect(result.webgl_animation_error?.code).toBe("WEBGL_DETECTION_FAILED");
    expect(result.webgl_animations).toBeUndefined();
    expect(browserClose).toHaveBeenCalled();
  });

  it("saves every pattern when not aborted", async () => {
    browserClose.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({ close: browserClose });
    gotoMock.mockResolvedValue(null);
    webglDetect.mockResolvedValue({
      patterns: [webglPattern("#a"), webglPattern("#b")],
      summary: { totalPatterns: 2, detectionTimeMs: 5 },
    });
    embeddingSave.mockResolvedValue("saved");
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      { prisma: {} as never, sourceUrl: "https://example.com", saveToDb: true },
      undefined,
      new AbortController().signal
    );
    expect(embeddingSave).toHaveBeenCalledTimes(2);
    expect(result.webgl_animation_error).toBeUndefined();
    expect(result.webgl_animations?.patterns).toHaveLength(2);
  });

  it("closes the dedicated browser when aborted while the page hangs", async () => {
    let rejectGoto: (e: Error) => void = () => undefined;
    gotoMock.mockReturnValue(new Promise((_, reject) => (rejectGoto = reject)));
    browserClose.mockImplementation(async () => rejectGoto(new Error("browser closed")));
    launchMock.mockResolvedValue({ close: browserClose });
    const ac = new AbortController();
    const pending = executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      undefined,
      undefined,
      ac.signal
    );
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    const result = await pending;
    expect(browserClose).toHaveBeenCalled();
    expect(result.webgl_animation_error?.code).toBe("WEBGL_DETECTION_FAILED");
    expect(embeddingSave).not.toHaveBeenCalled();
  });

  it("closes a browser that finishes launching after the abort and never opens the page", async () => {
    browserClose.mockResolvedValue(undefined);
    const ac = new AbortController();
    launchMock.mockImplementation(async () => {
      ac.abort();
      return { close: browserClose };
    });
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      undefined,
      undefined,
      ac.signal
    );
    expect(browserClose).toHaveBeenCalled();
    expect(gotoMock).not.toHaveBeenCalled();
    expect(result.webgl_animation_error).toBeDefined();
  });

  // 中断は保存の失敗として記録しない（#347 の TDA L-2）/ An abort is not logged as a save failure (#347 TDA L-2)
  it("logs an abort mid-save as an aborted detection, not a failed embedding save", async () => {
    browserClose.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({ close: browserClose });
    gotoMock.mockResolvedValue(null);
    webglDetect.mockResolvedValue({
      patterns: [webglPattern("#a"), webglPattern("#b")],
      summary: { totalPatterns: 2, detectionTimeMs: 5 },
    });
    const ac = new AbortController();
    embeddingSave.mockImplementation(async () => {
      ac.abort();
      return "saved";
    });
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      { prisma: {} as never, sourceUrl: "https://example.com", saveToDb: true },
      undefined,
      ac.signal
    );
    const messages = warnSpy.mock.calls.map((c: unknown[]) => c[0]);
    expect(messages).not.toContain(
      "[webgl-animation-handler] Failed to save WebGL animation embeddings"
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "[webgl-animation-handler] WebGL animation detection failed",
      expect.objectContaining({ error: "Motion detection was aborted" })
    );
    expect(result.webgl_animation_error?.code).toBe("WEBGL_DETECTION_FAILED");
  });

  it("still logs a real embedding save error and returns the detection", async () => {
    browserClose.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({ close: browserClose });
    gotoMock.mockResolvedValue(null);
    webglDetect.mockResolvedValue({
      patterns: [webglPattern("#a")],
      summary: { totalPatterns: 1, detectionTimeMs: 5 },
    });
    embeddingSave.mockRejectedValue(new Error("db down"));
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      { prisma: {} as never, sourceUrl: "https://example.com", saveToDb: true },
      undefined,
      new AbortController().signal
    );
    expect(warnSpy).toHaveBeenCalledWith(
      "[webgl-animation-handler] Failed to save WebGL animation embeddings",
      expect.objectContaining({ error: "db down" })
    );
    expect(result.webgl_animation_error).toBeUndefined();
    expect(result.webgl_animations?.patterns).toHaveLength(1);
  });

  // 完了後の中断は何も閉じない（#347 の TDA L-4）/ An abort after completion closes nothing (#347 TDA L-4)
  it("closes nothing on an abort after a normal completion (the listener is removed)", async () => {
    browserClose.mockResolvedValue(undefined);
    launchMock.mockResolvedValue({ close: browserClose });
    gotoMock.mockResolvedValue(null);
    webglDetect.mockResolvedValue({
      patterns: [],
      summary: { totalPatterns: 0, detectionTimeMs: 5 },
    });
    const ac = new AbortController();
    const result = await executeWebGLAnimationDetection(
      "https://example.com",
      true,
      {},
      undefined,
      undefined,
      ac.signal
    );
    expect(result.webgl_animation_error).toBeUndefined();
    expect(browserClose).toHaveBeenCalledTimes(1);
    ac.abort();
    await new Promise((r) => setTimeout(r, 0));
    expect(browserClose).toHaveBeenCalledTimes(1);
  });
});
