// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * GPU browser arguments must be safe under the Chromium sandbox (INV-SEC-CHROMIUM-SANDBOX-003).
 * `--gpu-sandbox-start-early` breaks GL under the sandbox (measured: WebGL unavailable even in the
 * `--disable-gpu` browser) and `--ignore-gpu-blocklist` forces a GPU the browser judged unsafe
 * (no measured benefit: WebGL on an RTX 3060 works without it).
 */
import { describe, expect, it } from "vitest";
import {
  GPU_BROWSER_BASE_ARGS,
  NO_WEBGL_SANDBOXED_ARGS,
  WEBGL_BROWSER_ARGS,
} from "../../src/utils/gpu-browser-args";

describe("GPU browser arguments", () => {
  it.each([
    ["GPU_BROWSER_BASE_ARGS", GPU_BROWSER_BASE_ARGS],
    ["WEBGL_BROWSER_ARGS", WEBGL_BROWSER_ARGS],
  ])("%s carry no sandbox-breaking or GPU-safety-bypass switch", (_name, args) => {
    expect(args).not.toContain("--gpu-sandbox-start-early");
    expect(args).not.toContain("--ignore-gpu-blocklist");
    expect(args).not.toContain("--no-sandbox");
  });

  it("keeps the arguments that make GPU rendering work", () => {
    expect(GPU_BROWSER_BASE_ARGS).toEqual(
      expect.arrayContaining(["--use-angle=gl", "--enable-gpu-rasterization"])
    );
    expect(WEBGL_BROWSER_ARGS).toContain("--enable-webgl");
  });

  it("carries no --disable-setuid-sandbox (measured no-op)", () => {
    expect(GPU_BROWSER_BASE_ARGS).not.toContain("--disable-setuid-sandbox");
    expect(WEBGL_BROWSER_ARGS).not.toContain("--disable-setuid-sandbox");
  });

  it("NO_WEBGL_SANDBOXED_ARGS is exactly the software-rasterizer-off + GPU-sandbox-fatal pair", () => {
    expect([...NO_WEBGL_SANDBOXED_ARGS]).toEqual([
      "--disable-software-rasterizer",
      "--gpu-sandbox-failures-fatal",
    ]);
    // WebGL が要るブラウザの引数に混ざらない（GPU なし host で WebGL が消える、実測）
    for (const args of [GPU_BROWSER_BASE_ARGS, WEBGL_BROWSER_ARGS]) {
      expect(args).not.toContain("--gpu-sandbox-failures-fatal");
      expect(args).not.toContain("--disable-software-rasterizer");
    }
  });
});
