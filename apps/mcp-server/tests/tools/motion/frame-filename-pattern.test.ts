// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * filename_pattern の制限（PR #263 audit H-B）: 固定名（index.ts など）で既存ファイルを上書きできない。
 * motion.detect と page.analyze の両方の Zod スキーマで同じ判定をする。
 */
import { describe, it, expect } from "vitest";
import { frameCaptureOptionsSchema } from "../../../src/tools/motion/detect.schemas";
import { pageAnalyzeFrameCaptureOptionsSchema } from "../../../src/tools/page/input.schemas";

const schemas = {
  "motion.detect": frameCaptureOptionsSchema,
  "page.analyze": pageAnalyzeFrameCaptureOptionsSchema,
} as const;

describe.each(Object.entries(schemas))("%s filename_pattern", (_name, schema) => {
  it.each(["frame-{0000}.png", "capture-{000}.png", "shot_{00}.jpg", "frame-{0000}.jpeg"])(
    "%s を受理する",
    (filename_pattern) => {
      expect(schema.safeParse({ filename_pattern }).success).toBe(true);
    }
  );

  it.each([
    "index.ts",
    "index.png",
    "package.json",
    "frame-{0000}.ts",
    "frame-{0000}.png.ts",
    "../frame-{0000}.png",
    "/etc/frame-{0000}.png",
    "a b-{0000}.png",
    ".hidden{0}.png",
  ])("%s を拒否する", (filename_pattern) => {
    expect(schema.safeParse({ filename_pattern }).success).toBe(false);
  });

  it("省略は受理する（既定のパターンを使う）", () => {
    expect(schema.safeParse({}).success).toBe(true);
  });
});

// frame_interval_ms の上限（CWE-770）: Zod と広告 JSON Schema の maximum が同じ値
import { pageAnalyzeToolDefinition } from "../../../src/tools/page/analyze.tool";

describe.each(Object.entries(schemas))("%s frame_interval_ms", (_name, schema) => {
  it("1000 は受理し、1001 と 0 は拒否する", () => {
    expect(schema.safeParse({ frame_interval_ms: 1000 }).success).toBe(true);
    expect(schema.safeParse({ frame_interval_ms: 1001 }).success).toBe(false);
    expect(schema.safeParse({ frame_interval_ms: 600_000 }).success).toBe(false);
    expect(schema.safeParse({ frame_interval_ms: 0 }).success).toBe(false);
  });
});

describe("advertised frame_interval_ms", () => {
  it("page.analyze の広告 JSON Schema の maximum が Zod の上限 1000 と同じ", () => {
    const video = (
      pageAnalyzeToolDefinition.inputSchema as unknown as {
        properties: Record<string, { properties?: Record<string, unknown> }>;
      }
    ).properties;
    const json = JSON.stringify(video);
    expect(json).toMatch(/"frame_interval_ms":\{"type":"number","minimum":1,"maximum":1000/);
  });
});
