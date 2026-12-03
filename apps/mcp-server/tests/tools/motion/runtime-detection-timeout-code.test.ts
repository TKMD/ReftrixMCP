// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A runtime detection that misses its deadline is reported as a timeout, not as an
 * internal error: motion.detect returns `TIMEOUT`, and page.analyze's hybrid motion
 * says "timed out" in its warning.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DetectionModes from "../../../src/tools/motion/detection-modes";

const { runtimeMock } = vi.hoisted(() => ({ runtimeMock: vi.fn() }));

vi.mock("../../../src/tools/motion/detection-modes", async (importOriginal) => {
  const actual = await importOriginal<typeof DetectionModes>();
  return { ...actual, executeRuntimeDetection: runtimeMock };
});
vi.mock("../../../src/utils/launch-chromium", () => ({
  launchChromium: vi.fn().mockRejectedValue(new Error("launch skipped in test")),
}));

import { motionDetectHandler } from "../../../src/tools/motion/detect.tool";
import { RuntimeDetectionTimeoutError } from "../../../src/tools/motion/detection-modes";
import { MOTION_MCP_ERROR_CODES } from "../../../src/tools/motion/detect.schemas";
import { defaultDetectMotion } from "../../../src/tools/page/handlers/motion-handler";

describe("runtime detection timeout is reported as a timeout", () => {
  beforeEach(() => {
    runtimeMock.mockReset();
    runtimeMock.mockRejectedValue(new RuntimeDetectionTimeoutError(102_000));
    vi.stubEnv("REFTRIX_RESPECT_ROBOTS_TXT", "false");
  });

  it.each(["runtime", "hybrid"] as const)("motion.detect %s returns TIMEOUT", async (mode) => {
    const result = (await motionDetectHandler({
      url: "https://example.com",
      detection_mode: mode,
    } as never)) as { success: boolean; error?: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe(MOTION_MCP_ERROR_CODES.TIMEOUT);
  });

  it("page.analyze hybrid motion warns that runtime detection timed out", async () => {
    const result = await defaultDetectMotion("<html><body></body></html>", "https://example.com", {
      detection_mode: "hybrid",
      detect_js_animations: false,
      detect_webgl_animations: false,
      fetchExternalCss: false,
    } as never);
    const warning = result.warnings?.find((w) => w.code === "HYBRID_RUNTIME_DETECTION_SKIPPED");
    expect(warning?.message).toMatch(/timed out/);
  });
});
