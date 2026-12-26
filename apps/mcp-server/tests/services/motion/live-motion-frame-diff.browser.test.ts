// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * live-motion-frame-diff の実 Chromium テスト（ADR-0057 Amendment 3）。外部ネットワークは使わない:
 * 偽の https origin を `page.route` で応答する。
 *
 * Real-Chromium tests for the timed frame-diff. No external network: a fake https origin is answered
 * by `page.route`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { launchChromium } from "../../../src/utils/launch-chromium";
import {
  FRAME_DIFF_TIMEOUT_MS,
  captureFrameDiff,
} from "../../../src/services/motion/live-motion-frame-diff";

const ORIGIN = "https://fixture.reftrix.test";
const VIEWPORT = { width: 1280, height: 800 };

let browser: Browser;
beforeAll(async () => {
  browser = await launchChromium();
});
afterAll(async () => {
  await browser?.close();
});

function doc(body: string, head = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8">${head}<style>html,body{margin:0;background:#fff}</style></head><body>${body}</body></html>`;
}

interface Opened {
  context: BrowserContext;
  page: Page;
  requests: string[];
}

async function open(html: string): Promise<Opened> {
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: html })
  );
  await page.goto(`${ORIGIN}/page`, { waitUntil: "load" });
  return { context, page, requests };
}

/** 左から右へ動く 300x200 の赤い箱 / A 300x200 red box sweeping left to right */
const ANIMATED_PAGE = doc(
  `<div id="box"></div>`,
  `<style>
    #box { position: absolute; top: 300px; left: 0; width: 300px; height: 200px; background: #d00;
      animation: sweep 1s linear infinite alternate; }
    @keyframes sweep { from { transform: translateX(0); } to { transform: translateX(900px); } }
  </style>`
);

/** 動かないページ（陰性対照）/ A page that never moves (negative control) */
const STATIC_PAGE = doc(
  `<div style="position:absolute;top:300px;left:100px;width:300px;height:200px;background:#d00"></div>
   <p style="position:absolute;top:50px;left:50px;font:24px sans-serif">static</p>`
);

/** 撮影の直前に main thread を塞ぐページ / Blocks its main thread right before the shots */
const BLOCKING_PAGE = doc(
  `<script>window.addEventListener("reftrix-block", function () { var t = Date.now(); while (Date.now() - t < 6000) {} });</script>`
);

describe("captureFrameDiff on real Chromium", () => {
  it("sees a CSS animation as changed, with a bbox over the moving region", async () => {
    const o = await open(ANIMATED_PAGE);
    try {
      const diff = await captureFrameDiff(o.page, { deadlineAt: Date.now() + 60_000 });
      expect(diff).not.toBeNull();
      expect(diff?.frames).toBe(3);
      expect(diff?.changed).toBe(true);
      expect(diff?.changedRatio).toBeGreaterThan(0.01);
      expect(diff?.changedRatio).toBeLessThan(1);
      expect(diff?.viewport).toEqual(VIEWPORT);
      expect(diff?.bbox).not.toBeNull();
      // 箱は y=300..500 を動く。bbox はその帯の中（誤差は縮小の丸め）/ the box moves within y=300..500
      expect(diff!.bbox!.y).toBeGreaterThanOrEqual(290);
      expect(diff!.bbox!.y + diff!.bbox!.height).toBeLessThanOrEqual(510);
      expect(diff!.bbox!.width).toBeGreaterThan(300);
      expect(diff!.elapsedMs).toBeLessThanOrEqual(FRAME_DIFF_TIMEOUT_MS);
      // ページへの追加の通信は無い（スクリーンショットは Chromium 内で完結する）
      expect(o.requests).toEqual([`${ORIGIN}/page`]);
    } finally {
      await o.context.close();
    }
  });

  it("sees a static page as unchanged (negative control)", async () => {
    const o = await open(STATIC_PAGE);
    try {
      const diff = await captureFrameDiff(o.page, { deadlineAt: Date.now() + 60_000 });
      expect(diff).not.toBeNull();
      expect(diff?.changed).toBe(false);
      expect(diff?.changedRatio).toBe(0);
      expect(diff?.bbox).toBeNull();
    } finally {
      await o.context.close();
    }
  });

  it("takes the fourth shot only when three shots saw nothing (ADR-0057 Amendment 5)", async () => {
    const moving = await open(ANIMATED_PAGE);
    try {
      const diff = await captureFrameDiff(moving.page, {
        deadlineAt: Date.now() + 60_000,
        timeoutMs: 6_000,
      });
      expect(diff?.changed).toBe(true);
      expect(diff?.escalated).toBe(false);
      expect(diff?.frames).toBe(3);
    } finally {
      await moving.context.close();
    }
    const still = await open(STATIC_PAGE);
    try {
      const diff = await captureFrameDiff(still.page, {
        deadlineAt: Date.now() + 60_000,
        timeoutMs: 6_000,
      });
      expect(diff?.changed).toBe(false);
      expect(diff?.escalated).toBe(true);
      expect(diff?.frames).toBe(4);
      expect(diff!.spanMs).toBeGreaterThanOrEqual(1_700);
    } finally {
      await still.context.close();
    }
  });

  it("catches a slow change after the three shots through the fourth shot", async () => {
    const o = await open(STATIC_PAGE);
    try {
      // 3 枚目を撮った直後に色を変える（時間に依存しない、TDA M-2 on #374）
      // Change the colour right after the third shot (no timing dependence, TDA M-2 on #374)
      const original = o.page.screenshot.bind(o.page);
      let shots = 0;
      o.page.screenshot = (async (...a: Parameters<Page["screenshot"]>) => {
        const buf = await original(...a);
        shots += 1;
        if (shots === 3) {
          await o.page.evaluate(() => {
            document.documentElement.style.background = "#000";
          });
        }
        return buf;
      }) as Page["screenshot"];
      const diff = await captureFrameDiff(o.page, {
        deadlineAt: Date.now() + 60_000,
        timeoutMs: 6_000,
      });
      expect(diff?.escalated).toBe(true);
      expect(diff?.changed).toBe(true);
      expect(diff?.bbox).not.toBeNull();
    } finally {
      await o.context.close();
    }
  });

  it("does not scroll the page", async () => {
    const o = await open(doc(`<div style="height:5000px"></div>`));
    try {
      await o.page.evaluate(() => window.scrollTo(0, 120));
      await captureFrameDiff(o.page, { deadlineAt: Date.now() + 60_000 });
      expect(await o.page.evaluate(() => window.scrollY)).toBe(120);
    } finally {
      await o.context.close();
    }
  });

  it("returns null within the budget when the page blocks its main thread (timeout, fail-open)", async () => {
    const o = await open(BLOCKING_PAGE);
    try {
      await o.page.evaluate(() => {
        setTimeout(() => window.dispatchEvent(new Event("reftrix-block")), 0);
      });
      const started = Date.now();
      const diff = await captureFrameDiff(o.page, {
        deadlineAt: Date.now() + 60_000,
        timeoutMs: 600,
        intervalMs: 50,
      });
      expect(diff).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      await o.context.close();
    }
  });
});
