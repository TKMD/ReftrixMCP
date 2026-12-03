// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * motion.detect hybrid mode: the CSS-side HTML fetch (goto + page.content()) needs no WebGL, so its
 * browser is started with NO_WEBGL_SANDBOXED_ARGS (SEC M-2, ADR-0058 Amendment 1). This asserts the
 * options actually passed to launchChromium, not just the source text.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as DetectionModes from "../../../src/tools/motion/detection-modes";

const { launchMock } = vi.hoisted(() => ({ launchMock: vi.fn() }));

vi.mock("../../../src/utils/launch-chromium", () => ({
  launchChromium: launchMock,
}));
vi.mock("../../../src/tools/motion/detection-modes", async (importOriginal) => {
  const actual = await importOriginal<typeof DetectionModes>();
  return {
    ...actual,
    executeRuntimeDetection: vi.fn().mockResolvedValue({
      patterns: [],
      warnings: [],
      runtime_info: { wait_time_used: 0, animations_captured: 0 },
    }),
  };
});

import { motionDetectHandler } from "../../../src/tools/motion/detect.tool";
import { NO_WEBGL_SANDBOXED_ARGS } from "../../../src/utils/gpu-browser-args";

describe("motion.detect hybrid: launchChromium options", () => {
  beforeEach(() => {
    launchMock.mockReset();
    // launch の失敗は handler 内で warn にして続行する（HTML なしで CSS 検出を飛ばす）
    launchMock.mockRejectedValue(new Error("launch skipped in test"));
    vi.stubEnv("REFTRIX_RESPECT_ROBOTS_TXT", "false");
  });

  it("starts the CSS HTML-fetch browser with NO_WEBGL_SANDBOXED_ARGS", async () => {
    await motionDetectHandler({ url: "https://example.com", detection_mode: "hybrid" } as never);

    expect(launchMock).toHaveBeenCalledTimes(1);
    const options = launchMock.mock.calls[0]?.[0] as { headless?: boolean; args?: string[] };
    expect(options.headless).toBe(true);
    expect(options.args).toEqual([...NO_WEBGL_SANDBOXED_ARGS]);
  });
});
