// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * SharedBrowserManager runs full Chromium (ADR-0058 Amendment 4, tracked (a)).
 * 共有の取り込みブラウザは full Chromium（`channel: "chromium"`）で起動する。NetworkService（utility）を sandbox する
 * `NetworkServiceSandbox` は headless shell では効かない（実測 Seccomp 0）ため。
 *
 * - 単体: full 未導入は固定文言の `BrowserNotInstalledError` で、headless shell に黙って落とさない。
 * - 実 Chromium（INV-SEC-CHROMIUM-SANDBOX-003）: software の共有ブラウザが full の実行ファイルで、NetworkService と renderer が
 *   Seccomp 2、egress guard は従来どおり、fullPage screenshot・lease・切断後の作り直しが full でも動く。full は待機中に
 *   Google へ通信しない（プロキシが受けた宛先は fixture の origin だけ）。実効の `--disable-features` が Playwright の既定を含む
 *   （Playwright の版上げでの drift を検出する）。full 未導入の host は子プロセスで再現する（固定文言、fallback しない）。
 *   hardware GL の guard / REQUIRE / GPU crash の実機テストは `shared-browser-manager.gpu.test.ts` と
 *   `inv-sec-chromium-sandbox-003.test.ts`（どちらも既定の起動 = full）が担う。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { LaunchOptions } from "playwright";
import type * as LaunchChromiumModule from "../../src/utils/launch-chromium";

const { warnMock, recorded } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  recorded: { list: [] as { marker: string; build: string; args: string[] }[] },
}));

vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: warnMock },
  isDevelopment: vi.fn().mockReturnValue(false),
}));

vi.mock("../../src/utils/launch-chromium", async (importOriginal) => {
  const actual = await importOriginal<typeof LaunchChromiumModule>();
  return {
    ...actual,
    launchChromium: async (
      options?: LaunchOptions,
      build: "headless-shell" | "full" = "headless-shell"
    ) => {
      const marker = `--reftrix-full-build-marker=${randomUUID()}`;
      recorded.list.push({ marker, build, args: [...(options?.args ?? [])] });
      return actual.launchChromium({ ...options, args: [...(options?.args ?? []), marker] }, build);
    },
  };
});

import {
  SharedBrowserManager,
  SHARED_BROWSER_BUILD_ENV,
  SHARED_BROWSER_SHELL_WARNING,
} from "../../src/services/shared-browser-manager";
import { BrowserNotInstalledError } from "../../src/utils/browser-missing";
import { BROWSER_MISSING_MESSAGE } from "../../src/utils/browser-missing";
import {
  setEgressGuardAllowlistForTesting,
  setEgressGuardTargetRecorderForTesting,
} from "../../src/utils/egress-guard-proxy";
import { PLAYWRIGHT_DEFAULT_DISABLED_FEATURES } from "../../src/utils/launch-chromium";
import { NETWORK_SERVICE_TYPE, browserTree } from "../helpers/browser-process-tree";

const linux = process.platform === "linux";
const NO_GPU = { queryVram: async () => ({ status: "no_nvidia_smi" as const }) };

