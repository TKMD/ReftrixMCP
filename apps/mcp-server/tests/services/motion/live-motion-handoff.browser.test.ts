// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `decideWebGLAnimationVisit` を、合成した値ではなく実 Chromium で集めた記録に当てる（ADR-0057
 * Amendment 1）。外部ネットワークは使わない: 偽の https origin を `page.route` で応答する。
 * ライブラリは合成 stub で、本物のライブラリでの確認ではない。
 *
 * Runs `decideWebGLAnimationVisit` against records collected by a real Chromium instead of
 * hand-built values (ADR-0057 Amendment 1). No external network: a fake https origin is answered
 * by `page.route`. Libraries are synthetic stubs, not the real libraries.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  collectLiveMotion,
  installLiveMotionHook,
} from "../../../src/services/motion/live-motion-capture";
import {
  decideWebGLAnimationVisit,
  type WebGLVisitDecision,
} from "../../../src/services/motion/live-motion-handoff";

const ORIGIN = "https://fixture.reftrix.test";

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

function doc(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
}

async function decide(html: string): Promise<WebGLVisitDecision> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    expect(await installLiveMotionHook(context)).toBe(true);
    const page = await context.newPage();
    await page.route(`${ORIGIN}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: html })
    );
    await page.goto(`${ORIGIN}/page`, { waitUntil: "load" });
    const inventory = await collectLiveMotion(page, { deadlineAt: Date.now() + 60_000 });
    expect(inventory).not.toBeNull();
    return decideWebGLAnimationVisit(inventory, null);
  } finally {
    await context.close();
  }
}

describe("decideWebGLAnimationVisit on a real browser record", () => {
  it("skips a static page", async () => {
    expect(await decide(doc("<h1>static</h1>"))).toEqual({
      skip: true,
      reason: "phase0_no_canvas_no_webgl_request",
    });
  });

  it("skips a page that animates with CSS only (no canvas to analyse)", async () => {
    const html = doc(
      `<style>@keyframes spin { to { transform: rotate(360deg); } }
        .a { width: 40px; height: 40px; background: #333; animation: spin 1s linear infinite; }</style>
       <div class="a"></div>`
    );
    expect((await decide(html)).skip).toBe(true);
  });

  it("skips a page whose only context is an off-DOM 2d canvas (text measuring)", async () => {
    const html = doc(
      `<script>var c = document.createElement("canvas"); c.getContext("2d").measureText("x");</script>`
    );
    expect((await decide(html)).skip).toBe(true);
  });

  it("visits a page with a canvas in the DOM, even before it has a context", async () => {
    expect(await decide(doc("<canvas width='300' height='150'></canvas>"))).toEqual({
      skip: false,
      reason: "canvas_present",
    });
  });

  it("visits a page whose WebGL context lives on an off-DOM canvas", async () => {
    const html = doc(
      `<script>var c = document.createElement("canvas"); c.getContext("webgl2") || c.getContext("webgl");</script>`
    );
    expect(await decide(html)).toEqual({ skip: false, reason: "webgl_requested" });
  });

  it("visits a page that renders through an OffscreenCanvas", async () => {
    const html = doc(`<script>new OffscreenCanvas(8, 8).getContext("webgl");</script>`);
    expect((await decide(html)).skip).toBe(false);
  });

  it("visits a page that exposes THREE before it makes a canvas", async () => {
    const html = doc(`<script>window.THREE = { REVISION: "160" };</script>`);
    expect(await decide(html)).toEqual({ skip: false, reason: "webgl_library" });
  });
});
