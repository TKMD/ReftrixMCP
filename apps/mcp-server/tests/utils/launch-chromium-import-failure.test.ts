// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi } from "vitest";

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));

// import("playwright") itself fails (the error text can carry a node_modules path)
vi.mock("playwright", () => {
  throw new Error("Cannot find module '/home/u/app/node_modules/playwright/index.mjs'");
});
vi.mock("../../src/utils/logger", () => ({ logger: { warn: warnMock } }));
vi.mock("../../src/utils/egress-guard-proxy", () => ({
  getEgressGuardProxyServer: async () => "http://127.0.0.1:5555",
}));

import { launchChromium, BrowserLaunchFailedError } from "../../src/utils/launch-chromium";
import { BROWSER_LAUNCH_FAILED_MESSAGE } from "../../src/utils/browser-launch-error";

describe('launchChromium: import("playwright") failure (SEC L-2)', () => {
  it("becomes a fixed BrowserLaunchFailedError; the raw text is only logged", async () => {
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect((err as Error).message).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    expect((err as Error).message).not.toContain("/home/");
    expect(JSON.stringify(warnMock.mock.calls)).toContain("Chromium could not be started");
  });
});