describe("SharedBrowserManager full build (unit)", () => {
  beforeEach(() => {
    recorded.list.length = 0;
  });

  it("a missing full build is the fixed BrowserNotInstalledError and is not retried as the headless shell", async () => {
    const launch = vi.fn().mockRejectedValue(new BrowserNotInstalledError());
    const manager = new SharedBrowserManager({ ...NO_GPU, launch });
    const err = await manager.get().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserNotInstalledError);
    expect((err as Error).message).toBe(BROWSER_MISSING_MESSAGE);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  describe("REFTRIX_SHARED_BROWSER_BUILD (operator opt-out, ADR-0058 Amendment 4)", () => {
    const fakeBrowser = (): unknown => ({
      isConnected: () => true,
      on: vi.fn(),
      close: async (): Promise<void> => undefined,
      contexts: () => [],
    });
    const managerFor = (value: string | undefined, launch: ReturnType<typeof vi.fn>) =>
      new SharedBrowserManager({
        ...NO_GPU,
        launch: launch as never,
        env: () => (value === undefined ? {} : { [SHARED_BROWSER_BUILD_ENV]: value }),
      });

    beforeEach(() => {
      warnMock.mockReset();
    });

    it.each([undefined, "", "full", " FULL ", "Full"])(
      "%j starts the full build and does not warn",
      async (value) => {
        const launch = vi.fn().mockResolvedValue(fakeBrowser());
        await managerFor(value, launch).get();
        expect(launch.mock.calls[0]?.[1]).toBe("full");
        expect(
          warnMock.mock.calls.some((c) => String(c[0]).includes(SHARED_BROWSER_BUILD_ENV))
        ).toBe(false);
      }
    );

    it.each(["headless-shell", " Headless-Shell ", "HEADLESS-SHELL"])(
      "%j starts the headless shell and warns with the fixed trade-off text on every launch",
      async (value) => {
        const launch = vi.fn().mockResolvedValue(fakeBrowser());
        const manager = managerFor(value, launch);
        const first = (await manager.get()) as { isConnected: () => boolean };
        expect(launch.mock.calls[0]?.[1]).toBe("headless-shell");
        const texts = warnMock.mock.calls.map((c) => String(c[0]));
        expect(texts.filter((t) => t === SHARED_BROWSER_SHELL_WARNING)).toHaveLength(1);
        expect(SHARED_BROWSER_SHELL_WARNING).toMatch(/NetworkService/);
        expect(SHARED_BROWSER_SHELL_WARNING).toContain(SHARED_BROWSER_BUILD_ENV);
        // a second launch (after a disconnect) warns again
        first.isConnected = (): boolean => false;
        await manager.get();
        expect(launch).toHaveBeenCalledTimes(2);
        expect(
          warnMock.mock.calls.filter((c) => c[0] === SHARED_BROWSER_SHELL_WARNING)
        ).toHaveLength(2);
      }
    );

    it.each(["chrome", "0", "shell", "headless"])(
      "an invalid value %j warns and keeps the full build",
      async (value) => {
        const launch = vi.fn().mockResolvedValue(fakeBrowser());
        await managerFor(value, launch).get();
        expect(launch.mock.calls[0]?.[1]).toBe("full");
        expect(
          warnMock.mock.calls.some((c) => String(c[0]).includes(SHARED_BROWSER_BUILD_ENV))
        ).toBe(true);
        expect(warnMock.mock.calls.some((c) => c[0] === SHARED_BROWSER_SHELL_WARNING)).toBe(false);
      }
    );

    it("a missing full build without the opt-out fails with the fixed error and launches only the full build", async () => {
      const launch = vi.fn(async (_o: unknown, build: string) => {
        if (build === "full") throw new BrowserNotInstalledError();
        return fakeBrowser();
      });
      const err = await managerFor(undefined, launch as never)
        .get()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrowserNotInstalledError);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0]?.[1]).toBe("full");
    });

    it("with the opt-out the shell launches even though the full build is missing", async () => {
      const launch = vi.fn(async (_o: unknown, build: string) => {
        if (build === "full") throw new BrowserNotInstalledError();
        return fakeBrowser();
      });
      await expect(managerFor("headless-shell", launch as never).get()).resolves.toBeDefined();
      expect(launch.mock.calls.map((c) => c[1])).toEqual(["headless-shell"]);
    });

    it("with the opt-out a missing headless shell is still the fixed error (no other fallback)", async () => {
      const launch = vi.fn().mockRejectedValue(new BrowserNotInstalledError());
      const err = await managerFor("headless-shell", launch)
        .get()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrowserNotInstalledError);
      expect(launch).toHaveBeenCalledTimes(1);
    });
  });
});

