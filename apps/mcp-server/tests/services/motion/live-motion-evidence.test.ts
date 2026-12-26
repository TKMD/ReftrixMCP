// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/** buildMotionEvidence の判定の表（ADR-0057 Amendment 5）/ Verdict matrix of buildMotionEvidence */
import { describe, expect, it } from "vitest";
import {
  MOTION_EVIDENCE_RAF_ACTIVE_PER_SECOND,
  buildMotionEvidence,
} from "../../../src/services/motion/live-motion-evidence";
import type { LiveMotionSummary } from "../../../src/services/motion/live-motion-capture";
import type { LiveMotionFrameDiff } from "../../../src/services/motion/live-motion-frame-diff";

function live(overrides: Partial<LiveMotionSummary> = {}): LiveMotionSummary {
  return {
    libraries: [],
    webgl: {
      observability: "hardware",
      contextsRequested: 0,
      contextsFailed: 0,
      offDomContexts: 0,
      notObservableHeadless: false,
      reasons: [],
    },
    canvases: 0,
    videos: 0,
    playingVideos: 0,
    behaviour: { rafPerSecond: 0, runningAnimations: 0, intersectionObservers: 0 },
    hookIntact: true,
    ...overrides,
  } as LiveMotionSummary;
}

function diff(changed: boolean): LiveMotionFrameDiff {
  return {
    frames: changed ? 3 : 4,
    intervalMs: 300,
    elapsedMs: 700,
    viewport: { width: 1280, height: 800 },
    changedRatio: changed ? 0.1 : 0,
    changed,
    bbox: changed ? { x: 0, y: 0, width: 10, height: 10 } : null,
    escalated: !changed,
    spanMs: changed ? 600 : 1_800,
  };
}

const css = { behaviour: { rafPerSecond: 0, runningAnimations: 2, intersectionObservers: 0 } };

describe("buildMotionEvidence", () => {
  it("returns undefined when neither the hook record nor the pixels exist", () => {
    expect(buildMotionEvidence(undefined, undefined)).toBeUndefined();
  });

  it.each([
    ["hook + pixels changed", "corroborated", live(css), diff(true)],
    ["hook only", "hook_only", live(css), diff(false)],
    ["pixels only", "pixels_only", live(), diff(true)],
    ["neither", "none", live(), diff(false)],
    ["pixels without a record", "pixels_only", undefined, diff(true)],
    ["no record and unchanged pixels", "not_observable", undefined, diff(false)],
    [
      "a library without pixels captured",
      "hook_only",
      live({ libraries: [{ id: "gsap", evidence: [] }] } as never),
      undefined,
    ],
  ] as const)("%s → %s", (_label, verdict, l, d) => {
    expect(buildMotionEvidence(l as LiveMotionSummary | undefined, d)?.verdict).toBe(verdict);
  });

  it("is not_observable when the hook was tampered with or WebGL is not observable headless", () => {
    expect(buildMotionEvidence(live({ hookIntact: false, ...css }), diff(true))?.verdict).toBe(
      "not_observable"
    );
    const headless = live({ webgl: { ...live().webgl, notObservableHeadless: true } });
    expect(buildMotionEvidence(headless, diff(false))?.verdict).toBe("not_observable");
  });

  it("is not_observable when a canvas or rAF loop exists but no frames were captured", () => {
    expect(buildMotionEvidence(live({ canvases: 1 }), undefined)?.verdict).toBe("not_observable");
    const raf = { behaviour: { rafPerSecond: 60, runningAnimations: 0, intersectionObservers: 0 } };
    expect(buildMotionEvidence(live(raf), undefined)?.verdict).toBe("not_observable");
  });

  it("is not_observable when WebGL was requested but the host has none (REFTRIX_SOFTWARE_WEBGL=off on a GPU-less host)", () => {
    const noGl = live({
      webgl: {
        ...live().webgl,
        observability: "unavailable",
        contextsRequested: 1,
        contextsFailed: 1,
        reasons: ["webgl_unavailable"],
      },
    });
    expect(buildMotionEvidence(noGl, diff(false))?.verdict).toBe("not_observable");
    // 画素が動いたなら見えている / pixels that moved were observable
    expect(buildMotionEvidence(noGl, diff(true))?.verdict).toBe("pixels_only");
  });

  it("counts rAF as a loop only at the threshold and reports the hook flags", () => {
    const below = {
      behaviour: {
        rafPerSecond: MOTION_EVIDENCE_RAF_ACTIVE_PER_SECOND - 1,
        runningAnimations: 0,
        intersectionObservers: 0,
      },
    };
    const at = {
      behaviour: {
        rafPerSecond: MOTION_EVIDENCE_RAF_ACTIVE_PER_SECOND,
        runningAnimations: 0,
        intersectionObservers: 0,
      },
    };
    expect(buildMotionEvidence(live(below), diff(false))?.hook.raf).toBe(false);
    expect(buildMotionEvidence(live(at), diff(false))?.hook.raf).toBe(true);
    const e = buildMotionEvidence(live({ playingVideos: 1, canvases: 2 }), diff(true));
    expect(e?.hook).toEqual({ css: false, raf: false, video: true, canvas: true, libraries: [] });
    expect(e?.pixels).toBe("changed");
  });
});
