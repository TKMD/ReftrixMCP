// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-SEC-CHROMIUM-SANDBOX-003 — every browser starts with the Chromium sandbox on
 * INV-SEC-CHROMIUM-SANDBOX-003 — 全ブラウザは Chromium の sandbox を有効にして起動する
 *
 * Playwright adds `--no-sandbox` unless `chromiumSandbox` is true, and a caller `--no-sandbox` wins
 * even then (measured). So an untrusted page's JS ran in an unsandboxed renderer (Seccomp 0).
 * Static: no `--no-sandbox` / `chromiumSandbox: false` in src; the sandbox-breaking GPU switches
 * appear nowhere but the GPU-mode defence list. Runtime (Linux, real Chromium): every browser kind
 * the product starts has a renderer with a seccomp filter (Seccomp: 2) and still gets a WebGL
 * context where WebGL is meant to work. No external network: a fake https origin answered by
 * `context.route`.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import ts from "typescript";
import type { Browser, BrowserContext, LaunchOptions } from "playwright";
import type * as LaunchChromiumModule from "../../src/utils/launch-chromium";

// ---------------------------------------------------------------------------
// real-Chromium recorder: wraps the real launchChromium (the wrapper is not replaced)
// ---------------------------------------------------------------------------
const ORIGIN = "https://fixture.reftrix.test";
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>fixture</title></head>
<body><h1>fixed offline page</h1><canvas id="c" width="64" height="64"></canvas>
<div id="gl">pending</div>
<script>
  var gl = document.getElementById("c").getContext("webgl");
  document.getElementById("gl").textContent = gl ? "gl-ok" : "gl-none";
  var dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
  console.log("GLR:" + (gl ? gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : "none"));
  console.log("GL:" + (gl ? "ok" : "none"));
