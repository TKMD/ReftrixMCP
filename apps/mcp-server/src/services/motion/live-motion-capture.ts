// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Live motion capture / 実ブラウザでの動きの記録（ADR-0057）
 *
 * ページの script より前に `addInitScript` で hook を入れ（`HTMLCanvasElement` /
 * `OffscreenCanvas` の `getContext`、`transferControlToOffscreen`、`requestAnimationFrame`、
 * `IntersectionObserver`）、取り込みの終わりに、同期の `page.evaluate` 2 回（`begin` と `finish`）で集める。ライブラリは
 * 3 段の根拠（グローバル変数 / DOM の印 / 振る舞い）で判定する。結果は Node 側で Zod で検証し、
 * 件数と文字列長に上限を設ける。どの失敗・時間切れも null（fail-open）。
 *
 * 「検出されなかった」は「動きが無い」ではない。bundle されたライブラリは DOM の印や振る舞いが
 * 無ければ見えず、Web Worker 内の描画も見えない。
 *
 * Hooks are installed with `addInitScript` before any page script (`getContext` on
 * `HTMLCanvasElement` / `OffscreenCanvas`, `transferControlToOffscreen`, `requestAnimationFrame`,
 * `IntersectionObserver`) and read with two synchronous `page.evaluate` calls (`begin` and `finish`) near the end of the ingest. Libraries
 * are identified with three tiers of evidence (globals / DOM marks / behaviour). Node re-validates
 * the result with Zod and caps counts and string lengths. Any failure or timeout yields null
 * (fail-open). "Not detected" does not mean "no motion": a bundled library without DOM marks or
 * behaviour stays invisible, and so does rendering inside a Web Worker.
 *
 * @module services/motion/live-motion-capture
 */

import type { BrowserContext, Page } from "playwright";
import { z } from "zod";
import { logger } from "../../utils/logger";

// =============================================
// 定数 / Constants
// =============================================

/** ページに置く記録の読み口の名前 / Name of the in-page record accessor */
export const LIVE_MOTION_RECORD_KEY = "__reftrixLiveMotion";

/** 記録の形の版 / Version of the record shape */
export const LIVE_MOTION_PAYLOAD_VERSION = 1;

/** rAF の回数を数える窓（ms）/ Window over which rAF calls are counted (ms) */
export const LIVE_MOTION_SAMPLE_MS = 500;

/** 集める処理の上限時間（ms）/ Collection time budget (ms) */
export const LIVE_MOTION_TIMEOUT_MS = 3_000;

/**
 * 取り込みの締め切りの手前に残す余裕（ms）。これを差し引いた残りが窓より短ければ集めない。
 * Margin kept before the ingest deadline; no collection when what remains is shorter than the
 * sampling window.
 */
export const LIVE_MOTION_DEADLINE_MARGIN_MS = 5_000;

/** 一覧に載せる canvas / video の上限 / Max canvases and videos listed */
export const LIVE_MOTION_MAX_LISTED = 50;

/**
 * ページから受け取る記録の文字数の上限（JSON 文字列、64KB）。超えたら記録なし。
 * Max characters of the record received from the page (JSON string, 64 KB); above it, no record.
 */
export const LIVE_MOTION_MAX_PAYLOAD_CHARS = 65_536;

/** ブラウザ内で覚える context を持つ canvas の上限 / Max context-bearing canvases tracked in page */
export const LIVE_MOTION_MAX_TRACKED = 200;

/** 判定するライブラリ / Libraries identified */
export const LIVE_MOTION_LIBRARY_IDS = [
  "gsap",
  "scrolltrigger",
  "lottie",
  "swiper",
  "three",
  "pixi",
  "animejs",
  "framer-motion",
] as const;
export type LiveMotionLibraryId = (typeof LIVE_MOTION_LIBRARY_IDS)[number];

/** 根拠の種類（この順に並べる）/ Evidence kinds (in this order) */
export const LIVE_MOTION_EVIDENCE = ["global", "dom", "behaviour"] as const;
export type LiveMotionEvidence = (typeof LIVE_MOTION_EVIDENCE)[number];

/** 記録する context の種類 / Context types recorded */
const CONTEXT_TYPES = ["webgl", "webgl2", "2d", "bitmaprenderer", "webgpu", "other"] as const;

/** headless で見えない理由 / Reasons rendering is not observable headless */
export const LIVE_MOTION_UNOBSERVABLE_REASONS = [
  "webgl_context_refused",
  "webgl_unavailable",
  "rendering_in_worker",
] as const;
export type LiveMotionUnobservableReason = (typeof LIVE_MOTION_UNOBSERVABLE_REASONS)[number];

/** WebGL がどう見えるか / How WebGL is observable on this host */
export type WebGLObservability = "hardware" | "software" | "unavailable";

/** ソフトウェア描画の renderer 名 / Software renderer names */
export const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software|basic render|mesa offscreen|lavapipe/i;

/** 版として受け付ける形 / Accepted version token */
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/;

/** WebGL を使うライブラリ / Libraries that render with WebGL */
const WEBGL_LIBRARIES: ReadonlySet<LiveMotionLibraryId> = new Set(["three", "pixi"]);

// =============================================
// ブラウザ内の hook（文字列。esbuild の変換を受けない）
// In-page hook (a string, never transformed by esbuild)
// =============================================

