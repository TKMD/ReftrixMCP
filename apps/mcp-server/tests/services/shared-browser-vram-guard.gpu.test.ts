// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 共有ブラウザの VRAM の guard の end-to-end（ADR-0058 Amendment 5、R-g1）。実 Chromium と実 nvidia-smi
 * （既定の `queryVramByGpu`、stub しない）で、縮退と hard cap を実際に起こす。
 *
 * 他の GPU の利用者（Ollama Vision・DINOv2・e5）を止めたり VRAM を奪ったりしないため、VRAM を大きく確保して
 * 本当に逼迫させることはしない。代わりに、実行中に閾値の環境変数（manager が毎回読む env）を今の空き VRAM より
 * 上に上げ、実際の nvidia-smi の標本で guard を発火させる。ページが確保する VRAM は WebGL の texture 10 枚
 * （4096×4096 RGBA、計 640MB）まで。
 *
 * - soft の縮退: hardware の貸し出し → 閾値を上げる → 縮退（実行中のページは動き続け、新しい貸し出しは software、
 *   cooldown の間は software、cooldown の後は hardware に戻る）。
 * - hard cap: 増加がこのブラウザの分（増加 >= 1 ページの上限）のとき、実行中のページを閉じ、その失敗は
 *   `BROWSER_VRAM_CAP` に分類される。
 * - REQUIRE: soft の縮退をしない。hard cap の後も GPU process は sandbox の中（Seccomp 2）。
 *
 * NVIDIA の GPU（nvidia-smi が読める）が無い host、または空き VRAM が起動の閾値に足りない host では理由を付けて
 * skip する（黙って通さない）。計測値は `[R-g1]` の行に出す。
 *
 * End-to-end VRAM guard of the shared browser (ADR-0058 Amendment 5, R-g1) with real Chromium and real
 * nvidia-smi (the default `queryVramByGpu`, not stubbed). To never starve other GPU users (Ollama Vision,
 * DINOv2, e5) no large VRAM is allocated; instead the thresholds (the env the manager reads on every call)
 * are raised above the current free VRAM at runtime so real nvidia-smi samples fire the guard. A page
 * allocates at most ten WebGL textures (4096x4096 RGBA, 640 MB). Skipped with a reason on hosts without a
 * readable NVIDIA GPU or without the free VRAM the launch threshold needs. Measurements go to `[R-g1]` lines.
 *
 * @module tests/services/shared-browser-vram-guard.gpu.test
 */
import { describe, expect, it, type TestContext } from "vitest";
import * as fs from "node:fs";
import type { Browser, Page } from "playwright";
import {
  SharedBrowserManager,
  readWebglStatus,
  RETIRE_POLL_MS,
} from "../../src/services/shared-browser-manager";
import { queryVramByGpu, type VramQueryResult } from "../../src/services/vision/vram-utils";
import { classifyBrowserError } from "../../src/utils/job-failure";

const linux = process.platform === "linux";
/** 起動の閾値（既定 2048）に余裕を足した空き。足りなければ skip（他の利用者の VRAM を取りに行かない） */
const REQUIRED_FREE_MB = 3_072;
/** 閾値の上げ先（範囲の上限 65536 は「GPU に載せない」の意味なので使わない）/ Raised threshold (65536 means "never GPU", so not used) */
const RAISED_MB = "65535";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

/** このテストのプロセスの子孫の GPU process / GPU processes descending from this test process */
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

function summarize(sample: VramQueryResult): Record<string, unknown> {
  if (sample.status !== "ok") return { status: sample.status };
  return {
    gpu: sample.info.index,
    usedMb: sample.info.usedMb,
    freeMb: sample.info.freeMb,
    totalMb: sample.info.totalMb,
  };
}

function record(event: string, details: Record<string, unknown>): void {
  console.log(`[R-g1] ${event} ${JSON.stringify(details)}`);
}

