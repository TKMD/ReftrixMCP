// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SharedBrowserManager: context の厳密な貸し出し（lease）と VRAM の guard（ADR-0058 Amendment 3）
 *
 * @module tests/services/shared-browser-lease.test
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

import type { Browser, BrowserContext, LaunchOptions } from "playwright";
import {
  SharedBrowserManager,
  ContextLeaseTimeoutError,
  SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV,
  SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV,
  newLeasedContext,
  planSharedBrowserLaunch,
  resetSharedBrowserGpuWarningsForTests,
  RETIRE_POLL_MS,
  SHARED_BROWSER_REQUIRE_FALLBACK_ARGS,
  DEGRADE_ALERT_PER_HOUR,
  UNREADABLE_SAMPLES_DEGRADE_AFTER,
} from "../../src/services/shared-browser-manager";
import {
  SHARED_BROWSER_LEASE_WAIT_MS_ENV,
  SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV,
  SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV,
  SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV,
  SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_ENV,
  SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV,
  SHARED_BROWSER_LEASE_WAIT_MS_DEFAULT,
  SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_DEFAULT,
  SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_DEFAULT,
  SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_DEFAULT,
  SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_DEFAULT,
  SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_DEFAULT,
  SHARED_BROWSER_LEASE_MAX_HOLD_MS_ENV,
  resetEnvWarningsForTests,
  resolveGuardThresholds,
  resolveLeaseWaitMs,
  resolveMonitorIntervalMs,
  resolveDegradeCooldownMs,
  judgeVramGuard,
} from "../../src/services/shared-browser-vram-guard";
import type { VramQueryResult } from "../../src/services/vision/vram-utils";

const vram = (freeMb: number, usedMb = 0): VramQueryResult => ({
  status: "ok",
  info: { usedMb, totalMb: usedMb + freeMb, freeMb, gpuUtilizationPercent: 0 },
});

interface FakeContext {
  ctx: BrowserContext;
  close: ReturnType<typeof vi.fn>;
  emitClose: () => void;
}

function fakeContext(): FakeContext {
  const handlers: Array<() => void> = [];
  const close = vi.fn().mockImplementation(async () => {
    handlers.forEach((h) => h());
  });
  const ctx = {
    on: (event: string, h: () => void) => {
      if (event === "close") handlers.push(h);
    },
    close,
  } as unknown as BrowserContext;
  return { ctx, close, emitClose: () => handlers.forEach((h) => h()) };
}

interface FakeBrowser {
  browser: Browser;
  close: ReturnType<typeof vi.fn>;
  newContext: ReturnType<typeof vi.fn>;
  contexts: FakeContext[];
  disconnect: () => void;
}

function fakeBrowser(): FakeBrowser {
  let connected = true;
  const disconnectHandlers: Array<() => void> = [];
  const contexts: FakeContext[] = [];
  const close = vi.fn().mockImplementation(async () => {
    connected = false;
  });
  const newContext = vi.fn().mockImplementation(async () => {
    const c = fakeContext();
    contexts.push(c);
    return c.ctx;
  });
  const browser = {
    isConnected: () => connected,
    // 貸し出しは contexts().length を見ない（わざと 0 を返す）/ the lease does not read contexts().length
    contexts: () => [],
    close,
    newContext,
    on: (event: string, h: () => void) => {
      if (event === "disconnected") disconnectHandlers.push(h);
    },
  } as unknown as Browser;
  return {
    browser,
    close,
    newContext,
    contexts,
    disconnect: () => {
      connected = false;
      disconnectHandlers.forEach((h) => h());
    },
  };
}

interface HarnessOptions {
  vram?: VramQueryResult;
  env?: Record<string, string | undefined>;
  status?: string | null;
}