/**
 * ページの script より前に走る hook。関数は Proxy で包む（`name` は元の名前を返すが、
 * `Function.prototype.toString` は名前の無い `function () { [native code] }` を返し、包んだ
 * `IntersectionObserver` で作ったインスタンスの `constructor` は包んだ側と一致しないので、包みは
 * 見分けられる）。使う組み込みは init 時に関数そのものを保存し、ページから引き直さない（SEC M-1）。
 * 読み口は書き換え・再定義できない（`configurable: false`）。記録は自前の serializer（own の key だけを
 * 辿り、`toJSON` を呼ばない。`Object.prototype.toJSON` / `Array.prototype.toJSON` で偽造も破損もされ
 * ない）で文字列にし、64KB を超えたら null。context を持つ canvas は数と WeakRef だけで覚え、強参照で
 * 持たない（tracked-issues testing.md §52 L-2 / L-3）。ページの値は信用せず Node 側で検証する。
 *
 * Runs before any page script. Functions are wrapped with Proxy: `name` still returns the original
 * name, but `Function.prototype.toString` returns a nameless `function () { [native code] }`, and an
 * instance made through the wrapped `IntersectionObserver` has a `constructor` that is not the
 * wrapper, so the wrapping is detectable. Built-ins are saved as functions at init and never looked
 * up from the page again (SEC M-1). The accessor cannot be overwritten or redefined
 * (`configurable: false`). The record is serialized by our own serializer (own keys only, never
 * calling `toJSON`, so `Object.prototype.toJSON` / `Array.prototype.toJSON` can neither forge nor
 * break it) and dropped (null) above 64 KB. Context-bearing canvases are kept as tallies plus
 * WeakRefs, never strongly (tracked-issues testing.md §52 L-2 / L-3). Page values are untrusted and
 * re-validated in Node.
 */
