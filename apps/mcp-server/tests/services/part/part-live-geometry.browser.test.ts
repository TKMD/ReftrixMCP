// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実 Chromium でのパーツ実測（VR-M-01）: 番号付け → 測定 → スクリーンショット → 描画確認。
 * Real-Chromium check of part live geometry: numbering, measurement, screenshot and paint check.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import {
  PART_PID_ATTR,
  PartGeometryCapture,
  assignPartPids,
  groupDisjointRects,
  keepPaintedGeometry,
  hasPosition,
  type PartGeometryMap,
} from "../../../src/services/part/part-live-geometry";
import { logger } from "../../../src/utils/logger";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

const BTN =
  "display:block;width:160px;height:48px;background:rgb(20,90,200);color:#fff;border:0;font-size:18px";

const PAGE = `<!doctype html><html><body style="margin:0;background:#fff">
  <button id="visible" style="${BTN}">Visible</button>
  <button id="planted" ${PART_PID_ATTR}="999" style="${BTN}">Planted</button>
  <button id="hidden" style="${BTN};display:none">Hidden</button>
  <button id="transparent" style="${BTN};opacity:0">Transparent</button>
  <button id="nopointer" style="${BTN};pointer-events:none">No pointer</button>
  <div style="position:relative;width:300px">
    <button id="covered" style="${BTN}">Covered</button>
    <div style="position:absolute;inset:0;background:rgb(200,30,30)"></div>
  </div>
  <div style="position:relative;width:300px">
    <button id="underlink" style="${BTN}">Card</button>
    <a href="#x" style="position:absolute;inset:0"></a>
  </div>
  <div style="height:20px;overflow:hidden">
    <button id="clipped" style="${BTN};margin-top:40px">Clipped</button>
  </div>
  <a id="softtext" href="#t" style="display:inline-block;color:rgba(0,0,0,0.9);font:600 22px sans-serif">Soft text</a>
  <a id="smalltext" href="#s" style="display:inline-block;color:#333;font:11px sans-serif">small link</a>
  <svg style="display:none"><symbol id="ico" viewBox="0 0 24 24"><rect x="2" y="2" width="20" height="20" fill="rgb(30,30,30)"/></symbol></svg>
  <button id="spriteicon" aria-label="Sprite" style="display:block;width:32px;height:32px;padding:4px;border:0;background:transparent"><svg width="24" height="24"><use href="#ico"></use></svg></button>
  <div style="position:relative;width:300px;height:160px">
    <a id="gradcard" href="#g" style="display:block;width:300px;height:160px;background:rgb(40,140,90)"></a>
    <div style="position:absolute;inset:0;background:linear-gradient(rgba(0,0,0,0) 0%,rgba(0,0,0,0.75) 100%)"></div>
    <span style="position:absolute;left:12px;bottom:10px;color:#fff;font:600 16px sans-serif">Caption</span>
  </div>
  <a id="moving" href="#m" style="display:inline-block;padding:8px;background:rgb(200,120,20);color:#000;animation:slide 0.4s linear infinite">Moving</a>
  <style>@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}</style>
  <div style="height:1500px"></div>
  <button id="below" style="${BTN}">Below the fold</button>
</body></html>`;

async function pidOf(page: Page, id: string): Promise<number | null> {
  const v = await page.evaluate(
    (a: { id: string; attr: string }) =>
      document.getElementById(a.id)?.getAttribute(a.attr) ?? null,
    { id, attr: PART_PID_ATTR }
  );
  return v === null ? null : Number(v);
}

