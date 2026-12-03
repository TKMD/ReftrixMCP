// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, it, expect, vi, beforeEach } from "vitest";

const { launchMock, warnMock, proxyMock } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  warnMock: vi.fn(),
  proxyMock: vi.fn(),
}));

vi.mock("playwright", () => ({
  chromium: { launch: launchMock },
}));

vi.mock("../../src/utils/logger", () => ({ logger: { warn: warnMock } }));
vi.mock("../../src/utils/egress-guard-proxy", () => ({
  getEgressGuardProxyServer: () => proxyMock(),
}));

import {
  launchChromium,
  PLAYWRIGHT_DEFAULT_DISABLED_FEATURES,
  BrowserLaunchFailedError,
  BrowserNotInstalledError,
} from "../../src/utils/launch-chromium";
import { BROWSER_LAUNCH_FAILED_MESSAGE } from "../../src/utils/browser-launch-error";
import { BROWSER_MISSING_MESSAGE } from "../../src/utils/browser-missing";
import {
  BROWSER_SANDBOX_UNAVAILABLE_MESSAGE,
  BrowserSandboxUnavailableError,
  CHROMIUM_SANDBOX_ENV,
} from "../../src/utils/browser-sandbox";

const RAW_MISSING =
  "browserType.launch: Executable doesn't exist at /home/u/.cache/ms-playwright/chromium-1200/chrome-linux/chrome\n" +
  "Call log:\n  - npx playwright install";