export const LIVE_MOTION_INIT_SCRIPT = `(function () {
  "use strict";
  var KEY = "${LIVE_MOTION_RECORD_KEY}";
  var MAX_LISTED = ${LIVE_MOTION_MAX_LISTED};
  var MAX_TRACKED = ${LIVE_MOTION_MAX_TRACKED};
  var MAX_CHARS = ${LIVE_MOTION_MAX_PAYLOAD_CHARS};
  // 組み込みは init 時（ページの script より前）に関数そのものを保存し、以後はページから引き直さない。
  // ページが後で Reflect.apply などを書き換えても、本物の関数を盗まれたり記録を外されたりしない。
  // Built-ins are saved as functions at init (before any page script) and never looked up from
  // the page again, so later overrides (Reflect.apply, ...) cannot steal originals or skip records.
  var apply = Reflect.apply;
  var construct = Reflect.construct;
  var P = Proxy;
  var defineProp = Object.defineProperty;
  var freeze = Object.freeze;
  var createObj = Object.create;
  var hasOwn = Object.prototype.hasOwnProperty;
  var WM = WeakMap;
  var wmGet = WM.prototype.get;
  var wmSet = WM.prototype.set;
  var wmHas = WM.prototype.has;
  var Str = String;
  var toLower = Str.prototype.toLowerCase;
  var strSlice = Str.prototype.slice;
  var Num = Number;
  var isFin = isFinite;
  var mMax = Math.max;
  var mMin = Math.min;
  var mRound = Math.round;
  var isArr = Array.isArray;
  var reExec = RegExp.prototype.exec;
  var stringify = JSON.stringify;
  var objKeys = Object.keys;
  var Err = Error;
  var WR = typeof WeakRef === "function" ? WeakRef : null;
  var wrDeref = WR ? WR.prototype.deref : null;
  var connGet = null;
  try { connGet = Object.getOwnPropertyDescriptor(Node.prototype, "isConnected").get; } catch (e) {}
  try { if (apply(hasOwn, window, [KEY])) return; } catch (e) { return; }

  function bag() { return createObj(null); }
  function put(arr, v) {
    var d = createObj(null);
    d.value = v; d.writable = true; d.enumerable = true; d.configurable = true;
    defineProp(arr, arr.length, d);
  }
  function wmGetOf(m, k) { return apply(wmGet, m, [k]); }
  function wmHasOf(m, k) { return apply(wmHas, m, [k]); }
  function lower(s) { return apply(toLower, s, []); }
  function cut(s, n) { return s.length > n ? apply(strSlice, s, [0, n]) : s; }

  var counts = { requested: bag(), succeeded: bag(), failed: bag(), mismatched: bag() };
  var offscreen = { requested: bag(), succeeded: bag(), failed: bag() };
  var ctxOf = new WM();
  // context を持つ canvas は、数と種類の集計と WeakRef だけで覚える。canvas そのものは強参照で持たず、
  // ページが捨てた canvas の GC を妨げない。回収された canvas は、DOM に繋がっていたら回収されない
  // ので、DOM の外にあったものとして数える。
  // Context-bearing canvases are kept as tallies plus WeakRefs only, never strongly, so canvases the
  // page dropped can be collected. A collected canvas cannot have been attached to the DOM, so it
  // counts as off-DOM.
  var trackedCount = 0;
  var trackedTypes = bag();
  var trackedRefs = [];
  var transferred = 0;
  var rafCalls = 0;
  var ioCount = 0;
  function norm(t) {
    var s;
    try { s = lower(Str(t)); } catch (e) { return "other"; }
    if (s === "experimental-webgl") return "webgl";
    if (s === "webgl" || s === "webgl2" || s === "2d" || s === "bitmaprenderer" || s === "webgpu") return s;
    return "other";
  }
  function bump(o, k) { o[k] = (o[k] || 0) + 1; }
  // null prototype のオブジェクトに写す。Object.prototype の setter（ページが定義したもの）に値を
  // 吸われない。/ Copy into a null-prototype object so setters the page defined on
  // Object.prototype cannot swallow the values.
  function copy(o) { var r = bag(); for (var k in o) { r[k] = o[k]; } return r; }

  // 記録を JSON 文字列にする自前の serializer。組み込みの JSON.stringify は値の toJSON を呼ぶので、
  // ページが Object.prototype.toJSON（偽の記録を返す）や Array.prototype.toJSON（Prototype.js が定義
  // する）を定義していると、記録が偽造されるか壊れる。ここでは own の key だけを辿り、文字列の
  // 引用だけを保存済みの JSON.stringify（プリミティブには toJSON を呼ばない）に任せる。
  // Our own serializer for the record. The built-in JSON.stringify calls a value's toJSON, so a page
  // defining Object.prototype.toJSON (returning a forged record) or Array.prototype.toJSON (as
  // Prototype.js does) could forge or break the record. This walks own keys only and leaves just the
  // quoting of strings to the saved JSON.stringify (which never calls toJSON on a primitive).
  function ser(v, depth) {
    if (v === null) return "null";
    var t = typeof v;
    if (t === "boolean") return v ? "true" : "false";
    if (t === "number") return isFin(v) ? Str(v) : "null";
    if (t === "string") return apply(stringify, null, [v]);
    if (t !== "object" || depth > 8) throw new Err("unserializable");
    var out = "";
    var n;
    var first = true;
    if (isArr(v)) {
      out = "[";
      n = v.length;
      for (var i = 0; i < n; i++) {
        out += (i === 0 ? "" : ",") + (typeof v[i] === "undefined" ? "null" : ser(v[i], depth + 1));
      }
      return out + "]";
    }
    var keys = apply(objKeys, null, [v]);
    out = "{";
    n = keys.length;
    for (var j = 0; j < n; j++) {
      var k = keys[j];
      var item = v[k];
      if (typeof item === "undefined") continue;
      out += (first ? "" : ",") + apply(stringify, null, [k]) + ":" + ser(item, depth + 1);
      first = false;
    }
    return out + "}";
  }

  var canvasProto = window.HTMLCanvasElement ? HTMLCanvasElement.prototype : null;
  var origGet = canvasProto ? canvasProto.getContext : null;
  var wrappedGet = null;
  if (typeof origGet === "function") {
    wrappedGet = new P(origGet, {
      apply: function (target, self, args) {
        var res = apply(target, self, args);
        try {
          var t = norm(args[0]);
          bump(counts.requested, t);
          if (res) {
            bump(counts.succeeded, t);
            if (!wmHasOf(ctxOf, self)) {
              apply(wmSet, ctxOf, [self, t]);
              if (trackedCount < MAX_TRACKED) {
                trackedCount++;
                if (t === "webgl" || t === "webgl2") bump(trackedTypes, t);
                if (WR) put(trackedRefs, new WR(self));
              }
            }
          } else if (wmHasOf(ctxOf, self) && wmGetOf(ctxOf, self) !== t) {
            bump(counts.mismatched, t);
          } else {
            bump(counts.failed, t);
          }
        } catch (e) {}
        return res;
      }
    });
    try { canvasProto.getContext = wrappedGet; } catch (e) { wrappedGet = null; }
  }
  if (canvasProto && typeof canvasProto.transferControlToOffscreen === "function") {
    try {
      canvasProto.transferControlToOffscreen = new P(canvasProto.transferControlToOffscreen, {
        apply: function (target, self, args) { transferred++; return apply(target, self, args); }
      });
    } catch (e) {}
  }
  if (typeof window.OffscreenCanvas === "function" && typeof OffscreenCanvas.prototype.getContext === "function") {
    try {
      OffscreenCanvas.prototype.getContext = new P(OffscreenCanvas.prototype.getContext, {
        apply: function (target, self, args) {
          var res = apply(target, self, args);
          try {
            var t = norm(args[0]);
            bump(offscreen.requested, t);
            if (res) bump(offscreen.succeeded, t); else bump(offscreen.failed, t);
          } catch (e) {}
          return res;
        }
      });
    } catch (e) {}
  }
  if (typeof window.requestAnimationFrame === "function") {
    try {
      window.requestAnimationFrame = new P(window.requestAnimationFrame, {
        apply: function (target, self, args) { rafCalls++; return apply(target, self, args); }
      });
    } catch (e) {}
  }
  if (typeof window.IntersectionObserver === "function") {
    try {
      window.IntersectionObserver = new P(window.IntersectionObserver, {
        construct: function (target, args, newTarget) { ioCount++; return construct(target, args, newTarget); }
      });
    } catch (e) {}
  }

  var docProto = Document.prototype;
  var qsa = docProto.querySelectorAll;
  var qs = docProto.querySelector;
  var createEl = docProto.createElement;
  var getAnims = typeof docProto.getAnimations === "function" ? docProto.getAnimations : null;
  var now = performance.now.bind(performance);
  var raf0 = 0;
  var t0 = now();
  var rectOf = Element.prototype.getBoundingClientRect;
  var getAttr = Element.prototype.getAttribute;

  function all(sel) { try { return apply(qsa, document, [sel]); } catch (e) { return []; } }
  function any(sel) { try { return !!apply(qs, document, [sel]); } catch (e) { return false; } }
  function num(v) { var n = Num(v); return isFin(n) && n >= 0 ? mRound(n) : 0; }
  function ver(v) {
    if (v === null || v === undefined) return null;
    var t = typeof v;
    if (t !== "string" && t !== "number") return null;
    return cut(Str(v), 64);
  }
  function len(fn) {
    try { var r = fn(); return r && typeof r.length === "number" ? num(r.length) : null; } catch (e) { return null; }
  }
  function box(el) {
    try { var r = apply(rectOf, el, []); return { w: num(r.width), h: num(r.height) }; } catch (e) { return { w: 0, h: 0 }; }
  }
  function connected(el) {
    try { return connGet ? !!apply(connGet, el, []) : true; } catch (e) { return true; }
  }

  function libraries() {
    var map = createObj(null);
    var order = [];
    function add(id, ev, version, activity) {
      var e = map[id];
      if (!e) { e = { id: id, evidence: [], version: null, activity: null }; map[id] = e; put(order, id); }
      var seen = false;
      for (var q = 0; q < e.evidence.length; q++) { if (e.evidence[q] === ev) seen = true; }
      if (!seen) put(e.evidence, ev);
      if (e.version === null && version !== null && version !== undefined) e.version = version;
      if (typeof activity === "number" && isFin(activity)) e.activity = mMax(e.activity || 0, num(activity));
    }
    var w = window;
    try {
      var g = w.gsap;
      if (g && typeof g.to === "function") {
        add("gsap", "global", ver(g.version), len(function () { return g.globalTimeline.getChildren(); }));
      }
    } catch (e) {}
    try { if (isArr(w.gsapVersions) && w.gsapVersions.length > 0) add("gsap", "global", ver(w.gsapVersions[0])); } catch (e) {}
    try { if (w.TweenMax || w.TweenLite) add("gsap", "global", null); } catch (e) {}
    try {
      var st = w.ScrollTrigger;
      if (st && typeof st.getAll === "function") add("scrolltrigger", "global", null, len(function () { return st.getAll(); }));
    } catch (e) {}
    try {
      var lt = w.lottie || w.bodymovin;
      if (lt && typeof lt === "object" && typeof lt.loadAnimation === "function") {
        add("lottie", "global", ver(lt.version), typeof lt.getRegisteredAnimations === "function" ? len(function () { return lt.getRegisteredAnimations(); }) : null);
      }
    } catch (e) {}
    try { if (typeof w.Swiper === "function") add("swiper", "global", null); } catch (e) {}
    try { if (w.THREE && typeof w.THREE === "object" && w.THREE.REVISION !== undefined) { var rv = ver(w.THREE.REVISION); add("three", "global", rv === null ? null : "r" + rv); } } catch (e) { try { add("three", "global", null); } catch (e2) {} }
    try { if (w.__THREE__ !== undefined && w.__THREE__ !== null) { var rv2 = ver(w.__THREE__); add("three", "global", rv2 === null ? null : "r" + rv2); } } catch (e) {}
    try { if (w.PIXI && typeof w.PIXI === "object") add("pixi", "global", ver(w.PIXI.VERSION)); } catch (e) {}
    try {
      var an = w.anime;
      if (typeof an === "function") add("animejs", "global", ver(an.version), isArr(an.running) ? an.running.length : null);
    } catch (e) {}

    if (any(".pin-spacer")) add("scrolltrigger", "dom", null);
    if (any("lottie-player, dotlottie-player, dotlottie-wc, [id^='__lottie_element_']")) add("lottie", "dom", null);
    if (any(".swiper-initialized, .swiper-container-initialized")) add("swiper", "dom", null);
    if (any("[data-framer-appear-id]")) add("framer-motion", "dom", null);
    var engines = all("canvas[data-engine^='three.js']");
    if (engines.length > 0) {
      var m = null;
      try { m = apply(reExec, /r(\\d{1,4})/, [Str(apply(getAttr, engines[0], ["data-engine"]))]); } catch (e) {}
      add("three", "dom", m ? "r" + m[1] : null);
      var live = 0;
      for (var i = 0; i < engines.length && i < MAX_LISTED; i++) {
        var ct = wmGetOf(ctxOf, engines[i]);
        if (ct === "webgl" || ct === "webgl2") live++;
      }
      if (live > 0) add("three", "behaviour", null, live);
    }
    var out = [];
    for (var j = 0; j < order.length; j++) put(out, map[order[j]]);
    return out;
  }

  function snapshot(rafDelta, sampledMs) {
    var canvases = all("canvas");
    var listedCanvases = [];
    for (var i = 0; i < canvases.length && i < MAX_LISTED; i++) {
      try {
        var c = canvases[i];
        var b = box(c);
        put(listedCanvases, {
          width: num(c.width), height: num(c.height), cssWidth: b.w, cssHeight: b.h,
          contextType: wmGetOf(ctxOf, c) || null, visible: b.w > 0 && b.h > 0
        });
      } catch (e) {}
    }
    var videos = all("video");
    var listedVideos = [];
    for (var k = 0; k < videos.length && k < MAX_LISTED; k++) {
      try {
        var v = videos[k];
        var vb = box(v);
        var paused = !!v.paused;
        put(listedVideos, {
          cssWidth: vb.w, cssHeight: vb.h, autoplay: !!v.autoplay, loop: !!v.loop, muted: !!v.muted,
          paused: paused,
          playing: !paused && !v.ended && v.readyState > 2 && v.currentTime > 0,
          hasSource: !!(v.currentSrc || v.srcObject)
        });
      } catch (e) {}
    }
    var running = 0;
    if (getAnims) {
      try {
        var anims = apply(getAnims, document, []);
        for (var a = 0; a < anims.length && a < 10000; a++) { if (anims[a].playState === "running") running++; }
      } catch (e) {}
    }
    var offDom = 0;
    // WeakRef が無い環境では DOM の外の数は分からず 0 にする / without WeakRef the off-DOM count is unknown (0)
    for (var t = 0; t < trackedRefs.length; t++) {
      var el = null;
      try { el = apply(wrDeref, trackedRefs[t], []); } catch (e) {}
      if (!el || !connected(el)) offDom++;
    }
    return {
      v: ${LIVE_MOTION_PAYLOAD_VERSION},
      hookIntact: !!wrappedGet && canvasProto.getContext === wrappedGet,
      sampledMs: sampledMs,
      rafCalls: rafDelta,
      intersectionObservers: ioCount,
      runningAnimations: running,
      contexts: { requested: copy(counts.requested), succeeded: copy(counts.succeeded), failed: copy(counts.failed), mismatched: copy(counts.mismatched) },
      offscreen: { requested: copy(offscreen.requested), succeeded: copy(offscreen.succeeded), failed: copy(offscreen.failed) },
      transferredToOffscreen: transferred,
      trackedContexts: trackedCount,
      offDomContexts: offDom,
      canvases: { total: canvases.length, listed: listedCanvases },
      videos: { total: videos.length, listed: listedVideos },
      libraries: libraries(),
      probe: probe()
    };
  }

  function probe() {
    try {
      var c = apply(createEl, document, ["canvas"]);
      var gl = origGet ? (apply(origGet, c, ["webgl2"]) || apply(origGet, c, ["webgl"])) : null;
      if (!gl) return { available: false, renderer: null };
      var r = null;
      try {
        var ext = gl.getExtension("WEBGL_debug_renderer_info");
        r = cut(Str(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)), 256);
      } catch (e) {}
      try { var lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext(); } catch (e) {}
      return { available: true, renderer: r };
    } catch (e) { return { available: false, renderer: null }; }
  }

  var api = freeze({
    contextOf: function (el) { try { return wmGetOf(ctxOf, el) || null; } catch (e) { return null; } },
    webglContexts: function () {
      return { webgl: trackedTypes.webgl || 0, webgl2: trackedTypes.webgl2 || 0 };
    },
    // 窓の始まりを覚える。Node がサンプルの時間だけ待ってから finish を呼ぶ。Promise を返さず、どちらも
    // プリミティブ（真偽値・文字列）を同期で返す: Promise を返すと、ページが Promise.prototype.then /
    // constructor を差し替えたとき、Playwright が解決にページ側の then を使い、偽の記録を返せる（SEC M-1）。
    // Marks the start of the window; Node waits for the sample time and then calls finish. Neither
    // returns a Promise: both return a primitive (boolean / string) synchronously. A returned Promise
    // would let a page that replaces Promise.prototype.then / constructor make Playwright resolve it
    // through the page's then and return a forged record (SEC M-1).
    begin: function () { raf0 = rafCalls; t0 = now(); return true; },
    finish: function () {
      var dt = now() - t0;
      // 自前の serializer で文字列にし、上限を超えたら null / serialize with our own serializer;
      // null above the size cap
      var json = ser(snapshot(rafCalls - raf0, dt), 0);
      return typeof json === "string" && json.length <= MAX_CHARS ? json : null;
    }
  });
  try {
    var desc = createObj(null);
    desc.value = api; desc.enumerable = false; desc.writable = false; desc.configurable = false;
    defineProp(window, KEY, desc);
  } catch (e) {}
})();`;

