// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 共有ブラウザの VRAM の guard: multi-GPU の host での GPU ごとの baseline（ADR-0058 Amendment 5、TDA L-2 / R-g2 (b)）。
 * 空きが最小の GPU が標本ごとに入れ替わっても、増加は「その標本が選んだ GPU の、同じ GPU の baseline からの差」になる。
 * nvidia-smi の出力は stub（`index, used, total, free, util` の複数行）。
 *
 * VRAM guard of the shared browser: per-GPU baseline on multi-GPU hosts (ADR-0058 Amendment 5, TDA L-2 /
 * R-g2 (b)). Even when the most constrained GPU changes between samples, the growth is the difference from
 * the same GPU's baseline. nvidia-smi output is stubbed (several `index, used, total, free, util` rows).
 *
 * @module tests/services/shared-browser-vram-per-gpu.test
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { warnMock, errorMock, execFileImpl } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  errorMock: vi.fn(),
  execFileImpl: {
    args: [] as string[],
    stdout: "",
  },
}));
vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), error: errorMock, debug: vi.fn(), warn: warnMock },
  isDevelopment: vi.fn().mockReturnValue(false),
}));
vi.mock("child_process", () => ({
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    cb: (error: unknown, result?: { stdout: string }) => void
  ): void => {
    execFileImpl.args = args;
    cb(null, { stdout: execFileImpl.stdout });
  },
}));

import type { Browser, BrowserContext, LaunchOptions } from "playwright";
import {
  SharedBrowserManager,
  resetSharedBrowserGpuWarningsForTests,
} from "../../src/services/shared-browser-manager";
import {
  GPU_INDEX_UNKNOWN,
  SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV,
  baselineForSample,
  baselineFromSample,
  resetEnvWarningsForTests,
} from "../../src/services/shared-browser-vram-guard";
import { queryVramByGpu, type VramQueryResult } from "../../src/services/vision/vram-utils";

/** `index, used, total, free, util` の 1 行 / One indexed nvidia-smi row */
const row = (index: number, usedMb: number, freeMb: number): string =>
  `${index}, ${usedMb}, ${usedMb + freeMb}, ${freeMb}, 0`;

function fakeBrowser(): { browser: Browser; close: ReturnType<typeof vi.fn> } {
  let connected = true;
  const close = vi.fn().mockImplementation(async () => {
    connected = false;
  });
  const newContext = vi.fn().mockImplementation(async () => {
    const handlers: Array<() => void> = [];
    return {
      on: (event: string, h: () => void) => {
        if (event === "close") handlers.push(h);
      },
      close: vi.fn().mockImplementation(async () => handlers.forEach((h) => h())),
    } as unknown as BrowserContext;
  });
  const browser = {
    isConnected: () => connected,
    contexts: () => [],
    close,
    newContext,
    on: vi.fn(),
  } as unknown as Browser;
  return { browser, close };
}

function harness(env: Record<string, string> = {}) {
  const launched: Array<{ args: string[]; close: ReturnType<typeof vi.fn> }> = [];
  const state = { now: 1_000_000 };
  const manager = new SharedBrowserManager({
    launch: async (o: LaunchOptions) => {
      const b = fakeBrowser();
      launched.push({ args: o.args ?? [], close: b.close });
      return b.browser;
    },
    // 既定の問い合わせ（queryVramByGpu）を使う: nvidia-smi は child_process の stub
    readWebglStatus: async () => "enabled",
    env: () => env,
    now: () => state.now,
  });
  return {
    manager,
    launched,
    advance: (ms: number): void => {
      state.now += ms;
    },
  };
}

describe("queryVramByGpu: index 付きの問い合わせ", () => {
  it("index を先頭に問い合わせ、空きが最小の GPU を info に、全 GPU を gpus に返す", async () => {
    execFileImpl.stdout = `${row(0, 1000, 23000)}\n${row(1, 7900, 100)}\n${row(2, 5, 7995)}\n`;
    const result = await queryVramByGpu();
    expect(execFileImpl.args[0]).toBe(
      "--query-gpu=index,memory.used,memory.total,memory.free,utilization.gpu"
    );
    expect(result).toEqual({
      status: "ok",
      info: { index: 1, usedMb: 7900, totalMb: 8000, freeMb: 100, gpuUtilizationPercent: 0 },
      gpus: [
        { index: 0, usedMb: 1000, totalMb: 24000, freeMb: 23000, gpuUtilizationPercent: 0 },
        { index: 1, usedMb: 7900, totalMb: 8000, freeMb: 100, gpuUtilizationPercent: 0 },
        { index: 2, usedMb: 5, totalMb: 8000, freeMb: 7995, gpuUtilizationPercent: 0 },
      ],
    });
  });

  it("1 行でも読めなければ unparsable（index が数字でない行・列が足りない行を含む）", async () => {
    execFileImpl.stdout = `${row(0, 1000, 23000)}\nN/A, 1, 2, 3, 4\n`;
    expect(await queryVramByGpu()).toEqual({ status: "error", reason: "unparsable" });
    execFileImpl.stdout = `${row(0, 1000, 23000)}\n1, N/A, N/A, N/A, N/A\n`;
    expect(await queryVramByGpu()).toEqual({ status: "error", reason: "unparsable" });
    execFileImpl.stdout = "0\n";
    expect(await queryVramByGpu()).toEqual({ status: "error", reason: "unparsable" });
    execFileImpl.stdout = "";
    expect(await queryVramByGpu()).toEqual({ status: "error", reason: "unparsable" });
  });
});

