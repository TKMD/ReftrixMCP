// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * live-motion-gpu-probe のテスト（ADR-0057 Amendment 3）。単体は launch を差し替え、実 Chromium の
 * テストは偽の https origin を `context.route` で応答する（外部ネットワークは使わない）。
 *
 * Tests for the opt-in GPU mode (ADR-0057 Amendment 3). Unit tests replace `launch`; the real-Chromium
 * test answers a fake https origin through `context.route` (no external network).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as VramUtilsModule from "../../../src/services/vision/vram-utils";
import type { Browser, LaunchOptions } from "playwright";

// 実機の nvidia-smi に依存しない（VRAM の判断は deps.queryVram で個別に確かめる）
// Independent of the host's nvidia-smi (the VRAM decision is checked through deps.queryVram)
vi.mock("../../../src/services/vision/vram-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof VramUtilsModule>()),
  queryVram: vi.fn().mockResolvedValue(null),
  queryVramDetailed: vi.fn().mockResolvedValue({ status: "no_nvidia_smi" }),
}));

import { launchChromium } from "../../../src/utils/launch-chromium";
import { GPU_BROWSER_BASE_ARGS } from "../../../src/utils/gpu-browser-args";
import type { LiveMotionInventory } from "../../../src/services/motion/live-motion-capture";
import type { VramQueryResult } from "../../../src/services/vision/vram-utils";
import {
  LIVE_MOTION_GPU_DEADLINE_MARGIN_MS,
  LIVE_MOTION_GPU_LAUNCH_ARGS,
  LIVE_MOTION_GPU_MIN_BUDGET_MS,
  LIVE_MOTION_GPU_MIN_FREE_VRAM_MB,
  LIVE_MOTION_GPU_MODE_ENV,
  LIVE_MOTION_GPU_TIMEOUT_MS,
  isLiveMotionGpuModeEnabled,
  observeLiveMotionWithGpu,
  shouldObserveWithGpu,
} from "../../../src/services/motion/live-motion-gpu-probe";

