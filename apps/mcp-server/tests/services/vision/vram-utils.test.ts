// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * vram-utils のテスト。`queryVramDetailed` が「読めた」「nvidia-smi が無い（ENOENT）」「あるが判定できない」を
 * 区別し、`queryVram`（既存の呼び出し元）は従来どおり読めたとき以外は null を返す。
 * Tests for vram-utils: `queryVramDetailed` tells "read", "no nvidia-smi (ENOENT)" and "present but
 * unreadable" apart, and `queryVram` (existing callers) still returns null for anything but a read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { execFileImpl } = vi.hoisted(() => ({
  execFileImpl: {
    current: (_cb: (error: unknown, result?: { stdout: string }) => void): void => {},
  },
}));

vi.mock("child_process", () => ({
  execFile: (
    _cmd: string,
    _args: string[],
    _opts: unknown,
    cb: (error: unknown, result?: { stdout: string }) => void
  ): void => execFileImpl.current(cb),
}));

import { queryVram, queryVramDetailed } from "../../../src/services/vision/vram-utils";

function failWith(error: Record<string, unknown>): void {
  execFileImpl.current = (cb) => cb(Object.assign(new Error("nvidia-smi failed"), error));
}

describe("queryVramDetailed", () => {
  beforeEach(() => {
    execFileImpl.current = (cb) => cb(null, { stdout: "" });
  });

  it("reads a single GPU", async () => {
    execFileImpl.current = (cb) => cb(null, { stdout: "1000, 24000, 23000, 3\n" });
    expect(await queryVramDetailed()).toEqual({
      status: "ok",
      info: { usedMb: 1000, totalMb: 24000, freeMb: 23000, gpuUtilizationPercent: 3 },
    });
  });

  it("returns the GPU with the least free VRAM across all rows (multi-GPU host)", async () => {
    execFileImpl.current = (cb) =>
      cb(null, { stdout: "1000, 24000, 23000, 3\n7900, 8000, 100, 90\n5, 8000, 7995, 0\n" });
    expect(await queryVramDetailed()).toEqual({
      status: "ok",
      info: { usedMb: 7900, totalMb: 8000, freeMb: 100, gpuUtilizationPercent: 90 },
    });
  });

  it("is an error when any GPU row cannot be read (the headroom is then unknown)", async () => {
    execFileImpl.current = (cb) =>
      cb(null, { stdout: "1000, 24000, 23000, 3\nN/A, N/A, N/A, N/A\n" });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "unparsable" });
  });

  it("reports no_nvidia_smi only for ENOENT", async () => {
    failWith({ code: "ENOENT" });
    expect(await queryVramDetailed()).toEqual({ status: "no_nvidia_smi" });
  });

  it("reports a timeout (killed or signalled) as an error, not as an absent nvidia-smi", async () => {
    failWith({ killed: true, signal: "SIGTERM", code: null });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "timeout" });
  });

  it("reports a driver failure (non-zero exit) as an error", async () => {
    failWith({ code: 9 });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "command_failed" });
  });

  it("reports empty or unreadable output as an error", async () => {
    execFileImpl.current = (cb) => cb(null, { stdout: "" });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "unparsable" });
    execFileImpl.current = (cb) => cb(null, { stdout: "N/A, N/A, N/A, N/A" });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "unparsable" });
    execFileImpl.current = (cb) => cb(null, { stdout: "1, 2" });
    expect(await queryVramDetailed()).toEqual({ status: "error", reason: "unparsable" });
  });
});

describe("queryVram (existing callers)", () => {
  it("returns the info when read and null for every failure kind, as before", async () => {
    execFileImpl.current = (cb) => cb(null, { stdout: "1000, 24000, 23000, 3\n" });
    expect(await queryVram()).toEqual({
      usedMb: 1000,
      totalMb: 24000,
      freeMb: 23000,
      gpuUtilizationPercent: 3,
    });
    // existing callers (Ollama probe, GPU resource manager) keep reading the first GPU only
    execFileImpl.current = (cb) =>
      cb(null, { stdout: "1000, 24000, 23000, 3\n5, 8000, 7995, 0\n" });
    expect((await queryVram())?.freeMb).toBe(23000);
    for (const error of [{ code: "ENOENT" }, { killed: true, signal: "SIGTERM" }, { code: 9 }]) {
      failWith(error);
      expect(await queryVram()).toBeNull();
    }
    execFileImpl.current = (cb) => cb(null, { stdout: "garbage" });
    expect(await queryVram()).toBeNull();
  });
});