/** 空き VRAM が足りるか。足りなければ skip の理由 / Skip reason when the host cannot run this test */
async function skipReason(): Promise<string | null> {
  const sample = await queryVramByGpu();
  if (sample.status !== "ok") return `nvidia-smi reports no readable NVIDIA GPU (${sample.status})`;
  if (sample.info.freeMb < REQUIRED_FREE_MB) {
    return `only ${sample.info.freeMb} MiB free VRAM (< ${REQUIRED_FREE_MB}); not taking VRAM from other GPU users`;
  }
  return null;
}

/** WebGL で 4096×4096 の texture を `count` 枚確保して描く（確保を実際に起こす）/ Allocate and clear `count` 4096x4096 textures */
async function allocateWebglTextures(page: Page, count: number): Promise<boolean> {
  await page.setContent('<canvas id="c" width="256" height="256"></canvas>');
  return page.evaluate((n) => {
    const canvas = document.getElementById("c") as HTMLCanvasElement;
    const gl = canvas.getContext("webgl");
    if (!gl) return false;
    const keep: unknown[] = [];
    for (let i = 0; i < n; i++) {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4096, 4096, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.clearColor(i / n, 0.5, 0.25, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      keep.push(tex, fb);
    }
    gl.finish();
    (window as unknown as { __keep: unknown[] }).__keep = keep;
    return true;
  }, count);
}

/** 縮退の監視の tick（500ms）が回るのを待つ / Let the 500 ms monitor tick run */
const waitTicks = (): Promise<void> => sleep(1_500);

/** hard cap の帰属の判定（増加 >= 256）に対して、他の利用者が VRAM を返しても崩れないための余裕（MB）/ Margin over the 256 MB attribution threshold so other users freeing VRAM cannot flip the result */
const ATTRIBUTION_MARGIN_MB = 256;
/** hard cap の場合に確保する texture の枚数（64MB × 10 = 640MB）/ Textures allocated for the hard-cap case */
const HARD_CAP_TEXTURES = 10;

/** 同じ GPU index の使用量（MB）。標本が無い・その GPU が無ければ null / Used MB of the same GPU index */
function usedOnGpu(sample: VramQueryResult, index: number | undefined): number | null {
  if (sample.status !== "ok") return null;
  const row = (sample.gpus ?? [sample.info]).find((g) => g.index === index);
  return row ? row.usedMb : null;
}

/** 同じ GPU index での増加（`after` が選んだ GPU）/ Growth within the GPU index `after` picked */
function growthOnSameGpu(before: VramQueryResult, after: VramQueryResult): number | null {
  if (after.status !== "ok") return null;
  const base = usedOnGpu(before, after.info.index);
  return base === null ? null : after.info.usedMb - base;
}

/**
 * hardware GL で webgl が `enabled` でなければ理由を付けて skip する（GPU がブロックされる host・ドライバの問題は
 * この test の対象外で、失敗にしない）。/ Skip with a reason when hardware-GL webgl is not `enabled`.
 */
async function skipUnlessWebglEnabled(
  ctx: Pick<TestContext, "skip">,
  browser: Browser
): Promise<void> {
  const status = await readWebglStatus(browser);
  if (status !== "enabled") {
    ctx.skip(
      `hardware-GL webgl is ${String(status)} on this host (not enabled); the guard is not exercised`
    );
  }
}

function browserOf(lease: { context: { browser(): Browser | null } }): Browser {
  const b = lease.context.browser();
  if (b === null) throw new Error("leased context has no browser");
  return b;
}

describe.runIf(linux)(
  "SharedBrowserManager VRAM guard end-to-end (real Chromium + real nvidia-smi)",
  () => {
    it("soft degrade: raising the threshold above the real free VRAM sends new leases to software while the in-flight page keeps running; hardware returns after the cooldown", async (ctx) => {
      const reason = await skipReason();
      if (reason) ctx.skip(reason);
      const env: Record<string, string> = {
        SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB: "2048",
        SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS: "500",
        SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS: "10000",
      };
      const manager = new SharedBrowserManager({ env: () => env });
      try {
        const first = await manager.acquireContext();
        const hardware = browserOf(first);
        await skipUnlessWebglEnabled(ctx, hardware);
        const page = await first.context.newPage();
        expect(await allocateWebglTextures(page, 1)).toBe(true);
        const before = await queryVramByGpu();
        record("soft:before-raise", summarize(before));

        env.SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB = RAISED_MB;
        env.SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB = RAISED_MB;
        await waitTicks();
        const atDegrade = await queryVramByGpu();
        record("soft:after-raise", { ...summarize(atDegrade), degradeFreeMb: Number(RAISED_MB) });

        const second = await manager.acquireContext();
        const software = browserOf(second);
        expect(software).not.toBe(hardware);
        expect(await readWebglStatus(software)).not.toBe("enabled");
        // 実行中のページは動き続ける（hardware のブラウザは退役しただけ）
        expect(hardware.isConnected()).toBe(true);
        expect(
          await page.evaluate(() => !!document.createElement("canvas").getContext("webgl"))
        ).toBe(true);
        await second.release();

        // 閾値を戻しても cooldown の間は software
        delete env.SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB;
        env.SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB = "2048";
        const during = await manager.acquireContext();
        expect(browserOf(during)).toBe(software);
        await during.release();

        await sleep(10_500);
        const after = await manager.acquireContext();
        const again = browserOf(after);
        expect(again).not.toBe(software);
        expect(await readWebglStatus(again)).toBe("enabled");
        record("soft:after-cooldown", summarize(await queryVramByGpu()));
        await after.release();

        // 退役した hardware のブラウザは、貸し出しが戻った後に閉じる
        await first.release();
        await sleep(RETIRE_POLL_MS + 1_000);
        expect(hardware.isConnected()).toBe(false);
      } finally {
        await manager.close();
      }
    }, 120_000);

    it("hard cap attributed to the browser: the in-flight page is closed and its failure is BROWSER_VRAM_CAP", async (ctx) => {
      const reason = await skipReason();
      if (reason) ctx.skip(reason);
      const env: Record<string, string> = {
        SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB: "2048",
        SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS: "500",
        // 確保の間は 1 ページの上限で soft の縮退をさせない（帰属の判定は下で上限を下げてから）
        SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB: "65536",
      };
      const manager = new SharedBrowserManager({ env: () => env });
      try {
        const baseline = await queryVramByGpu();
        const lease = await manager.acquireContext();
        const hardware = browserOf(lease);
        await skipUnlessWebglEnabled(ctx, hardware);
        const page = await lease.context.newPage();
        expect(await allocateWebglTextures(page, HARD_CAP_TEXTURES)).toBe(true);
        await waitTicks();
        const grown = await queryVramByGpu();
        // 増加は同じ GPU index どうしの差（multi-GPU で最小の GPU が入れ替わっても崩れない）
        const growthMb = growthOnSameGpu(baseline, grown);
        record("hard:after-allocation", {
          ...summarize(grown),
          growthSinceBeforeLeaseMb: growthMb,
        });
        expect(growthMb).not.toBeNull();
        // 他の利用者（Ollama のモデルの unload など）が VRAM を返すと増加が小さく見える。余裕が無ければ失敗に
        // せず理由付きで skip する（帰属の判定が他の process の増減に左右される近似であることは ADR の残り）
        if (growthMb! < 256 + ATTRIBUTION_MARGIN_MB) {
          ctx.skip(
            `same-GPU growth ${growthMb} MB is under ${256 + ATTRIBUTION_MARGIN_MB} MB (another GPU user freed memory); attribution not exercised`
          );
        }

        // 1 回の同期の書き換えで: critical を空きより上に、1 ページの上限を最小（256）に。次の tick は critical を
        // 先に判定し、増加 >= 256 なのでこのブラウザの分として実行中のページを閉じる
        Object.assign(env, {
          SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB: RAISED_MB,
          SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB: RAISED_MB,
          SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB: RAISED_MB,
          SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB: "256",
        });
        await waitTicks();
        if (hardware.isConnected()) {
          // 閉じなかった: 同じ GPU の増加を測り直し、他の利用者が返して 256 を割ったなら skip、そうでなければ失敗
          const now = growthOnSameGpu(baseline, await queryVramByGpu());
          if (now !== null && now < 256) {
            ctx.skip(
              `same-GPU growth fell to ${now} MB before the tick (another GPU user freed memory)`
            );
          }
        }
        expect(hardware.isConnected()).toBe(false);
        const failure = await page
          .evaluate(() => 1)
          .then(
            () => null,
            (error: unknown) => error
          );
        expect(failure).toBeInstanceOf(Error);
        expect(classifyBrowserError(failure)).toEqual({ code: "BROWSER_VRAM_CAP" });
        record("hard:closed", {
          message: (failure as Error).message.split("\n")[0],
          code: classifyBrowserError(failure)?.code,
          ...summarize(await queryVramByGpu()),
        });

        // 以後の貸し出しは software
        const next = await manager.acquireContext();
        expect(await readWebglStatus(browserOf(next))).not.toBe("enabled");
        await next.release();
      } finally {
        await manager.close();
      }
    }, 120_000);

    it("REQUIRE mode: no soft degrade, and after the hard cap the relaunched GPU process is still sandboxed (Seccomp 2)", async (ctx) => {
      const reason = await skipReason();
      if (reason) ctx.skip(reason);
      const env: Record<string, string> = {
        REFTRIX_REQUIRE_GPU_SANDBOX: "true",
        SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS: "500",
        // hard cap を帰属させない（実行中のページは閉じず、縮退だけを見る）
        SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB: "65536",
      };
      const manager = new SharedBrowserManager({ env: () => env });
      try {
        const first = await manager.acquireContext();
        const hardware = browserOf(first);
        await skipUnlessWebglEnabled(ctx, hardware);
        const page = await first.context.newPage();
        await page.setContent("<p>in flight</p>");
        const initialGpu = ownGpuProcesses();
        expect(initialGpu.length).toBeGreaterThanOrEqual(1);
        for (const pid of initialGpu) expect(seccompOf(pid)).toBe(2);

        // soft の閾値を上げても REQUIRE では縮退しない
        env.SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB = RAISED_MB;
        env.SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB = RAISED_MB;
        await waitTicks();
        const same = await manager.acquireContext();
        expect(browserOf(same)).toBe(hardware);
        await same.release();
        record("require:soft-ignored", summarize(await queryVramByGpu()));

        // hard cap は REQUIRE でも縮退する。起動し直すのは WebGL 無効 + GPU sandbox 必須の引数
        env.SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB = RAISED_MB;
        await waitTicks();
        const fallback = await manager.acquireContext();
        const fallbackBrowser = browserOf(fallback);
        expect(fallbackBrowser).not.toBe(hardware);
        expect(await readWebglStatus(fallbackBrowser)).not.toBe("enabled");
        const fallbackPage = await fallback.context.newPage();
        await fallbackPage.setContent("<p>fallback</p>");
        const gpu = ownGpuProcesses();
        expect(gpu.length).toBeGreaterThanOrEqual(1);
        for (const pid of gpu) expect(seccompOf(pid)).toBe(2);
        // 帰属しない hard cap は実行中のページを閉じない
        expect(await page.evaluate(() => document.body.textContent)).toBe("in flight");
        record("require:after-hard-cap", {
          gpuProcesses: gpu.length,
          seccomp: gpu.map(seccompOf),
          ...summarize(await queryVramByGpu()),
        });
        await fallback.release();
        await first.release();
      } finally {
        await manager.close();
      }
    }, 120_000);
  }
);
