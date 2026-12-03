// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * live-motion-capture の Node 側（検証・正規化・要約）の単体テスト。ブラウザは使わない。
 * Unit tests for the Node side of live motion capture (validation, normalization, summary).
 * No browser.
 */
import { describe, expect, it } from "vitest";
import {
  LIVE_MOTION_MAX_LISTED,
  LIVE_MOTION_MAX_PAYLOAD_CHARS,
  classifyWebGLRenderer,
  decodeLiveMotionJson,
  parseLiveMotionPayload,
  summarizeLiveMotion,
} from "../../../src/services/motion/live-motion-capture";

/** ブラウザ内の snapshot が返す形の最小の正常値 / Minimal valid in-page snapshot */
function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    hookIntact: true,
    sampledMs: 500,
    rafCalls: 30,
    intersectionObservers: 2,
    runningAnimations: 3,
    contexts: {
      requested: { webgl: 1, "2d": 1 },
      succeeded: { webgl: 1, "2d": 1 },
      failed: {},
      mismatched: {},
    },
    offscreen: { requested: {}, succeeded: {}, failed: {} },
    transferredToOffscreen: 0,
    trackedContexts: 2,
    offDomContexts: 1,
    canvases: {
      total: 1,
      listed: [
        {
          width: 300,
          height: 150,
          cssWidth: 300,
          cssHeight: 150,
          contextType: "2d",
          visible: true,
        },
      ],
    },
    videos: {
      total: 1,
      listed: [
        {
          cssWidth: 640,
          cssHeight: 360,
          autoplay: true,
          loop: true,
          muted: true,
          paused: false,
          playing: true,
          hasSource: true,
        },
      ],
    },
    libraries: [
      { id: "gsap", evidence: ["global", "behaviour"], version: "3.12.5", activity: 4 },
      { id: "lottie", evidence: ["dom"], version: null, activity: null },
    ],
    probe: { available: true, renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" },
    ...overrides,
  };
}

describe("parseLiveMotionPayload", () => {
  it("normalizes a valid payload into an inventory", () => {
    const inv = parseLiveMotionPayload(payload());
    expect(inv).not.toBeNull();
    expect(inv?.behaviour).toEqual({
      rafPerSecond: 60,
      runningAnimations: 3,
      intersectionObservers: 2,
    });
    expect(inv?.webgl.contextsRequested).toBe(1);
    expect(inv?.webgl.contextsSucceeded).toBe(1);
    expect(inv?.webgl.offDomContexts).toBe(1);
    expect(inv?.webgl.observability).toBe("software");
    expect(inv?.webgl.notObservableHeadless).toBe(false);
    expect(inv?.videos.playing).toBe(1);
    expect(inv?.libraries.map((l) => l.id)).toEqual(["gsap", "lottie"]);
    expect(inv?.libraries[0]?.version).toBe("3.12.5");
  });

  it("returns null for non-objects, a wrong version or missing fields", () => {
    expect(parseLiveMotionPayload(null)).toBeNull();
    expect(parseLiveMotionPayload("x")).toBeNull();
    expect(parseLiveMotionPayload(payload({ v: 2 }))).toBeNull();
    const missing = payload();
    delete missing.canvases;
    expect(parseLiveMotionPayload(missing)).toBeNull();
  });

  it("rejects non-finite and negative counts", () => {
    expect(parseLiveMotionPayload(payload({ rafCalls: Number.NaN }))).toBeNull();
    expect(parseLiveMotionPayload(payload({ rafCalls: Number.POSITIVE_INFINITY }))).toBeNull();
    expect(parseLiveMotionPayload(payload({ intersectionObservers: -1 }))).toBeNull();
    expect(parseLiveMotionPayload(payload({ sampledMs: 0 }))).toBeNull();
  });

  it("rejects listed arrays above the cap", () => {
    const listed = Array.from({ length: LIVE_MOTION_MAX_LISTED + 1 }, () => ({
      width: 1,
      height: 1,
      cssWidth: 1,
      cssHeight: 1,
      contextType: null,
      visible: true,
    }));
    expect(parseLiveMotionPayload(payload({ canvases: { total: 9999, listed } }))).toBeNull();
  });

  it("rejects unknown library ids and evidence kinds", () => {
    expect(
      parseLiveMotionPayload(
        payload({
          libraries: [{ id: "jquery", evidence: ["global"], version: null, activity: null }],
        })
      )
    ).toBeNull();
    expect(
      parseLiveMotionPayload(
        payload({ libraries: [{ id: "gsap", evidence: ["guess"], version: null, activity: null }] })
      )
    ).toBeNull();
  });

  it("drops a version that is not a plain version token", () => {
    const inv = parseLiveMotionPayload(
      payload({
        libraries: [
          { id: "gsap", evidence: ["global"], version: "<img src=x onerror=1>", activity: null },
          { id: "three", evidence: ["global"], version: "r160", activity: null },
        ],
      })
    );
    expect(inv?.libraries[0]?.version).toBeUndefined();
    expect(inv?.libraries[1]?.version).toBe("r160");
  });

  it("merges duplicate library entries and deduplicates evidence", () => {
    const inv = parseLiveMotionPayload(
      payload({
        libraries: [
          { id: "gsap", evidence: ["global", "global"], version: "3.1", activity: null },
          { id: "gsap", evidence: ["dom"], version: null, activity: 2 },
        ],
      })
    );
    expect(inv?.libraries).toEqual([
      { id: "gsap", evidence: ["global", "dom", "behaviour"], version: "3.1", activity: 2 },
    ]);
  });

  it("never exposes the raw renderer string", () => {
    const inv = parseLiveMotionPayload(payload());
    expect(JSON.stringify(inv)).not.toContain("SwiftShader");
  });

  it("flags not-observable-headless when the page was refused a WebGL context", () => {
    const inv = parseLiveMotionPayload(
      payload({
        contexts: {
          requested: { webgl2: 2, webgl: 1 },
          succeeded: {},
          failed: { webgl2: 2, webgl: 1 },
          mismatched: {},
        },
        probe: { available: false, renderer: null },
      })
    );
    expect(inv?.webgl.observability).toBe("unavailable");
    expect(inv?.webgl.contextsFailed).toBe(3);
    expect(inv?.webgl.notObservableHeadless).toBe(true);
    expect(inv?.webgl.reasons).toEqual(["webgl_context_refused"]);
  });

  it("counts OffscreenCanvas WebGL refusals and worker rendering", () => {
    const inv = parseLiveMotionPayload(
      payload({
        offscreen: { requested: { webgl2: 1 }, succeeded: {}, failed: { webgl2: 1 } },
        transferredToOffscreen: 1,
      })
    );
    expect(inv?.webgl.notObservableHeadless).toBe(true);
    expect(inv?.webgl.reasons).toEqual(["webgl_context_refused", "rendering_in_worker"]);
  });

  it("does not flag a mismatched context type (canvas already had another type)", () => {
    const inv = parseLiveMotionPayload(
      payload({
        contexts: {
          requested: { "2d": 1, webgl: 1 },
          succeeded: { "2d": 1 },
          failed: {},
          mismatched: { webgl: 1 },
        },
      })
    );
    expect(inv?.webgl.contextsMismatched).toBe(1);
    expect(inv?.webgl.notObservableHeadless).toBe(false);
  });

  it("flags a WebGL library on a host where WebGL is unavailable", () => {
    const inv = parseLiveMotionPayload(
      payload({
        contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
        libraries: [{ id: "three", evidence: ["global"], version: "r160", activity: null }],
        probe: { available: false, renderer: null },
      })
    );
    expect(inv?.webgl.reasons).toEqual(["webgl_unavailable"]);
    expect(inv?.webgl.notObservableHeadless).toBe(true);
  });
});