describe("isLiveMotionGpuModeEnabled", () => {
  it("is off by default and for anything other than true", () => {
    expect(isLiveMotionGpuModeEnabled({})).toBe(false);
    for (const value of ["", "0", "1", "yes", "false", "on", "truthy"]) {
      expect(isLiveMotionGpuModeEnabled({ [LIVE_MOTION_GPU_MODE_ENV]: value })).toBe(false);
    }
  });

  it("is on only for true (case and surrounding spaces ignored)", () => {
    for (const value of ["true", "TRUE", " true "]) {
      expect(isLiveMotionGpuModeEnabled({ [LIVE_MOTION_GPU_MODE_ENV]: value })).toBe(true);
    }
  });

  it("reads process.env when no env is given", () => {
    vi.stubEnv(LIVE_MOTION_GPU_MODE_ENV, "true");
    expect(isLiveMotionGpuModeEnabled()).toBe(true);
    vi.unstubAllEnvs();
  });

  it("keeps the GPU visit budget well under the ingest timeout", () => {
    expect(LIVE_MOTION_GPU_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });
});

function record(over: {
  requested?: number;
  observability?: "hardware" | "software" | "unavailable";
  transferred?: number;
  libraries?: Array<"three" | "pixi" | "gsap">;
}): LiveMotionInventory {
  return {
    hookIntact: true,
    sampledMs: 500,
    behaviour: { rafPerSecond: 0, runningAnimations: 0, intersectionObservers: 0 },
    contexts: { succeeded: {} },
    webgl: {
      observability: over.observability ?? "software",
      contextsRequested: over.requested ?? 0,
      contextsSucceeded: 0,
      contextsFailed: 0,
      contextsMismatched: 0,
      offDomContexts: 0,
      offscreenContexts: 0,
      transferredToOffscreen: over.transferred ?? 0,
      notObservableHeadless: false,
      reasons: [],
    },
    canvases: { total: 0, listed: [] },
    videos: { total: 0, playing: 0, listed: [] },
    libraries: (over.libraries ?? []).map((id) => ({ id, evidence: ["global" as const] })),
  };
}

describe("shouldObserveWithGpu", () => {
  it("skips without a record (nothing to decide from)", () => {
    expect(shouldObserveWithGpu(null)).toEqual({ observe: false, reason: "no_live_record" });
  });

  it("skips when WebGL was not involved at all", () => {
    expect(shouldObserveWithGpu(record({ libraries: ["gsap"] }))).toEqual({
      observe: false,
      reason: "webgl_not_involved",
    });
  });

  it("skips when the default browser already saw a hardware renderer", () => {
    expect(shouldObserveWithGpu(record({ requested: 1, observability: "hardware" }))).toEqual({
      observe: false,
      reason: "already_hardware",
    });
  });

  it("observes when the page asked for WebGL on a software or unavailable renderer", () => {
    for (const observability of ["software", "unavailable"] as const) {
      expect(shouldObserveWithGpu(record({ requested: 2, observability }))).toEqual({
        observe: true,
        reason: "webgl_requested",
      });
    }
  });

  it("observes for a hand-off to a worker or a WebGL library even without a main-thread request", () => {
    expect(shouldObserveWithGpu(record({ transferred: 1 })).observe).toBe(true);
    expect(shouldObserveWithGpu(record({ libraries: ["three"] })).observe).toBe(true);
    expect(shouldObserveWithGpu(record({ libraries: ["pixi"] })).observe).toBe(true);
  });
});

const URL_UNDER_TEST = "https://fixture.reftrix.test/p";

describe("observeLiveMotionWithGpu (stubbed launch)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("launches sandboxed with the GPU args minus the two unsafe ones, bounded by a launch timeout", async () => {
    const launch = vi.fn(async (_options?: LaunchOptions): Promise<Browser> => {
      throw new Error("no GPU (injected)");
    });
    const result = await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch });
    expect(result).toBeNull();
    expect(launch).toHaveBeenCalledTimes(1);
    const options = launch.mock.calls[0]?.[0];
    expect(options?.headless).toBe(true);
    // Playwright adds --no-sandbox unless chromiumSandbox is true (ADR-0057 Amendment 3 §10)
    expect(options?.chromiumSandbox).toBe(true);
    const args = options?.args ?? [];
    expect(args).toEqual([...LIVE_MOTION_GPU_LAUNCH_ARGS]);
    expect(args).not.toContain("--ignore-gpu-blocklist");
    expect(args).not.toContain("--gpu-sandbox-start-early");
    for (const arg of GPU_BROWSER_BASE_ARGS) {
      expect(args).toContain(arg);
    }
    expect(args).not.toContain("--no-sandbox");
    expect(args).not.toContain("--disable-gpu-sandbox");
    // L-2: the launch itself is bounded by the remaining budget
    expect(options?.timeout).toBeGreaterThanOrEqual(1_000);
    expect(options?.timeout).toBeLessThanOrEqual(LIVE_MOTION_GPU_TIMEOUT_MS);
  });

  it("does not observe at all when the operator turned the sandbox off (no silent unsandboxed GPU run)", async () => {
    vi.stubEnv("REFTRIX_CHROMIUM_SANDBOX", "false");
    try {
      const launch = vi.fn(async (): Promise<Browser> => {
        throw new Error("must not launch");
      });
      const queryVram = vi.fn(async (): Promise<VramQueryResult> => ({ status: "no_nvidia_smi" }));
      const result = await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch, queryVram });
      expect(result).toBeNull();
      expect(launch).not.toHaveBeenCalled();
      expect(queryVram).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("REFTRIX_SOFTWARE_WEBGL=off: skips the second browser once hardware WebGL is known to be unavailable, launches otherwise (TPA M-1 on #373)", async () => {
    const { markHardwareWebglUnavailableForTests } =
      await import("../../../src/services/shared-browser-manager");
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    try {
      const queryVram = vi.fn(async (): Promise<VramQueryResult> => ({ status: "no_nvidia_smi" }));
      const skipped = vi.fn(async (): Promise<Browser> => {
        throw new Error("must not launch");
      });
      markHardwareWebglUnavailableForTests(true);
      expect(
        await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch: skipped, queryVram })
      ).toBeNull();
      expect(skipped).not.toHaveBeenCalled();
      expect(queryVram).not.toHaveBeenCalled();
      // 未確定なら起動する（共有ブラウザの判定を待たない）/ not established yet: it launches
      markHardwareWebglUnavailableForTests(false);
      const launched = vi.fn(async (): Promise<Browser> => {
        throw new Error("no GPU (injected)");
      });
      await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch: launched, queryVram });
      expect(launched).toHaveBeenCalledTimes(1);
      // allow では確定していても起動する / under allow it launches even when established
      vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "allow");
      markHardwareWebglUnavailableForTests(true);
      await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch: launched, queryVram });
      expect(launched).toHaveBeenCalledTimes(2);
    } finally {
      markHardwareWebglUnavailableForTests(false);
      vi.unstubAllEnvs();
    }
  });

  it("never falls back to an unsandboxed launch when the sandbox cannot start", async () => {
    const launch = vi.fn(async (options?: LaunchOptions): Promise<Browser> => {
      if (options?.chromiumSandbox === true) throw new Error("sandbox cannot start (injected)");
      throw new Error("an unsandboxed launch must never be attempted");
    });
    expect(await observeLiveMotionWithGpu(URL_UNDER_TEST, {}, { launch })).toBeNull();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  describe("ingest deadline", () => {
    it("shrinks the budget to the time left before the deadline minus the margin", async () => {
      const launch = vi.fn().mockRejectedValue(new Error("stop here (injected)"));
      await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        { deadlineAt: Date.now() + LIVE_MOTION_GPU_DEADLINE_MARGIN_MS + 6_000 },
        { launch }
      );
      const timeout = launch.mock.calls[0]?.[0]?.timeout as number;
      expect(timeout).toBeLessThanOrEqual(6_000);
      expect(timeout).toBeGreaterThanOrEqual(1_000);
    });

    it("keeps the 20 s budget when the deadline is far away", async () => {
      const launch = vi.fn().mockRejectedValue(new Error("stop here (injected)"));
      await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        { deadlineAt: Date.now() + 600_000 },
        { launch }
      );
      expect(launch.mock.calls[0]?.[0]?.timeout).toBeGreaterThan(
        LIVE_MOTION_GPU_TIMEOUT_MS - 1_000
      );
    });

    it("does not observe (and launches nothing) when too little time remains", async () => {
      const launch = vi.fn();
      const result = await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        {
          deadlineAt:
            Date.now() + LIVE_MOTION_GPU_DEADLINE_MARGIN_MS + LIVE_MOTION_GPU_MIN_BUDGET_MS - 500,
        },
        { launch: launch as never }
      );
      expect(result).toBeNull();
      expect(launch).not.toHaveBeenCalled();
    });

    it("does not observe when the deadline has already passed", async () => {
      const launch = vi.fn();
      const result = await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        { deadlineAt: Date.now() - 1_000 },
        { launch: launch as never }
      );
      expect(result).toBeNull();
      expect(launch).not.toHaveBeenCalled();
    });
  });

  describe("VRAM headroom", () => {
    const ok = (freeMb: number): VramQueryResult => ({
      status: "ok",
      info: { usedMb: 0, totalMb: freeMb, freeMb, gpuUtilizationPercent: 0 },
    });

    it("does not launch a browser when the free VRAM is below the requirement", async () => {
      const launch = vi.fn();
      const result = await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        {},
        {
          launch: launch as never,
          queryVram: async () => ok(LIVE_MOTION_GPU_MIN_FREE_VRAM_MB - 1),
        }
      );
      expect(result).toBeNull();
      expect(launch).not.toHaveBeenCalled();
    });

    it("launches when enough VRAM is free", async () => {
      const launch = vi.fn().mockRejectedValue(new Error("stop here (injected)"));
      await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        {},
        { launch, queryVram: async () => ok(LIVE_MOTION_GPU_MIN_FREE_VRAM_MB) }
      );
      expect(launch).toHaveBeenCalledTimes(1);
    });

    it("launches only when nvidia-smi is absent (ENOENT): the amount is unknowable, not unreadable", async () => {
      const launch = vi.fn().mockRejectedValue(new Error("stop here (injected)"));
      await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        {},
        { launch, queryVram: async () => ({ status: "no_nvidia_smi" }) }
      );
      expect(launch).toHaveBeenCalledTimes(1);
    });

    it("does not launch when nvidia-smi exists but cannot be judged (timeout, driver error, unreadable output, throw)", async () => {
      const queries: Array<() => Promise<VramQueryResult>> = [
        async () => ({ status: "error", reason: "timeout" }),
        async () => ({ status: "error", reason: "command_failed" }),
        async () => ({ status: "error", reason: "unparsable" }),
        async (): Promise<VramQueryResult> => {
          throw new Error("query exploded (injected)");
        },
      ];
      for (const query of queries) {
        const launch = vi.fn();
        const result = await observeLiveMotionWithGpu(
          URL_UNDER_TEST,
          {},
          { launch: launch as never, queryVram: query }
        );
        expect(result).toBeNull();
        expect(launch).not.toHaveBeenCalled();
      }
    });

    it("does not launch a browser when a slow VRAM query returns after the budget ran out (L-2)", async () => {
      const launch = vi.fn();
      const started = Date.now();
      const result = await observeLiveMotionWithGpu(
        URL_UNDER_TEST,
        { timeoutMs: 100 },
        {
          launch: launch as never,
          queryVram: () =>
            new Promise<VramQueryResult>((resolve) =>
              setTimeout(() => resolve(ok(LIVE_MOTION_GPU_MIN_FREE_VRAM_MB * 4)), 300)
            ),
        }
      );
      expect(result).toBeNull();
      expect(Date.now() - started).toBeLessThan(250);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(launch).not.toHaveBeenCalled();
    });
  });

  it("closes the browser even when the visit fails", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const browser = {
      version: () => "140.0.0.0",
      newContext: vi.fn().mockRejectedValue(new Error("context failed (injected)")),
      close,
    } as unknown as Browser;
    const result = await observeLiveMotionWithGpu(
      URL_UNDER_TEST,
      {},
      { launch: async () => browser }
    );
    expect(result).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("returns null within the budget and still closes a browser that arrives late", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const browser = { version: () => "", newContext: vi.fn(), close } as unknown as Browser;
    const launch = vi.fn(
      () => new Promise<Browser>((resolve) => setTimeout(() => resolve(browser), 400))
    );
    const started = Date.now();
    const result = await observeLiveMotionWithGpu(URL_UNDER_TEST, { timeoutMs: 100 }, { launch });
    expect(result).toBeNull();
    expect(Date.now() - started).toBeLessThan(350);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(close).toHaveBeenCalledTimes(1);
  });
});

