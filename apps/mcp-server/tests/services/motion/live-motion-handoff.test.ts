// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 の動きの記録から、Phase 2 の WebGL 検出用の専用ブラウザでのアクセスを省けるかを決める
 * （ADR-0057 Amendment 1）。省くのは「canvas が無く、WebGL の context も要求されず、3D ライブラリも
 * 見えない」ことが記録で確かめられたときだけ。確かめられないときは必ずアクセスする。
 *
 * Decides whether Phase 2 may skip the dedicated WebGL-animation browser visit from the Phase 0
 * live-motion record (ADR-0057 Amendment 1). The visit is skipped only when the record proves
 * "no canvas, no WebGL context requested, no 3D library"; whenever that is not proven it visits.
 */
import { describe, expect, it } from "vitest";
import {
  parseLiveMotionPayload,
  type LiveMotionInventory,
} from "../../../src/services/motion/live-motion-capture";
import {
  decideWebGLAnimationVisit,
  WEBGL_VISIT_SKIP_REASON,
} from "../../../src/services/motion/live-motion-handoff";

type Payload = Record<string, unknown>;

function inventory(overrides: Payload = {}): LiveMotionInventory {
  const inv = parseLiveMotionPayload({
    v: 1,
    hookIntact: true,
    sampledMs: 500,
    rafCalls: 0,
    intersectionObservers: 0,
    runningAnimations: 0,
    contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
    offscreen: { requested: {}, succeeded: {}, failed: {} },
    transferredToOffscreen: 0,
    trackedContexts: 0,
    offDomContexts: 0,
    canvases: { total: 0, listed: [] },
    videos: { total: 0, listed: [] },
    libraries: [],
    probe: { available: true, renderer: "SwiftShader" },
    ...overrides,
  });
  if (inv === null) throw new Error("fixture payload failed validation");
  return inv;
}

const NOTHING_SEEN = { detected: false, canvasCount: 0, threeJsDetected: false };

describe("decideWebGLAnimationVisit", () => {
  it("skips when the record shows no canvas, no WebGL request and no 3D library", () => {
    expect(decideWebGLAnimationVisit(inventory(), null)).toEqual({
      skip: true,
      reason: WEBGL_VISIT_SKIP_REASON,
    });
  });

  it("still skips when the page only used 2d contexts off the DOM (text measuring)", () => {
    const inv = inventory({
      contexts: { requested: { "2d": 3 }, succeeded: { "2d": 3 }, failed: {}, mismatched: {} },
      trackedContexts: 3,
      offDomContexts: 3,
    });
    expect(decideWebGLAnimationVisit(inv, null).skip).toBe(true);
  });

  it("still skips when only non-3D libraries are present", () => {
    const inv = inventory({
      libraries: [{ id: "swiper", evidence: ["dom"], version: null, activity: null }],
    });
    expect(decideWebGLAnimationVisit(inv, null).skip).toBe(true);
  });

  it("visits when there is no record", () => {
    expect(decideWebGLAnimationVisit(null, null)).toEqual({
      skip: false,
      reason: "no_live_record",
    });
  });

  it("visits when the hook was tampered with", () => {
    expect(decideWebGLAnimationVisit(inventory({ hookIntact: false }), null)).toEqual({
      skip: false,
      reason: "hook_not_intact",
    });
  });

  it("visits when a canvas is in the DOM, whatever its context", () => {
    const inv = inventory({
      canvases: {
        total: 1,
        listed: [
          {
            width: 300,
            height: 150,
            cssWidth: 300,
            cssHeight: 150,
            contextType: null,
            visible: true,
          },
        ],
      },
    });
    expect(decideWebGLAnimationVisit(inv, null).reason).toBe("canvas_present");
  });

  it("visits when more canvases exist than are listed", () => {
    expect(
      decideWebGLAnimationVisit(inventory({ canvases: { total: 80, listed: [] } }), null).reason
    ).toBe("canvas_present");
  });

  it("visits when the page requested a WebGL context, even off the DOM", () => {
    const inv = inventory({
      contexts: { requested: { webgl2: 1 }, succeeded: {}, failed: { webgl2: 1 }, mismatched: {} },
    });
    expect(decideWebGLAnimationVisit(inv, null)).toEqual({
      skip: false,
      reason: "webgl_requested",
    });
  });

  it("visits when an OffscreenCanvas asked for WebGL", () => {
    const inv = inventory({
      offscreen: { requested: { webgl: 1 }, succeeded: { webgl: 1 }, failed: {} },
    });
    expect(decideWebGLAnimationVisit(inv, null).reason).toBe("webgl_requested");
  });

  it("visits when rendering moved to a worker", () => {
    expect(decideWebGLAnimationVisit(inventory({ transferredToOffscreen: 1 }), null).reason).toBe(
      "rendering_in_worker"
    );
  });

  it.each(["three", "pixi"])("visits when %s is present without a canvas yet", (id) => {
    const inv = inventory({
      libraries: [{ id, evidence: ["global"], version: null, activity: null }],
    });
    expect(decideWebGLAnimationVisit(inv, null).reason).toBe("webgl_library");
  });

  it("visits when the Phase 0 ingest WebGL check saw WebGL, a canvas or three.js", () => {
    expect(decideWebGLAnimationVisit(inventory(), { ...NOTHING_SEEN, detected: true }).reason).toBe(
      "ingest_webgl_detected"
    );
    expect(decideWebGLAnimationVisit(inventory(), { ...NOTHING_SEEN, canvasCount: 2 }).reason).toBe(
      "ingest_webgl_detected"
    );
    expect(
      decideWebGLAnimationVisit(inventory(), { ...NOTHING_SEEN, threeJsDetected: true }).reason
    ).toBe("ingest_webgl_detected");
  });

  it("skips when the ingest WebGL check ran and saw nothing", () => {
    expect(decideWebGLAnimationVisit(inventory(), NOTHING_SEEN).skip).toBe(true);
  });
});
