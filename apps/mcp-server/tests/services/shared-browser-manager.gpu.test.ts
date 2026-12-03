// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SharedBrowserManager の実 Chromium テスト（ADR-0058 Amendment 2）。GPU のある Linux host でだけ確かめられる
 * 内容なので、NVIDIA の GPU（nvidia-smi が読める）が無い host では理由を付けて skip する（黙って通さない）。
 *
 * - hardware GL の共有ブラウザは webgl が `enabled`、GPU process が seccomp 2。
 * - GPU process を 3 回殺す（Chromium が GPU を諦める）と webgl が `enabled` でなくなり、`get()` が共有ブラウザを
 *   作り直す。開いた context がある古いブラウザは、context が閉じるまで閉じない。
 *   殺すのはこのテストのプロセスの子孫の GPU process だけ（他のブラウザには触れない）。
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import * as fs from "node:fs";
import {
  SharedBrowserManager,
  ContextLeaseTimeoutError,
  readWebglStatus,
  RETIRE_POLL_MS,
} from "../../src/services/shared-browser-manager";
import { queryVramDetailed } from "../../src/services/vision/vram-utils";

const linux = process.platform === "linux";

function descendants(root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const d of fs.readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, "utf8");
      const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(ppid, [...(kids.get(ppid) ?? []), Number(d)]);
    } catch {
      /* the process went away */
    }
  }
  const out: number[] = [];
  const walk = (p: number): void => {
    for (const k of kids.get(p) ?? []) {
      out.push(k);
      walk(k);
    }
  };
  walk(root);
  return out;
}

function ownGpuProcesses(): number[] {
  return descendants(process.pid).filter((p) => {
    try {
      return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes("--type=gpu-process");
    } catch {
      return false;
    }
  });
}