</script></body></html>`;

interface Recorded {
  marker: string;
  args: string[];
  /** 起動したビルド（共有の取り込みブラウザだけが full）/ Build started (only the shared ingest browser is full) */
  build: string;
  sandbox: boolean | undefined;
  /** renderer の Seccomp 値の一覧 / Seccomp values of the renderer processes */
  rendererSeccomp: number[];
  /** GPU process の Seccomp 値 / Seccomp values of the GPU process */
  gpuSeccomp: number[];
  /** utility（NetworkService など）の Seccomp 値 / Seccomp values of the utility processes (NetworkService, ...) */
  utilitySeccomp: number[];
  gl: string[];
}

const recorded = vi.hoisted(() => ({ list: [] as unknown[] })) as { list: unknown[] };

interface SeccompByType {
  renderer: number[];
  gpu: number[];
  utility: number[];
}

function descendantsSeccomp(marker: string): SeccompByType {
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
  const out: SeccompByType = { renderer: [], gpu: [], utility: [] };
  if (!root) return out;
  const all: number[] = [];
  const walk = (pid: number): void => {
    for (const child of kids.get(pid) ?? []) {
      all.push(child);
      walk(child);
    }
  };
  walk(Number(root[0]));
  for (const pid of all) {
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const bucket = cmd.includes("--type=renderer")
        ? out.renderer
        : cmd.includes("--type=gpu-process")
          ? out.gpu
          : cmd.includes("--type=utility")
            ? out.utility
            : null;
      if (bucket === null) continue;
      const m = /Seccomp:\s+(\d)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
      if (m) bucket.push(Number(m[1]));
    } catch {
      /* the process went away */
    }
  }
  return out;
}

vi.mock("../../src/utils/launch-chromium", async (importOriginal) => {
  const actual = await importOriginal<typeof LaunchChromiumModule>();
  return {
    ...actual,
    launchChromium: async (
      options?: LaunchOptions,
      build: "headless-shell" | "full" = "headless-shell"
    ): Promise<Browser> => {
      const marker = `--reftrix-test-marker=${randomUUID()}`;
      const browser = await actual.launchChromium(
        {
          ...options,
          args: [...(options?.args ?? []), marker],
        },
        build
      );
      const rec: Recorded = {
        marker,
        build,
        args: [...(options?.args ?? [])],
        sandbox: options?.chromiumSandbox,
        rendererSeccomp: [],
        gpuSeccomp: [],
        utilitySeccomp: [],
        gl: [],
      };
      recorded.list.push(rec);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = (async (...a: Parameters<Browser["newContext"]>) => {
        const context: BrowserContext = await newContext(...a);
        await context.route(`${ORIGIN}/**`, (route) => {
          // ページを開いている最中（browser が生きている間）に sandbox を確かめる
          if (process.platform === "linux") {
            const seccomp = descendantsSeccomp(marker);
            rec.rendererSeccomp = seccomp.renderer;
            rec.gpuSeccomp = seccomp.gpu;
            rec.utilitySeccomp = seccomp.utility;
          }
          return route.fulfill({ status: 200, contentType: "text/html", body: PAGE_HTML });
        });
        context.on("page", (page) =>
          page.on("console", (msg) => {
            // GLR: the WebGL renderer, recorded to decide the expected GPU-process seccomp
            if (msg.text().startsWith("GLR:")) {
              rec.gl.push(msg.text());
              return;
            }
            if (!msg.text().startsWith("GL:")) return;
            rec.gl.push(msg.text());
            // GL の context を要求した後に GPU process の sandbox を見る（hardware GL の GPU process は
            // context ができてから sandbox された状態になる。ナビゲーションの時点では未確定）
            // Read the GPU process after the page asked for a GL context (the hardware-GL GPU process is
            // only in its sandboxed state once a context exists; at navigation time it is not settled)
            if (process.platform === "linux") {
              const seccomp = descendantsSeccomp(marker);
              rec.gpuSeccomp = seccomp.gpu;
              rec.utilitySeccomp = seccomp.utility;
            }
          })
        );
        return context;
      }) as Browser["newContext"];
      return browser;
    },
  };
});

const SRC_ROOT = path.resolve(__dirname, "../../src");

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTs(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

describe("INV-SEC-CHROMIUM-SANDBOX-003 (static)", () => {
  const files = listTs(SRC_ROOT);
  const literalsIn = (file: string): string[] => {
    const sf = ts.createSourceFile(
      file,
      fs.readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n)) out.push(n.text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };
  const rel = (f: string): string => path.relative(SRC_ROOT, f);

  it("scans files (non-vacuous) and the wrapper sets chromiumSandbox", () => {
    expect(files.length).toBeGreaterThan(50);
    const wrapper = fs.readFileSync(path.join(SRC_ROOT, "utils/launch-chromium.ts"), "utf8");
    expect(wrapper).toMatch(/chromiumSandbox:\s*sandbox/);
    expect(wrapper).toContain("SANDBOX_DISABLING_ARG");
  });

  it("no string literal --no-sandbox (or another sandbox-disabling switch) in src", () => {
    const offenders = files.flatMap((f) =>
      literalsIn(f)
        .filter((lit) =>
          /^-{1,2}(no-sandbox|disable-gpu-sandbox|disable-seccomp-filter-sandbox|disable-namespace-sandbox|single-process|in-process-gpu)\b/.test(
            lit
          )
        )
        .map((lit) => `${rel(f)}: ${lit}`)
    );
    expect(offenders).toEqual([]);
  });

  it("no `chromiumSandbox: false` property in src", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const sf = ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (
          ts.isPropertyAssignment(n) &&
          n.name.getText(sf) === "chromiumSandbox" &&
          n.initializer.kind === ts.SyntaxKind.FalseKeyword
        ) {
          offenders.push(rel(f));
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(offenders).toEqual([]);
  });

  it("the WebGL-free browsers all use NO_WEBGL_SANDBOXED_ARGS (GPU process sandbox, SEC M-2)", () => {
    const callers = [
      "services/design/reproduction-render.service.ts",
      "services/quality/playwright-axe.service.ts",
      "tools/motion/detect.tool.ts",
      "services/page-ingest-adapter.ts",
    ];
    for (const rel of callers) {
      expect(fs.readFileSync(path.join(SRC_ROOT, rel), "utf8"), rel).toContain(
        "NO_WEBGL_SANDBOXED_ARGS"
      );
    }
  });

  it("--disable-setuid-sandbox (a measured no-op) appears nowhere in src outside comments", () => {
    const offenders = files.flatMap((f) =>
      literalsIn(f)
        .filter((lit) => lit === "--disable-setuid-sandbox")
        .map((lit) => `${rel(f)}: ${lit}`)
    );
    expect(offenders).toEqual([]);
  });

  it("--gpu-sandbox-start-early and --ignore-gpu-blocklist appear nowhere in src (strings)", () => {
    const offenders = files.flatMap((f) =>
      literalsIn(f)
        .filter((lit) => /^-{1,2}(gpu-sandbox-start-early|ignore-gpu-blocklist)$/.test(lit))
        .map((lit) => `${rel(f)}: ${lit}`)
    );
    expect(offenders).toEqual([]);
  });
});

const linux = process.platform === "linux";

describe.runIf(linux)("INV-SEC-CHROMIUM-SANDBOX-003 (real Chromium, every browser kind)", () => {
  beforeEach(() => {
    recorded.list.length = 0;
    vi.stubEnv("REFTRIX_CHROMIUM_SANDBOX", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const last = (): Recorded => recorded.list[recorded.list.length - 1] as Recorded;

  /**
   * GPU を使う引数（`--use-angle=gl`）のブラウザの GPU process の期待値は、実際に描いたレンダラーで決める
   * （`gpuSeccompFromRenderer`）。hardware GL なら 2（RTX 3060 で実測）、SwiftShader なら 0（GPU のない container、
   * `/dev/dri` だけの container、GitHub の runner で実測。SwiftShader は JIT のため sandbox の外の GPU process が要る）。
   * 使える NVIDIA の GPU（空き 2048MB 以上）がある host では、hardware で描くことも求める。device ファイルの有無は
   * REQUIRE のテストの WebGL の状態の分岐だけに使う。
   * The expected GPU-process seccomp of a browser started with the GPU args (`--use-angle=gl`) comes from the renderer
   * that actually drew (`gpuSeccompFromRenderer`): 2 for hardware GL (measured, RTX 3060), 0 for SwiftShader (measured
   * in a GPU-less container, a container with only `/dev/dri` and on GitHub's runner; SwiftShader's JIT needs an
   * unsandboxed GPU process). On a host with a usable NVIDIA GPU (>= 2048 MB free) hardware drawing is required too.
   * Device files are used only for the REQUIRE test's WebGL-status branch.
   */
  const NVIDIA_DEVICE = fs.existsSync("/dev/nvidiactl");
  const ANY_GPU_DEVICE = NVIDIA_DEVICE || fs.existsSync("/dev/dri");
  /**
   * The shared browser's plan picks the hardware-GL args only when nvidia-smi is absent (ENOENT), as the product's
   * `queryVramDetailed()` does; any other spawn error is "cannot judge" there, so it is not treated as absent here.
   */
  const NO_NVIDIA_SMI =
    (
      spawnSync("nvidia-smi", ["-L"], { stdio: "ignore", timeout: 5_000 }).error as
        | NodeJS.ErrnoException
        | undefined
    )?.code === "ENOENT";
  /**
   * WebGL を実際に描画したレンダラーで期待値を決める: SwiftShader なら 0（JIT のため sandbox の外の GPU process が
   * 要る）、それ以外（hardware）なら 2。device ファイルの有無では決めない（GitHub の runner は /dev/dri があるのに
   * 使える GPU が無く SwiftShader になる。2026-12-04 の OSS CI で確認）。
   * Decide from the renderer that actually drew WebGL: SwiftShader means 0 (its JIT needs an unsandboxed GPU process),
   * anything else (hardware) means 2. Device files do not decide it (GitHub's runner has /dev/dri but no usable GPU
   * and draws with SwiftShader; seen on the OSS CI, 2026-12-04).
   */
  async function gpuSeccompFromRenderer(rec: Recorded, requireHardware = false): Promise<0 | 2> {
    const { SOFTWARE_RENDERER_RE } = await import("../../src/services/motion/live-motion-capture");
    const renderer = rec.gl.find((g) => g.startsWith("GLR:"))?.slice("GLR:".length) ?? "";
    expect(renderer, "the page must report its WebGL renderer").not.toBe("");
    expect(renderer, "a GL browser must get a WebGL context").not.toBe("none");
    // A masked renderer ("WebKit WebGL": no WEBGL_debug_renderer_info) cannot be classified.
    expect(renderer, "the unmasked WebGL renderer must be readable").not.toMatch(/^WebKit WebGL$/);
    if (!SOFTWARE_RENDERER_RE.test(renderer)) return 2;
    // A software renderer other than SwiftShader (llvmpipe, ...) is unmeasured: fail with the reason.
    expect(renderer, "only SwiftShader is measured among software renderers").toMatch(
      /swiftshader/i
    );
    expect(
      requireHardware,
      `a GL browser on a host with a usable NVIDIA GPU must draw on hardware, got ${renderer}`
    ).toBe(false);
    return 0;
  }

  /**
   * GPU process と NetworkService（utility）の seccomp（SEC M-2、ADR-0058 Measurements）。GPU process は
   * hardware GL（`--use-angle=gl` を GPU のある host で）・WebGL 無効のブラウザ・REQUIRE の起動で 2、software GL
   * （引数なし・`--disable-gpu`・GPU の無い host の `--use-angle=gl`）で 0。
   * utility（NetworkService）は full の共有の取り込みブラウザで 2、headless shell の全ブラウザで 0。実測を固定して
   * （GPU process は host の GPU の有無ごと）、Chromium の更新などで変わったら気づけるようにする。変わったら ADR-0058 の Measurements と docs を更新すること。
   * GPU-process and NetworkService (utility) seccomp (SEC M-2, ADR-0058 Measurements): the GPU process is 2
   * under hardware GL (`--use-angle=gl` on a host with a GPU), in the WebGL-disabled browser and under REQUIRE,
   * 0 under software GL (`--use-angle=gl` on a GPU-less host, no args,
   * `--disable-gpu`); the utility process (NetworkService) is 2 in the full-build shared ingest browser and 0 in
   * every headless-shell browser. Pinned to what is measured (the GPU process per renderer that drew WebGL) so a change
   * (a Chromium update, ...) is noticed; when it changes,
   * update ADR-0058 Measurements and the docs.
   */
  function expectNonRendererSeccomp(
    rec: Recorded,
    expectedGpu: 0 | 2,
    build: "full" | "headless-shell"
  ): void {
    expect(rec.build).toBe(build);
    expect(rec.gpuSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.gpuSeccomp) expect(v).toBe(expectedGpu);
    expect(rec.utilitySeccomp.length).toBeGreaterThanOrEqual(1);
    // ADR-0058 Amendment 4: the shared ingest browser runs full Chromium with NetworkServiceSandbox, so its
    // NetworkService (utility) is Seccomp 2; every other browser (headless shell) stays at 0.
    const expectedUtility = build === "full" ? 2 : 0;
    for (const v of rec.utilitySeccomp) expect(v).toBe(expectedUtility);
  }

  it("the shared ingest browser with the GPU off (VRAM threshold at its maximum) is sandboxed and ingests a fixed offline page", async () => {
    // 共有ブラウザは空き VRAM で起動引数を決める（ADR-0058 Amendment 2）。ここでは閾値を上限にして今の引数に固定する
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "65536");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/shared`,
      respectRobotsTxt: false,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    expect(result.html).toContain("fixed offline page");
    const rec = last();
    expect(rec.args).toContain("--disable-gpu");
    expect(rec.args).not.toContain("--gpu-sandbox-start-early");
    expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    // --disable-gpu のブラウザでも WebGL (software) は取れる / software WebGL still works
    expect(result.html).toContain("gl-ok");
    expectNonRendererSeccomp(rec, 0, "full");
    await pageIngestAdapter.close();
  }, 60_000);

  it("REFTRIX_SHARED_BROWSER_BUILD=headless-shell (operator opt-out): the shared ingest browser is the headless shell, NetworkService is 0 (documented trade-off), renderer stays 2", async () => {
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "65536");
    vi.stubEnv("REFTRIX_SHARED_BROWSER_BUILD", "headless-shell");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/shared-shell-optout`,
      respectRobotsTxt: false,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expectNonRendererSeccomp(rec, 0, "headless-shell");
    await pageIngestAdapter.close();
  }, 60_000);

  /**
   * 共有ブラウザの hardware GL（ADR-0058 Amendment 2）: GPU のある host では GPU process も sandbox（Seccomp 2）され、
   * WebGL は hardware（featureStatus.webgl === "enabled"）。GPU が無い host ではこの 2 つは確かめられないので、
   * 理由を付けて skip する（黙って通さない）。
   * The shared browser under hardware GL: on a GPU host the GPU process is sandboxed too (Seccomp 2) and WebGL is
   * hardware. Without a GPU neither can be asserted, so the test skips with a reason (it never passes silently).
   */
  async function gpuAvailable(): Promise<boolean> {
    const { queryVramDetailed } = await import("../../src/services/vision/vram-utils");
    const r = await queryVramDetailed();
    return r.status === "ok" && r.info.freeMb >= 2_048;
  }

  it("the shared ingest browser by default gets a sandboxed GPU process under hardware GL where a GPU is present", async (ctx) => {
    if (!(await gpuAvailable())) ctx.skip("no NVIDIA GPU with >= 2048 MB free VRAM on this host");
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "");
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const { readWebglStatus } = await import("../../src/services/shared-browser-manager");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/shared-gpu`,
      respectRobotsTxt: false,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    expect(rec.args).toContain("--use-angle=gl");
    expect(rec.args).not.toContain("--disable-gpu");
    expect(rec.args).not.toContain("--gpu-sandbox-failures-fatal");
    expect(rec.args).not.toContain("--gpu-sandbox-start-early");
    expect(rec.args).not.toContain("--ignore-gpu-blocklist");
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expect(result.html).toContain("gl-ok");
    expectNonRendererSeccomp(rec, 2, "full");
    const shared = await pageIngestAdapter.getSharedBrowser();
    expect(await readWebglStatus(shared)).toBe("enabled");
    await pageIngestAdapter.close();
  }, 60_000);

  /**
   * nvidia-smi の無い host の既定（ADR-0058 Amendment 2 / 6）: 計画は hardware GL の引数を選ぶ。使える GPU が無ければ
   * SwiftShader に落ちて GPU process は 0、WebGL は software（残るリスク「GPU のない host は sandbox されないまま」）。
   * renderer と NetworkService（full）は 2。GPU process と WebGL の状態はレンダラーで決めて固定する。
   * The default on a host without nvidia-smi (ADR-0058 Amendment 2 / 6): the plan picks the hardware-GL args; without
   * a usable GPU it falls back to SwiftShader, GPU process 0, software WebGL (the remaining risk "a GPU-less host stays
   * unsandboxed"). Renderer and NetworkService (full) are 2. The GPU process and the WebGL status are pinned by renderer.
   */
  it.runIf(NO_NVIDIA_SMI)(
    "without nvidia-smi the default shared ingest browser starts with the hardware-GL args; its GPU process is sandboxed exactly when WebGL is drawn on hardware (SwiftShader: not, documented)",
    async () => {
      vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "");
      vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "");
      const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
      const { readWebglStatus } = await import("../../src/services/shared-browser-manager");
      const result = await pageIngestAdapter.ingest({
        url: `${ORIGIN}/shared-gpuless`,
        respectRobotsTxt: false,
        timeout: 30_000,
      });
      expect(result.success).toBe(true);
      const rec = last();
      // The plan still picks hardware GL (no nvidia-smi), so a regression to `--disable-gpu` is caught here.
      expect(rec.args).toContain("--use-angle=gl");
      expect(rec.args).not.toContain("--disable-gpu");
      expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
      for (const v of rec.rendererSeccomp) expect(v).toBe(2);
      expect(result.html).toContain("gl-ok");
      const expectedGpu = await gpuSeccompFromRenderer(rec);
      expectNonRendererSeccomp(rec, expectedGpu, "full");
      const status = await readWebglStatus(await pageIngestAdapter.getSharedBrowser());
      expect(status).toBe(expectedGpu === 0 ? "unavailable_software" : "enabled");
      await pageIngestAdapter.close();
    },
    60_000
  );

  /**
   * fail-closed（REFTRIX_REQUIRE_GPU_SANDBOX=true）は GPU のある host でも無い host（CI）でも走らせる。GPU process は
   * どちらでも Seccomp 2（sandbox の内）。WebGL は GPU のある host で hardware（featureStatus.webgl === "enabled"）、
   * NVIDIA の device も /dev/dri も無い host では hardware にならない（WebGL が消える）。それ以外（AMD / Intel など
   * 未測定の GPU）は GPU process の Seccomp だけを確かめる。
   * Fail-closed runs on a GPU host and a GPU-less host (CI) alike: the GPU process is Seccomp 2 either way. WebGL is hardware
   * where an NVIDIA device exists, and not hardware where neither an NVIDIA device nor /dev/dri exists (WebGL disappears);
   * other (unmeasured) GPUs assert only the GPU-process Seccomp.
   */
  it("REFTRIX_REQUIRE_GPU_SANDBOX=true starts the shared browser with --gpu-sandbox-failures-fatal and a sandboxed GPU process on any host", async () => {
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "true");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const { readWebglStatus } = await import("../../src/services/shared-browser-manager");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/shared-gpu-fatal`,
      respectRobotsTxt: false,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    expect(rec.args).toContain("--gpu-sandbox-failures-fatal");
    expect(rec.args).toContain("--use-angle=gl");
    expect(rec.args).not.toContain("--disable-gpu");
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expectNonRendererSeccomp(rec, 2, "full");
    const status = await readWebglStatus(await pageIngestAdapter.getSharedBrowser());
    const nvidia = NVIDIA_DEVICE;
    const anyGpu = ANY_GPU_DEVICE;
    if (nvidia) {
      // GPU があっても VRAM が尽きていれば GPU process は起動できず、fatal で WebGL が消える（disabled_off）。
      // どちらでも sandbox は保たれる（上の Seccomp 2）。WebGL の有無は host の VRAM の状態で決まる。
      // With a GPU but exhausted VRAM the GPU process cannot start and fatal turns WebGL off (disabled_off);
      // either way the sandbox holds (Seccomp 2 above). Whether WebGL is on depends on the host's free VRAM.
      expect(["enabled", "disabled_off"]).toContain(status);
      expect(result.html).toContain(status === "enabled" ? "gl-ok" : "gl-none");
    } else if (!anyGpu) {
      expect(status).not.toBe("enabled");
      expect(result.html).toContain("gl-none");
    }
    await pageIngestAdapter.close();
  }, 60_000);

  it("REFTRIX_REQUIRE_GPU_SANDBOX=true + the VRAM hard cap: the browser recreated after the degrade has a sandboxed GPU process (Seccomp 2) on any host", async () => {
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "true");
    const { SharedBrowserManager } = await import("../../src/services/shared-browser-manager");
    let sample = { usedMb: 100, totalMb: 16_000, freeMb: 8_000, gpuUtilizationPercent: 0 };
    const manager = new SharedBrowserManager({
      queryVram: async () => ({ status: "ok", info: sample }),
      // VRAM の guard は WebGL が hardware の（`enabled` の）ブラウザだけに掛かる。GPU の無い host では REQUIRE の
      // ブラウザの WebGL は `disabled_off` で guard の外になり、縮退が起きない（製品の挙動として正しい: GPU を使って
      // いない）。縮退後の作り直しの sandbox をどの host でも実プロセスで確かめるため、判定だけを `enabled` に固定する
      // The VRAM guard only covers a browser whose WebGL is hardware (`enabled`). On a GPU-less host the REQUIRE
      // browser's WebGL is `disabled_off`, so it is outside the guard and never degrades (correct: it uses no GPU).
      // Pin only that status so the recreated browser's sandbox is checked on real processes on any host
      readWebglStatus: async () => "enabled",
    });
    try {
      const first = await manager.acquireContext();
      await first.release();
      const hardware = last();
      expect(hardware.args).toContain("--gpu-sandbox-failures-fatal");
      // hard cap: 空きが critical 未満で、増加がこのブラウザの分（>= 1 ページの上限）
      sample = { usedMb: 9_000, totalMb: 16_000, freeMb: 100, gpuUtilizationPercent: 0 };
      await new Promise((r) => setTimeout(r, 5_100)); // 標本が古くなる（既定 5 秒）
      const second = await manager.acquireContext();
      const page = await second.context.newPage();
      await page.goto(`${ORIGIN}/require-degraded`);
      const rec = last();
      expect(rec).not.toBe(hardware);
      // 縮退後も GPU process は sandbox の中: --disable-gpu だけの SwiftShader（Seccomp 0）に落とさない
      expect(rec.args).toContain("--disable-software-rasterizer");
      expect(rec.args).toContain("--gpu-sandbox-failures-fatal");
      expect(rec.args).toContain("--disable-webgl");
      for (const v of rec.rendererSeccomp) expect(v).toBe(2);
      expectNonRendererSeccomp(rec, 2, "full");
      await second.release();
    } finally {
      await manager.close();
    }
  }, 90_000);

  /**
   * ADR-0058 Amendment 7: `REFTRIX_SOFTWARE_WEBGL=off` の共有の取り込みブラウザは、どの host でも GPU process が
   * sandbox の中（Seccomp 2）。hardware の WebGL が得られる host では hardware のまま（`enabled`）、得られない host
   * （GPU なし・SwiftShader）では WebGL を切って作り直す（`disabled_off`）。GPU の無い CI でも作り直しの経路が走る。
   * ADR-0058 Amendment 7: under `REFTRIX_SOFTWARE_WEBGL=off` the shared ingest browser's GPU process is sandboxed
   * (Seccomp 2) on every host: hardware WebGL stays (`enabled`) where available; elsewhere (no GPU, SwiftShader) the
   * browser is relaunched with WebGL off (`disabled_off`). The relaunch path runs on GPU-less CI.
   */
  it("REFTRIX_SOFTWARE_WEBGL=off: the shared ingest browser's GPU process is sandboxed on any host", async () => {
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "");
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "");
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const { readWebglStatus } = await import("../../src/services/shared-browser-manager");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/software-webgl-off`,
      respectRobotsTxt: false,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expectNonRendererSeccomp(rec, 2, "full");
    const status = await readWebglStatus(await pageIngestAdapter.getSharedBrowser());
    expect(["enabled", "disabled_off"]).toContain(status);
    // SwiftShader への途中の切り替えを禁じる引数は、hardware の計画にも fallback にも付く（SEC M-1 on #372）
    // The arg that forbids a later switch to SwiftShader is on both the hardware plan and the fallback
    expect(rec.args).toContain("--disable-software-rasterizer");
    // 使える NVIDIA の GPU がある host では、その引数があっても hardware の WebGL のまま
    // On a host with a usable NVIDIA GPU, hardware WebGL stays with that arg
    if (await gpuAvailable()) expect(status).toBe("enabled");
    if (status === "disabled_off") {
      expect(rec.args).toContain("--disable-software-rasterizer");
      expect(rec.args).toContain("--gpu-sandbox-failures-fatal");
      expect(result.html).toContain("gl-none");
    } else {
      expect(rec.args).toContain("--use-angle=gl");
      expect(result.html).toContain("gl-ok");
    }
    await pageIngestAdapter.close();
  }, 90_000);

  it("REFTRIX_SOFTWARE_WEBGL=off: a launch reported as software WebGL is closed and relaunched with WebGL off and a sandboxed GPU process (any host)", async () => {
    vi.stubEnv("SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB", "");
    vi.stubEnv("REFTRIX_REQUIRE_GPU_SANDBOX", "");
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    const { SharedBrowserManager } = await import("../../src/services/shared-browser-manager");
    // GPU のある host でも作り直しの経路を実プロセスで走らせるため、最初の判定だけ software と報告させる
    // Report software for the first read only, so the relaunch path runs on real processes on a GPU host too
    let reads = 0;
    const manager = new SharedBrowserManager({
      queryVram: async () => ({ status: "no_nvidia_smi" }),
      readWebglStatus: async () => (reads++ === 0 ? "unavailable_software" : "disabled_off"),
    });
    try {
      const before = recorded.list.length;
      const lease = await manager.acquireContext();
      const page = await lease.context.newPage();
      await page.goto(`${ORIGIN}/software-webgl-relaunch`);
      const rec = last();
      // 2 回起動する: hardware GL の引数（捨てる）と、WebGL を切った作り直し / two launches: the hardware-GL one (thrown away) and the WebGL-off relaunch
      expect(recorded.list.length - before).toBe(2);
      expect((recorded.list[before] as Recorded).args).toContain("--use-angle=gl");
      expect(rec.args).toContain("--disable-webgl");
      expect(rec.args).toContain("--disable-software-rasterizer");
      expect(rec.args).toContain("--gpu-sandbox-failures-fatal");
      expect(rec.args).not.toContain("--use-angle=gl");
      for (const v of rec.rendererSeccomp) expect(v).toBe(2);
      expectNonRendererSeccomp(rec, 2, "full");
      await lease.release();
    } finally {
      await manager.close();
    }
  }, 90_000);

  it("the enableGPU dedicated browser is sandboxed and gets a WebGL context", async () => {
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/gpu`,
      respectRobotsTxt: false,
      enableGPU: true,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    expect(rec.args).toContain("--use-angle=gl");
    expect(rec.args).not.toContain("--disable-gpu");
    expect(rec.args).not.toContain("--use-angle=swiftshader");
    expect(rec.args).not.toContain("--ignore-gpu-blocklist");
    expect(rec.args).not.toContain("--gpu-sandbox-start-early");
    expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expect(result.html).toContain("gl-ok");
    expect(rec.gl).toContain("GL:ok");
    expectNonRendererSeccomp(
      rec,
      await gpuSeccompFromRenderer(rec, await gpuAvailable()),
      "headless-shell"
    );
  }, 60_000);

  it("the WebGL-disabled dedicated browser is sandboxed and ingests", async () => {
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/nogl`,
      respectRobotsTxt: false,
      disableWebGL: true,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    const rec = last();
    expect(rec.args).toContain("--disable-webgl");
    expect(rec.args).toContain("--gpu-sandbox-failures-fatal");
    expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expect(result.html).toContain("gl-none");
    expectNonRendererSeccomp(rec, 2, "headless-shell");
  }, 60_000);

  it("the WebGL animation detection browser is sandboxed and gets a WebGL context", async () => {
    const { executeWebGLAnimationDetection } =
      await import("../../src/tools/page/handlers/webgl-animation-handler");
    await executeWebGLAnimationDetection(`${ORIGIN}/webgl`, true, { timeout_ms: 30_000 }, {
      saveToDb: false,
    } as never);
    const rec = last();
    expect(rec.args).toContain("--enable-webgl");
    // Host-independent: a regression that drops the GPU args is caught even where the GPU process is 0.
    expect(rec.args).toContain("--use-angle=gl");
    expect(rec.args).not.toContain("--disable-gpu");
    expect(rec.args).not.toContain("--use-angle=swiftshader");
    expect(rec.args).not.toContain("--ignore-gpu-blocklist");
    expect(rec.args).not.toContain("--gpu-sandbox-start-early");
    expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expect(rec.gl).toContain("GL:ok");
    expectNonRendererSeccomp(
      rec,
      await gpuSeccompFromRenderer(rec, await gpuAvailable()),
      "headless-shell"
    );
  }, 60_000);

  /**
   * WebGL が要らないブラウザ（SEC M-2 の対応）: `--disable-software-rasterizer --gpu-sandbox-failures-fatal` で
   * GPU process が sandbox される（Seccomp 2）。`--disable-webgl` 単独では 0 のまま（ADR-0058 の誤帰属の訂正）。
   * WebGL-free browsers (SEC M-2): the pair puts the GPU process under seccomp (2); `--disable-webgl` alone
   * leaves it at 0 (corrects the ADR-0058 misattribution).
   */
  async function gpuOf(args: string[]): Promise<Recorded> {
    const { launchChromium } = await import("../../src/utils/launch-chromium");
    const browser = await launchChromium({ args });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/nowebgl`);
      await page.waitForFunction(() => document.getElementById("gl")?.textContent !== "pending");
      await page.screenshot();
      const rec = last();
      const seccomp = descendantsSeccomp(rec.marker);
      rec.gpuSeccomp = seccomp.gpu;
      rec.rendererSeccomp = seccomp.renderer;
      return rec;
    } finally {
      await browser.close();
    }
  }

  /**
   * ADR-0058 Amendment 7: `REFTRIX_SOFTWARE_WEBGL=off` の下では `launchChromium()` が全ブラウザに
   * `--disable-software-rasterizer --gpu-sandbox-failures-fatal` を足す（呼び出し元の引数には現れないので、結果の
   * Seccomp と WebGL で確かめる。引数そのものは tests/utils/software-webgl-policy.test.ts）。GPU process はどの
   * host でも sandbox の中。使える GPU がある host の GL ブラウザは WebGL のまま、それ以外は WebGL なし。
   * ADR-0058 Amendment 7: under `REFTRIX_SOFTWARE_WEBGL=off`, `launchChromium()` adds the pair to every browser
   * (not visible in the caller args, so the outcome is checked by Seccomp and WebGL; the args themselves in
   * tests/utils/software-webgl-policy.test.ts). The GPU process is sandboxed on every host; GL browsers keep WebGL
   * where a usable GPU exists, others have none.
   */
  async function expectDedicatedOffBrowser(rec: Recorded): Promise<void> {
    expect(rec.args).toContain("--use-angle=gl");
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expectNonRendererSeccomp(rec, 2, "headless-shell");
    if (await gpuAvailable()) expect(rec.gl).toContain("GL:ok");
    else if (!ANY_GPU_DEVICE) expect(rec.gl).toContain("GL:none");
  }

  it("REFTRIX_SOFTWARE_WEBGL=off: the enableGPU dedicated browser's GPU process is sandboxed on any host", async () => {
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    const { pageIngestAdapter } = await import("../../src/services/page-ingest-adapter");
    const result = await pageIngestAdapter.ingest({
      url: `${ORIGIN}/gpu-off`,
      respectRobotsTxt: false,
      enableGPU: true,
      timeout: 30_000,
    });
    expect(result.success).toBe(true);
    await expectDedicatedOffBrowser(last());
  }, 60_000);

  it("REFTRIX_SOFTWARE_WEBGL=off: the WebGL animation detection browser's GPU process is sandboxed on any host", async () => {
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    const { executeWebGLAnimationDetection } =
      await import("../../src/tools/page/handlers/webgl-animation-handler");
    await executeWebGLAnimationDetection(`${ORIGIN}/webgl-off`, true, { timeout_ms: 30_000 }, {
      saveToDb: false,
    } as never);
    const rec = last();
    expect(rec.args).toContain("--enable-webgl");
    await expectDedicatedOffBrowser(rec);
  }, 60_000);

  it("REFTRIX_SOFTWARE_WEBGL=off: a plain launch (no GPU args) and the live-motion GPU-mode args get a sandboxed GPU process on any host", async () => {
    vi.stubEnv("REFTRIX_SOFTWARE_WEBGL", "off");
    const { LIVE_MOTION_GPU_LAUNCH_ARGS } =
      await import("../../src/services/motion/live-motion-gpu-probe");
    for (const args of [[], [...LIVE_MOTION_GPU_LAUNCH_ARGS]]) {
      const rec = await gpuOf(args);
      expect(rec.gpuSeccomp.length, args.join(" ")).toBeGreaterThanOrEqual(1);
      for (const v of rec.gpuSeccomp) expect(v).toBe(2);
      for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    }
  }, 90_000);

  it("NO_WEBGL_SANDBOXED_ARGS: renderer 2, GPU process 2, no WebGL, screenshot works", async () => {
    const { NO_WEBGL_SANDBOXED_ARGS } = await import("../../src/utils/gpu-browser-args");
    expect([...NO_WEBGL_SANDBOXED_ARGS]).toEqual([
      "--disable-software-rasterizer",
      "--gpu-sandbox-failures-fatal",
    ]);
    const rec = await gpuOf([...NO_WEBGL_SANDBOXED_ARGS]);
    for (const v of rec.rendererSeccomp) expect(v).toBe(2);
    expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
    expect(rec.gpuSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.gpuSeccomp) expect(v).toBe(2);
    expect(rec.gl).toContain("GL:none");
  }, 60_000);

  it("--disable-webgl alone does NOT sandbox the GPU process (Seccomp 0): the sandbox comes from the pair", async () => {
    const rec = await gpuOf(["--disable-webgl"]);
    expect(rec.gpuSeccomp.length).toBeGreaterThanOrEqual(1);
    for (const v of rec.gpuSeccomp) expect(v).toBe(0);
  }, 60_000);

  it("renderCandidate (design.verify_reproduction) renders the same PNG with the sandboxed GPU process", async () => {
    const { renderCandidate } =
      await import("../../src/services/design/reproduction-render.service");
    const { launchChromium } = await import("../../src/utils/launch-chromium");
    const input = {
      html: '<div class="a"><h1>Hello</h1><p>Body text</p><svg width="40" height="40"><circle cx="20" cy="20" r="15" fill="teal"/></svg></div>',
      css: ".a{padding:20px;background:linear-gradient(135deg,#fde,#def);backdrop-filter:blur(4px);transform:perspective(200px) rotateX(10deg);border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.3)}h1{font:700 28px sans-serif;filter:drop-shadow(2px 2px 2px #888)}",
      width: 480,
      height: 240,
    };
    const baseline = await renderCandidate(input, { launch: () => launchChromium() });
    const sandboxed = await renderCandidate(input);
    expect(sandboxed.png.length).toBeGreaterThan(100);
    expect(sandboxed.png.equals(baseline.png)).toBe(true);
    // 既定の launch は GPU sandbox の引数を渡す / the default launch passes the GPU sandbox args
    expect(last().args).toEqual(["--disable-software-rasterizer", "--gpu-sandbox-failures-fatal"]);
  }, 90_000);

  it.each([
    ["no options", undefined],
    [
      "a generic caller's args (the former --no-sandbox callers)",
      { args: ["--disable-dev-shm-usage"] },
    ],
  ])(
    "a plain launchChromium with %s is sandboxed",
    async (_name, options) => {
      const { launchChromium } = await import("../../src/utils/launch-chromium");
      const browser = await launchChromium(options);
      try {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(`${ORIGIN}/plain`);
        const rec = last();
        expect(rec.rendererSeccomp.length).toBeGreaterThanOrEqual(1);
        for (const v of rec.rendererSeccomp) expect(v).toBe(2);
        expectNonRendererSeccomp(rec, 0, "headless-shell");
      } finally {
        await browser.close();
      }
    },
    60_000
  );

  /**
   * Chromium は `-switch` を `--switch` と同じに読む（SEC M-1）。前提を生の Playwright で固定し（`-no-sandbox` の
   * renderer は Seccomp 0、`-proxy-server=direct://` は検査プロキシを迂回して loopback に届く）、wrapper がどちらも
   * 起動前に拒否することを確かめる。
   * Chromium reads `-switch` like `--switch` (SEC M-1). The premise is pinned with raw Playwright
   * (`-no-sandbox` leaves the renderer at Seccomp 0; `-proxy-server=direct://` bypasses the guard proxy and
   * reaches loopback), and the wrapper must refuse both before launching.
   */
  it("single-dash switches: the premise holds in real Chromium, and the wrapper refuses them", async () => {
    const { chromium } = await import("playwright");
    // (1) -no-sandbox は chromiumSandbox: true を上書きする / overrides chromiumSandbox: true
    const marker = `--reftrix-test-marker=${randomUUID()}`;
    const raw = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      args: ["-no-sandbox", marker],
    });
    try {
      const page = await raw.newPage();
      await page.goto("about:blank");
      const seccomp = descendantsSeccomp(marker);
      expect(seccomp.renderer.length).toBeGreaterThanOrEqual(1);
      for (const v of seccomp.renderer) expect(v).toBe(0);
    } finally {
      await raw.close();
    }
    // (2) -proxy-server=direct:// は proxy を迂回する / bypasses the proxy
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.end("reached");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const bypass = await chromium.launch({
      headless: true,
      proxy: { server: "http://127.0.0.1:1", bypass: "<-loopback>" },
      args: ["-proxy-server=direct://"],
    });
    try {
      const page = await bypass.newPage();
      await page.goto(`http://127.0.0.1:${port}/`).catch(() => undefined);
    } finally {
      await bypass.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(hits).toBeGreaterThanOrEqual(1);
    // wrapper: どちらも起動前に拒否 / the wrapper refuses both without launching
    const { launchChromium } = await import("../../src/utils/launch-chromium");
    const before = recorded.list.length;
    await expect(launchChromium({ args: ["-no-sandbox"] })).rejects.toThrow(/sandbox off/);
    await expect(launchChromium({ args: ["-proxy-server=direct://"] })).rejects.toThrow(
      /may not override/
    );
    expect(recorded.list.length).toBe(before);
  }, 90_000);

  it("a caller cannot turn the sandbox off, and an operator opt-out is the only way (and is visible)", async () => {
    const { launchChromium } = await import("../../src/utils/launch-chromium");
    await expect(launchChromium({ args: ["--no-sandbox"] })).rejects.toThrow(/sandbox off/);
    await expect(launchChromium({ chromiumSandbox: false })).rejects.toThrow(/sandbox off/);
    vi.stubEnv("REFTRIX_CHROMIUM_SANDBOX", "false");
    const browser = await launchChromium();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${ORIGIN}/optout`);
      // opt-out では renderer の seccomp は 0 / with the opt-out the renderer has no seccomp filter
      expect(last().rendererSeccomp.length).toBeGreaterThanOrEqual(1);
      for (const v of last().rendererSeccomp) expect(v).toBe(0);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

/**
 * user namespace の root（uid 0 に写像）では Chromium の sandbox が起動できない（実測: `Chromium sandboxing
 * failed!`）。この host の状況を再現し、sandbox なしに落とさず固定文言で失敗すること、operator の opt-out で
 * だけ起動できることを実プロセスで確かめる。
 * A mapped-root user namespace cannot start the Chromium sandbox (measured: `Chromium sandboxing
 * failed!`). Reproduces such a host with real processes: it fails closed with the fixed message, and
 * only the operator opt-out launches.
 */
function canUnshareRoot(): boolean {
  if (!linux) return false;
  try {
    execFileSync("unshare", ["-rU", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function probe(env: NodeJS.ProcessEnv): { launched: boolean; name?: string; message?: string } {
  const root = path.resolve(__dirname, "../..");
  const out = execFileSync(
    "unshare",
    [
      "-rU",
      path.join(root, "node_modules/.bin/tsx"),
      path.join(root, "tests/security/fixtures/launch-chromium-probe.ts"),
    ],
    { encoding: "utf8", env: { ...process.env, ...env }, cwd: root, timeout: 90_000 }
  );
  const line =
    out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .pop() ?? "{}";
  return JSON.parse(line) as { launched: boolean; name?: string; message?: string };
}

const unshareRootOk = canUnshareRoot();
if (linux && !unshareRootOk) {
  // 黙って skip しない。CI では `kernel.apparmor_restrict_unprivileged_userns=1`（ubuntu-latest 24.04 の既定）が
  // `unshare -rU` を禁じる。ci.yml が 0 にしているので、ここに来たら CI の設定を確かめること。
  // Never skip silently. On CI, `kernel.apparmor_restrict_unprivileged_userns=1` (the ubuntu-latest 24.04
  // default) forbids `unshare -rU`; ci.yml sets it to 0, so reaching here means the CI setup needs a look.
  console.warn(
    "[INV-SEC-CHROMIUM-SANDBOX-003] SKIPPED the 'host that cannot start the sandbox' tests: `unshare -rU` is not available here (unprivileged user namespaces are restricted, e.g. kernel.apparmor_restrict_unprivileged_userns=1)"
  );
}

describe.runIf(unshareRootOk)(
  "INV-SEC-CHROMIUM-SANDBOX-003 (a host that cannot start the sandbox)",
  () => {
    it("fails closed with the fixed, path-free message and never falls back to no sandbox", () => {
      const r = probe({ REFTRIX_CHROMIUM_SANDBOX: "" });
      expect(r.launched).toBe(false);
      expect(r.name).toBe("BrowserSandboxUnavailableError");
      expect(r.message).toMatch(/^The Chromium sandbox could not be started on this host\./);
      expect(r.message).not.toMatch(/\/home\/|ms-playwright|Call log|\.cache/);
    }, 120_000);

    it("launches only with the explicit operator opt-out", () => {
      expect(probe({ REFTRIX_CHROMIUM_SANDBOX: "false" }).launched).toBe(true);
    }, 120_000);
  }
);