describe("classifyWebGLRenderer", () => {
  it("classifies hardware, software and unavailable", () => {
    expect(classifyWebGLRenderer({ available: false, renderer: null })).toBe("unavailable");
    expect(classifyWebGLRenderer({ available: true, renderer: "ANGLE (SwiftShader Device)" })).toBe(
      "software"
    );
    expect(classifyWebGLRenderer({ available: true, renderer: "llvmpipe (LLVM 15.0.7)" })).toBe(
      "software"
    );
    expect(
      classifyWebGLRenderer({
        available: true,
        renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4090)",
      })
    ).toBe("hardware");
    // renderer が読めないときは hardware と言わない / unknown renderer is not claimed as hardware
    expect(classifyWebGLRenderer({ available: true, renderer: null })).toBe("software");
  });
});

describe("summarizeLiveMotion", () => {
  it("drops listed arrays and activity and keeps the counts", () => {
    const inv = parseLiveMotionPayload(payload());
    expect(inv).not.toBeNull();
    const summary = summarizeLiveMotion(inv!);
    expect(summary).toEqual({
      libraries: [
        { id: "gsap", evidence: ["global", "behaviour"], version: "3.12.5" },
        { id: "lottie", evidence: ["dom"] },
      ],
      webgl: {
        observability: "software",
        contextsRequested: 1,
        contextsFailed: 0,
        offDomContexts: 1,
        notObservableHeadless: false,
        reasons: [],
      },
      canvases: 1,
      videos: 1,
      playingVideos: 1,
      behaviour: { rafPerSecond: 60, runningAnimations: 3, intersectionObservers: 2 },
      hookIntact: true,
    });
  });
});

describe("decodeLiveMotionJson", () => {
  it("parses the page's JSON string", () => {
    expect(decodeLiveMotionJson(JSON.stringify(payload()))).toEqual(payload());
  });

  it("returns null for non-strings, oversized strings and invalid JSON", () => {
    expect(decodeLiveMotionJson(payload())).toBeNull();
    expect(decodeLiveMotionJson(null)).toBeNull();
    expect(decodeLiveMotionJson("{")).toBeNull();
    const big = JSON.stringify({ pad: "x".repeat(LIVE_MOTION_MAX_PAYLOAD_CHARS) });
    expect(decodeLiveMotionJson(big)).toBeNull();
  });
});
