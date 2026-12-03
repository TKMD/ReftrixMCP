// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * PlaywrightAxeService only inspects a `setContent` DOM (no WebGL), so its browser is started with
 * NO_WEBGL_SANDBOXED_ARGS (SEC M-2, ADR-0058 Amendment 1). Asserts the options actually passed to
 * launchChromium.
 */
import { describe, it, expect, vi } from "vitest";

const { launchMock } = vi.hoisted(() => ({ launchMock: vi.fn() }));

vi.mock("../../../../src/utils/launch-chromium", () => ({ launchChromium: launchMock }));

import { PlaywrightAxeService } from "../../../../src/services/quality/playwright-axe.service";
import { NO_WEBGL_SANDBOXED_ARGS } from "../../../../src/utils/gpu-browser-args";

describe("PlaywrightAxeService: launchChromium options", () => {
  it("starts the browser with NO_WEBGL_SANDBOXED_ARGS", async () => {
    launchMock.mockRejectedValue(new Error("launch skipped in test"));

    const svc = new PlaywrightAxeService();
    await svc.analyzeHtml("<html><body><p>x</p></body></html>").catch(() => undefined);

    expect(launchMock).toHaveBeenCalledTimes(1);
    const options = launchMock.mock.calls[0]?.[0] as { args?: string[] };
    expect(options.args).toEqual([...NO_WEBGL_SANDBOXED_ARGS]);
  });
});