/**
 * 目印の引数を持つ browser の子孫のうち、seccomp の filter（Seccomp: 2）が掛かっているプロセスの数。
 * Linux だけ。sandbox が効いている renderer は 1 つ以上これになる（`--no-sandbox` の browser は全プロセス 0）。
 * Number of descendants of the browser carrying the marker argument that have a seccomp filter
 * (Seccomp: 2). Linux only. A sandboxed renderer makes at least one (a `--no-sandbox` browser has 0
 * in every process).
 */
function seccompFilteredProcesses(marker: string): number {
  const rows = execFileSync("ps", ["-eo", "pid,ppid,args"], { encoding: "utf8" })
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 3);
  const kids = new Map<number, number[]>();
  for (const cols of rows) {
    const ppid = Number(cols[1]);
    kids.set(ppid, [...(kids.get(ppid) ?? []), Number(cols[0])]);
  }
  const root = rows.find(
    (cols) => cols.slice(2).includes(marker) && !cols.some((col) => col.startsWith("--type="))
  );
  if (!root) return -1;
  const all: number[] = [];
  const walk = (pid: number): void => {
    for (const child of kids.get(pid) ?? []) {
      all.push(child);
      walk(child);
    }
  };
  walk(Number(root[0]));
  return all.filter((pid) => {
    try {
      return /Seccomp:\s+2/.test(readFileSync(`/proc/${pid}/status`, "utf8"));
    } catch {
      return false;
    }
  }).length;
}