describe("a missing full build (real child process)", () => {
  it("fails with the fixed BrowserNotInstalledError and never falls back to the headless shell", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "reftrix-empty-browsers-"));
    try {
      const run = (build: string): { launched: boolean; name?: string; message?: string } => {
        const out = execFileSync(
          process.execPath,
          [
            path.resolve(__dirname, "../../node_modules/tsx/dist/cli.mjs"),
            path.resolve(__dirname, "../helpers/launch-chromium-child.ts"),
            build,
          ],
          {
            encoding: "utf8",
            timeout: 60_000,
            env: {
              ...process.env,
              PLAYWRIGHT_BROWSERS_PATH: empty,
              REDIS_URL: "redis://127.0.0.1:1",
            },
          }
        );
        return JSON.parse(out.trim().split("\n").pop() ?? "{}") as {
          launched: boolean;
          name?: string;
          message?: string;
        };
      };
      for (const build of ["full", "headless-shell"]) {
        const r = run(build);
        expect(r.launched).toBe(false);
        expect(r.name).toBe("BrowserNotInstalledError");
        expect(r.message).toBe(BROWSER_MISSING_MESSAGE);
        expect(r.message).not.toContain(empty);
      }
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.runIf(linux)("SharedBrowserManager on full Chromium (real Chromium)", () => {
  let server: http.Server;
  let origin: string;
  let manager: SharedBrowserManager;

  beforeEach(async () => {
    recorded.list.length = 0;
    vi.stubEnv("REFTRIX_CHROMIUM_SANDBOX", "");
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "");
    // 閾値を上限にして GPU に載せない（host の VRAM に依らない software の共有ブラウザ）
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "65536");
    server = http.createServer((_q, r) => {
      r.setHeader("content-type", "text/html");
      r.end(
        "<!doctype html><title>t</title><body style='margin:0'><form style='position:absolute;top:0;left:0'><input name=user><input type=password name=pw></form><div style='height:3000px'>tall</div>"
      );
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    manager = new SharedBrowserManager();
  });

  afterEach(async () => {
    await manager.close();
    await new Promise<void>((res) => server.close(() => res()));
    setEgressGuardAllowlistForTesting([]);
    vi.unstubAllEnvs();
  });

  it("is the full Chromium executable with a sandboxed NetworkService (Seccomp 2) and renderer", async () => {
    const lease = await manager.acquireContext();
    try {
      setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
      const page = await lease.context.newPage();
      await page.goto(origin);
      const rec = recorded.list[0];
      expect(rec?.build).toBe("full");
      const tree = browserTree(rec?.marker ?? "none");
      expect(tree.length).toBeGreaterThan(1);
      expect(tree.every((p) => !p.exe.includes("headless_shell"))).toBe(true);
      const network = tree.filter((p) => p.type === NETWORK_SERVICE_TYPE);
      expect(network.length).toBeGreaterThanOrEqual(1);
      for (const p of network) expect(p.seccomp).toBe(2);
      const renderers = tree.filter((p) => p.type === "renderer");
      expect(renderers.length).toBeGreaterThanOrEqual(1);
      for (const p of renderers) expect(p.seccomp).toBe(2);
    } finally {
      await lease.release();
    }
  }, 60_000);

  it("keeps the egress guard: loopback is blocked unless allowlisted, private and metadata addresses stay blocked", async () => {
    setEgressGuardAllowlistForTesting([]);
    const lease = await manager.acquireContext();
    try {
      const page = await lease.context.newPage();
      await expect(page.goto(origin, { timeout: 8_000 })).rejects.toThrow(/ERR_/);
      await expect(page.goto("http://169.254.169.254/", { timeout: 8_000 })).rejects.toThrow(
        /ERR_/
      );
      await expect(page.goto("http://10.0.0.1/", { timeout: 8_000 })).rejects.toThrow(/ERR_/);
      setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
      const page2 = await lease.context.newPage();
      await page2.goto(origin);
      expect(await page2.title()).toBe("t");
    } finally {
      await lease.release();
    }
  }, 60_000);

  it("takes a fullPage screenshot at the full page height (CDPScreenshotNewSurface kept)", async () => {
    setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
    const lease = await manager.acquireContext({ viewport: { width: 1920, height: 1080 } });
    try {
      const page = await lease.context.newPage();
      await page.goto(origin);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      expect(png.readUInt32BE(16)).toBe(1920);
      expect(png.readUInt32BE(20)).toBe(3000);
    } finally {
      await lease.release();
    }
  }, 60_000);

  it("leases are counted and returned, and a disconnected browser is recreated as full again", async () => {
    const a = await manager.acquireContext();
    const b = await manager.acquireContext();
    expect(manager.leaseSnapshot().active).toBe(2);
    await a.release();
    await b.release();
    expect(manager.leaseSnapshot().active).toBe(0);
    const first = await manager.get();
    await first.close();
    const second = await manager.get();
    expect(second).not.toBe(first);
    expect(second.isConnected()).toBe(true);
    expect(recorded.list.map((r) => r.build)).toEqual(["full", "full"]);
    // 作り直したブラウザで実際にページを開き、NetworkService が起動してから確かめる（空の配列で通らない）
    setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
    const lease = await manager.acquireContext();
    try {
      const page = await lease.context.newPage();
      await page.goto(origin);
      const tree = browserTree(recorded.list[1]?.marker ?? "none");
      const network = tree.filter((p) => p.type === NETWORK_SERVICE_TYPE);
      expect(network.length).toBeGreaterThanOrEqual(1);
      for (const p of network) expect(p.seccomp).toBe(2);
    } finally {
      await lease.release();
    }
  }, 90_000);

  it("INV-SEC-CHROMIUM-SANDBOX-003: with REFTRIX_SHARED_BROWSER_BUILD=headless-shell the shared browser is the headless shell (NetworkService Seccomp 0) and warns", async () => {
    vi.stubEnv(SHARED_BROWSER_BUILD_ENV, "headless-shell");
    warnMock.mockClear();
    setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
    const lease = await manager.acquireContext();
    try {
      const page = await lease.context.newPage();
      await page.goto(origin);
      expect(recorded.list[0]?.build).toBe("headless-shell");
      const tree = browserTree(recorded.list[0]?.marker ?? "none");
      expect(tree.some((p) => p.exe.includes("headless_shell"))).toBe(true);
      const network = tree.filter((p) => p.type === NETWORK_SERVICE_TYPE);
      expect(network.length).toBeGreaterThanOrEqual(1);
      for (const p of network) expect(p.seccomp).toBe(0);
      // renderer stays sandboxed: the opt-out only gives up the NetworkService sandbox
      for (const p of tree.filter((x) => x.type === "renderer")) expect(p.seccomp).toBe(2);
      expect(warnMock.mock.calls.some((c) => c[0] === SHARED_BROWSER_SHELL_WARNING)).toBe(true);
    } finally {
      await lease.release();
    }
  }, 60_000);

  it("INV-SEC-CHROMIUM-SANDBOX-003: the full build sends nothing to Google while idle (the proxy sees only the fixture origin)", async () => {
    const targets = new Set<string>();
    setEgressGuardTargetRecorderForTesting((t) => targets.add(t));
    try {
      const fixtureHostPort = origin.replace("http://", "");
      setEgressGuardAllowlistForTesting([fixtureHostPort]);
      const lease = await manager.acquireContext();
      try {
        const page = await lease.context.newPage();
        await page.goto(origin);
        await page.fill("input[name=user]", "x");
        // Autofill / accounts / component updater / preconnect fire within about 30 s of the first page
        await new Promise((r) => setTimeout(r, 30_000));
      } finally {
        await lease.release();
      }
      expect(targets.size).toBeGreaterThanOrEqual(1);
      expect([...targets].filter((t) => t !== fixtureHostPort)).toEqual([]);
    } finally {
      setEgressGuardTargetRecorderForTesting(null);
    }
  }, 90_000);

  it("INV-SEC-CHROMIUM-SANDBOX-003: the effective --disable-features of the real process carries Playwright's own default list", async () => {
    setEgressGuardAllowlistForTesting([origin.replace("http://", "")]);
    const lease = await manager.acquireContext();
    try {
      const page = await lease.context.newPage();
      await page.goto(origin);
      const root = browserTree(recorded.list[0]?.marker ?? "none").find(
        (p) => p.type === "browser"
      );
      expect(root).toBeDefined();
      const lists = [...(root?.cmdline ?? "").matchAll(/--disable-features=(\S+)/g)].map(
        (m) => m[1] ?? ""
      );
      // Chromium honours the last one only
      const effective = (lists[lists.length - 1] ?? "").split(",");
      for (const f of PLAYWRIGHT_DEFAULT_DISABLED_FEATURES) expect(effective).toContain(f);
      expect(effective).toContain("AutofillServerCommunication");
      expect(effective).toContain("PreconnectToSearch");
      const enabled = (root?.cmdline ?? "").match(/--enable-features=(\S+)/g) ?? [];
      expect(enabled[enabled.length - 1]).toContain("NetworkServiceSandbox");
    } finally {
      await lease.release();
    }
  }, 60_000);

  it("INV-SEC-CHROMIUM-SANDBOX-003: the constant equals playwright-core's own disabledFeatures list (drift on a Playwright upgrade)", () => {
    const req = createRequire(import.meta.url);
    const dir = path.dirname(req.resolve("playwright-core/package.json"));
    const source = fs.readFileSync(path.join(dir, "lib", "coreBundle.js"), "utf8");
    const block = /disabledFeatures = \[([\s\S]*?)\]\.filter\(Boolean\)/.exec(source)?.[1] ?? "";
    const names = [...block.replace(/\/\/.*$/gm, "").matchAll(/"([A-Za-z0-9]+)"/g)].map(
      (m) => m[1]
    );
    expect(names.length).toBeGreaterThan(5);
    expect([...PLAYWRIGHT_DEFAULT_DISABLED_FEATURES].sort()).toEqual([...names].sort());
  });
});