function seccompOf(pid: number): number | null {
  try {
    const m = /Seccomp:\s+(\d)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** NVIDIA の GPU がある host か（nvidia-smi が読める）。fail-closed の起動は VRAM の閾値を見ないので空きは問わない */
async function nvidiaGpuPresent(): Promise<boolean> {
  return (await queryVramDetailed()).status === "ok";
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe.runIf(linux)("SharedBrowserManager (real Chromium, GPU host)", () => {
  beforeEach(() => {
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "");
    // fail-closed の起動は VRAM の閾値を見ないので、host の空き VRAM（Ollama などが使う）に依らない
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "true");
    vi.stubEnv("REFTRIX_CHROMIUM_SANDBOX", "");
  });

  it("hardware GL: webgl is enabled and the GPU process is seccomp 2", async (ctx) => {
    if (!(await nvidiaGpuPresent())) ctx.skip("nvidia-smi reports no NVIDIA GPU on this host");
    const manager = new SharedBrowserManager();
    try {
      const browser = await manager.get();
      expect(await readWebglStatus(browser)).toBe("enabled");
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.setContent('<canvas id="c" width="16" height="16"></canvas>');
      expect(
        await page.evaluate(
          () => !!(document.getElementById("c") as HTMLCanvasElement).getContext("webgl")
        )
      ).toBe(true);
      const gpu = ownGpuProcesses();
      expect(gpu.length).toBeGreaterThanOrEqual(1);
      for (const pid of gpu) expect(seccompOf(pid)).toBe(2);
      await context.close();
    } finally {
      await manager.close();
    }
  }, 60_000);

  it("recreates the shared browser after the GPU process crashed until Chromium gave up WebGL", async (ctx) => {
    if (!(await nvidiaGpuPresent())) ctx.skip("nvidia-smi reports no NVIDIA GPU on this host");
    const manager = new SharedBrowserManager();
    try {
      const first = await manager.get();
      expect(await readWebglStatus(first)).toBe("enabled");
      const context = await first.newContext();
      const page = await context.newPage();
      await page.setContent('<canvas id="c" width="16" height="16"></canvas>');
      expect(
        await page.evaluate(
          () => !!(document.getElementById("c") as HTMLCanvasElement).getContext("webgl")
        )
      ).toBe(true);

      // 3 回 crash すると Chromium は GPU を諦める（webgl が enabled でなくなる）
      for (let round = 0; round < 4; round++) {
        for (const pid of ownGpuProcesses()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* the process went away */
          }
        }
        await sleep(2_500);
        await page
          .evaluate(() => !!document.createElement("canvas").getContext("webgl"))
          .catch(() => false);
        if ((await readWebglStatus(first)) !== "enabled") break;
      }
      expect(await readWebglStatus(first)).not.toBe("enabled");
      // GPU を失った後も、残る GPU process は sandbox の内（黙って sandbox 0 に戻らない）
      for (const pid of ownGpuProcesses()) expect(seccompOf(pid)).toBe(2);

      await sleep(5_100); // 判定の最小間隔（WEBGL_RECHECK_INTERVAL_MS）
      const second = await manager.get();
      expect(second).not.toBe(first);
      expect(await readWebglStatus(second)).toBe("enabled");
      const afterRecreate = ownGpuProcesses();
      expect(afterRecreate.length).toBeGreaterThanOrEqual(1);
      for (const pid of afterRecreate) expect(seccompOf(pid)).toBe(2);
      // 古い方は context が残っている間は閉じない
      expect(first.isConnected()).toBe(true);
      await context.close();
      await sleep(RETIRE_POLL_MS + 1_000);
      expect(first.isConnected()).toBe(false);
    } finally {
      await manager.close();
    }
  }, 90_000);

  it("strict lease: at the cap a second lease times out, and a release frees the slot (real Chromium)", async (ctx) => {
    if (!(await nvidiaGpuPresent())) ctx.skip("nvidia-smi reports no NVIDIA GPU on this host");
    const manager = new SharedBrowserManager({
      env: () => ({
        REFTRIX_REQUIRE_GPU_SANDBOX: "true",
        SHARED_BROWSER_GPU_MAX_CONTEXTS: "1",
        SHARED_BROWSER_LEASE_WAIT_MS: "1000",
      }),
      // host の実際の空き VRAM（Ollama が使っていることがある）に依らず、guard を働かせない
      queryVram: async () => ({
        status: "ok",
        info: { usedMb: 100, totalMb: 16_000, freeMb: 8_000, gpuUtilizationPercent: 0 },
      }),
    });
    try {
      const first = await manager.acquireContext();
      await expect(manager.acquireContext()).rejects.toBeInstanceOf(ContextLeaseTimeoutError);
      expect(manager.leaseSnapshot().active).toBe(1);
      await first.release();
      expect(manager.leaseSnapshot().active).toBe(0);
      const again = await manager.acquireContext();
      const page = await again.context.newPage();
      await page.setContent("<p>ok</p>");
      await again.release();
    } finally {
      await manager.close();
    }
  }, 60_000);

  it("VRAM guard: a low-VRAM sample degrades to a software browser while the in-flight page keeps working (real Chromium, stubbed nvidia-smi)", async (ctx) => {
    if (!(await nvidiaGpuPresent())) ctx.skip("nvidia-smi reports no NVIDIA GPU on this host");
    let freeMb = 8_000;
    const manager = new SharedBrowserManager({
      env: () => ({
        REFTRIX_REQUIRE_GPU_SANDBOX: "",
        SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB: "2048",
        SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS: "500",
      }),
      queryVram: async () => ({
        status: "ok",
        info: { usedMb: 100, totalMb: 16_000, freeMb, gpuUtilizationPercent: 0 },
      }),
    });
    try {
      const first = await manager.acquireContext();
      const firstPage = await first.context.newPage();
      await firstPage.setContent("<p>first</p>");
      freeMb = 600; // 縮退の下限（既定 1024）未満、hard cap（256）以上
      await sleep(700);
      const second = await manager.acquireContext();
      const secondBrowser = second.context.browser();
      expect(secondBrowser).not.toBeNull();
      expect(await readWebglStatus(secondBrowser!)).not.toBe("enabled");
      // 実行中のページは壊れない
      expect(await firstPage.evaluate(() => document.body.textContent)).toBe("first");
      await second.release();
      await first.release();
    } finally {
      await manager.close();
    }
  }, 90_000);
});