describe("PartGeometryCapture (real Chromium)", () => {
  it("keeps only parts whose own paint shows in the full-page screenshot", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(PAGE);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      const html = await page.content();
      expect(html).toContain(PART_PID_ATTR);
      // ページが仕込んだ番号は振り直される / A page-planted pid is replaced by our numbering
      expect(await pidOf(page, "planted")).not.toBe(999);

      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const geo = await cap.afterScreenshot(page, true, 800, png);
      expect(geo).not.toBeNull();

      // 位置を残したか（位置なしの候補もパーツとしては残る）/ Kept a position (unpositioned ones stay parts)
      const kept = async (id: string): Promise<boolean> =>
        hasPosition(geo!.get((await pidOf(page, id))!));
      const entry = async (id: string): Promise<{ unverified?: true; hidden?: true } | undefined> =>
        geo!.get((await pidOf(page, id))!);
      expect(await kept("visible")).toBe(true);
      expect(await kept("planted")).toBe(true);
      expect(await kept("nopointer")).toBe(true);
      expect(await kept("underlink")).toBe(true);
      expect(await kept("below")).toBe(true);
      // 半透明の文字・小さな文字・SVG スプライトのアイコンも描画として数える
      // Semi-transparent text, small text and SVG sprite icons count as painted
      expect(await kept("softtext")).toBe(true);
      expect(await kept("smalltext")).toBe(true);
      expect(await kept("spriteicon")).toBe(true);
      // 半透明のグラデーションと短い見出しが重なるカードは重なり順で残す
      // A card under a translucent gradient and a short caption is kept by paint order
      expect(await kept("gradcard")).toBe(true);
      // 撮影の間アニメーションを止めるので、動き続ける要素も位置がずれない
      // Animations are paused during the capture, so a moving element keeps its position
      expect(await kept("moving")).toBe(true);
      expect(await kept("hidden")).toBe(false);
      expect(await kept("transparent")).toBe(false);
      expect(await kept("covered")).toBe(false);
      expect(await kept("clipped")).toBe(false);
      // 非表示と確かめた候補（display:none）だけが hidden、覆われた・切り取られた候補は
      // 位置なしでパーツとして残る（無効のときと同じ）
      // Only proven-hidden candidates (display:none) are hidden; covered and clipped ones
      // stay parts without a position (as with the flag off)
      expect((await entry("hidden"))?.hidden).toBe(true);
      // opacity:0 は表示の途中かもしれない（スクロールで現れる要素など）ので捨てずに位置なし
      // opacity:0 may be mid-reveal (e.g. reveal on scroll): kept without a position, not dropped
      expect((await entry("transparent"))?.unverified).toBe(true);
      expect((await entry("covered"))?.unverified).toBe(true);
      expect((await entry("clipped"))?.unverified).toBe(true);

      const v = geo!.get((await pidOf(page, "visible"))!)!;
      expect(v).toMatchObject({ x: 0, y: 0, width: 160, height: 48 });
      expect(v.styles?.["background-color"]).toBe("rgb(20, 90, 200)");

      // 描画確認の後始末: 一時属性とスタイルシートが残らない / The paint check leaves nothing behind
      const leftovers = await page.evaluate(() => ({
        iso: document.querySelectorAll("[data-reftrix-iso]").length,
        sheets: document.adoptedStyleSheets.length,
        handle: "__reftrixIso" in window,
      }));
      expect(leftovers).toEqual({ iso: 0, sheets: 0, handle: false });
      // 測定が終わればアニメーションは再び動く / Animations run again after the measurement
      const t0 = await page.evaluate(() => Number(document.getAnimations()[0]?.currentTime ?? -1));
      await page.waitForTimeout(150);
      const t1 = await page.evaluate(() => Number(document.getAnimations()[0]?.currentTime ?? -1));
      expect(t1).toBeGreaterThan(t0);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("does not rescue parts under a modal scrim or an opaque layer", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
        <button id="dimmed" style="${BTN}">Dimmed</button>
        <div style="position:fixed;inset:0;background:rgba(0,0,0,0.5)"></div>
        <div style="position:fixed;left:0;bottom:0;width:400px;height:200px;background:#fff;color:#000">Dialog</div>
        <div style="height:1200px"></div>
        <div style="position:relative;width:300px">
          <button id="sheet" style="${BTN}">Under sheet</button>
          <div style="position:absolute;inset:0;background:rgb(240,240,240)"></div>
        </div>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await page.content();
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const geo = await cap.afterScreenshot(page, true, 800, png);
      const kept = async (id: string): Promise<boolean> =>
        hasPosition(geo?.get((await pidOf(page, id))!));
      expect(await kept("dimmed")).toBe(false);
      expect(await kept("sheet")).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);

  // TDA-PPA-M-1: 半透明のパーツが同系色の不透明な覆いの下にあると画素だけでは一致に見える
  // A translucent part under a similar-coloured opaque layer looks matched by pixels alone
  it("drops a translucent part under a similar-coloured opaque layer and keeps it uncovered", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const LIGHT = "display:block;width:160px;height:48px;background:#fff;opacity:0.6;border:0";
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#888">
        <button id="open" style="${LIGHT}"></button>
        <div style="position:relative;width:300px;margin-top:20px">
          <button id="consent" style="${LIGHT}"></button>
          <div style="position:absolute;inset:0;background:#ddd"></div>
        </div>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await page.content();
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const geo = await cap.afterScreenshot(page, true, 800, png);
      const kept = async (id: string): Promise<boolean> =>
        hasPosition(geo?.get((await pidOf(page, id))!));
      expect(await kept("open")).toBe(true);
      expect(await kept("consent")).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);

  // TDA-PPA-M-1 監査 L-2: 重なり順が無ければ半透明だけの一致は残さず、不透明な描画は残す
  // Without a paint order, translucent-only matches are dropped and opaque paint is kept
  it("drops translucent-only matches without a paint-order snapshot", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
        <button id="solid" style="${BTN}">Solid</button>
        <button id="faded" style="${BTN};opacity:0.5;margin-top:20px">Faded</button>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const stable = (await cap.afterScreenshot(page, true, 600))!;
      const withOrder = await keepPaintedGeometry(page, stable, png, true);
      const without = await keepPaintedGeometry(page, stable, png, true, undefined, undefined, {
        snapshot: null,
      });
      const solid = (await pidOf(page, "solid"))!;
      const faded = (await pidOf(page, "faded"))!;
      expect(withOrder.has(solid) && withOrder.has(faded)).toBe(true);
      expect(without.has(solid)).toBe(true);
      expect(without.has(faded)).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("returns null and does not throw when the page breaks the measurement", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body><button>Go</button></body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await page.close();
      await cap.beforeScreenshot(page);
      expect(await cap.afterScreenshot(page, true, 600, Buffer.alloc(0))).toBeNull();
    } finally {
      if (!page.isClosed()) await page.close();
    }
  }, 30_000);

  it("stops after the time budget and keeps unchecked candidates without a position", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0">
        <div style="position:relative;width:300px">
          <button style="${BTN}">Under</button>
          <a href="#y" style="position:absolute;left:0;top:0;width:300px;height:60px;color:#000;font-size:20px">Over</a>
        </div>
        <button style="${BTN};margin-top:20px">Alone</button></body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const stable = (await cap.afterScreenshot(page, true, 600))!;
      const groups = groupDisjointRects(stable);
      expect(groups.length).toBeGreaterThan(1);

      const unlimited = await keepPaintedGeometry(page, stable, png, true);
      // 時計は呼ぶたびに 1 秒進む: 開始 → 1 組目の前（残り 0.5 秒）→ 2 組目の前（使い切り）
      // The clock advances 1 s per call: start, before group 1 (0.5 s left), before group 2 (none)
      let t = 0;
      const limited = await keepPaintedGeometry(page, stable, png, true, 1500, () => (t += 1000));
      // 候補の多い組だけが確認され、残りの組は位置なし（unverified）で残る
      // Only the largest group is checked; the other groups stay without a position (unverified)
      const largest = [...groups].sort((p, q) => q.length - p.length)[0]!;
      const verified = [...limited].filter(([, g]) => !g.unverified).map(([pid]) => pid);
      const unverified = [...limited].filter(([, g]) => g.unverified).map(([pid]) => pid);
      expect(verified.length).toBeGreaterThan(0);
      expect(verified.every((pid) => largest.includes(pid))).toBe(true);
      expect(verified.length).toBeLessThan([...unlimited.values()].length);
      const rest = groups.filter((g) => g !== largest).flat();
      expect(unverified.sort()).toEqual([...rest].sort());
      // 予算 0 なら何も確認せず、全候補が位置なしで残る / With no budget nothing is checked
      const none = await keepPaintedGeometry(page, stable, png, true, 0);
      expect(none.size).toBe(stable.size);
      expect([...none.values()].every((g) => g.unverified === true)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("counts an overflow ancestor as clipping only on the containing-block chain", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0">
        <div style="overflow:hidden;height:0">
          <button id="fixedhead" style="${BTN};position:fixed;top:0;left:0">Fixed</button>
        </div>
        <div style="position:relative;margin-top:100px">
          <div style="overflow:hidden;width:10px;height:10px">
            <button id="escapes" style="${BTN};position:absolute;top:0;left:200px">Abs</button>
          </div>
        </div>
        <div style="overflow:hidden;width:20px;height:20px;margin-top:100px">
          <button id="clippedreal" style="${BTN}">Clipped</button>
        </div>
        <div style="position:relative;overflow:hidden;width:20px;height:20px;margin-top:40px">
          <button id="clippedabs" style="${BTN};position:absolute;top:0;left:0">Abs</button>
        </div>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await page.content();
      await cap.beforeScreenshot(page);
      const before = (cap as unknown as { before: Map<number, { unverified?: true }> }).before;
      const status = async (id: string): Promise<string> => {
        const g = before.get((await pidOf(page, id))!);
        return g === undefined ? "absent" : g.unverified ? "unverified" : "positioned";
      };
      // fixed は transform の無い祖先の overflow で切られない / fixed escapes ancestors without a transform
      expect(await status("fixedhead")).toBe("positioned");
      // absolute は位置指定の無い祖先の overflow で切られない / absolute escapes unpositioned ancestors
      expect(await status("escapes")).toBe("positioned");
      // 包含ブロックの連鎖にある祖先は切る（捨てずに位置なし）/ A chain ancestor clips (kept, no position)
      expect(await status("clippedreal")).toBe("unverified");
      expect(await status("clippedabs")).toBe("unverified");
      await cap.release();
    } finally {
      await page.close();
    }
  }, 60_000);

  it("keeps off-screen content-visibility:auto and reveal-on-scroll parts (TDA M-2)", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0">
        <button id="top" style="${BTN}">Top</button>
        <div style="height:3000px"></div>
        <section style="content-visibility:auto;contain-intrinsic-size:auto 200px">
          <button id="lazy" style="${BTN}">Lazy</button>
        </section>
        <button id="reveal" style="${BTN};opacity:0;transition:opacity .5s">Reveal</button>
        <button id="gone" style="${BTN};display:none">Gone</button>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await page.content();
      await cap.beforeScreenshot(page);
      const before = (cap as unknown as { before: PartGeometryMap }).before;
      const get = async (id: string): Promise<{ unverified?: true; hidden?: true } | undefined> =>
        before.get((await pidOf(page, id))!);
      // 画面外の content-visibility:auto と opacity:0 は捨てない / Neither is dropped
      expect((await get("lazy"))?.hidden).toBeUndefined();
      expect(await get("lazy")).toBeDefined();
      expect((await get("reveal"))?.unverified).toBe(true);
      expect((await get("gone"))?.hidden).toBe(true);
      await cap.release();
    } finally {
      await page.close();
    }
  }, 60_000);

  it("skips the paint-order snapshot when no paint check will run (L-12)", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const snapshotOf = (cap: PartGeometryCapture): unknown =>
      (cap as unknown as { paintOrderSnapshot: unknown }).paintOrderSnapshot;
    try {
      await page.setContent(
        `<!doctype html><html><body><button style="${BTN}">Go</button></body></html>`
      );
      // 締め切りまでに予算が残らない / No budget left before the deadline
      const late = new PartGeometryCapture();
      await late.start(page);
      await late.beforeScreenshot(page, Date.now());
      expect(snapshotOf(late)).toBeNull();
      await late.release();
      // 予算があれば撮る / With a budget it is taken
      const onTime = new PartGeometryCapture();
      await onTime.start(page);
      await onTime.beforeScreenshot(page, Date.now() + 60_000);
      expect(snapshotOf(onTime)).not.toBeNull();
      await onTime.release();
    } finally {
      await page.close();
    }
  }, 60_000);

  async function capture(
    page: Page,
    html: string,
    opts: { deadlineAt?: number; beforeContent?: () => Promise<void> } = {}
  ): Promise<PartGeometryMap | null> {
    await page.setContent(html);
    const cap = new PartGeometryCapture();
    await cap.start(page);
    if (opts.beforeContent) await opts.beforeContent();
    cap.noteSerializedHtml(await page.content());
    await cap.beforeScreenshot(page);
    const png = await page.screenshot({ fullPage: true, type: "png" });
    return cap.afterScreenshot(page, true, 600, png, opts.deadlineAt);
  }

  it("drops a part covered by an overlay that has a CSS transition", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      const geo = await capture(
        page,
        `<!doctype html><html><body style="margin:0">
          <button id="ok" style="${BTN}">Ok</button>
          <div style="position:relative;width:300px">
            <button id="covered" style="${BTN}">Covered</button>
            <div style="position:absolute;inset:0;background:rgb(200,30,30);transition:all 1s"></div>
          </div></body></html>`
      );
      expect(hasPosition(geo!.get((await pidOf(page, "ok"))!))).toBe(true);
      // 位置は残さず、パーツとしては残る / No position, but still a part
      expect(geo!.get((await pidOf(page, "covered"))!)?.unverified).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("does not use a pid the page copied onto another element", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      const geo = await capture(
        page,
        `<!doctype html><html><body style="margin:0">
          <button id="h" style="${BTN};display:none">Hidden</button>
          <button id="v" style="${BTN}">Visible</button>
          <button id="other" style="${BTN}">Other</button></body></html>`,
        {
          beforeContent: async () => {
            await page.evaluate((attr: string) => {
              const v = document.getElementById("v")!.getAttribute(attr)!;
              document.getElementById("h")!.setAttribute(attr, v);
            }, PART_PID_ATTR);
          },
        }
      );
      // 2 回現れる番号は位置も style も持たない / A pid that occurs twice has no position or styles
      const copied = geo!.get((await pidOf(page, "v"))!);
      expect(hasPosition(copied)).toBe(false);
      expect(copied?.styles).toBeUndefined();
      expect(hasPosition(geo!.get((await pidOf(page, "other"))!))).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("falls back (null) when no time is left, and keeps a covered part without a position", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      const html = `<!doctype html><html><body style="margin:0"><button style="${BTN}">Go</button></body></html>`;
      expect(await capture(page, html, { deadlineAt: Date.now() + 1000 })).toBeNull();
      expect(await capture(page, html)).not.toBeNull();
      const covered = `<!doctype html><html><body style="margin:0"><div style="position:relative">
        <button style="${BTN}">Go</button>
        <div style="position:absolute;inset:0;background:#000"></div></div></body></html>`;
      const geo = await capture(page, covered);
      expect(geo).not.toBeNull();
      expect([...geo!.values()].some((g) => hasPosition(g))).toBe(false);
      expect([...geo!.values()].every((g) => g.unverified)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("does not number a page with more elements than the cap", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body>${"<p>x</p>".repeat(10)}</body></html>`);
      await expect(assignPartPids(page, 5)).rejects.toThrow(/more than 5 elements/);
      expect(
        await page.evaluate(
          (attr: string) => document.querySelectorAll("[" + attr + "]").length,
          PART_PID_ATTR
        )
      ).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);

  // PLG-DEFAULT-M-1: 予算が 1 組分しか無いとき、確かめるのは抽出が残しそうな候補を多く含む組。
  // 大きさ順の分け方なら最初の組は nav と下のボタンで、nav の中のリンクは位置を失っていた。
  // With a budget for one group only, the group checked is the one holding most likely-kept
  // candidates; size-first grouping would check the nav and the buttons and leave the links
  // inside the nav without a position.
  it("spends a one-group budget on the leaf candidates rather than their container (PLG-DEFAULT-M-1)", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const LINK =
      "display:inline-block;margin:8px;padding:6px;background:rgb(20,90,200);color:#fff;font:16px sans-serif";
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
        <nav id="nav" style="width:700px;height:120px;background:rgb(230,230,230)">
          <a id="l1" href="#1" style="${LINK}">One</a><a id="l2" href="#2" style="${LINK}">Two</a>
        </nav>
        <div style="height:400px"></div>
        <button id="b1" style="${BTN}">B1</button>
        <button id="b2" style="${BTN}">B2</button>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      // 開始時刻を今にすると割合の予算はほぼ 0 で、最初の組だけを確かめる
      // A start time of "now" gives a near-zero share budget: only the first group is checked
      const geo = (await cap.afterScreenshot(page, true, 600, png, undefined, Date.now()))!;
      const kept = async (id: string): Promise<boolean> =>
        hasPosition(geo.get((await pidOf(page, id))!));
      expect(await kept("l1")).toBe(true);
      expect(await kept("l2")).toBe(true);
      expect(await kept("b1")).toBe(true);
      expect(await kept("b2")).toBe(true);
      expect(await kept("nav")).toBe(false);
      expect(geo.get((await pidOf(page, "nav"))!)?.unverified).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);
  it("judges a long page in row bands: gaps skipped, a tall part summed across bands (PLG-DEFAULT-M-1)", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const TALL = "position:absolute;top:100px;display:block;width:300px;height:9000px";
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
        <div style="position:relative;height:12000px">
          <a id="tallok" href="#a" style="${TALL};left:0;background:rgb(30,140,60)"></a>
          <a id="tallcov" href="#b" style="${TALL};left:400px;background:rgb(30,60,160)"></a>
          <div style="position:absolute;left:400px;top:5500px;width:300px;height:3600px;background:rgb(200,30,30)"></div>
          <button id="bottom" style="${BTN};position:absolute;left:0;top:11800px">Bottom</button>
        </div>
      </body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: true, type: "png" });
      const info = vi.spyOn(logger, "info");
      const geo = (await cap.afterScreenshot(page, true, 800, png))!;
      // 帯の撮影を使った（フルページに戻っていない）/ Band captures were used (no full-page fallback)
      const stats = info.mock.calls.find((c) => c[0] === "[PartLiveGeometry] Paint check")?.[1] as
        | { bandGroups: number; checkedGroups: number }
        | undefined;
      info.mockRestore();
      expect(stats?.bandGroups).toBeGreaterThan(0);
      expect(stats?.bandGroups).toBe(stats?.checkedGroups);
      const kept = async (id: string): Promise<boolean> =>
        hasPosition(geo.get((await pidOf(page, id))!));
      // 9,000 行の候補は 4,320 行ずつの帯にまたがって判定される。覆いは下の 40%（2 本目・3 本目の帯）
      // The 9,000-row candidates span 4,320-row bands; the cover hides the lower 40% (2nd/3rd band)
      expect(await kept("tallok")).toBe(true);
      expect(await kept("tallcov")).toBe(false);
      // 下のボタンは長い隙間の先の別の帯で撮られる / The bottom button is captured in its own band
      expect(await kept("bottom")).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);
  it("keeps full-page shots after the first group within the budget on the injected clock (TDA M-1)", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0">
        <div style="position:relative;width:300px">
          <button style="${BTN}">Under</button>
          <a href="#y" style="position:absolute;left:0;top:0;width:300px;height:60px;color:#000;font-size:20px">Over</a>
        </div>
        <nav style="width:400px;padding:8px;background:#eee">
          <a href="#1" style="display:inline-block;padding:6px">One</a>
          <a href="#2" style="display:inline-block;padding:6px">Two</a>
        </nav>
        <button style="${BTN};margin-top:20px">Alone</button></body></html>`);
      const cap = new PartGeometryCapture();
      await cap.start(page);
      await cap.beforeScreenshot(page);
      const png = await page.screenshot({ fullPage: false, type: "png" });
      const stable = (await cap.afterScreenshot(page, false, 600))!;
      expect(groupDisjointRects(stable).length).toBeGreaterThan(1);
      // 注入した時計: 撮影 1 枚ごとに 700 ms 進む。フルページの経路（fullPage=false は帯を使わない）
      // Injected clock: 700 ms per shot. The full-page path (fullPage=false never uses bands)
      let t = 10_000;
      // 予約（10%）と最初の組（2 枚 = 1,400 ms）の後に、2 組目が見込みどおり収まる予算
      // A budget where, after the reserve (10%) and the first group (2 shots = 1,400 ms), the
      // second group fits its prediction
      const budget = 3_200;
      const calls: Array<{ at: number; timeout: number }> = [];
      const real = page.screenshot.bind(page);
      page.screenshot = (async (options?: Parameters<Page["screenshot"]>[0]) => {
        calls.push({ at: t, timeout: options?.timeout ?? Infinity });
        t += 700;
        return real(options);
      }) as Page["screenshot"];
      const out = await keepPaintedGeometry(page, stable, png, false, budget, () => t);
      expect(calls.length).toBeGreaterThanOrEqual(4);
      // 最初の組（2 枚）より後の撮影は、待ちを含めて予算の締め切りまでに終わる
      // Every shot after the first group, including its wait, ends by the budget's deadline
      for (const c of calls.slice(2)) expect(c.at + c.timeout).toBeLessThanOrEqual(10_000 + budget);
      // 予算が尽きた組の候補は位置なしで残る / Candidates of unreached groups stay without a position
      expect(out.size).toBe(stable.size);
      expect([...out.values()].some((g) => g.unverified === true)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);
});
