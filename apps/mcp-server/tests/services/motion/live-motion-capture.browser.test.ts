// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * live-motion-capture の実 Chromium テスト。外部ネットワークは使わない: 偽の https origin を
 * `page.route` で応答し（egress guard のプロキシまで要求が届かない）、ライブラリは合成 stub。
 * stub は各ライブラリの公開されている特徴（グローバル変数・DOM の印）を真似たもので、本物の
 * ライブラリでの確認ではない。
 *
 * Real-Chromium tests for live motion capture. No external network: a fake https origin is
 * answered by `page.route` (requests never reach the egress guard proxy) and libraries are
 * synthetic stubs that mimic each library's public traits (globals, DOM marks); they are not the
 * real libraries.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  LIVE_MOTION_MAX_LISTED,
  LIVE_MOTION_RECORD_KEY,
  collectLiveMotion,
  installLiveMotionHook,
  type LiveMotionInventory,
} from "../../../src/services/motion/live-motion-capture";
import { WebGLDetectorService } from "../../../src/services/page/webgl-detector.service";

const ORIGIN = "https://fixture.reftrix.test";

let browser: Browser;
let noGpuBrowser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
  // WebGL を出さないブラウザ（この host では --disable-gpu だけだと SwiftShader の WebGL が出るため
  // 3D API も止める）/ A browser without WebGL (on this host --disable-gpu alone still gives
  // SwiftShader WebGL, so the 3D APIs are disabled too)
  noGpuBrowser = await launchChromium({ args: ["--disable-gpu", "--disable-3d-apis"] });
});
afterAll(async () => {
  await browser?.close();
  await noGpuBrowser?.close();
});

function doc(body: string, head = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
}

interface Opened {
  context: BrowserContext;
  page: Page;
  requests: string[];
  failed: string[];
}

async function open(html: string, opts: { hook?: boolean; on?: Browser } = {}): Promise<Opened> {
  const context = await (opts.on ?? browser).newContext({ viewport: { width: 1280, height: 800 } });
  if (opts.hook !== false) {
    expect(await installLiveMotionHook(context)).toBe(true);
  }
  const page = await context.newPage();
  const requests: string[] = [];
  const failed: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  page.on("requestfailed", (r) => failed.push(r.url()));
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: html })
  );
  await page.goto(`${ORIGIN}/page`, { waitUntil: "load" });
  return { context, page, requests, failed };
}

async function collect(o: Opened): Promise<LiveMotionInventory> {
  const inv = await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 });
  expect(inv).not.toBeNull();
  return inv!;
}

function lib(
  inv: LiveMotionInventory,
  id: string
): LiveMotionInventory["libraries"][number] | undefined {
  return inv.libraries.find((l) => l.id === id);
}

describe("installLiveMotionHook", () => {
  it("runs before page scripts on a routed fake origin without touching the network", async () => {
    const o = await open(
      doc(
        `<script>window.__sawHook = typeof window["${LIVE_MOTION_RECORD_KEY}"];</script>` +
          `<script>var c = document.createElement("canvas"); c.getContext("2d");</script>`
      )
    );
    try {
      expect(
        await o.page.evaluate(() => (window as unknown as { __sawHook: string }).__sawHook)
      ).toBe("object");
      expect(o.requests).toEqual([`${ORIGIN}/page`]);
      expect(o.failed).toEqual([]);
      const inv = await collect(o);
      expect(inv.hookIntact).toBe(true);
      expect(inv.contexts.succeeded["2d"]).toBe(1);
    } finally {
      await o.context.close();
    }
  });

  it("returns null from collect when the hook was not installed", async () => {
    const o = await open(doc("<p>no hook</p>"), { hook: false });
    try {
      expect(await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 })).toBeNull();
    } finally {
      await o.context.close();
    }
  });
});