function harness(opts: HarnessOptions = {}) {
  const browsers: FakeBrowser[] = [];
  const launch = vi.fn(async (_o: LaunchOptions) => {
    const b = fakeBrowser();
    browsers.push(b);
    return b.browser;
  });
  const state = { vram: opts.vram ?? vram(8000), now: 1_000_000, env: { ...(opts.env ?? {}) } };
  const queryVram = vi.fn(async () => state.vram);
  const manager = new SharedBrowserManager({
    launch,
    queryVram,
    readWebglStatus: async () => (opts.status === undefined ? "enabled" : opts.status),
    env: () => state.env,
    now: () => state.now,
  });
  return {
    manager,
    launch,
    browsers,
    queryVram,
    state,
    advance: (ms: number) => {
      state.now += ms;
    },
  };
}

const launchArgs = (launch: ReturnType<typeof vi.fn>, call: number): string[] =>
  (launch.mock.calls[call]![0] as LaunchOptions).args ?? [];

const th0 = { degradeFreeMb: 1024, pageLimitMb: 3000, criticalFreeMb: 256 };

describe("shared-browser-vram-guard: 環境変数と判定", () => {
  beforeEach(() => {
    warnMock.mockClear();
    resetEnvWarningsForTests();
  });

  it("同じ不正な値の warn は 1 回だけ（毎回の読み取りで繰り返さない）", () => {
    const env = { [SHARED_BROWSER_LEASE_WAIT_MS_ENV]: "abc" };
    resolveLeaseWaitMs(env);
    resolveLeaseWaitMs(env);
    resolveLeaseWaitMs(env);
    expect(warnMock).toHaveBeenCalledTimes(1);
    resolveLeaseWaitMs({ [SHARED_BROWSER_LEASE_WAIT_MS_ENV]: "xyz" });
    expect(warnMock).toHaveBeenCalledTimes(2);
  });

  it("critical <= degrade <= 起動の閾値 を守らせる（破れていれば小さい側に寄せて 1 回 warn）", () => {
    const t = resolveGuardThresholds(
      {
        [SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV]: "3000",
        [SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV]: "2500",
      },
      2048
    );
    expect(t.degradeFreeMb).toBe(2048);
    expect(t.criticalFreeMb).toBe(2048);
    expect(warnMock).toHaveBeenCalledTimes(2);
    resolveGuardThresholds(
      {
        [SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV]: "3000",
        [SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV]: "2500",
      },
      2048
    );
    expect(warnMock).toHaveBeenCalledTimes(2);
  });

  it("既定の標本間隔は 5000ms", () => {
    expect(SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_DEFAULT).toBe(5_000);
  });

  it("critical の判定は、増加が 1 ページの上限以上なら attributable（このブラウザの分）", () => {
    const ctx = { baselineUsedMb: 1000, leaseCount: 1, thresholds: th0 };
    expect(judgeVramGuard(vram(100, 5000), ctx)).toMatchObject({
      kind: "critical",
      attributable: true,
    });
    expect(judgeVramGuard(vram(100, 1500), ctx)).toMatchObject({
      kind: "critical",
      attributable: false,
    });
    expect(
      judgeVramGuard(vram(100, 9000), { baselineUsedMb: null, leaseCount: 1, thresholds: th0 })
    ).toMatchObject({ kind: "critical", attributable: false });
  });

  it("既定値", () => {
    expect(resolveGuardThresholds({})).toEqual({
      degradeFreeMb: SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_DEFAULT,
      pageLimitMb: SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_DEFAULT,
      criticalFreeMb: SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_DEFAULT,
    });
    expect(resolveLeaseWaitMs({})).toBe(SHARED_BROWSER_LEASE_WAIT_MS_DEFAULT);
    expect(resolveMonitorIntervalMs({})).toBe(SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_DEFAULT);
    expect(resolveDegradeCooldownMs({})).toBe(SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_DEFAULT);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it.each([
    [SHARED_BROWSER_LEASE_WAIT_MS_ENV, "1000", "999", "600000", "600001"],
    [SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB_ENV, "256", "255", "65536", "65537"],
    [SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV, "256", "255", "65536", "65537"],
    [SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB_ENV, "64", "63", "1024", "65537"],
    [SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_ENV, "500", "499", "60000", "60001"],
    [SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV, "10000", "9999", "3600000", "3600001"],
  ])("%s は範囲の端を受け入れ、外は既定に戻して warn", (name, lo, belowLo, hi, aboveHi) => {
    const read = (raw: string): number[] => {
      const env = { [name]: raw };
      return [
        resolveGuardThresholds(env).degradeFreeMb,
        resolveGuardThresholds(env).pageLimitMb,
        resolveGuardThresholds(env).criticalFreeMb,
        resolveLeaseWaitMs(env),
        resolveMonitorIntervalMs(env),
        resolveDegradeCooldownMs(env),
      ];
    };
    expect(read(lo)).toContain(Number(lo));
    expect(read(hi)).toContain(Number(hi));
    warnMock.mockClear();
    expect(read(belowLo)).not.toContain(Number(belowLo));
    expect(warnMock).toHaveBeenCalled();
    warnMock.mockClear();
    expect(read(aboveHi)).not.toContain(Number(aboveHi));
    expect(warnMock).toHaveBeenCalled();
  });

  const th = { degradeFreeMb: 1024, pageLimitMb: 3000, criticalFreeMb: 256 };

  it("空きが十分で増加も小さければ ok", () => {
    expect(
      judgeVramGuard(vram(4000, 1500), { baselineUsedMb: 1000, leaseCount: 1, thresholds: th })
    ).toEqual({ kind: "ok" });
  });

  it("標本が取れなければ unavailable（nvidia-smi が無い・読めない）", () => {
    const ctx = { baselineUsedMb: null, leaseCount: 1, thresholds: th };
    expect(judgeVramGuard({ status: "no_nvidia_smi" }, ctx)).toEqual({ kind: "unavailable" });
    expect(judgeVramGuard({ status: "error", reason: "timeout" }, ctx)).toEqual({
      kind: "unavailable",
    });
  });

  it("空きが degrade の下限未満なら degrade、critical 未満なら critical", () => {
    const ctx = { baselineUsedMb: 0, leaseCount: 1, thresholds: th };
    expect(judgeVramGuard(vram(1000), ctx)).toMatchObject({
      kind: "degrade",
      reason: "low_free_vram",
    });
    expect(judgeVramGuard(vram(255), ctx)).toMatchObject({ kind: "critical" });
    expect(judgeVramGuard(vram(256), ctx)).toMatchObject({ kind: "degrade" });
  });

  it("1 ページあたりの増加（増加 ÷ 貸し出し数）が上限を超えたら degrade", () => {
    const ctx = (n: number) => ({ baselineUsedMb: 1000, leaseCount: n, thresholds: th });
    expect(judgeVramGuard(vram(8000, 4100), ctx(1))).toMatchObject({
      kind: "degrade",
      reason: "page_growth",
    });
    // 3100 の増加を 2 ページで割ると 1550 で上限未満
    expect(judgeVramGuard(vram(8000, 4100), ctx(2))).toEqual({ kind: "ok" });
  });

  it("貸し出しが無いとき（増加の相手がいない）は増加で degrade しない", () => {
    expect(
      judgeVramGuard(vram(8000, 9000), { baselineUsedMb: 0, leaseCount: 0, thresholds: th })
    ).toEqual({ kind: "ok" });
  });

  it("NaN / Infinity の標本は unavailable", () => {
    const ctx = { baselineUsedMb: 0, leaseCount: 1, thresholds: th };
    expect(judgeVramGuard(vram(Number.NaN), ctx)).toEqual({ kind: "unavailable" });
  });
});

describe("SharedBrowserManager: 厳密な lease", () => {
  beforeEach(() => {
    warnMock.mockClear();
    errorMock.mockClear();
    infoMock.mockClear();
    resetSharedBrowserGpuWarningsForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("acquireContext は newContext に options を渡し、release で閉じて数を戻す（二重 release は無害）", async () => {
    const h = harness();
    const lease = await h.manager.acquireContext({ viewport: { width: 10, height: 20 } });
    expect(h.browsers[0]!.newContext).toHaveBeenCalledWith({ viewport: { width: 10, height: 20 } });
    expect(h.manager.leaseSnapshot().active).toBe(1);
    await lease.release();
    await lease.release();
    expect(h.manager.leaseSnapshot().active).toBe(0);
    expect(h.browsers[0]!.contexts[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("呼び出し元が context.close() しても（close イベントで）貸し出しが戻る", async () => {
    const h = harness();
    const lease = await h.manager.acquireContext();
    await lease.context.close();
    expect(h.manager.leaseSnapshot().active).toBe(0);
  });

  it("newContext が失敗したら貸し出しを残さない", async () => {
    const h = harness();
    await h.manager.get();
    h.browsers[0]!.newContext.mockRejectedValueOnce(new Error("boom"));
    await expect(h.manager.acquireContext()).rejects.toThrow("boom");
    expect(h.manager.leaseSnapshot().active).toBe(0);
  });

  it("browser.contexts().length ではなく貸し出しの数で数える（上限 2 で 3 つ目は待つ）", async () => {
    vi.useFakeTimers();
    const h = harness({ env: { [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "2" } });
    const a = await h.manager.acquireContext();
    await h.manager.acquireContext();
    let done = false;
    const third = h.manager.acquireContext().then((l) => {
      done = true;
      return l;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(false);
    expect(h.manager.leaseSnapshot().active).toBe(2);
    await a.release();
    await vi.advanceTimersByTimeAsync(500);
    await third;
    expect(done).toBe(true);
    expect(h.manager.leaseSnapshot().active).toBe(2);
  });

  it("同時に多数が要求しても上限を超えて貸し出さない", async () => {
    vi.useFakeTimers();
    const h = harness({ env: { [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "2" } });
    const leases: Array<Awaited<ReturnType<typeof h.manager.acquireContext>>> = [];
    const all = Array.from({ length: 6 }, () =>
      h.manager.acquireContext().then((l) => leases.push(l))
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.manager.leaseSnapshot().active).toBe(2);
    expect(h.browsers[0]!.newContext).toHaveBeenCalledTimes(2);
    while (leases.length < 6) {
      await leases[leases.length - 1]!.release();
      await vi.advanceTimersByTimeAsync(500);
      expect(h.manager.leaseSnapshot().active).toBeLessThanOrEqual(2);
    }
    await Promise.all(all);
  });

  it("待ちが SHARED_BROWSER_LEASE_WAIT_MS を超えたら ContextLeaseTimeoutError（貸し出しは残らない）", async () => {
    vi.useFakeTimers();
    const h = harness({
      env: {
        [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1",
        [SHARED_BROWSER_LEASE_WAIT_MS_ENV]: "1000",
      },
    });
    await h.manager.acquireContext();
    const p = h.manager.acquireContext();
    const caught = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_500);
    h.advance(1_500);
    await vi.advanceTimersByTimeAsync(500);
    const err = await caught;
    expect(err).toBeInstanceOf(ContextLeaseTimeoutError);
    expect(h.manager.leaseSnapshot().active).toBe(1);
    // 文言は固定（client に出ても内部を漏らさない）
    expect((err as Error).message).toBe("Timed out waiting for a browser context lease");
  });

  it("software のブラウザは上限があっても待たない（数は数える）", async () => {
    const h = harness({
      vram: vram(10),
      env: { [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1" },
    });
    for (let i = 0; i < 5; i++) await h.manager.acquireContext();
    expect(h.manager.leaseSnapshot().active).toBe(5);
  });

  it("hardware で起動しても webgl が enabled でないブラウザは待たない", async () => {
    const h = harness({
      status: "unavailable_software",
      env: { [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1" },
    });
    await h.manager.acquireContext();
    await h.manager.acquireContext();
    expect(h.manager.leaseSnapshot().active).toBe(2);
  });

  it("REFTRIX_SOFTWARE_WEBGL=off で作り直したブラウザは hardware 扱いにしない（上限で待たない、TDA M-1 on #372）", async () => {
    const h = harness({
      status: "unavailable_software",
      env: {
        [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1",
        SHARED_BROWSER_LEASE_WAIT_MS: "1000",
        REFTRIX_SOFTWARE_WEBGL: "off",
      },
    });
    await h.manager.acquireContext();
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(2);
    expect(launchArgs(h.launch, 1)).toContain("--disable-webgl");
    expect(h.manager.leaseSnapshot().active).toBe(2);
  });

  it("ブラウザが切断されたら、そのブラウザの貸し出しは全て戻る（leak しない）", async () => {
    const h = harness();
    await h.manager.acquireContext();
    await h.manager.acquireContext();
    h.browsers[0]!.disconnect();
    expect(h.manager.leaseSnapshot().active).toBe(0);
  });

  it("leaseSnapshot は最も古い貸し出しの経過時間を返す（leak の検出）", async () => {
    const h = harness();
    await h.manager.acquireContext();
    h.advance(7_000);
    await h.manager.acquireContext();
    const snap = h.manager.leaseSnapshot();
    expect(snap.active).toBe(2);
    expect(snap.oldestHeldMs).toBe(7_000);
  });

  it("close() は貸し出しの記録を空にする", async () => {
    const h = harness();
    await h.manager.acquireContext();
    await h.manager.close();
    expect(h.manager.leaseSnapshot().active).toBe(0);
  });

  describe("newLeasedContext（呼び出し元の差し替え口）", () => {
    it("共有ブラウザなら貸し出しを通る（close で戻る）", async () => {
      const h = harness();
      const b = await h.manager.get();
      const ctx = await newLeasedContext(b, { viewport: { width: 1, height: 1 } });
      expect(h.manager.leaseSnapshot().active).toBe(1);
      await ctx.close();
      expect(h.manager.leaseSnapshot().active).toBe(0);
    });

    it("共有ブラウザでなければ（専用に起動したもの）そのまま browser.newContext", async () => {
      const own = fakeBrowser();
      const ctx = await newLeasedContext(own.browser, { userAgent: "x" });
      expect(own.newContext).toHaveBeenCalledWith({ userAgent: "x" });
      expect(ctx).toBe(own.contexts[0]!.ctx);
    });

    it("退役した古い共有ブラウザを渡されても、今の共有ブラウザの貸し出しを通る", async () => {
      const h = harness({ env: {} });
      const old = await h.manager.get();
      h.browsers[0]!.disconnect();
      const ctx = await newLeasedContext(old, {});
      expect(h.launch).toHaveBeenCalledTimes(2);
      expect(h.browsers[1]!.contexts[0]!.ctx).toBe(ctx);
    });
  });
});

describe("SharedBrowserManager: VRAM の guard", () => {
  beforeEach(() => {
    warnMock.mockClear();
    errorMock.mockClear();
    infoMock.mockClear();
    resetSharedBrowserGpuWarningsForTests();
    resetEnvWarningsForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("貸し出しの時点で空きが下限を割っていたら hardware を貸さず、software の共有ブラウザを作り直して貸す", async () => {
    const h = harness();
    const first = await h.manager.acquireContext(); // hardware
    expect(launchArgs(h.launch, 0)).not.toContain("--disable-gpu");
    h.state.vram = vram(500);
    h.advance(10_000); // 標本が古くなる
    const second = await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(2);
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
    expect(h.browsers[1]!.contexts).toHaveLength(1);
    // 実行中のページは壊さない（古い方は閉じない）
    expect(h.browsers[0]!.close).not.toHaveBeenCalled();
    expect(h.manager.leaseSnapshot().active).toBe(2);
    await first.release();
    await second.release();
  });

  it("1 ページの増加が上限を超えたら degrade する", async () => {
    const h = harness({
      vram: vram(8000, 1000),
      env: { [SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB_ENV]: "1000" },
    });
    await h.manager.acquireContext(); // baseline = 1000
    h.state.vram = vram(7000, 3500); // 増加 2500 / 1 ページ
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("Degrading"))).toBe(true);
  });

  it("空きが critical を割り、増加がこのブラウザの分なら、実行中のページも閉じる（hard cap）", async () => {
    const h = harness({ vram: vram(8000, 100) });
    await h.manager.acquireContext();
    h.state.vram = vram(100, 5000); // 増加 4900 >= 既定の 1 ページの上限 3072
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.browsers[0]!.close).toHaveBeenCalled();
    expect(errorMock.mock.calls.some((c) => String(c[0]).includes("hard cap"))).toBe(true);
  });

  it("空きが critical を割っても増加が小さい（他の process が使っている）なら、soft と同じ（退役するが閉じない）", async () => {
    const h = harness({ vram: vram(8000, 100) });
    await h.manager.acquireContext();
    h.state.vram = vram(100, 600); // 増加 500 < 3072
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.browsers[0]!.close).not.toHaveBeenCalled();
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
  });

  it("貸し出し中は一定間隔で標本し、degrade したら新しい貸し出しは software（監視の timer）", async () => {
    vi.useFakeTimers();
    const h = harness({ env: { [SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS_ENV]: "1000" } });
    await h.manager.acquireContext();
    const before = h.queryVram.mock.calls.length;
    h.state.vram = vram(600);
    h.advance(1_000);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.queryVram.mock.calls.length).toBeGreaterThan(before);
    const next = await h.manager.acquireContext();
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
    await next.release();
  });

  it("貸し出しが無くなれば監視の timer は止まる", async () => {
    vi.useFakeTimers();
    const h = harness();
    const lease = await h.manager.acquireContext();
    await lease.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("degrade の cooldown が過ぎたら、次の貸し出しで hardware を試し直す", async () => {
    const h = harness({ env: { [SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV]: "10000" } });
    await h.manager.acquireContext();
    h.state.vram = vram(500);
    h.advance(10_000);
    await h.manager.acquireContext(); // degrade → software (launch #2)
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
    h.state.vram = vram(8000);
    h.advance(20_000);
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(3);
    expect(launchArgs(h.launch, 2)).not.toContain("--disable-gpu");
  });

  it("cooldown の間は VRAM が戻っても software のまま", async () => {
    const h = harness();
    await h.manager.acquireContext();
    h.state.vram = vram(500);
    h.advance(10_000);
    await h.manager.acquireContext();
    h.state.vram = vram(8000);
    h.advance(10_000); // 既定 cooldown 300000 より短い
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(2);
  });

  it("退役した古いブラウザは、貸し出しが無くなってから閉じる", async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = await h.manager.acquireContext();
    h.state.vram = vram(500);
    h.advance(10_000);
    await h.manager.acquireContext();
    await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS + 100);
    expect(h.browsers[0]!.close).not.toHaveBeenCalled(); // まだ貸し出し中
    await first.release();
    await vi.advanceTimersByTimeAsync(RETIRE_POLL_MS + 100);
    expect(h.browsers[0]!.close).toHaveBeenCalled();
  });

  it("閾値が上限（65536）なら VRAM を一度も問い合わせず、全て software（GPU に載せない）", async () => {
    const h = harness({ env: { [SHARED_BROWSER_GPU_MIN_FREE_VRAM_ENV]: "65536" } });
    const a = await h.manager.acquireContext();
    const b = await h.manager.acquireContext();
    expect(launchArgs(h.launch, 0)).toContain("--disable-gpu");
    expect(h.queryVram).not.toHaveBeenCalled();
    expect(h.launch).toHaveBeenCalledTimes(1);
    await a.release();
    await b.release();
  });

  it("REFTRIX_REQUIRE_GPU_SANDBOX=true では soft な縮退をしない（空きが少なくても hardware のまま）", async () => {
    const h = harness({ env: { REFTRIX_REQUIRE_GPU_SANDBOX: "true" } });
    await h.manager.acquireContext();
    h.state.vram = vram(500);
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(1);
    expect(launchArgs(h.launch, 0)).toContain("--gpu-sandbox-failures-fatal");
  });

  it("REQUIRE + hard cap の後の作り直しは GPU process を sandbox する引数（--disable-gpu だけの SwiftShader にしない）", async () => {
    const h = harness({ vram: vram(8000, 100), env: { REFTRIX_REQUIRE_GPU_SANDBOX: "true" } });
    await h.manager.acquireContext();
    h.state.vram = vram(100, 5000);
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.browsers[0]!.close).toHaveBeenCalled();
    expect(h.launch).toHaveBeenCalledTimes(2);
    const args = launchArgs(h.launch, 1);
    expect(args).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
    expect(args).toContain("--disable-software-rasterizer");
    expect(args).toContain("--gpu-sandbox-failures-fatal");
    expect(args).toContain("--disable-webgl");
  });

  it("計画: REQUIRE では degraded / forceSoftware も GPU sandbox の引数（reason に _require）、REQUIRE でなければ従来の software", async () => {
    const q = async (): Promise<VramQueryResult> => vram(8000);
    const req = { REFTRIX_REQUIRE_GPU_SANDBOX: "true" };
    const d = await planSharedBrowserLaunch(req, q, { degraded: true });
    expect(d).toMatchObject({ hardware: false, reason: "vram_guard_degraded_require" });
    expect(d.args).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
    const f = await planSharedBrowserLaunch(req, q, { forceSoftware: true });
    expect(f).toMatchObject({ hardware: false, reason: "recreation_cap_require" });
    expect(f.args).toEqual([...SHARED_BROWSER_REQUIRE_FALLBACK_ARGS]);
    const plain = await planSharedBrowserLaunch({}, q, { degraded: true });
    expect(plain).toMatchObject({ reason: "vram_guard_degraded" });
    expect(plain.args).toContain("--disable-gpu");
    expect(plain.args).not.toContain("--gpu-sandbox-failures-fatal");
  });

  it("起動直後の webgl が読めなかった（null）hardware のブラウザも上限と guard の対象（warn の文言は「読めなかった」）", async () => {
    vi.useFakeTimers();
    const h = harness({ status: null, env: { [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1" } });
    await h.manager.acquireContext();
    let done = false;
    const second = h.manager.acquireContext().then((l) => {
      done = true;
      return l;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("could not be read"))).toBe(true);
    h.state.vram = vram(500);
    h.advance(10_000);
    await vi.advanceTimersByTimeAsync(500);
    // guard が働き、縮退後は software のブラウザに貸し出す
    await second;
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
  });

  it("最大保持時間を超えた貸し出し（閉じ忘れ）は、待ちの途中で回収して枠を返す", async () => {
    vi.useFakeTimers();
    const h = harness({
      env: {
        [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1",
        [SHARED_BROWSER_LEASE_MAX_HOLD_MS_ENV]: "60000",
      },
    });
    await h.manager.acquireContext(); // 閉じない
    h.advance(61_000);
    const pending = h.manager.acquireContext();
    await vi.advanceTimersByTimeAsync(500);
    const second = await pending;
    expect(h.browsers[0]!.contexts[0]!.close).toHaveBeenCalled();
    expect(h.manager.leaseSnapshot().active).toBe(1);
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("Reclaiming"))).toBe(true);
    await second.release();
  });

  it("最大保持時間内の貸し出しは回収しない", async () => {
    vi.useFakeTimers();
    const h = harness({
      env: {
        [SHARED_BROWSER_GPU_MAX_CONTEXTS_ENV]: "1",
        [SHARED_BROWSER_LEASE_WAIT_MS_ENV]: "1000",
      },
    });
    await h.manager.acquireContext();
    h.advance(30_000);
    const p = h.manager.acquireContext().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_500);
    h.advance(1_500);
    await vi.advanceTimersByTimeAsync(500);
    expect(await p).toBeInstanceOf(ContextLeaseTimeoutError);
    expect(h.browsers[0]!.contexts[0]!.close).not.toHaveBeenCalled();
  });

  it("縮退が 1 時間に DEGRADE_ALERT_PER_HOUR 回を超えたら error ログ", async () => {
    const h = harness({ env: { [SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV]: "10000" } });
    for (let i = 0; i <= DEGRADE_ALERT_PER_HOUR; i++) {
      h.state.vram = vram(8000);
      await h.manager.acquireContext(); // hardware
      h.state.vram = vram(500);
      h.advance(10_000);
      await h.manager.acquireContext(); // degrade
      h.state.vram = vram(8000);
      h.advance(20_000); // cooldown 終了、hardware を試し直す
      await h.manager.get();
    }
    expect(errorMock.mock.calls.some((c) => String(c[0]).includes("degraded more than"))).toBe(
      true
    );
  });

  it("読めない標本が続いたら（guard が見えない）warn して縮退する", async () => {
    const h = harness();
    await h.manager.acquireContext();
    h.state.vram = { status: "error", reason: "timeout" };
    for (let i = 0; i < UNREADABLE_SAMPLES_DEGRADE_AFTER; i++) {
      h.advance(10_000);
      await h.manager.acquireContext();
    }
    expect(launchArgs(h.launch, 1)).toContain("--disable-gpu");
    expect(warnMock.mock.calls.some((c) => String(c[0]).includes("guard is blind"))).toBe(true);
  });

  it("cooldown の終わりに、新しい計画も software（空きが足りない）なら software のブラウザを作り直さない", async () => {
    const h = harness({ env: { [SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS_ENV]: "10000" } });
    await h.manager.acquireContext();
    h.state.vram = vram(500);
    h.advance(10_000);
    await h.manager.acquireContext(); // degrade → software (launch #2)
    h.advance(20_000); // cooldown 終了。空きは低いまま
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(2);
  });

  it("貸し出しは options.proxy を拒否する（egress guard の迂回）", async () => {
    const h = harness();
    await expect(
      h.manager.acquireContext({ proxy: { server: "http://127.0.0.1:1" } })
    ).rejects.toBeInstanceOf(TypeError);
    expect(h.launch).not.toHaveBeenCalled();
  });

  it("nvidia-smi が無い host では guard は何もせず、貸し出しは通る", async () => {
    const h = harness({ vram: { status: "no_nvidia_smi" } });
    await h.manager.acquireContext();
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(1);
    expect(h.manager.leaseSnapshot().active).toBe(2);
  });

  it("標本が読めない（error）ときも貸し出しは通る（fail-open ではなく guard が働かないだけ）", async () => {
    const h = harness();
    await h.manager.acquireContext();
    h.state.vram = { status: "error", reason: "timeout" };
    h.advance(10_000);
    await h.manager.acquireContext();
    expect(h.launch).toHaveBeenCalledTimes(1);
  });

  it("標本は間隔内なら使い回す（貸し出しのたびに nvidia-smi を呼ばない）", async () => {
    const h = harness();
    await h.manager.acquireContext();
    const n = h.queryVram.mock.calls.length;
    await h.manager.acquireContext();
    await h.manager.acquireContext();
    expect(h.queryVram.mock.calls.length).toBe(n);
  });
});
