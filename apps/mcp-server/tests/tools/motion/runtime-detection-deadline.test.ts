// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * executeRuntimeDetection has an overall deadline. A page whose runtime detection
 * never settles (a `page.evaluate` that never returns) used to keep page.analyze's
 * hybrid motion step waiting forever while the job lock kept being extended
 * (dev re-analysis 2026-11-23, glossier.com, about 5 hours).
 *
 * executeRuntimeDetection に全体の締め切りがあることを確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { launchMock, browserClose, pageClose, detectMock } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  browserClose: vi.fn(async () => undefined),
  pageClose: vi.fn(async () => undefined),
  detectMock: vi.fn(),
}));

vi.mock("../../../src/utils/launch-chromium", () => ({ launchChromium: launchMock }));
vi.mock("../../../src/services/shared-browser-manager", () => ({
  newLeasedContext: vi.fn(async () => ({
    newPage: async () => ({ goto: async () => null, close: pageClose }),
  })),
}));
vi.mock("../../../src/utils/browser-user-agent", () => ({ browserUserAgent: () => "test-agent" }));
vi.mock("../../../src/utils/url-validator", () => ({
  validateExternalUrl: () => ({ valid: true }),
}));
vi.mock("../../../src/tools/motion/di-factories", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getRuntimeAnimationDetectorService: () => ({ detect: detectMock }) };
});

import {
  executeRuntimeDetection,
  RuntimeDetectionTimeoutError,
  runtimeDetectionDeadlineMs,
} from "../../../src/tools/motion/detection-modes";
import { MotionDetectionAbortedError } from "../../../src/services/motion/motion-abort";

describe("executeRuntimeDetection deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    launchMock.mockReset();
    launchMock.mockResolvedValue({ close: browserClose });
    browserClose.mockClear();
    pageClose.mockClear();
    detectMock.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects with a timeout error and closes the browser when detection never settles", async () => {
    detectMock.mockReturnValue(new Promise(() => undefined));
    const deadline = runtimeDetectionDeadlineMs(undefined);
    const pending = executeRuntimeDetection("https://example.com", undefined);
    const assertion = expect(pending).rejects.toBeInstanceOf(RuntimeDetectionTimeoutError);
    await vi.advanceTimersByTimeAsync(deadline + 1);
    await assertion;
    expect(browserClose).toHaveBeenCalled();
  });

  it("returns normally when detection finishes before the deadline", async () => {
    detectMock.mockResolvedValue({
      animations: [],
      intersectionObservers: [],
      rafCallbacks: [],
      detectionTimeMs: 1,
    });
    const result = await executeRuntimeDetection("https://example.com", undefined);
    expect(Array.isArray(result.patterns)).toBe(true);
    expect(browserClose).toHaveBeenCalledTimes(1);
  });

  it("closes a browser that finishes launching after the deadline (audit M-1)", async () => {
    let resolveLaunch: (b: unknown) => void = () => undefined;
    launchMock.mockReturnValue(new Promise((r) => (resolveLaunch = r)));
    const deadline = runtimeDetectionDeadlineMs(undefined);
    const pending = executeRuntimeDetection("https://example.com", undefined);
    const assertion = expect(pending).rejects.toBeInstanceOf(RuntimeDetectionTimeoutError);
    await vi.advanceTimersByTimeAsync(deadline + 1);
    await assertion;
    expect(browserClose).not.toHaveBeenCalled();
    resolveLaunch({ close: browserClose });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(detectMock).not.toHaveBeenCalled();
  });

  it("clears its timer on success and on an earlier work failure", async () => {
    detectMock.mockResolvedValue({
      animations: [],
      intersectionObservers: [],
      rafCallbacks: [],
      detectionTimeMs: 1,
    });
    await executeRuntimeDetection("https://example.com", undefined);
    expect(vi.getTimerCount()).toBe(0);

    launchMock.mockRejectedValueOnce(new Error("launch failed"));
    await expect(executeRuntimeDetection("https://example.com", undefined)).rejects.toThrow(
      "launch failed"
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  // page.analyze の Phase 2 の締め切りの信号で止まる（internal task 01a20e04 L-1c）
  // Stops on page.analyze's Phase 2 deadline signal (internal task 01a20e04 L-1c)
  it("an abort signal closes the browser and rejects before its own deadline", async () => {
    detectMock.mockReturnValue(new Promise(() => undefined));
    const ac = new AbortController();
    const pending = executeRuntimeDetection("https://example.com", undefined, ac.signal);
    const assertion = expect(pending).rejects.toBeInstanceOf(MotionDetectionAbortedError);
    await vi.advanceTimersByTimeAsync(10);
    expect(detectMock).toHaveBeenCalled();
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    await assertion;
    expect(browserClose).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  }, 5_000);

  it("an already-aborted signal launches no browser", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      executeRuntimeDetection("https://example.com", undefined, ac.signal)
    ).rejects.toBeInstanceOf(MotionDetectionAbortedError);
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("closes a browser that finishes launching after an abort and never opens the page", async () => {
    let resolveLaunch: (b: unknown) => void = () => undefined;
    launchMock.mockReturnValue(new Promise((r) => (resolveLaunch = r)));
    const ac = new AbortController();
    const pending = executeRuntimeDetection("https://example.com", undefined, ac.signal);
    const assertion = expect(pending).rejects.toBeInstanceOf(MotionDetectionAbortedError);
    ac.abort();
    await assertion;
    resolveLaunch({ close: browserClose });
    await vi.advanceTimersByTimeAsync(0);
    expect(browserClose).toHaveBeenCalledTimes(1);
    expect(detectMock).not.toHaveBeenCalled();
  }, 5_000);

  // 完了後の中断は何も閉じない（#347 の TDA L-4）/ An abort after completion closes nothing (#347 TDA L-4)
  it("closes nothing on an abort after a normal completion (the listener is removed)", async () => {
    detectMock.mockResolvedValue({
      animations: [],
      intersectionObservers: [],
      rafCallbacks: [],
      detectionTimeMs: 1,
    });
    const ac = new AbortController();
    await executeRuntimeDetection("https://example.com", undefined, ac.signal);
    expect(browserClose).toHaveBeenCalledTimes(1);
    ac.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(browserClose).toHaveBeenCalledTimes(1);
  });

  it("deadline is 90 s plus wait x (positions + 1), capped at 180 s", () => {
    expect(runtimeDetectionDeadlineMs(undefined)).toBe(102_000);
    expect(
      runtimeDetectionDeadlineMs({ wait_for_animations: 1000, scroll_positions: [0, 100] } as never)
    ).toBe(93_000);
    expect(
      runtimeDetectionDeadlineMs({
        wait_for_animations: 30000,
        scroll_positions: Array.from({ length: 20 }, (_, i) => i * 5),
      } as never)
    ).toBe(180_000);
  });
});