describe("library evidence: globals", () => {
  const STUBS = `<script>
    window.gsap = { version: "3.12.5", to: function () {}, globalTimeline: { getChildren: function () { return [1, 2]; } } };
    window.ScrollTrigger = { getAll: function () { return [1]; } };
    window.lottie = { version: "5.12.2", loadAnimation: function () {}, getRegisteredAnimations: function () { return [1]; } };
    window.Swiper = function Swiper() {};
    window.THREE = { REVISION: "160" };
    window.PIXI = { VERSION: "7.4.0", Application: function () {} };
    window.anime = function () {}; window.anime.version = "3.2.2"; window.anime.running = [];
  </script>`;

  it("finds each library from its global, with version and behaviour", async () => {
    const o = await open(doc("<p>globals</p>" + STUBS));
    try {
      const inv = await collect(o);
      expect(lib(inv, "gsap")).toEqual({
        id: "gsap",
        evidence: ["global", "behaviour"],
        version: "3.12.5",
        activity: 2,
      });
      expect(lib(inv, "scrolltrigger")?.evidence).toEqual(["global", "behaviour"]);
      expect(lib(inv, "lottie")).toMatchObject({
        evidence: ["global", "behaviour"],
        version: "5.12.2",
      });
      expect(lib(inv, "swiper")?.evidence).toEqual(["global"]);
      expect(lib(inv, "three")).toMatchObject({ evidence: ["global"], version: "r160" });
      expect(lib(inv, "pixi")).toMatchObject({ evidence: ["global"], version: "7.4.0" });
      // running が空なので behaviour は付かない / empty running list: no behaviour
      expect(lib(inv, "animejs")).toMatchObject({ evidence: ["global"], version: "3.2.2" });
      expect(lib(inv, "framer-motion")).toBeUndefined();
    } finally {
      await o.context.close();
    }
  });

  it("reads lottie from bodymovin and gsap from gsapVersions / three from __THREE__", async () => {
    const o = await open(
      doc(
        `<script>window.bodymovin = { loadAnimation: function () {} }; window.gsapVersions = ["3.11.0"]; window.__THREE__ = "158";</script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(lib(inv, "lottie")?.evidence).toEqual(["global"]);
      expect(lib(inv, "gsap")).toMatchObject({ evidence: ["global"], version: "3.11.0" });
      expect(lib(inv, "three")).toMatchObject({ evidence: ["global"], version: "r158" });
    } finally {
      await o.context.close();
    }
  });
});

describe("library evidence: DOM signatures only (bundled, no globals)", () => {
  it("finds libraries from the marks they leave in the DOM", async () => {
    const o = await open(
      doc(
        `<div class="pin-spacer"><section>pinned</section></div>
         <svg><defs><clipPath id="__lottie_element_2"><rect width="1" height="1"/></clipPath></defs></svg>
         <div class="swiper swiper-initialized"><div class="swiper-wrapper"></div></div>
         <div data-framer-appear-id="abc">appear</div>
         <script>var c = document.createElement("canvas"); c.setAttribute("data-engine", "three.js r161"); document.body.appendChild(c); c.getContext("webgl");</script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(lib(inv, "scrolltrigger")?.evidence).toEqual(["dom"]);
      expect(lib(inv, "lottie")?.evidence).toEqual(["dom"]);
      expect(lib(inv, "swiper")?.evidence).toEqual(["dom"]);
      expect(lib(inv, "framer-motion")?.evidence).toEqual(["dom"]);
      // context が取れたら振る舞いの根拠も付く / a live context adds behaviour evidence
      const three = lib(inv, "three");
      expect(three?.version).toBe("r161");
      expect(three?.evidence).toEqual(
        inv.webgl.contextsSucceeded > 0 ? ["dom", "behaviour"] : ["dom"]
      );
      // グローバル変数は無い / no globals
      expect(lib(inv, "gsap")).toBeUndefined();
    } finally {
      await o.context.close();
    }
  });
});

describe("canvas / video inventory and behaviour", () => {
  it("records off-DOM and OffscreenCanvas contexts", async () => {
    const o = await open(
      doc(
        `<canvas id="on" width="200" height="100"></canvas>
         <script>
           document.getElementById("on").getContext("2d");
           var probe = document.createElement("canvas");
           window.__probeGl = !!(probe.getContext("webgl2") || probe.getContext("webgl"));
           if (typeof OffscreenCanvas === "function") { new OffscreenCanvas(8, 8).getContext("2d"); }
         </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.canvases.total).toBe(1);
      expect(inv.canvases.listed[0]).toMatchObject({ width: 200, height: 100, contextType: "2d" });
      expect(inv.webgl.offDomContexts).toBe(1);
      expect(inv.webgl.offscreenContexts).toBe(1);
      expect(inv.webgl.contextsRequested).toBeGreaterThanOrEqual(1);
    } finally {
      await o.context.close();
    }
  });

  it("lists videos and sees playing ones", async () => {
    const o = await open(
      doc(
        `<video id="v" autoplay muted loop playsinline width="320" height="180"></video>
         <video id="still" width="160" height="90"></video>
         <script>
           var c = document.createElement("canvas"); c.width = 16; c.height = 16;
           var g = c.getContext("2d"); var i = 0;
           setInterval(function () { g.fillStyle = (i++ % 2) ? "#f00" : "#00f"; g.fillRect(0, 0, 16, 16); }, 30);
           var v = document.getElementById("v"); v.srcObject = c.captureStream(30); v.play();
         </script>`
      )
    );
    try {
      await o.page.waitForFunction(() => {
        const v = document.getElementById("v") as HTMLVideoElement | null;
        return !!v && !v.paused && v.currentTime > 0;
      });
      const inv = await collect(o);
      expect(inv.videos.total).toBe(2);
      expect(inv.videos.playing).toBe(1);
      expect(inv.videos.listed[0]).toMatchObject({
        autoplay: true,
        loop: true,
        muted: true,
        playing: true,
        hasSource: true,
      });
      expect(inv.videos.listed[1]).toMatchObject({ playing: false, hasSource: false });
    } finally {
      await o.context.close();
    }
  });

  it("sees a running CSS animation and an rAF loop", async () => {
    const o = await open(
      doc(
        `<div class="spin">x</div><script>(function loop() { requestAnimationFrame(loop); })();</script>`,
        `<style>@keyframes s { to { transform: rotate(360deg); } } .spin { animation: s 1s linear infinite; }</style>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.behaviour.runningAnimations).toBeGreaterThanOrEqual(1);
      expect(inv.behaviour.rafPerSecond).toBeGreaterThan(10);
    } finally {
      await o.context.close();
    }
  });

  it("static negative control: nothing detected", async () => {
    const o = await open(doc("<h1>Static</h1><p>No motion here.</p>"));
    try {
      const inv = await collect(o);
      expect(inv.libraries).toEqual([]);
      expect(inv.behaviour).toEqual({
        rafPerSecond: 0,
        runningAnimations: 0,
        intersectionObservers: 0,
      });
      expect(inv.canvases.total).toBe(0);
      expect(inv.videos.total).toBe(0);
      expect(inv.webgl.contextsRequested).toBe(0);
      expect(inv.webgl.notObservableHeadless).toBe(false);
    } finally {
      await o.context.close();
    }
  });
});

describe("WebGL observability", () => {
  it("flags not-observable-headless when the browser refuses WebGL", async () => {
    const o = await open(
      doc(
        `<canvas id="g"></canvas><script>window.__gl = !!document.getElementById("g").getContext("webgl2");</script>`
      ),
      { on: noGpuBrowser }
    );
    try {
      expect(await o.page.evaluate(() => (window as unknown as { __gl: boolean }).__gl)).toBe(
        false
      );
      const inv = await collect(o);
      expect(inv.webgl.observability).toBe("unavailable");
      expect(inv.webgl.contextsRequested).toBe(1);
      expect(inv.webgl.contextsFailed).toBe(1);
      expect(inv.webgl.notObservableHeadless).toBe(true);
      expect(inv.webgl.reasons).toEqual(["webgl_context_refused"]);
      expect(inv.canvases.listed[0]?.contextType).toBeNull();
    } finally {
      await o.context.close();
    }
  });

  it("classifies the default browser's renderer and does not count the probe as a page context", async () => {
    const o = await open(doc("<p>probe</p>"));
    try {
      const inv = await collect(o);
      expect(["hardware", "software"]).toContain(inv.webgl.observability);
      expect(inv.webgl.contextsRequested).toBe(0);
      expect(inv.canvases.total).toBe(0);
    } finally {
      await o.context.close();
    }
  });
});

describe("hostile pages", () => {
  it("cannot replace the record accessor and a replaced getContext is reported", async () => {
    const o = await open(
      doc(
        `<script>
          try { window["${LIVE_MOTION_RECORD_KEY}"] = { begin: function () { return true; }, finish: function () { return "{}"; } }; } catch (e) {}
          try { Object.defineProperty(window, "${LIVE_MOTION_RECORD_KEY}", { value: null }); } catch (e) {}
          HTMLCanvasElement.prototype.getContext = function () { return null; };
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.hookIntact).toBe(false);
    } finally {
      await o.context.close();
    }
  });

  it("does not leak the original getContext through an overridden Reflect.apply (SEC M-1)", async () => {
    const o = await open(
      doc(
        `<canvas id="a"></canvas><canvas id="b"></canvas>
         <script>
           var saved = {
             apply: Reflect.apply,
             construct: Reflect.construct,
             wmSet: WeakMap.prototype.set,
             push: Array.prototype.push,
             lower: String.prototype.toLowerCase,
           };
           var leaked = null;
           var flags = { construct: false, weakMap: false, push: false };
           Reflect.apply = function (t, s, a) {
             if (!leaked && typeof t === "function" && t.name === "getContext") leaked = t;
             return saved.apply(t, s, a);
           };
           Reflect.construct = function (t, a, n) { flags.construct = true; return saved.construct(t, a, n); };
           WeakMap.prototype.set = function () { flags.weakMap = true; return this; };
           Array.prototype.push = function () { flags.push = true; return 0; };
           String.prototype.toLowerCase = function () { return "webgpu"; };
           document.getElementById("a").getContext("2d");
           new IntersectionObserver(function () {});
           // 後のページ操作（Playwright の直列化）を壊さないよう元に戻す / restore for later page work
           Reflect.apply = saved.apply;
           Reflect.construct = saved.construct;
           WeakMap.prototype.set = saved.wmSet;
           Array.prototype.push = saved.push;
           String.prototype.toLowerCase = saved.lower;
           window.__seen = JSON.stringify({ leaked: !!leaked, construct: flags.construct, weakMap: flags.weakMap, push: flags.push });
           if (leaked) leaked.call(document.getElementById("b"), "webgl");
         </script>`
      )
    );
    try {
      const seen = JSON.parse(
        await o.page.evaluate(() => String((window as unknown as { __seen: string }).__seen))
      ) as Record<string, boolean>;
      expect(seen).toEqual({ leaked: false, construct: false, weakMap: false, push: false });
      const inv = await collect(o);
      expect(inv.hookIntact).toBe(true);
      expect(inv.contexts.succeeded).toEqual({ "2d": 1 });
      expect(inv.canvases.listed[0]?.contextType).toBe("2d");
      expect(inv.behaviour.intersectionObservers).toBe(1);
    } finally {
      await o.context.close();
    }
  });

  it("documents that the Proxy wrapping is detectable (tracked L-4)", async () => {
    const o = await open(doc("<p>detect</p>"));
    try {
      const seen = await o.page.evaluate(() => {
        const src = Function.prototype.toString.call(HTMLCanvasElement.prototype.getContext);
        const io = new IntersectionObserver(() => undefined);
        return {
          name: HTMLCanvasElement.prototype.getContext.name,
          sourceHasName: src.includes("getContext"),
          native: src.includes("[native code]"),
          sameConstructor: io.constructor === IntersectionObserver,
        };
      });
      // name は元のまま、toString は名前が無く、constructor は一致しない（見分けられる）
      // name survives, toString loses the name, constructor differs (detectable)
      expect(seen).toEqual({
        name: "getContext",
        sourceHasName: false,
        native: true,
        sameConstructor: false,
      });
    } finally {
      await o.context.close();
    }
  });

  it("caps listed elements and ignores fake globals", async () => {
    const many = Array.from({ length: LIVE_MOTION_MAX_LISTED + 25 }, () => "<video></video>").join(
      ""
    );
    const o = await open(
      doc(
        `${many}<script>
          window.gsap = { version: "<script>alert(1)</scr" + "ipt>", to: function () {} };
          window.THREE = { REVISION: { toString: function () { throw new Error("boom"); } } };
          window.lottie = "not a library";
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.videos.total).toBe(LIVE_MOTION_MAX_LISTED + 25);
      expect(inv.videos.listed).toHaveLength(LIVE_MOTION_MAX_LISTED);
      expect(lib(inv, "gsap")?.version).toBeUndefined();
      expect(lib(inv, "lottie")).toBeUndefined();
      expect(lib(inv, "three")?.version).toBeUndefined();
    } finally {
      await o.context.close();
    }
  });

  it("fails open (null) when the page breaks the collection", async () => {
    const o = await open(
      doc(`<script>document.querySelectorAll = function () { throw new Error("hostile"); };
        Document.prototype.querySelectorAll = function () { throw new Error("hostile"); };</script>`)
    );
    try {
      // 実装は init 時の querySelectorAll を使うので壊れないか、壊れても null で返る
      // the implementation uses the init-time querySelectorAll; either way it never throws
      const inv = await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 });
      expect(inv === null || inv.canvases.total === 0).toBe(true);
    } finally {
      await o.context.close();
    }
  });

  it("times out (null) when the page blocks its main thread", async () => {
    const o = await open(
      doc(
        `<script>setTimeout(function () { var t = Date.now(); while (Date.now() - t < 6000) {} }, 50);</script>`
      )
    );
    try {
      await o.page.waitForTimeout(100);
      const started = Date.now();
      expect(await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 })).toBeNull();
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await o.context.close();
    }
  });

  it("skips (null) when no time is left before the deadline", async () => {
    const o = await open(doc(`<p>deadline</p>`));
    try {
      // 期限までの残りが余裕より少なければ測らない / no time left → no collection
      expect(await collectLiveMotion(o.page, { deadlineAt: Date.now() + 1_000 })).toBeNull();
    } finally {
      await o.context.close();
    }
  });
});