/** 警告ログに出す文字列の上限 / Max characters of an error string in a warning log */
const LOG_ERROR_MAX_CHARS = 300;

/** エラー文字列をログ用に切り詰める / Truncates an error string for logging */
function truncateForLog(message: string): string {
  return message.length > LOG_ERROR_MAX_CHARS
    ? `${message.slice(0, LOG_ERROR_MAX_CHARS)}...`
    : message;
}

/**
 * ページが返した JSON 文字列を解析する。文字列でない・上限を超える・解析できないときは null。
 * Parses the page's JSON string; null when not a string, over the cap or unparsable.
 */
export function decodeLiveMotionJson(value: unknown): unknown {
  if (typeof value !== "string" || value.length > LIVE_MOTION_MAX_PAYLOAD_CHARS) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * context に hook を入れる。以後そこで開く全ページの script より前に走る。失敗しても例外は
 * 出さず false（mock の context 等）。
 * Installs the hook on a context; it runs before every page script opened there afterwards.
 * Never throws: returns false on failure (e.g. a mocked context).
 */
export async function installLiveMotionHook(context: BrowserContext): Promise<boolean> {
  try {
    await context.addInitScript(LIVE_MOTION_INIT_SCRIPT);
    return true;
  } catch (error) {
    logger.warn("[LiveMotion] Hook install failed; live motion and WebGL context records are off", {
      error: truncateForLog(error instanceof Error ? error.message : String(error)),
    });
    return false;
  }
}

// =============================================
// Node 側の検証 / Node-side validation
// =============================================

const countSchema = z.number().int().min(0).max(1_000_000);
// 種類ごとの数。enum を鍵にした record ではなく、全種類を optional にした object
// （INV-ZOD-RECORD-ENUM-KEY-001 の対象を増やさない）/ Per-type counts as an object with every
// type optional, not an enum-keyed record (keeps INV-ZOD-RECORD-ENUM-KEY-001's site list fixed)
const typeCountsSchema = z.object({
  webgl: countSchema.optional(),
  webgl2: countSchema.optional(),
  "2d": countSchema.optional(),
  bitmaprenderer: countSchema.optional(),
  webgpu: countSchema.optional(),
  other: countSchema.optional(),
});
const libraryIdSchema = z.enum(LIVE_MOTION_LIBRARY_IDS);
const evidenceSchema = z.enum(LIVE_MOTION_EVIDENCE);

const payloadSchema = z.object({
  v: z.literal(LIVE_MOTION_PAYLOAD_VERSION),
  hookIntact: z.boolean(),
  // z.number() は zod 4 で非有限を拒否する / z.number() rejects non-finite values in zod 4
  sampledMs: z.number().positive().max(60_000),
  rafCalls: countSchema,
  intersectionObservers: countSchema,
  runningAnimations: countSchema,
  contexts: z.object({
    requested: typeCountsSchema,
    succeeded: typeCountsSchema,
    failed: typeCountsSchema,
    mismatched: typeCountsSchema,
  }),
  offscreen: z.object({
    requested: typeCountsSchema,
    succeeded: typeCountsSchema,
    failed: typeCountsSchema,
  }),
  transferredToOffscreen: countSchema,
  trackedContexts: countSchema,
  offDomContexts: countSchema,
  canvases: z.object({
    total: countSchema,
    listed: z
      .array(
        z.object({
          width: countSchema,
          height: countSchema,
          cssWidth: countSchema,
          cssHeight: countSchema,
          contextType: z.enum(CONTEXT_TYPES).nullable(),
          visible: z.boolean(),
        })
      )
      .max(LIVE_MOTION_MAX_LISTED),
  }),
  videos: z.object({
    total: countSchema,
    listed: z
      .array(
        z.object({
          cssWidth: countSchema,
          cssHeight: countSchema,
          autoplay: z.boolean(),
          loop: z.boolean(),
          muted: z.boolean(),
          paused: z.boolean(),
          playing: z.boolean(),
          hasSource: z.boolean(),
        })
      )
      .max(LIVE_MOTION_MAX_LISTED),
  }),
  libraries: z
    .array(
      z.object({
        id: libraryIdSchema,
        evidence: z.array(evidenceSchema).max(8),
        version: z.string().max(64).nullable(),
        activity: countSchema.nullable(),
      })
    )
    .max(32),
  probe: z.object({ available: z.boolean(), renderer: z.string().max(256).nullable() }),
});

type ContextType = (typeof CONTEXT_TYPES)[number];
type TypeCounts = { [K in ContextType]?: number | undefined };

/** ライブラリ 1 件 / One library */
export interface LiveMotionLibrary {
  id: LiveMotionLibraryId;
  evidence: LiveMotionEvidence[];
  version?: string;
  activity?: number;
}

/** 検証済みの記録 / Validated record */
export interface LiveMotionInventory {
  hookIntact: boolean;
  sampledMs: number;
  behaviour: { rafPerSecond: number; runningAnimations: number; intersectionObservers: number };
  contexts: { succeeded: TypeCounts };
  webgl: {
    observability: WebGLObservability;
    /** ページが求めた WebGL context（canvas + OffscreenCanvas）/ WebGL contexts the page asked for */
    contextsRequested: number;
    contextsSucceeded: number;
    /** 拒否された数（canvas に別の種類が既にある場合は除く）/ Refused (excluding type mismatches) */
    contextsFailed: number;
    /** 既に別の種類の context を持つ canvas への要求 / Requests on a canvas holding another type */
    contextsMismatched: number;
    offDomContexts: number;
    offscreenContexts: number;
    transferredToOffscreen: number;
    notObservableHeadless: boolean;
    reasons: LiveMotionUnobservableReason[];
  };
  canvases: { total: number; listed: z.infer<typeof payloadSchema>["canvases"]["listed"] };
  videos: {
    total: number;
    playing: number;
    listed: z.infer<typeof payloadSchema>["videos"]["listed"];
  };
  libraries: LiveMotionLibrary[];
}

/** ジョブの結果に載せる要約 / Summary carried in the job result */
export interface LiveMotionSummary {
  libraries: Array<{ id: LiveMotionLibraryId; evidence: LiveMotionEvidence[]; version?: string }>;
  webgl: {
    observability: WebGLObservability;
    contextsRequested: number;
    contextsFailed: number;
    offDomContexts: number;
    notObservableHeadless: boolean;
    reasons: LiveMotionUnobservableReason[];
  };
  canvases: number;
  videos: number;
  playingVideos: number;
  behaviour: { rafPerSecond: number; runningAnimations: number; intersectionObservers: number };
  hookIntact: boolean;
}

/**
 * WebGL の見え方を決める。renderer が読めないときは hardware と言わない。
 * Classifies WebGL observability; an unreadable renderer is never claimed as hardware.
 */
export function classifyWebGLRenderer(probe: {
  available: boolean;
  renderer: string | null;
}): WebGLObservability {
  if (!probe.available) return "unavailable";
  if (probe.renderer === null || SOFTWARE_RENDERER_RE.test(probe.renderer)) return "software";
  return "hardware";
}

function sumWebGL(counts: TypeCounts): number {
  return (counts.webgl ?? 0) + (counts.webgl2 ?? 0);
}

function sumAll(counts: TypeCounts): number {
  return Object.values(counts).reduce((a: number, b) => a + (b ?? 0), 0);
}

type RawLibrary = z.infer<typeof payloadSchema>["libraries"][number];

interface MergedLibrary {
  evidence: Set<LiveMotionEvidence>;
  version?: string;
  activity?: number;
}

/** 1 件を合算する。振る舞いの根拠は後で activity から決める / Folds one entry in */
function foldLibrary(cur: MergedLibrary, entry: RawLibrary): void {
  for (const ev of entry.evidence) {
    if (ev !== "behaviour") cur.evidence.add(ev);
  }
  if (cur.version === undefined && entry.version !== null && VERSION_RE.test(entry.version)) {
    cur.version = entry.version;
  }
  if (entry.activity !== null) cur.activity = Math.max(cur.activity ?? 0, entry.activity);
}

/** 合算した 1 件を出力の形にする（根拠が無ければ null）/ Shapes a merged entry (null if no evidence) */
function toLibrary(id: LiveMotionLibraryId, cur: MergedLibrary): LiveMotionLibrary | null {
  if ((cur.activity ?? 0) > 0) cur.evidence.add("behaviour");
  if (cur.evidence.size === 0) return null;
  const lib: LiveMotionLibrary = {
    id,
    evidence: LIVE_MOTION_EVIDENCE.filter((ev) => cur.evidence.has(ev)),
  };
  if (cur.version !== undefined) lib.version = cur.version;
  if (cur.activity !== undefined) lib.activity = cur.activity;
  return lib;
}

/**
 * 同じライブラリの項目を合わせ、根拠を重複なく決まった順に並べる。振る舞いの根拠は Node 側で
 * activity（0 より大きい）から決める。/ Merges entries per library with deduplicated evidence in a
 * fixed order; `behaviour` is derived here from a positive activity count.
 */
function mergeLibraries(raw: RawLibrary[]): LiveMotionLibrary[] {
  const merged = new Map<LiveMotionLibraryId, MergedLibrary>();
  for (const entry of raw) {
    const cur = merged.get(entry.id) ?? { evidence: new Set<LiveMotionEvidence>() };
    foldLibrary(cur, entry);
    merged.set(entry.id, cur);
  }
  const out: LiveMotionLibrary[] = [];
  for (const [id, cur] of merged) {
    const lib = toLibrary(id, cur);
    if (lib) out.push(lib);
  }
  return out;
}

/**
 * ページが返した値を検証して正規化する。形が合わない・上限を超える・非有限なら null。
 * renderer の文字列は分類にだけ使い、結果には残さない。
 * Validates and normalizes the page's value; null when malformed, over a cap or non-finite. The
 * renderer string is used only for classification and never kept.
 */
export function parseLiveMotionPayload(raw: unknown): LiveMotionInventory | null {
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const observability = classifyWebGLRenderer(p.probe);
  const libraries = mergeLibraries(p.libraries);

  const contextsRequested = sumWebGL(p.contexts.requested) + sumWebGL(p.offscreen.requested);
  const contextsSucceeded = sumWebGL(p.contexts.succeeded) + sumWebGL(p.offscreen.succeeded);
  const contextsFailed = sumWebGL(p.contexts.failed) + sumWebGL(p.offscreen.failed);
  const contextsMismatched = sumWebGL(p.contexts.mismatched);

  const reasons: LiveMotionUnobservableReason[] = [];
  if (contextsFailed > 0) reasons.push("webgl_context_refused");
  else if (
    observability === "unavailable" &&
    (contextsRequested > 0 || libraries.some((l) => WEBGL_LIBRARIES.has(l.id)))
  ) {
    reasons.push("webgl_unavailable");
  }
  if (p.transferredToOffscreen > 0) reasons.push("rendering_in_worker");

  const rafPerSecond = Math.min(1_000, Math.round((p.rafCalls / p.sampledMs) * 10_000) / 10);

  return {
    hookIntact: p.hookIntact,
    sampledMs: Math.round(p.sampledMs),
    behaviour: {
      rafPerSecond: Number.isFinite(rafPerSecond) ? rafPerSecond : 0,
      runningAnimations: p.runningAnimations,
      intersectionObservers: p.intersectionObservers,
    },
    contexts: { succeeded: p.contexts.succeeded },
    webgl: {
      observability,
      contextsRequested,
      contextsSucceeded,
      contextsFailed,
      contextsMismatched,
      offDomContexts: Math.min(p.offDomContexts, p.trackedContexts),
      offscreenContexts: sumAll(p.offscreen.succeeded),
      transferredToOffscreen: p.transferredToOffscreen,
      notObservableHeadless: reasons.length > 0,
      reasons,
    },
    canvases: { total: p.canvases.total, listed: p.canvases.listed },
    videos: {
      total: p.videos.total,
      playing: p.videos.listed.filter((v) => v.playing).length,
      listed: p.videos.listed,
    },
    libraries,
  };
}

/** ジョブの結果に載せる要約を作る（一覧と activity は落とす）/ Builds the job-result summary */
export function summarizeLiveMotion(inv: LiveMotionInventory): LiveMotionSummary {
  return {
    libraries: inv.libraries.map((l) => ({
      id: l.id,
      evidence: [...l.evidence],
      ...(l.version !== undefined ? { version: l.version } : {}),
    })),
    webgl: {
      observability: inv.webgl.observability,
      contextsRequested: inv.webgl.contextsRequested,
      contextsFailed: inv.webgl.contextsFailed,
      offDomContexts: inv.webgl.offDomContexts,
      notObservableHeadless: inv.webgl.notObservableHeadless,
      reasons: [...inv.webgl.reasons],
    },
    canvases: inv.canvases.total,
    videos: inv.videos.total,
    playingVideos: inv.videos.playing,
    behaviour: { ...inv.behaviour },
    hookIntact: inv.hookIntact,
  };
}

// =============================================
// 集める / Collect
// =============================================

/**
 * 上限時間内に決着した値か、時間切れ・失敗の理由を返す（例外は外に出さない）。
 * Returns the settled value, or the reason for a timeout or rejection (never throws).
 */
export async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<{ value: T } | { error: string }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`live motion collection timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
    return { value };
  } catch (error) {
    promise.catch(() => undefined);
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 集めるオプション / Collection options */
export interface LiveMotionCollectOptions {
  /** 取り込みの締め切り（epoch ms）/ Ingest deadline (epoch ms) */
  deadlineAt?: number;
  /** 上限時間（既定 3 秒）/ Time budget (default 3 s) */
  timeoutMs?: number;
}

/** hook が無いことを示す印 / Marker for "no hook on this page" */
const HOOK_MISSING = Symbol("live-motion-hook-missing");

/**
 * 記録を、同期の `page.evaluate` 2 回で読む: `begin()` で窓の始まりを覚え、Node 側でサンプルの時間
 * だけ待ち、`finish()` が JSON 文字列を返す。どちらもプリミティブを返す。Promise を返すと、ページが
 * `Promise.prototype.then` / `constructor` を差し替えたとき、Playwright が解決にページ側の `then`
 * を使い、検証を通る偽の記録を返せる（SEC M-1）。コールバックは引数位置の無名関数
 * （`INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`）。
 * Reads the record with two synchronous `page.evaluate` calls: `begin()` marks the window start,
 * Node waits for the sample time, and `finish()` returns the JSON string. Both return primitives:
 * a returned Promise would let a page replacing `Promise.prototype.then` / `constructor` make
 * Playwright resolve it through the page's `then` and return a forged record that passes
 * validation (SEC M-1). Callbacks are argument-position anonymous functions
 * (`INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`).
 */
async function readRecord(page: Page): Promise<unknown> {
  const begun = await page.evaluate((key: string) => {
    const api = (window as unknown as Record<string, unknown>)[key] as
      | { begin?: () => unknown }
      | undefined;
    return !!api && typeof api.begin === "function" && api.begin() === true;
  }, LIVE_MOTION_RECORD_KEY);
  if (begun !== true) return HOOK_MISSING;
  await new Promise<void>((resolve) => setTimeout(resolve, LIVE_MOTION_SAMPLE_MS));
  return page.evaluate((key: string) => {
    const api = (window as unknown as Record<string, unknown>)[key] as
      | { finish?: () => unknown }
      | undefined;
    return api && typeof api.finish === "function" ? api.finish() : null;
  }, LIVE_MOTION_RECORD_KEY);
}

/**
 * hook の記録を集める（同期の `page.evaluate` 2 回、`readRecord`）。hook が無い・時間が足りない・
 * 失敗・時間切れ・検証に落ちたときは null と logger.warn（hook が無いときは warn しない）。
 *
 * Reads the hook record (two synchronous `page.evaluate` calls, `readRecord`). Null with a
 * logger.warn when there is not enough time, or on failure, timeout or failed validation; null
 * without a warning when no hook exists.
 */
export async function collectLiveMotion(
  page: Page,
  options: LiveMotionCollectOptions = {}
): Promise<LiveMotionInventory | null> {
  const timeoutMs = options.timeoutMs ?? LIVE_MOTION_TIMEOUT_MS;
  const budgetMs =
    options.deadlineAt === undefined
      ? timeoutMs
      : Math.min(timeoutMs, options.deadlineAt - Date.now() - LIVE_MOTION_DEADLINE_MARGIN_MS);
  if (budgetMs <= LIVE_MOTION_SAMPLE_MS) {
    logger.warn("[LiveMotion] No time left before the ingest deadline; live motion not collected");
    return null;
  }
  const startedAt = Date.now();
  const outcome = await settleWithin(readRecord(page), budgetMs);
  if ("error" in outcome) {
    logger.warn("[LiveMotion] Collection failed; continuing without live motion", {
      error: truncateForLog(outcome.error),
    });
    return null;
  }
  if (outcome.value === HOOK_MISSING) return null;
  const inventory = parseLiveMotionPayload(decodeLiveMotionJson(outcome.value));
  if (!inventory) {
    logger.warn("[LiveMotion] Record failed validation; continuing without live motion");
    return null;
  }
  logger.info("[LiveMotion] Collected", {
    libraries: inventory.libraries.map((l) => `${l.id}:${l.evidence.join("+")}`),
    webglObservability: inventory.webgl.observability,
    webglRequested: inventory.webgl.contextsRequested,
    webglFailed: inventory.webgl.contextsFailed,
    notObservableHeadless: inventory.webgl.notObservableHeadless,
    canvases: inventory.canvases.total,
    videos: inventory.videos.total,
    rafPerSecond: inventory.behaviour.rafPerSecond,
    hookIntact: inventory.hookIntact,
    durationMs: Date.now() - startedAt,
  });
  return inventory;
}