describe("baselineFromSample / baselineForSample", () => {
  const multi: VramQueryResult = {
    status: "ok",
    info: { index: 1, usedMb: 7000, totalMb: 8000, freeMb: 1000, gpuUtilizationPercent: 0 },
    gpus: [
      { index: 0, usedMb: 2000, totalMb: 24000, freeMb: 22000, gpuUtilizationPercent: 0 },
      { index: 1, usedMb: 7000, totalMb: 8000, freeMb: 1000, gpuUtilizationPercent: 0 },
    ],
  };

  it("全 GPU を index ごとに記録し、標本が選んだ GPU の baseline を返す", () => {
    const baseline = baselineFromSample(multi);
    expect(baseline).toEqual(
      new Map([
        [0, 2000],
        [1, 7000],
      ])
    );
    const later: VramQueryResult = {
      status: "ok",
      info: { index: 0, usedMb: 23000, totalMb: 24000, freeMb: 1000, gpuUtilizationPercent: 0 },
    };
    expect(baselineForSample(baseline!, later)).toBe(2000);
  });

  it("index の無い標本（従来の問い合わせ・stub）は 1 枚として扱う", () => {
    const single: VramQueryResult = {
      status: "ok",
      info: { usedMb: 500, totalMb: 8000, freeMb: 7500, gpuUtilizationPercent: 0 },
    };
    const baseline = baselineFromSample(single);
    expect(baseline).toEqual(new Map([[GPU_INDEX_UNKNOWN, 500]]));
    expect(baselineForSample(baseline!, single)).toBe(500);
  });

  it("標本が無い・その GPU の baseline が無いときは null（増加 0）", () => {
    expect(baselineFromSample({ status: "no_nvidia_smi" })).toBeNull();
    expect(baselineFromSample({ status: "error", reason: "timeout" })).toBeNull();
    expect(baselineForSample(undefined, multi)).toBeNull();
    expect(baselineForSample(new Map([[0, 1]]), multi)).toBeNull();
    expect(baselineForSample(new Map([[1, 1]]), { status: "no_nvidia_smi" })).toBeNull();
  });
});

describe("SharedBrowserManager: multi-GPU の host での GPU ごとの baseline（stub した nvidia-smi）", () => {
  beforeEach(() => {
    warnMock.mockClear();
    errorMock.mockClear();
    resetEnvWarningsForTests();
    resetSharedBrowserGpuWarningsForTests();
  });

  it("空きが最小の GPU が入れ替わっても、別の GPU の baseline と差を取って誤って縮退しない", async () => {
    // 最初は GPU 1 が最小（空き 5000 < 6000）。baseline: GPU 0 = 18000、GPU 1 = 3000
    execFileImpl.stdout = `${row(0, 18000, 6000)}\n${row(1, 3000, 5000)}\n`;
    const h = harness({ [SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV]: "1000" });
    await h.manager.acquireContext();
    // 次の標本では GPU 0 が最小（GPU 0 は 300MB だけ増え、GPU 1 は他の process が 2000MB 返した）。従来（1 つの
    // baseline = GPU 1 の 3000）なら増加 18300 - 3000 = 15300 > 1000 で縮退していた。GPU ごとなら増加 300
    execFileImpl.stdout = `${row(0, 18300, 5700)}\n${row(1, 1000, 7000)}\n`;
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launched).toHaveLength(1);
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("Degrading"))).toBe(false);
  });

  it("入れ替わった GPU でも、その GPU の増加が上限を超えれば縮退する（同じ GPU どうしの差）", async () => {
    execFileImpl.stdout = `${row(0, 18000, 6000)}\n${row(1, 3000, 5000)}\n`;
    const h = harness({ [SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV]: "1000" });
    await h.manager.acquireContext();
    // GPU 0 が 2500MB 増えて最小に。GPU 0 の baseline 18000 からの増加 2500 > 1000 / 1 ページ
    execFileImpl.stdout = `${row(0, 20500, 3500)}\n${row(1, 1000, 7000)}\n`;
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launched).toHaveLength(2);
    expect(h.launched[1]!.args).toContain("--disable-gpu");
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("Degrading"))).toBe(true);
  });

  it("hard cap の帰属も同じ GPU の増加で決める（別の GPU の baseline との差で実行中のページを閉じない）", async () => {
    // 最初は GPU 1 が最小（空き 2500）。baseline: GPU 0 = 21000、GPU 1 = 5000
    execFileImpl.stdout = `${row(0, 21000, 3000)}\n${row(1, 5000, 2500)}\n`;
    const h = harness();
    await h.manager.acquireContext();
    // GPU 0 が critical（既定 256）を割るが、GPU 0 の増加は 2900 < 既定の 1 ページの上限 3072: 閉じない。
    // 従来（1 つの baseline = GPU 1 の 5000）なら増加 18900 で「このブラウザの分」として閉じていた
    execFileImpl.stdout = `${row(0, 23900, 100)}\n${row(1, 5000, 2500)}\n`;
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launched[0]!.close).not.toHaveBeenCalled();
    expect(errorMock.mock.calls.some((c) => String(c[0]).includes("hard cap"))).toBe(false);
    // soft と同じ: 退役して新しい貸し出しは software
    expect(h.launched[1]!.args).toContain("--disable-gpu");
  });
});