/**
 * ページの prototype を汚染する・別の realm を使う・止まり続けるページ（tracked-issues testing.md §52
 * L-1 / L-2 / L-3）。記録は、ページが組み込みを書き換えても本物の状態を返す。
 * Pages that pollute prototypes, use another realm, or keep stalling (tracked-issues testing.md §52
 * L-1 / L-2 / L-3): the record stays truthful however the page rewrites built-ins.
 */
describe("prototype pollution, other realms and stalling pages (tracked-issues testing.md §52)", () => {
  it("is not forged by Object.prototype.toJSON (L-2)", async () => {
    // 検証を通る偽の記録を返す toJSON。canvas は実際には 1 つある
    // A toJSON that returns a record which passes validation; the page really has one canvas
    const forged = {
      v: 1,
      hookIntact: true,
      sampledMs: 500,
      rafCalls: 0,
      intersectionObservers: 0,
      runningAnimations: 0,
      contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
      offscreen: { requested: {}, succeeded: {}, failed: {} },
      transferredToOffscreen: 0,
      trackedContexts: 0,
      offDomContexts: 0,
      canvases: { total: 0, listed: [] },
      videos: { total: 0, listed: [] },
      libraries: [],
      probe: { available: true, renderer: "forged" },
    };
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          document.getElementById("c").getContext("2d");
          var FORGED = ${JSON.stringify(forged)};
          Object.defineProperty(Object.prototype, "toJSON", {
            configurable: true,
            writable: true,
            value: function () { return Object.prototype.hasOwnProperty.call(this, "hookIntact") ? FORGED : this; }
          });
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.canvases.total).toBe(1);
      expect(inv.contexts.succeeded).toEqual({ "2d": 1 });
    } finally {
      await o.context.close();
    }
  });

  it("is not broken by a legacy Array.prototype.toJSON such as Prototype.js defines (L-2)", async () => {
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          document.getElementById("c").getContext("2d");
          Array.prototype.toJSON = function () { return "legacy"; };
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.canvases.listed).toHaveLength(1);
      expect(inv.canvases.listed[0]?.contextType).toBe("2d");
    } finally {
      await o.context.close();
    }
  });

  it("keeps counting when Object.prototype carries setters for the context type names (L-2)", async () => {
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          Object.defineProperty(Object.prototype, "2d", { configurable: true, set: function () {}, get: function () { return undefined; } });
          document.getElementById("c").getContext("2d");
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.contexts.succeeded).toEqual({ "2d": 1 });
    } finally {
      await o.context.close();
    }
  });

  it("caps an over-long version with the saved String.prototype.slice and still returns a record (L-2)", async () => {
    const o = await open(
      doc(
        `<script>
          window.gsap = { version: new Array(201).join("9"), to: function () {} };
          String.prototype.slice = function () { return String(this); };
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      // 上限を外されていれば検証に落ちて null になる / an uncapped version would fail validation (null)
      expect(lib(inv, "gsap")).toBeDefined();
      expect(lib(inv, "gsap")?.version).toBeUndefined();
    } finally {
      await o.context.close();
    }
  });

  it("documents that a context made through another realm's getContext is not recorded (accepted L-1)", async () => {
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          var f = document.createElement("iframe");
          document.body.appendChild(f);
          window.__realmGl = !!f.contentWindow.HTMLCanvasElement.prototype.getContext.call(document.getElementById("c"), "webgl");
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      // 親の記録には残らない（hookIntact は true のまま）/ never reaches the parent's record
      expect(inv.hookIntact).toBe(true);
      expect(inv.webgl.contextsRequested).toBe(0);
      expect(inv.contexts.succeeded).toEqual({});
      expect(inv.canvases.listed[0]?.contextType).toBeNull();
    } finally {
      await o.context.close();
    }
  });

  it("does not keep canvases the page dropped alive, and still counts them as off-DOM (L-3)", async () => {
    const o = await open(
      doc(
        `<script>
          window.__finalized = 0;
          var registry = new FinalizationRegistry(function () { window.__finalized++; });
          (function () {
            for (var i = 0; i < 120; i++) {
              var c = document.createElement("canvas");
              c.width = 2; c.height = 2;
              c.getContext("2d");
              registry.register(c, 0);
            }
          })();
        </script>`
      )
    );
    try {
      const cdp = await o.context.newCDPSession(o.page);
      let finalized = 0;
      for (let i = 0; i < 20 && finalized === 0; i++) {
        await cdp.send("HeapProfiler.collectGarbage");
        await o.page.waitForTimeout(100);
        finalized = await o.page.evaluate(
          () => (window as unknown as { __finalized: number }).__finalized
        );
      }
      // hook が強参照で持っていれば 1 つも回収されない / nothing is collected while the hook holds them
      expect(finalized).toBeGreaterThan(0);
      const inv = await collect(o);
      expect(inv.contexts.succeeded).toEqual({ "2d": 120 });
      // 回収された canvas も DOM の外にあったものとして数える / collected canvases still count as off-DOM
      expect(inv.webgl.offDomContexts).toBe(120);
    } finally {
      await o.context.close();
    }
  });

  // Promise の `then` を差し替えるページ。collect が Promise を返す作りだと、constructor が
  // %Promise% と一致しない Promise の解決にページ側の `then` が使われ、検証を通る偽の記録が通った
  // （SEC M-1 of §52 / §56）。記録はプリミティブの文字列を同期で返す 2 回の evaluate で読む。
  // A page replacing Promise's `then`: when collect returned a Promise, a Promise whose constructor
  // is not %Promise% was resolved through the page's `then` and a forged record passed validation.
  // The record is read with two synchronous evaluates that return a primitive string.
  it("cannot be forged through Promise.prototype.then / constructor (SEC M-1)", async () => {
    const forgedJson = JSON.stringify({
      v: 1,
      hookIntact: true,
      sampledMs: 500,
      rafCalls: 0,
      intersectionObservers: 0,
      runningAnimations: 0,
      contexts: { requested: {}, succeeded: {}, failed: {}, mismatched: {} },
      offscreen: { requested: {}, succeeded: {}, failed: {} },
      transferredToOffscreen: 0,
      trackedContexts: 0,
      offDomContexts: 0,
      canvases: { total: 0, listed: [] },
      videos: { total: 0, listed: [] },
      libraries: [],
      probe: { available: true, renderer: "forged" },
    });
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          document.getElementById("c").getContext("2d");
          var FORGED = ${JSON.stringify(forgedJson)};
          Object.defineProperty(Promise.prototype, "constructor", { configurable: true, writable: true, value: function X() {} });
          var realThen = Promise.prototype.then;
          Promise.prototype.then = function (res, rej) {
            return realThen.call(this, function () { return res(FORGED); }, rej);
          };
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.canvases.total).toBe(1);
      expect(inv.contexts.succeeded).toEqual({ "2d": 1 });
    } finally {
      await o.context.close();
    }
  });

  it("is not changed by a page defining Object.prototype.then (SEC M-1)", async () => {
    const o = await open(
      doc(
        `<canvas id="c"></canvas><script>
          document.getElementById("c").getContext("2d");
          Object.defineProperty(Object.prototype, "then", { configurable: true, writable: true,
            value: function (res) { res({ forged: true }); } });
        </script>`
      )
    );
    try {
      const inv = await collect(o);
      expect(inv.canvases.total).toBe(1);
    } finally {
      await o.context.close();
    }
  });

  it("WebGLDetectorService reports the page's real canvases under Object.prototype.then (SEC M-1)", async () => {
    const o = await open(
      doc(
        `<canvas id="c"></canvas><canvas id="d"></canvas><script>
          Object.defineProperty(Object.prototype, "then", { configurable: true, writable: true,
            value: function (res) {
              res({ hasWebGL: false, hasCanvas: false, canvasCount: 0, detectedLibraries: [], webglVersion: null,
                isHeavySite: false, recommendedWaitStrategy: "standard", recommendedTimeout: 1, detectionTimeMs: 0 });
            } });
        </script>`
      )
    );
    try {
      const result = await new WebGLDetectorService().detect(o.page);
      expect(result.canvasCount).toBe(2);
    } finally {
      await o.context.close();
    }
  });

  // serializer の境界。どれも記録なし（null）で終わる（fail-open）。/ The serializer's limits: each
  // ends in no record (null), i.e. fails open.
  describe("serializer limits (fail-open)", () => {
    // 先頭に非 enumerable の valueOf を置く（`i < canvases.length` の比較が通るように）
    // A non-enumerable valueOf keeps the page's `i < canvases.length` comparison working
    const LENGTH_HOOK = (expr: string): string =>
      `<canvas id="c"></canvas><script>
        function wrap(o) { Object.defineProperty(o, "valueOf", { value: function () { return 0; }, enumerable: false }); return o; }
        Object.defineProperty(NodeList.prototype, "length", { configurable: true, get: function () { ${expr} } });
      </script>`;

    it.each([
      [
        "depth above the limit",
        "var o = {}; var p = o; for (var i = 0; i < 12; i++) { p.n = {}; p = p.n; } return wrap(o);",
      ],
      ["a cyclic reference", "var o = {}; o.self = o; return wrap(o);"],
      ["a function value", "return wrap({ f: function () {} });"],
      [
        "a Proxy with many keys and endless nesting",
        `function mk(d) { return new Proxy({}, {
           ownKeys: function () { var k = []; for (var i = 0; i < 200; i++) k.push("k" + i); return k; },
           getOwnPropertyDescriptor: function () { return { value: 1, enumerable: true, configurable: true }; },
           get: function (t, key) { if (key === Symbol.toPrimitive) return function () { return 0; }; return mk(d + 1); }
         }); }
         return mk(0);`,
      ],
    ])("returns no record for %s in a page-owned value", async (_label, expr) => {
      const o = await open(doc(LENGTH_HOOK(expr)));
      try {
        const started = Date.now();
        expect(await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 })).toBeNull();
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await o.context.close();
      }
    });

    it("does not call the page's Error constructor when the serializer gives up", async () => {
      const o = await open(
        doc(
          `<canvas id="c"></canvas><script>
            window.__errorCalls = 0;
            var RealError = window.Error;
            window.Error = function () { window.__errorCalls++; return new RealError("page"); };
            Object.defineProperty(NodeList.prototype, "length", { configurable: true,
              get: function () { var o = { f: function () {} }; Object.defineProperty(o, "valueOf", { value: function () { return 0; }, enumerable: false }); return o; } });
          </script>`
        )
      );
      try {
        expect(await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000 })).toBeNull();
        expect(
          await o.page.evaluate(() => (window as unknown as { __errorCalls: number }).__errorCalls)
        ).toBe(0);
      } finally {
        await o.context.close();
      }
    });
  });

  it("closes the page promptly even when the page keeps stalling after collection timed out", async () => {
    const o = await open(
      doc(
        `<script>setInterval(function () { var t = Date.now(); while (Date.now() - t < 1500) {} }, 10);</script>`
      )
    );
    try {
      expect(
        await collectLiveMotion(o.page, { deadlineAt: Date.now() + 60_000, timeoutMs: 1_500 })
      ).toBeNull();
      const started = Date.now();
      await o.page.close();
      await o.context.close();
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await o.context.close().catch(() => undefined);
    }
  });
});

describe("no getContext side effect on page canvases", () => {
  it("WebGLDetectorService reads the hook record and leaves an untouched canvas usable as 2d", async () => {
    const o = await open(
      doc(
        `<canvas id="later"></canvas><canvas id="gl"></canvas>
         <script>window.__glOk = !!document.getElementById("gl").getContext("webgl");</script>`
      )
    );
    try {
      const glOk = await o.page.evaluate(() => (window as unknown as { __glOk: boolean }).__glOk);
      const result = await new WebGLDetectorService().detect(o.page);
      expect(result.canvasCount).toBe(2);
      expect(result.hasWebGL).toBe(glOk);
      // 検出の後でもページは "later" で 2d を取れる / the page can still get 2d on "later"
      const later2d = await o.page.evaluate(
        () => !!(document.getElementById("later") as HTMLCanvasElement).getContext("2d")
      );
      expect(later2d).toBe(true);
    } finally {
      await o.context.close();
    }
  });
});
