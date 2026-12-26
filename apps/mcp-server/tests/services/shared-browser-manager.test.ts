// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SharedBrowserManager: 共有の取り込みブラウザの GPU 条件付き起動（ADR-0058 Amendment 2）
 *
 * @module tests/services/shared-browser-manager.test
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { warnMock, infoMock, errorMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  infoMock: vi.fn(),
  errorMock: vi.fn(),
}));
vi.mock("../../src/utils/logger", () => ({
  logger: { info: infoMock, error: errorMock, debug: vi.fn(), warn: warnMock },
  isDevelopment: vi.fn().mockReturnValue(false),
}));

import type { Browser, LaunchOptions } from "playwright";
import {
  SharedBrowserManager,
  SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV,
  SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB,
  SHARED_BROWSER_GPU_MIN_FREE_VRAM_MAX_MB,
  SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV,
  SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT,
  REQUIRE_GPU_SANDBOX_ENV,
  SOFTWARE_WEBGL_ENV,
  isSoftwareWebglOff,
  SHARED_BROWSER_REQUIRE_FALLBACK_ARGS,
  SOFTWARE_RASTERIZER_OFF_ARG,
  SHARED_BROWSER_SOFTWARE_ARGS,
  RETIRE_POLL_MS,
  RETIRE_MAX_WAIT_MS,
  RETIRED_MAX,
  RECREATE_MAX_PER_HOUR,
  WEBGL_RECHECK_INTERVAL_MS,
  isRequireGpuSandbox,
  planSharedBrowserLaunch,
  readWebglStatus,
  resolveMaxContexts,
  resolveMinFreeVramMb,
  resetSharedBrowserGpuWarningsForTests,
} from "../../src/services/shared-browser-manager";
import type { VramQueryResult } from "../../src/services/vision/vram-utils";

function vramOk(freeMb: number): VramQueryResult {
  return { status: "ok", info: { usedMb: 0, totalMb: freeMb, freeMb, gpuUtilizationPercent: 0 } };
}

interface FakeBrowser {
  browser: Browser;
  close: ReturnType<typeof vi.fn>;
  setConnected: (v: boolean) => void;
  setContexts: (n: number) => void;
}

function fakeBrowser(): FakeBrowser {
  let connected = true;
  let contexts = 0;
  const close = vi.fn().mockImplementation(async () => {
    connected = false;
  });
  const browser = {
    isConnected: () => connected,
    contexts: () => new Array(contexts).fill({}),
    close,
  } as unknown as Browser;
  return {
    browser,
    close,
    setConnected: (v) => {
      connected = v;
    },
    setContexts: (n) => {
      contexts = n;
    },
  };
}

interface HarnessOptions {
  vram?: VramQueryResult;
  statuses?: Array<string | null>;
  env?: Record<string, string | undefined>;
  readWebglStatus?: (b: Browser) => Promise<string | null>;
  launch?: (o: LaunchOptions) => Promise<Browser>;
}

