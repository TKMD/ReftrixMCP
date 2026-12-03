// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * defaultDetectMotion は Phase 2 の締め切りの信号を各段に渡し、abort された後は保存する段
 * （JS / WebGL）へ進まない（internal task 01a20e04 L-1a / L-1c / L-2）。
 *
 * defaultDetectMotion hands the Phase 2 deadline signal to each step and, once aborted, does not
 * go on to the saving steps (JS / WebGL) (internal task 01a20e04 L-1a / L-1c / L-2).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { detectCss, fetchCss, jsMode, webglMode, runtimeMode } = vi.hoisted(() => ({
  detectCss: vi.fn(),
  fetchCss: vi.fn(),
  jsMode: vi.fn(),
  webglMode: vi.fn(),
  runtimeMode: vi.fn(),
}));

vi.mock("../../../../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  isDevelopment: () => false,
}));
vi.mock("../../../../../src/services/page/motion-detector.service", () => ({
  getMotionDetectorService: () => ({ detect: detectCss }),
}));
vi.mock("../../../../../src/services/external-css-fetcher", () => ({
  extractCssUrls: () => [{ url: "https://example.com/a.css" }],
  fetchAllCss: fetchCss,
}));
vi.mock("../../../../../src/tools/page/handlers/video-handler", () => ({
  executeVideoMode: vi.fn(async () => ({})),
}));
vi.mock("../../../../../src/tools/page/handlers/js-animation-handler", () => ({
  executeJSAnimationMode: jsMode,
  checkPlaywrightAvailability: vi.fn(async () => true),
}));
vi.mock("../../../../../src/tools/page/handlers/webgl-animation-handler", () => ({
  executeWebGLAnimationDetection: webglMode,
}));
vi.mock("../../../../../src/tools/motion/detection-modes", () => ({
  RuntimeDetectionTimeoutError: class RuntimeDetectionTimeoutError extends Error {},
  executeVideoDetection: vi.fn(),
  executeRuntimeDetection: runtimeMode,
}));

import { defaultDetectMotion } from "../../../../../src/tools/page/handlers/motion-handler";

const URL = "https://example.com";
const HTML = "<html><head></head><body></body></html>";

type MotionOptions = Parameters<typeof defaultDetectMotion>[2];
/** テストで使う項目だけを渡す（残りは既定）/ Passes only the fields a test needs (the rest default) */
function motionOptions(fields: Record<string, unknown>): MotionOptions {
  return fields as MotionOptions;
}

/** 呼ばれたら記録する prisma（どの delegate を触っても数える）/ A prisma that records any access */
function recordingPrisma(): { prisma: unknown; touched: string[] } {
  const touched: string[] = [];
  const prisma = new Proxy(
    {},
    {
      get: (_t, prop) => {
        touched.push(String(prop));
        return vi.fn();
      },
    }
  );
  return { prisma, touched };
}

function cssResult(): Record<string, unknown> {
  return {
    patterns: [
      {
        id: "p1",
        name: "fade",
        type: "animation",
        category: "fade",
        trigger: "load",
        duration: 300,
        easing: "ease",
        properties: ["opacity"],
        performance: { level: "good", usesTransform: false, usesOpacity: true },
        accessibility: { respectsReducedMotion: true },
      },
    ],
    warnings: [],
    processingTimeMs: 1,
  };
}

describe("defaultDetectMotion abort", () => {
  beforeEach(() => {
    detectCss.mockReset();
    fetchCss.mockReset();
    jsMode.mockReset();
    webglMode.mockReset();
    runtimeMode.mockReset();
    detectCss.mockReturnValue(cssResult());
    fetchCss.mockResolvedValue([]);
    jsMode.mockResolvedValue({});
    webglMode.mockResolvedValue({});
    runtimeMode.mockResolvedValue({ patterns: [], warnings: [], runtime_info: {} });
  });

  it("aborted right after the CSS detection: no JS / WebGL step runs and nothing is saved", async () => {
    const ac = new AbortController();
    detectCss.mockImplementation(() => {
      ac.abort();
      return cssResult();
    });
    const db = recordingPrisma();
    const result = await defaultDetectMotion(
      HTML,
      URL,
      motionOptions({
        detection_mode: "css",
        detect_js_animations: true,
        detect_webgl_animations: true,
      }),
      { prisma: db.prisma as never, webPageId: "01234567-89ab-7def-8123-456789abcdef" },
      { abortSignal: ac.signal }
    );
    expect(detectCss).toHaveBeenCalledTimes(1);
    expect(jsMode).not.toHaveBeenCalled();
    expect(webglMode).not.toHaveBeenCalled();
    expect(db.touched).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.patterns).toBeUndefined();
  });

  it("an already-aborted signal skips the CSS fetch, the detection and the JS / WebGL steps", async () => {
    const ac = new AbortController();
    ac.abort();
    const db = recordingPrisma();
    const result = await defaultDetectMotion(
      HTML,
      URL,
      motionOptions({
        detection_mode: "css",
        detect_js_animations: true,
        detect_webgl_animations: true,
      }),
      { prisma: db.prisma as never },
      { abortSignal: ac.signal }
    );
    expect(fetchCss).not.toHaveBeenCalled();
    expect(detectCss).not.toHaveBeenCalled();
    expect(jsMode).not.toHaveBeenCalled();
    expect(webglMode).not.toHaveBeenCalled();
    expect(db.touched).toEqual([]);
    expect(result.success).toBe(false);
  });

  it("hybrid mode hands the signal to the JS, WebGL and runtime steps", async () => {
    const ac = new AbortController();
    const db = recordingPrisma();
    await defaultDetectMotion(
      HTML,
      URL,
      motionOptions({
        detection_mode: "hybrid",
        detect_js_animations: true,
        detect_webgl_animations: true,
      }),
      { prisma: db.prisma as never },
      { abortSignal: ac.signal }
    );
    expect(jsMode).toHaveBeenCalledTimes(1);
    expect(jsMode.mock.calls[0]?.[5]).toBe(ac.signal);
    expect(webglMode).toHaveBeenCalledTimes(1);
    expect(webglMode.mock.calls[0]?.[5]).toBe(ac.signal);
    expect(runtimeMode).toHaveBeenCalledTimes(1);
    expect(runtimeMode.mock.calls[0]?.[2]).toBe(ac.signal);
  });

  it("runtime mode hands the signal to the runtime detection", async () => {
    const ac = new AbortController();
    await defaultDetectMotion(HTML, URL, motionOptions({ detection_mode: "runtime" }), undefined, {
      abortSignal: ac.signal,
    });
    expect(runtimeMode.mock.calls[0]?.[2]).toBe(ac.signal);
  });
});
