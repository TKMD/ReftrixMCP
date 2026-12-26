// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `REFTRIX_SOFTWARE_WEBGL=off` の起動引数の方針（ADR-0058 Amendment 7）: `launchChromium()` が全ブラウザに
 * `NO_WEBGL_SANDBOXED_ARGS` を足す。The launch-arg policy of `REFTRIX_SOFTWARE_WEBGL=off`: `launchChromium()` adds
 * `NO_WEBGL_SANDBOXED_ARGS` to every browser.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { softwareWebglPolicyArgs } from "../../src/utils/launch-chromium";
import { NO_WEBGL_SANDBOXED_ARGS } from "../../src/utils/gpu-browser-args";
import { parseSoftwareWebgl } from "../../src/utils/browser-sandbox";

const OFF = { REFTRIX_SOFTWARE_WEBGL: "off" };

describe("softwareWebglPolicyArgs", () => {
  it("adds the SwiftShader ban and fatal GPU sandbox only under off with the sandbox on", () => {
    expect(softwareWebglPolicyArgs(["--use-angle=gl"], true, OFF)).toEqual([
      ...NO_WEBGL_SANDBOXED_ARGS,
    ]);
    expect(softwareWebglPolicyArgs([], true, OFF)).toEqual([...NO_WEBGL_SANDBOXED_ARGS]);
    expect(softwareWebglPolicyArgs([], true, {})).toEqual([]);
    expect(softwareWebglPolicyArgs([], true, { REFTRIX_SOFTWARE_WEBGL: "allow" })).toEqual([]);
    expect(softwareWebglPolicyArgs([], true, { REFTRIX_SOFTWARE_WEBGL: "nope" })).toEqual([]);
    // sandbox を切っている間は足さない / not added while the sandbox is off
    expect(softwareWebglPolicyArgs([], false, OFF)).toEqual([]);
  });

  it("does not repeat args the caller already passed", () => {
    expect(softwareWebglPolicyArgs([...NO_WEBGL_SANDBOXED_ARGS], true, OFF)).toEqual([]);
    expect(softwareWebglPolicyArgs(["--disable-software-rasterizer"], true, OFF)).toEqual([
      "--gpu-sandbox-failures-fatal",
    ]);
  });

  it("parses the value case- and space-insensitively", () => {
    expect(parseSoftwareWebgl({ REFTRIX_SOFTWARE_WEBGL: " OFF " })).toBe("off");
    expect(parseSoftwareWebgl({})).toBe("allow");
    expect(parseSoftwareWebgl({ REFTRIX_SOFTWARE_WEBGL: "" })).toBe("allow");
    expect(parseSoftwareWebgl({ REFTRIX_SOFTWARE_WEBGL: "of" })).toBe("unknown");
  });

  it("buildGuardedLaunchOptions applies the policy to every launch (single place)", () => {
    const src = readFileSync(join(__dirname, "../../src/utils/launch-chromium.ts"), "utf-8");
    expect(src).toContain("...softwareWebglPolicyArgs(options?.args ?? [], sandbox),");
  });
});
