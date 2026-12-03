// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * motion.detect: 共有の /tmp/reftrix-frames/ を読まない（PR #263 audit SEC M-2 / TPA Q3）
 * frame_dir も capture の結果も無いときは、警告を付けて frame 分析を省略する。
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  executeFrameImageAnalysisIfEnabled,
  pickFrameDir,
  setFrameImageAnalysisServiceFactory,
  resetFrameImageAnalysisServiceFactory,
} from "../../../src/tools/motion/detect.tool";

afterEach(() => {
  resetFrameImageAnalysisServiceFactory();
});

function installService(): { analyze: ReturnType<typeof vi.fn> } {
  const analyze = vi.fn().mockResolvedValue({ metadata: {}, statistics: {} });
  setFrameImageAnalysisServiceFactory(
    () =>
      ({ isAvailable: () => true, analyze }) as unknown as ReturnType<
        Parameters<typeof setFrameImageAnalysisServiceFactory>[0]
      >
  );
  return { analyze };
}

describe("pickFrameDir", () => {
  it("先頭の指定済み候補を返す", () => {
    expect(pickFrameDir("/tmp/a", "/tmp/b", undefined)).toBe("/tmp/a");
    expect(pickFrameDir(undefined, "/tmp/b", "/tmp/c")).toBe("/tmp/b");
  });

  it("旧既定の共有 path は未指定として飛ばす", () => {
    expect(pickFrameDir(undefined, "/tmp/reftrix-frames/", undefined)).toBeUndefined();
    expect(pickFrameDir("/tmp/reftrix-frames", "/tmp/real/")).toBe("/tmp/real/");
  });
});

describe("executeFrameImageAnalysisIfEnabled without a frame dir", () => {
  it("frame_dir も capture の結果も無ければ、読まずに警告つきで省略する", async () => {
    const { analyze } = installService();
    const out = await executeFrameImageAnalysisIfEnabled(
      true,
      undefined,
      undefined,
      undefined,
      undefined
    );
    expect(analyze).not.toHaveBeenCalled();
    expect(out.result).toBeNull();
    expect(out.warnings.map((w) => w.message).join(" ")).toMatch(/No frame directory/);
  });

  it("page.analyze の既定値（旧既定の共有 path）だけが渡されても読まない", async () => {
    const { analyze } = installService();
    const out = await executeFrameImageAnalysisIfEnabled(
      true,
      undefined,
      undefined,
      "/tmp/reftrix-frames/",
      undefined
    );
    expect(analyze).not.toHaveBeenCalled();
    expect(out.warnings.length).toBeGreaterThan(0);
  });

  it("capture の結果の dir があればそれを読む", async () => {
    const { analyze } = installService();
    await executeFrameImageAnalysisIfEnabled(
      true,
      undefined,
      "/tmp/reftrix-frames-abc123/",
      "/tmp/reftrix-frames/",
      5
    );
    expect(analyze).toHaveBeenCalledWith("/tmp/reftrix-frames-abc123/", expect.anything());
  });
});