describe("launchChromium", () => {
  beforeEach(() => {
    launchMock.mockReset();
    warnMock.mockReset();
    proxyMock.mockReset();
    proxyMock.mockResolvedValue("http://127.0.0.1:5555");
    vi.unstubAllEnvs();
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "");
  });

  it("passes the options through behind the egress guard proxy on success", async () => {
    const browser = { isConnected: () => true };
    launchMock.mockResolvedValue(browser);
    const options = { headless: true, args: ["--disable-gpu"] };
    await expect(launchChromium(options)).resolves.toBe(browser);
    expect(launchMock).toHaveBeenCalledWith({
      headless: true,
      args: ["--disable-gpu", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      chromiumSandbox: true,
      proxy: { server: "http://127.0.0.1:5555", bypass: "<-loopback>" },
    });
  });

  it.each([
    "--no-proxy-server",
    "--proxy-server=http://x:1",
    "--proxy-bypass-list=*",
    "--proxy-pac-url=http://x/p.pac",
    "--host-resolver-rules=MAP * 127.0.0.1",
    "--host-rules=MAP * 127.0.0.1",
    "--webrtc-ip-handling-policy=default",
    // Chromium は 1 つのダッシュの形も同じ switch として読む（実測: -proxy-server=direct:// は guard を迂回する）
    "-no-proxy-server",
    "-proxy-server=direct://",
    "-proxy-bypass-list=*",
    "-proxy-pac-url=http://x/p.pac",
    "-host-resolver-rules=MAP * 127.0.0.1",
    "-host-rules=MAP * 127.0.0.1",
    "-webrtc-ip-handling-policy=default",
    "-force-webrtc-ip-handling-policy=default",
  ])("refuses the guard-overriding switch %s", async (arg) => {
    await expect(launchChromium({ args: [arg] })).rejects.toThrow(/may not override/);
    expect(launchMock).not.toHaveBeenCalled();
  });

  it.each([true, ["--proxy-server"]])("refuses ignoreDefaultArgs=%j", async (v) => {
    await expect(launchChromium({ ignoreDefaultArgs: v })).rejects.toThrow(/ignoreDefaultArgs/);
    expect(launchMock).not.toHaveBeenCalled();
  });

  describe("browser build (ADR-0058 Amendment 4)", () => {
    it("starts the headless shell by default: no channel, no features switch", async () => {
      launchMock.mockResolvedValue({ isConnected: () => true });
      await launchChromium({ headless: true });
      const opts = launchMock.mock.calls[0]?.[0] as { channel?: string; args: string[] };
      expect(opts.channel).toBeUndefined();
      expect(opts.args.some((a) => a.startsWith("--enable-features"))).toBe(false);
    });

    it("the full build starts channel chromium with NetworkServiceSandbox and the Playwright default CDPScreenshotNewSurface", async () => {
      launchMock.mockResolvedValue({ isConnected: () => true });
      await launchChromium({ headless: true, args: ["--disable-gpu"] }, "full");
      const opts = launchMock.mock.calls[0]?.[0] as {
        channel?: string;
        args: string[];
        chromiumSandbox: boolean;
        proxy: { server: string };
      };
      expect(opts.channel).toBe("chromium");
      expect(opts.chromiumSandbox).toBe(true);
      expect(opts.proxy.server).toBe("http://127.0.0.1:5555");
      const features = opts.args.filter((a) => a.startsWith("--enable-features="));
      // only the last --enable-features wins in Chromium, so there must be exactly one
      expect(features).toEqual(["--enable-features=NetworkServiceSandbox,CDPScreenshotNewSurface"]);
    });

    it("the full build blocks Google traffic: Playwright's disabled list plus AutofillServerCommunication / PreconnectToSearch, and dead endpoints", async () => {
      launchMock.mockResolvedValue({ isConnected: () => true });
      await launchChromium({ args: [] }, "full");
      const opts = launchMock.mock.calls[0]?.[0] as { args: string[] };
      const disabled = opts.args.filter((a) => a.startsWith("--disable-features="));
      expect(disabled).toHaveLength(1);
      const list = (disabled[0] ?? "").slice("--disable-features=".length).split(",");
      for (const f of PLAYWRIGHT_DEFAULT_DISABLED_FEATURES) expect(list).toContain(f);
      expect(list).toContain("AutofillServerCommunication");
      expect(list).toContain("PreconnectToSearch");
      expect(opts.args).toContain("--gaia-url=https://127.0.0.1:9");
      expect(opts.args).toContain("--google-apis-url=https://127.0.0.1:9");
      expect(opts.args).toContain("--component-updater=url-source=https://127.0.0.1:9");
      // the headless shell does not talk to Google while idle (measured), so it gets none of these
      launchMock.mockClear();
      await launchChromium({ args: [] });
      const shell = launchMock.mock.calls[0]?.[0] as { args: string[] };
      expect(shell.args.some((a) => /features|gaia|google-apis|component-updater/.test(a))).toBe(
        false
      );
    });

    it("leaves CDPScreenshotNewSurface out when PLAYWRIGHT_LEGACY_SCREENSHOT is set, as Playwright does", async () => {
      launchMock.mockResolvedValue({ isConnected: () => true });
      vi.stubEnv("PLAYWRIGHT_LEGACY_SCREENSHOT", "1");
      await launchChromium({ args: [] }, "full");
      const opts = launchMock.mock.calls[0]?.[0] as { args: string[] };
      expect(opts.args).toContain("--enable-features=NetworkServiceSandbox");
    });

    it.each([
      "--disable-features=NetworkServiceSandbox",
      "--enable-features=*NetworkServiceSandbox",
      "--enable-features=NetworkServiceInProcess2",
      "--enable-features=Foo",
      "-enable-features=Foo",
      "-disable-features=Foo",
      "--gaia-url=https://accounts.google.com",
      "--google-apis-url=https://www.googleapis.com",
      "--component-updater=url-source=https://update.googleapis.com",
      "-component-updater=url-source=https://update.googleapis.com",
      "--enable-field-trial-config",
      "--force-fieldtrials=*Foo/Bar",
      "--force-fieldtrial-params=Foo.Bar:k/v",
      "-force-fieldtrials=*Foo/Bar",
      "--variations-server-url=https://evil.example",
      "--variations-insecure-server-url=http://evil.example",
      "--google-base-url=https://evil.example",
      "--sync-url=https://evil.example",
    ])(
      "refuses the caller switch %s on both builds (launchChromium alone builds the feature lists)",
      async (arg) => {
        await expect(launchChromium({ args: [arg] })).rejects.toThrow(/may not override/);
        await expect(launchChromium({ args: [arg] }, "full")).rejects.toThrow(/may not override/);
        expect(launchMock).not.toHaveBeenCalled();
      }
    );

    it.each([
      "--browser-subprocess-path=/tmp/x",
      "--renderer-cmd-prefix=/tmp/x",
      "--utility-cmd-prefix=/tmp/x",
      "--gpu-launcher=/tmp/x",
      "-gpu-launcher=/tmp/x",
    ])("refuses the child-process replacing switch %s", async (arg) => {
      await expect(launchChromium({ args: [arg] })).rejects.toThrow(/may not replace/);
      await expect(launchChromium({ args: [arg] }, "full")).rejects.toThrow(/may not replace/);
      expect(launchMock).not.toHaveBeenCalled();
    });

    it("keeps the egress guard and the sandbox on the full build", async () => {
      launchMock.mockResolvedValue({ isConnected: () => true });
      await launchChromium({ args: [] }, "full");
      const opts = launchMock.mock.calls[0]?.[0] as { args: string[] };
      expect(opts.args).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
      await expect(launchChromium({ args: ["--no-sandbox"] }, "full")).rejects.toThrow(/sandbox/);
      await expect(launchChromium({ args: ["--proxy-server=x"] }, "full")).rejects.toThrow(
        /may not override/
      );
    });

    it("callers cannot choose a channel through the options (only the build parameter)", async () => {
      await expect(launchChromium({ channel: "chrome" })).rejects.toThrow(/channel/);
      await expect(launchChromium({ channel: "chromium" }, "full")).rejects.toThrow(/channel/);
      expect(launchMock).not.toHaveBeenCalled();
    });

    it("a missing full build is the fixed BrowserNotInstalledError, never a silent fallback to the shell", async () => {
      launchMock.mockRejectedValue(
        new Error(
          "browserType.launch: Executable doesn't exist at /home/u/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome\nCall log:\n  - npx playwright install"
        )
      );
      const err = await launchChromium({ headless: true }, "full").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BrowserNotInstalledError);
      expect((err as Error).message).toBe(BROWSER_MISSING_MESSAGE);
      expect(launchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("refuses a caller-supplied proxy without launching", async () => {
    await expect(launchChromium({ proxy: { server: "http://evil.example:8080" } })).rejects.toThrow(
      /must not set a proxy/
    );
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("converts a browser-missing failure into BrowserNotInstalledError with the fixed message", async () => {
    launchMock.mockRejectedValue(new Error(RAW_MISSING));
    const err = await launchChromium({ headless: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserNotInstalledError);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(BROWSER_MISSING_MESSAGE);
    expect((err as Error).message).not.toContain("ms-playwright");
    expect((err as Error).message).not.toContain("/home/");
    expect((err as Error).message).not.toContain("Call log");
    // raw text is kept server-side only
    expect(JSON.stringify(warnMock.mock.calls)).toContain("ms-playwright");
  });

  const RAW_OTHER =
    "browserType.launch: Target closed\nBrowser logs:\n<launching> /home/u/.cache/ms-playwright/chromium-1200/chrome --proxy-server=http://127.0.0.1:40607\n" +
    "error while loading shared libraries: libnspr4.so: cannot open shared object file";

  it("converts any other launch failure into BrowserLaunchFailedError (fixed message, cause kept, raw only in the warn log)", async () => {
    const other = new Error(RAW_OTHER);
    launchMock.mockRejectedValue(other);
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect(err).not.toBeInstanceOf(BrowserNotInstalledError);
    expect((err as Error).message).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    expect((err as Error).message).not.toMatch(/home|proxy|libnspr|launching|Browser logs/);
    expect((err as Error).cause).toBe(other);
    expect(JSON.stringify(warnMock.mock.calls)).toContain("libnspr4.so");
  });

  it("does not treat missing host libraries (install-deps) as a missing browser: it is a fixed launch failure", async () => {
    const deps = new Error("Host system is missing dependencies. Run: npx playwright install-deps");
    launchMock.mockRejectedValue(deps);
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect(err).not.toBeInstanceOf(BrowserNotInstalledError);
    expect((err as Error).message).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    expect((err as Error).message).not.toContain("install-deps");
  });

  it("converts a failure to start the egress guard proxy (its message can carry paths / ports)", async () => {
    const proxyError = new Error(
      "listen EADDRINUSE: address already in use /tmp/reftrix/egress.sock"
    );
    proxyMock.mockRejectedValue(proxyError);
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect((err as Error).message).toBe(BROWSER_LAUNCH_FAILED_MESSAGE);
    expect((err as Error).cause).toBe(proxyError);
    expect(JSON.stringify(warnMock.mock.calls)).toContain("egress.sock");
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("the fixed launch-failure message is recognised again (idempotent)", async () => {
    const { isBrowserLaunchFailedError } = await import("../../src/utils/browser-launch-error");
    expect(isBrowserLaunchFailedError(new BrowserLaunchFailedError())).toBe(true);
    expect(isBrowserLaunchFailedError(new Error(BROWSER_LAUNCH_FAILED_MESSAGE))).toBe(true);
    expect(isBrowserLaunchFailedError(new Error("something else"))).toBe(false);
  });
});

describe("launchChromium: the Chromium sandbox (INV-SEC-CHROMIUM-SANDBOX-003)", () => {
  beforeEach(() => {
    launchMock.mockReset();
    warnMock.mockReset();
    proxyMock.mockReset();
    proxyMock.mockResolvedValue("http://127.0.0.1:5555");
    vi.unstubAllEnvs();
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "");
  });

  it("launches with chromiumSandbox: true when the caller says nothing", async () => {
    launchMock.mockResolvedValue({});
    await launchChromium({ headless: true });
    expect(launchMock.mock.calls[0]?.[0].chromiumSandbox).toBe(true);
  });

  it("accepts an explicit chromiumSandbox: true", async () => {
    launchMock.mockResolvedValue({});
    await launchChromium({ chromiumSandbox: true });
    expect(launchMock.mock.calls[0]?.[0].chromiumSandbox).toBe(true);
  });

  it("refuses chromiumSandbox: false from a caller without launching", async () => {
    await expect(launchChromium({ chromiumSandbox: false })).rejects.toThrow(
      /may not turn the Chromium sandbox off/
    );
    expect(launchMock).not.toHaveBeenCalled();
  });

  it.each([
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--disable-seccomp-filter-sandbox",
    "--disable-namespace-sandbox",
    "--single-process",
    "--in-process-gpu",
    "-no-sandbox",
    "-disable-gpu-sandbox",
    "-disable-seccomp-filter-sandbox",
    "-disable-namespace-sandbox",
    "-single-process",
    "-in-process-gpu",
    "--no-sandbox=1",
  ])("refuses the sandbox-disabling switch %s", async (arg) => {
    await expect(launchChromium({ args: ["--disable-gpu", arg] })).rejects.toThrow(
      /may not turn the Chromium sandbox off/
    );
    expect(launchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["executablePath", { executablePath: "/usr/bin/some-other-chrome" }],
    ["env", { env: { PATH: "/usr/bin" } }],
  ])("refuses the %s launch option without launching", async (name, options) => {
    await expect(launchChromium(options)).rejects.toThrow(new RegExp(`may not set ${name}`));
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("converts the Docker-default-seccomp failure text (not rewritten by Playwright)", async () => {
    const raw =
      "browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n" +
      "[1:1:1112/000000.000000:FATAL:zygote_host_impl_linux.cc(132)] No usable sandbox!\n" +
      "Failed to move to new namespace: PID namespaces supported, Network namespace supported, " +
      "but failed: errno = Operation not permitted\nCall log:\n  - <launching> /home/u/.cache/x/chrome";
    launchMock.mockRejectedValue(new Error(raw));
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserSandboxUnavailableError);
    // Playwright が書き換えない版（`No usable sandbox!` が無い）も / also the variant without it
    launchMock.mockRejectedValue(
      new Error("Browser logs:\nFailed to move to new namespace: errno = Operation not permitted")
    );
    await expect(launchChromium()).rejects.toBeInstanceOf(BrowserSandboxUnavailableError);
  });

  it("does not convert the Docker text when the operator opted out", async () => {
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "false");
    const raw = new Error("Failed to move to new namespace: errno = Operation not permitted");
    launchMock.mockRejectedValue(raw);
    // sandbox 用の変換はしない（sandbox を要求していない）。他の起動失敗として固定文言になり、raw は cause に残る
    // Not converted as a sandbox failure (none was requested): a generic fixed launch failure, raw in `cause`
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect(err).not.toBeInstanceOf(BrowserSandboxUnavailableError);
    expect((err as Error).cause).toBe(raw);
  });

  it("still allows --disable-setuid-sandbox (the user-namespace sandbox stays on)", async () => {
    launchMock.mockResolvedValue({});
    await launchChromium({ args: ["--disable-setuid-sandbox"] });
    expect(launchMock).toHaveBeenCalledTimes(1);
  });

  it("an operator opt-out (REFTRIX_CHROMIUM_SANDBOX=false) launches without it and warns every time", async () => {
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "false");
    launchMock.mockResolvedValue({});
    await launchChromium();
    await launchChromium();
    expect(launchMock.mock.calls[0]?.[0].chromiumSandbox).toBe(false);
    expect(launchMock.mock.calls[1]?.[0].chromiumSandbox).toBe(false);
    const warnings = warnMock.mock.calls.filter((c) => String(c[0]).includes("sandbox"));
    expect(warnings).toHaveLength(2);
  });

  it("the opt-out does not let a caller pass --no-sandbox", async () => {
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "false");
    await expect(launchChromium({ args: ["--no-sandbox"] })).rejects.toThrow(
      /may not turn the Chromium sandbox off/
    );
  });

  it.each(["true", "0", "no", "off", "False!", "disabled", " "])(
    "any value other than 'false' (%j) keeps the sandbox on",
    async (value) => {
      vi.stubEnv(CHROMIUM_SANDBOX_ENV, value);
      launchMock.mockResolvedValue({});
      await launchChromium();
      expect(launchMock.mock.calls[0]?.[0].chromiumSandbox).toBe(true);
    }
  );

  it("converts a sandbox start failure into the fixed error without paths (no fallback launch)", async () => {
    const raw =
      "browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n" +
      "Chromium sandboxing failed!\n================================\n" +
      "Call log:\n  - <launching> /home/u/.cache/ms-playwright/chromium-1/chrome --no-first-run";
    launchMock.mockRejectedValue(new Error(raw));
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserSandboxUnavailableError);
    expect((err as Error).message).toBe(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE);
    expect((err as Error).message).not.toContain("/home/");
    expect((err as Error).message).not.toContain("ms-playwright");
    expect((err as Error).message).not.toContain("Call log");
    // never retried without the sandbox / 1 度だけ起動し、sandbox なしの再試行はしない
    expect(launchMock).toHaveBeenCalledTimes(1);
    // raw text stays server-side / raw は server-side log だけ
    expect(JSON.stringify(warnMock.mock.calls)).toContain("ms-playwright");
  });

  it("also recognises Chromium's own 'No usable sandbox!' text", async () => {
    launchMock.mockRejectedValue(new Error("Browser logs:\nNo usable sandbox! Update your kernel"));
    await expect(launchChromium()).rejects.toBeInstanceOf(BrowserSandboxUnavailableError);
  });

  it("names the operator opt-out in the fixed message", () => {
    expect(BROWSER_SANDBOX_UNAVAILABLE_MESSAGE).toContain(CHROMIUM_SANDBOX_ENV);
  });

  it("does not convert a sandbox-looking error when the operator opted out (the sandbox was not requested)", async () => {
    vi.stubEnv(CHROMIUM_SANDBOX_ENV, "false");
    const raw = new Error("Chromium sandboxing failed!");
    launchMock.mockRejectedValue(raw);
    // sandbox 用の変換はしない（sandbox を要求していない）。他の起動失敗として固定文言になり、raw は cause に残る
    // Not converted as a sandbox failure (none was requested): a generic fixed launch failure, raw in `cause`
    const err = await launchChromium().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserLaunchFailedError);
    expect(err).not.toBeInstanceOf(BrowserSandboxUnavailableError);
    expect((err as Error).cause).toBe(raw);
  });
});