function harness(opts: HarnessOptions = {}) {
  const browsers: FakeBrowser[] = [];
  const launch = vi.fn(
    opts.launch ??
      (async (_o: LaunchOptions) => {
        const b = fakeBrowser();
        browsers.push(b);
        return b.browser;
      })
  );
  const statuses = [...(opts.statuses ?? ["enabled"])];
  const readStatus = vi.fn(
    opts.readWebglStatus ?? (async () => (statuses.length > 1 ? statuses.shift()! : statuses[0]!))
  );
  const queryVram = vi.fn(async () => opts.vram ?? vramOk(8000));
  let now = 1_000_000;
  const manager = new SharedBrowserManager({
    launch,
    queryVram,
    readWebglStatus: readStatus,
    env: () => opts.env ?? {},
    now: () => now,
  });
  return {
    manager,
    launch,
    browsers,
    queryVram,
    readWebglStatus: readStatus,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const args = (launch: ReturnType<typeof vi.fn>, call = 0): string[] =>
  (launch.mock.calls[call]![0] as LaunchOptions).args ?? [];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SharedBrowserManager", () => {
  beforeEach(() => {
    warnMock.mockClear();
    infoMock.mockClear();
    errorMock.mockClear();
    resetSharedBrowserGpuWarningsForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("起動引数の決定", () => {
    it("空き VRAM が閾値未満なら今の引数（--disable-gpu）で起動し、WebGL の判定はしない", async () => {
      const h = harness({ vram: vramOk(SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB - 1) });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
      expect(h.readWebglStatus).not.toHaveBeenCalled();
    });

    it("空き VRAM が閾値以上なら hardware GL の引数（--disable-gpu なし、fatal なし）で起動する", async () => {
      const h = harness({ vram: vramOk(SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB) });
      await h.manager.get();
      const a = args(h.launch);
      expect(a).toContain("--use-angle=gl");
      expect(a).not.toContain("--disable-gpu");
      expect(a).not.toContain("--gpu-sandbox-failures-fatal");
      expect(a).not.toContain("--gpu-sandbox-start-early");
      expect(a).not.toContain("--ignore-gpu-blocklist");
      expect(a).not.toContain("--no-sandbox");
      expect(h.readWebglStatus).toHaveBeenCalledTimes(1);
    });

    it("nvidia-smi が無い host（ENOENT）は hardware GL の引数で起動する（GPU なしなら software に落ちるだけ）", async () => {
      const h = harness({ vram: { status: "no_nvidia_smi" } });
      await h.manager.get();
      expect(args(h.launch)).toContain("--use-angle=gl");
    });

    it("nvidia-smi があるのに空きを判定できないときは今の引数で起動する", async () => {
      const h = harness({ vram: { status: "error", reason: "timeout" } });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
    });

    it("環境変数で閾値を変えられる", async () => {
      const h = harness({
        vram: vramOk(3000),
        env: { [SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV]: "4096" },
      });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
    });

    it("閾値が上限（65536）なら nvidia-smi が無い host でも今の引数で起動し、VRAM を問い合わせない（TDA H-1）", async () => {
      const h = harness({
        vram: { status: "no_nvidia_smi" },
        env: {
          [SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV]: String(SHARED_BROWSER_GPU_MIN_FREE_VRAM_MAX_MB),
        },
      });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
      expect(h.queryVram).not.toHaveBeenCalled();
      expect(h.readWebglStatus).not.toHaveBeenCalled();
    });

    it("閾値が上限でも空きが十分な host（GPU あり）で今の引数になる", async () => {
      const plan = await planSharedBrowserLaunch(
        { [SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV]: "65536" },
        async () => vramOk(60_000)
      );
      expect(plan.hardware).toBe(false);
      expect(plan.reason).toBe("threshold_max");
    });

    it("operator が sandbox を切っている（REFTRIX_CHROMIUM_SANDBOX=false）ときは GPU に載せず今の引数", async () => {
      const h = harness({ vram: vramOk(9000), env: { REFTRIX_CHROMIUM_SANDBOX: "false" } });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
    });

    it("最初の起動で有効な方式（hardware / software + 理由 / require）を 1 プロセスに 1 回 info ログに出す", async () => {
      const h = harness({ vram: vramOk(100) });
      await h.manager.get();
      const h2 = harness({ vram: vramOk(9000) });
      await h2.manager.get();
      const modeLogs = infoMock.mock.calls.filter((c) =>
        String(c[0]).includes("Effective mode at first launch")
      );
      expect(modeLogs.length).toBe(1);
      expect(String(modeLogs[0]![0])).toContain("software");
      expect(modeLogs[0]![1]).toEqual({ reason: "vram_low" });
    });

    it("require のときは mode が require と出る", async () => {
      const h = harness({ env: { [REQUIRE_GPU_SANDBOX_ENV]: "true" } });
      await h.manager.get();
      const log = infoMock.mock.calls.find((c) =>
        String(c[0]).includes("Effective mode at first launch")
      );
      expect(String(log![0])).toContain("require");
    });
  });

  describe("環境変数の解釈", () => {
    it.each([
      [undefined, SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB, false],
      ["512", 512, false],
      ["65536", 65536, false],
      ["511", SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB, true],
      ["65537", SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB, true],
      ["abc", SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB, true],
      ["2048.5", SHARED_BROWSER_GPU_MIN_FREE_VRAM_DEFAULT_MB, true],
    ])("閾値 %s → %s（warn=%s）", (raw, expected, warned) => {
      const v = resolveMinFreeVramMb({ [SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV]: raw });
      expect(v).toBe(expected);
      expect(warnMock.mock.calls.length > 0).toBe(warned);
    });

    it.each([
      [undefined, SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT, false],
      ["1", 1, false],
      ["32", 32, false],
      ["0", SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT, true],
      ["33", SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT, true],
      ["x", SHARED_BROWSER_GPU_MAX_CONTEXTS_DEFAULT, true],
    ])("context の上限 %s → %s（warn=%s）", (raw, expected, warned) => {
      expect(resolveMaxContexts({ [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: raw })).toBe(expected);
      expect(warnMock.mock.calls.length > 0).toBe(warned);
    });

    it.each([
      ["true", true, false],
      [" TRUE ", true, false],
      ["false", false, false],
      ["", false, false],
      [undefined, false, false],
      ["1", false, true],
      ["yes", false, true],
      ["ture", false, true],
    ])("REQUIRE %s → %s（未知の値の warn=%s）", (raw, expected, warned) => {
      expect(isRequireGpuSandbox({ [REQUIRE_GPU_SANDBOX_ENV]: raw })).toBe(expected);
      expect(warnMock.mock.calls.length > 0).toBe(warned);
    });
  });

  describe("起動後の WebGL 判定", () => {
    it("webgl が enabled でなくても共有ブラウザは保持し、warn は 1 プロセスに 1 回だけ", async () => {
      const h = harness({ statuses: ["unavailable_software"] });
      const b1 = await h.manager.get();
      expect(b1).toBe(h.browsers[0]!.browser);
      const h2 = harness({ statuses: ["disabled_software"] });
      await h2.manager.get();
      const msgs = warnMock.mock.calls.filter((c) =>
        String(c[0]).includes("WebGL is not hardware-enabled")
      );
      expect(msgs.length).toBe(1);
    });

    it("判定が取れない（null）ときも保持し、再作成しない（1 回だけ読み直す）", async () => {
      const h = harness({ statuses: ["enabled", null, null] });
      const b = await h.manager.get();
      h.advance(60_000);
      expect(await h.manager.get()).toBe(b);
      expect(h.launch).toHaveBeenCalledTimes(1);
      expect(h.readWebglStatus).toHaveBeenCalledTimes(3); // 起動時 1 + 判定 2（null → 読み直し）
    });

    it("null の後の読み直しで enabled でなくなっていれば作り直す", async () => {
      const h = harness({ statuses: ["enabled", null, "disabled_off", "enabled"] });
      const first = await h.manager.get();
      h.advance(10_000);
      const second = await h.manager.get();
      expect(second).not.toBe(first);
    });
  });

  describe("REFTRIX_REQUIRE_GPU_SANDBOX（fail-closed）", () => {
    it("true なら VRAM が少なくても hardware GL + --gpu-sandbox-failures-fatal で起動する", async () => {
      const h = harness({ vram: vramOk(100), env: { [REQUIRE_GPU_SANDBOX_ENV]: "true" } });
      await h.manager.get();
      const a = args(h.launch);
      expect(a).toContain("--gpu-sandbox-failures-fatal");
      expect(a).toContain("--use-angle=gl");
      expect(a).not.toContain("--disable-gpu");
    });

    it("true 以外（false / 1 / 空 / yes）は有効にならない", async () => {
      for (const v of ["false", "1", "", "yes"]) {
        const h = harness({ vram: vramOk(9000), env: { [REQUIRE_GPU_SANDBOX_ENV]: v } });
        await h.manager.get();
        expect(args(h.launch)).not.toContain("--gpu-sandbox-failures-fatal");
      }
    });

    it("sandbox を切っているときは fail-closed を無視して今の引数にする（warn）", async () => {
      const h = harness({
        vram: vramOk(9000),
        env: { [REQUIRE_GPU_SANDBOX_ENV]: "true", REFTRIX_CHROMIUM_SANDBOX: "false" },
      });
      await h.manager.get();
      expect(args(h.launch)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
      expect(warnMock).toHaveBeenCalled();
    });
  });

  describe("REFTRIX_SOFTWARE_WEBGL=off（ADR-0058 Amendment 7）", () => {
    const OFF = { [SOFTWARE_WEBGL_ENV]: "off" };

    it("software の計画（VRAM 不足・判定不能・閾値上限）は WebGL を切り GPU process を sandbox する引数に写す", async () => {
      for (const [vram, env] of [
        [vramOk(100), OFF],
        [{ status: "error", reason: "parse" } as unknown as VramQueryResult, OFF],
        [vramOk(9000), { ...OFF, SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB: "65536" }],
      ] as const) {
        const plan = await planSharedBrowserLaunch(env, async () => vram);
        expect(plan.reason).toBe("software_webgl_off");
        expect(plan.hardware).toBe(false);
        expect(plan.args).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
      }
    });

    it("hardware の計画（VRAM 十分・nvidia-smi 無し）はそのまま", async () => {
      expect((await planSharedBrowserLaunch(OFF, async () => vramOk(9000))).reason).toBe(
        "vram_headroom"
      );
      expect(
        (
          await planSharedBrowserLaunch(
            OFF,
            async () => ({ status: "no_nvidia_smi" }) as VramQueryResult
          )
        ).reason
      ).toBe("no_nvidia_smi");
    });

    it("REQUIRE が優先し、sandbox を切っていると無視して warn、allow / 未知の値は既定（未知は warn）", async () => {
      const req = await planSharedBrowserLaunch(
        { ...OFF, [REQUIRE_GPU_SANDBOX_ENV]: "true" },
        async () => vramOk(100)
      );
      expect(req.reason).toBe("require_gpu_sandbox");
      const optOut = await planSharedBrowserLaunch(
        { ...OFF, REFTRIX_CHROMIUM_SANDBOX: "false" },
        async () => vramOk(100)
      );
      expect(optOut.args).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
      expect(
        warnMock.mock.calls.some((c) =>
          String(c[0]).includes(`${SOFTWARE_WEBGL_ENV}=off is ignored`)
        )
      ).toBe(true);
      expect(isSoftwareWebglOff({ [SOFTWARE_WEBGL_ENV]: " OFF " })).toBe(true);
      expect(isSoftwareWebglOff({ [SOFTWARE_WEBGL_ENV]: "allow" })).toBe(false);
      warnMock.mockClear();
      expect(isSoftwareWebglOff({ [SOFTWARE_WEBGL_ENV]: "of" })).toBe(false);
      expect(warnMock).toHaveBeenCalled();
    });

    it("起動後に WebGL が hardware でなければ閉じて fallback 引数で作り直し、以後は hardware を試さない（sticky）", async () => {
      const h = harness({
        vram: { status: "no_nvidia_smi" } as VramQueryResult,
        env: OFF,
        statuses: ["unavailable_software"],
      });
      const b = await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(2);
      expect(args(h.launch, 0)).toContain("--use-angle=gl");
      expect(h.browsers[0]!.close).toHaveBeenCalled();
      expect(args(h.launch, 1)).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
      expect(b).toBe(h.browsers[1]!.browser);
      // 切断されて作り直すときは hardware を試さない / a recreation after disconnect skips the hardware attempt
      h.browsers[1]!.setConnected(false);
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(3);
      expect(args(h.launch, 2)).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
    });

    it("WebGL が enabled ならそのまま保持する", async () => {
      const h = harness({ vram: vramOk(9000), env: OFF, statuses: ["enabled"] });
      const b = await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(1);
      expect(b).toBe(h.browsers[0]!.browser);
    });

    it("状態が読めない（null を 2 回）なら fallback で作り直すが固定しない", async () => {
      const h = harness({ vram: vramOk(9000), env: OFF, statuses: [null, null, "enabled"] });
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(2);
      expect(args(h.launch, 1)).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
      h.browsers[1]!.setConnected(false);
      await h.manager.get();
      // 固定していないので、次は hardware を試して enabled になる / not sticky: the next launch tries hardware
      expect(args(h.launch, 2)).toContain("--use-angle=gl");
      expect(h.launch).toHaveBeenCalledTimes(3);
    });

    it("縮退中・作り直しの上限（degraded / forceSoftware）も fallback 引数、hardware の計画には SwiftShader を禁じる引数を足す", async () => {
      for (const o of [{ degraded: true }, { forceSoftware: true }]) {
        const plan = await planSharedBrowserLaunch(OFF, async () => vramOk(9000), o);
        expect(plan.reason).toBe("software_webgl_off");
        expect(plan.args).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
      }
      const hw = await planSharedBrowserLaunch(OFF, async () => vramOk(9000));
      expect(hw.args).toContain("--use-angle=gl");
      expect(hw.args).toContain(SOFTWARE_RASTERIZER_OFF_ARG);
      expect(hw.refuseSoftware).toBe(true);
      // 既定（allow）では足さない / not added by default
      expect((await planSharedBrowserLaunch({}, async () => vramOk(9000))).args).not.toContain(
        SOFTWARE_RASTERIZER_OFF_ARG
      );
    });

    it("REQUIRE と併用すると REQUIRE の挙動（WebGL が hardware でなくても作り直さない）", async () => {
      const h = harness({
        vram: vramOk(100),
        env: { ...OFF, [REQUIRE_GPU_SANDBOX_ENV]: "true" },
        statuses: ["disabled_off"],
      });
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(1);
      expect(args(h.launch)).toContain("--gpu-sandbox-failures-fatal");
      expect(args(h.launch)).not.toContain(SOFTWARE_RASTERIZER_OFF_ARG);
    });

    it("未知の値の warn は 1 プロセスに 1 回", async () => {
      warnMock.mockClear();
      for (let i = 0; i < 3; i++) isSoftwareWebglOff({ [SOFTWARE_WEBGL_ENV]: "nope" });
      expect(
        warnMock.mock.calls.filter((c) => String(c[0]).includes(`Ignoring ${SOFTWARE_WEBGL_ENV}`))
      ).toHaveLength(1);
    });

    it("WebGL の状態を読んでいる間に close() されたら、そのブラウザを閉じて失敗にする", async () => {
      const gate = deferred<string | null>();
      const h = harness({ vram: vramOk(9000), env: OFF, readWebglStatus: () => gate.promise });
      const pending = h.manager.get();
      await vi.waitFor(() => expect(h.launch).toHaveBeenCalledTimes(1));
      // close() は起動中のブラウザの片付けを待つので、判定を返してから await する / close() awaits the in-flight launch
      const closing = h.manager.close();
      gate.resolve("unavailable_software");
      await expect(pending).rejects.toThrow("closed while the browser was launching");
      await closing;
      expect(h.browsers[0]!.close).toHaveBeenCalled();
      expect(h.launch).toHaveBeenCalledTimes(1);
    });

    it("既定（未設定）では今までどおり software WebGL のブラウザを保持する", async () => {
      const h = harness({
        vram: { status: "no_nvidia_smi" } as VramQueryResult,
        statuses: ["unavailable_software"],
      });
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(1);
    });
  });

  describe("作り直し", () => {
    it("切断されたら作り直す", async () => {
      const h = harness({});
      await h.manager.get();
      h.browsers[0]!.setConnected(false);
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(2);
    });

    it("enabled だった webgl が enabled でなくなったら作り直し、古い方は context が無ければ RETIRE_POLL_MS 後に閉じる", async () => {
      vi.useFakeTimers();
      const h = harness({ statuses: ["enabled", "enabled", "disabled_software", "enabled"] });
      const first = await h.manager.get();
      h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
      expect(await h.manager.get()).toBe(first); // まだ enabled
      h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
      const next = await h.manager.get(); // 3 回目の判定が disabled → 作り直し
      expect(next).not.toBe(first);
      expect(h.launch).toHaveBeenCalledTimes(2);
      expect(h.browsers[0]!.close).not.toHaveBeenCalled(); // 最初の確認は RETIRE_POLL_MS 後
      await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS + 1);
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
      expect(h.browsers[1]!.close).not.toHaveBeenCalled();
    });

    it("古い方に開いた context が残っていれば閉じず、context が無くなったら閉じる", async () => {
      vi.useFakeTimers();
      const h = harness({ statuses: ["enabled", "disabled_software", "enabled"] });
      await h.manager.get();
      h.browsers[0]!.setContexts(2);
      h.advance(10_000);
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS * 3);
      expect(h.browsers[0]!.close).not.toHaveBeenCalled();
      h.browsers[0]!.setContexts(0);
      await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS + 1);
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
    });

    it("context が残り続けても RETIRE_MAX_WAIT_MS で閉じる", async () => {
      vi.useFakeTimers();
      const h = harness({ statuses: ["enabled", "disabled_software", "enabled"] });
      await h.manager.get();
      h.browsers[0]!.setContexts(2);
      h.advance(10_000);
      await h.manager.get();
      await vi.advanceTimersByTimeAsync(RETIRE_MAX_WAIT_MS - RETIRE_POLL_MS);
      expect(h.browsers[0]!.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS * 2);
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
    });

    it("close() は退役済みのブラウザも閉じ、その後は二重に閉じない", async () => {
      vi.useFakeTimers();
      const h = harness({ statuses: ["enabled", "disabled_software", "enabled"] });
      await h.manager.get();
      h.browsers[0]!.setContexts(2);
      h.advance(10_000);
      await h.manager.get();
      await h.manager.close();
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
      expect(h.browsers[1]!.close).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(RETIRE_MAX_WAIT_MS);
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
    });

    it("判定は間隔（既定 5 秒）より短い間に繰り返さない", async () => {
      const h = harness({});
      await h.manager.get();
      await h.manager.get();
      await h.manager.get();
      expect(h.readWebglStatus).toHaveBeenCalledTimes(1);
    });

    it("起動時に enabled でなかった（今の構成と同じ）ブラウザは、判定し続けて作り直すことはしない", async () => {
      const h = harness({ statuses: ["disabled_software"] });
      await h.manager.get();
      h.advance(60_000);
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(1);
      expect(h.readWebglStatus).toHaveBeenCalledTimes(1);
    });

    it("software で起動した（VRAM 不足）ブラウザは判定しない", async () => {
      const h = harness({ vram: vramOk(10) });
      await h.manager.get();
      h.advance(60_000);
      await h.manager.get();
      expect(h.readWebglStatus).not.toHaveBeenCalled();
    });

    it("同時に呼ばれても起動は 1 回", async () => {
      const h = harness({});
      const [a, b] = await Promise.all([h.manager.get(), h.manager.get()]);
      expect(a).toBe(b);
      expect(h.launch).toHaveBeenCalledTimes(1);
    });

    it("1 時間に RECREATE_MAX_PER_HOUR 回を超えて失ったら error ログを出し、以後は software で起動する", async () => {
      vi.useFakeTimers();
      const losses = RECREATE_MAX_PER_HOUR + 1;
      const statuses: string[] = ["enabled"];
      for (let i = 0; i < losses; i++) statuses.push("disabled_off", "enabled");
      const h = harness({ statuses });
      await h.manager.get();
      for (let i = 0; i < losses; i++) {
        h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
        await h.manager.get();
      }
      expect(h.launch).toHaveBeenCalledTimes(losses + 1);
      expect(args(h.launch, losses)).toEqual([...SHARED_BROWSER_SOFTWARE_ARGS]);
      expect(args(h.launch, losses - 1)).toContain("--use-angle=gl");
      expect(errorMock).toHaveBeenCalledTimes(1);
    });

    it("退役済みを同時に保持するのは RETIRED_MAX まで（超えたら最も古いものを閉じる）", async () => {
      vi.useFakeTimers();
      const losses = RETIRED_MAX + 1;
      const statuses: string[] = ["enabled"];
      for (let i = 0; i < losses; i++) statuses.push("disabled_off", "enabled");
      const h = harness({ statuses });
      await h.manager.get();
      for (let i = 0; i < losses; i++) {
        h.browsers[i]!.setContexts(1);
        h.advance(2 * 3_600_000); // 1 時間の上限に掛からないように間隔を空ける
        await h.manager.get();
      }
      expect(h.browsers[0]!.close).toHaveBeenCalledTimes(1);
      expect(h.browsers[1]!.close).not.toHaveBeenCalled();
    });
  });

  describe("get() の競合（SEC M-1 / TDA M-1 / TPA L-4）", () => {
    it("判定の最中に対象が切断され、別の get() が作り直しても、A も B も同じ新しいブラウザを返す（null や古いものを返さない）", async () => {
      const d = deferred<string | null>();
      let reads = 0;
      const h = harness({
        readWebglStatus: async () => {
          reads++;
          if (reads === 2) return d.promise; // X の判定（遅い）
          return "enabled"; // X / Y の起動時
        },
      });
      const x = await h.manager.get();
      h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
      const pA = h.manager.get(); // X の判定の最中
      h.browsers[0]!.setConnected(false); // X が死ぬ
      const pB = h.manager.get(); // 別の get() が作り直す
      const b = await pB;
      d.resolve("disabled_off"); // 古い判定がここで返る
      const a = await pA;
      expect(b).toBeDefined();
      expect(b).not.toBe(x);
      expect(a).toBe(b);
      expect(h.launch).toHaveBeenCalledTimes(2);
    });

    it("判定が disabled を返したのに、その間に別の get() が作り直していたら、新しいブラウザを退役させない", async () => {
      const d = deferred<string | null>();
      let reads = 0;
      const h = harness({
        readWebglStatus: async () => {
          reads++;
          if (reads === 1) return "enabled"; // X の起動時
          if (reads === 2) return d.promise; // X の判定（遅い）
          return "enabled"; // Y の起動時
        },
      });
      const x = await h.manager.get();
      h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
      const pA = h.manager.get();
      h.browsers[0]!.setConnected(false);
      const y = await h.manager.get();
      d.resolve("disabled_off");
      const a = await pA;
      expect(a).toBe(y);
      expect(y).not.toBe(x);
      expect(h.browsers[1]!.close).not.toHaveBeenCalled(); // 新しい Y は退役していない
      expect(h.launch).toHaveBeenCalledTimes(2);
    });

    it("同時の get() は判定を 1 回だけ読み、作り直しも 1 回", async () => {
      const d = deferred<string | null>();
      let reads = 0;
      const h = harness({
        readWebglStatus: async () => {
          reads++;
          if (reads === 1) return "enabled";
          if (reads === 2) return d.promise;
          return "enabled";
        },
      });
      const x = await h.manager.get();
      h.advance(WEBGL_RECHECK_INTERVAL_MS + 1);
      const p1 = h.manager.get();
      const p2 = h.manager.get();
      d.resolve("disabled_off");
      const [a, b] = await Promise.all([p1, p2]);
      expect(a).toBe(b);
      expect(a).not.toBe(x);
      expect(h.launch).toHaveBeenCalledTimes(2);
      expect(h.readWebglStatus).toHaveBeenCalledTimes(3); // 起動 X、判定 1 回、起動 Y
    });
  });

  describe("起動の失敗と close()", () => {
    it("起動が reject しても、次の get() は起動し直す", async () => {
      let n = 0;
      const browsers: FakeBrowser[] = [];
      const h = harness({
        launch: async () => {
          n++;
          if (n === 1) throw new Error("launch failed");
          const b = fakeBrowser();
          browsers.push(b);
          return b.browser;
        },
      });
      await expect(h.manager.get()).rejects.toThrow("launch failed");
      const b = await h.manager.get();
      expect(b).toBe(browsers[0]!.browser);
      expect(h.launch).toHaveBeenCalledTimes(2);
    });

    it("起動中に close() されたら、起動したブラウザを閉じて捨てる（共有ブラウザに残さない）", async () => {
      const d = deferred<Browser>();
      const fb = fakeBrowser();
      const h = harness({ launch: () => d.promise });
      const pGet = h.manager.get();
      await Promise.resolve();
      const pClose = h.manager.close();
      d.resolve(fb.browser);
      await expect(pGet).rejects.toThrow(/closed while the browser was launching/);
      await pClose;
      expect(fb.close).toHaveBeenCalledTimes(1);
      // 次の get() は新しく起動できる
      const fb2 = fakeBrowser();
      const h2 = harness({ launch: async () => fb2.browser });
      expect(await h2.manager.get()).toBe(fb2.browser);
    });

    it("close() は共有ブラウザを閉じ、次の get() は新しく起動する", async () => {
      const h = harness({});
      await h.manager.get();
      await h.manager.close();
      expect(h.browsers[0]!.close).toHaveBeenCalled();
      await h.manager.get();
      expect(h.launch).toHaveBeenCalledTimes(2);
    });
  });
});

describe("readWebglStatus（CDP を stub）", () => {
  function stubBrowser(
    session: () => Promise<{ send: () => Promise<unknown>; detach: () => Promise<void> }>
  ): Browser {
    return { newBrowserCDPSession: session } as unknown as Browser;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("featureStatus.webgl を返し、detach する", async () => {
    const detach = vi.fn().mockResolvedValue(undefined);
    const b = stubBrowser(async () => ({
      send: async () => ({ gpu: { featureStatus: { webgl: "enabled" } } }),
      detach,
    }));
    expect(await readWebglStatus(b)).toBe("enabled");
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("文字列でない・欠けた status は null", async () => {
    for (const info of [{}, { gpu: {} }, { gpu: { featureStatus: { webgl: 3 } } }, null]) {
      const b = stubBrowser(async () => ({
        send: async () => info,
        detach: async () => undefined,
      }));
      expect(await readWebglStatus(b)).toBeNull();
    }
  });

  it("send が throw しても null を返し、detach する", async () => {
    const detach = vi.fn().mockResolvedValue(undefined);
    const b = stubBrowser(async () => ({
      send: async () => {
        throw new Error("cdp failed");
      },
      detach,
    }));
    expect(await readWebglStatus(b)).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("newBrowserCDPSession が throw しても null", async () => {
    const b = stubBrowser(async () => {
      throw new Error("no session");
    });
    expect(await readWebglStatus(b)).toBeNull();
  });

  it("detach が throw しても結果は壊れない", async () => {
    const b = stubBrowser(async () => ({
      send: async () => ({ gpu: { featureStatus: { webgl: "enabled" } } }),
      detach: async () => {
        throw new Error("detach failed");
      },
    }));
    expect(await readWebglStatus(b)).toBe("enabled");
  });

  it("時間切れなら null。後で遅れて返った send の session も detach する", async () => {
    vi.useFakeTimers();
    const detach = vi.fn().mockResolvedValue(undefined);
    const lateSend = deferred<unknown>();
    const b = stubBrowser(async () => ({ send: () => lateSend.promise, detach }));
    const p = readWebglStatus(b, 100);
    await vi.advanceTimersByTimeAsync(150);
    expect(await p).toBeNull();
    expect(detach).not.toHaveBeenCalled();
    lateSend.resolve({ gpu: { featureStatus: { webgl: "enabled" } } });
    await vi.advanceTimersByTimeAsync(1);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("時間切れの後に遅れて開いた session も detach する", async () => {
    vi.useFakeTimers();
    const detach = vi.fn().mockResolvedValue(undefined);
    const lateSession = deferred<{ send: () => Promise<unknown>; detach: () => Promise<void> }>();
    const b = stubBrowser(() => lateSession.promise);
    const p = readWebglStatus(b, 100);
    await vi.advanceTimersByTimeAsync(150);
    expect(await p).toBeNull();
    lateSession.resolve({ send: async () => ({}), detach });
    await vi.advanceTimersByTimeAsync(1);
    expect(detach).toHaveBeenCalledTimes(1);
  });
});