describe("observeLiveMotionWithGpu (real Chromium on a fake origin)", () => {
  it("visits through a sandboxed GPU-args browser, observes the WebGL request and closes the browser", async () => {
    const ORIGIN = "https://fixture.reftrix.test";
    const html = `<!doctype html><html><body><canvas id="c" width="64" height="64"></canvas>
      <script>var gl = document.getElementById("c").getContext("webgl");</script></body></html>`;
    const marker = `--reftrix-test-marker=${randomUUID()}`;
    let launched: Browser | null = null;
    let launchOptions: LaunchOptions | undefined;
    let sandboxedProcesses = -2;
    const launch = async (options?: LaunchOptions): Promise<Browser> => {
      launchOptions = options;
      // 目印の引数を足して、起動した browser のプロセスを /proc で特定する
      const browser = await launchChromium({
        ...options,
        args: [...(options?.args ?? []), marker],
      });
      launched = browser;
      // 偽の origin を応答する（外部ネットワークは使わない）/ answer the fake origin (no external network)
      const newContext = browser.newContext.bind(browser);
      browser.newContext = (async (...a: Parameters<Browser["newContext"]>) => {
        const context = await newContext(...a);
        await context.route(`${ORIGIN}/**`, (route) => {
          // ページを開いている最中（browser が生きている間）に sandbox を確かめる
          if (process.platform === "linux") sandboxedProcesses = seccompFilteredProcesses(marker);
          return route.fulfill({ status: 200, contentType: "text/html", body: html });
        });
        return context;
      }) as Browser["newContext"];
      return browser;
    };
    const result = await observeLiveMotionWithGpu(
      `${ORIGIN}/gpu`,
      { viewport: { width: 800, height: 600 }, timeoutMs: 30_000 },
      { launch }
    );
    expect(launchOptions?.chromiumSandbox).toBe(true);
    expect(launchOptions?.args).toEqual(expect.arrayContaining([...LIVE_MOTION_GPU_LAUNCH_ARGS]));
    expect(launchOptions?.args).not.toContain("--ignore-gpu-blocklist");
    expect(launchOptions?.args).not.toContain("--gpu-sandbox-start-early");
    expect(result).not.toBeNull();
    expect(result?.contextsRequested).toBe(1);
    expect(["hardware", "software", "unavailable"]).toContain(result?.observability);
    expect(Number.isFinite(result?.elapsedMs)).toBe(true);
    if (process.platform === "linux") {
      // sandbox が実際に効いている（seccomp の filter が掛かった子プロセスがある）
      expect(sandboxedProcesses).toBeGreaterThanOrEqual(1);
    }
    // 専用ブラウザは使い終わったら閉じる / the dedicated browser is closed after use
    expect(launched).not.toBeNull();
    expect((launched as unknown as Browser).isConnected()).toBe(false);
  });
});
