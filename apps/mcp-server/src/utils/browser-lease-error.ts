// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Failures of the shared-browser context lease and their fixed client messages (ADR-0058 Amendment 3, ADR-0060)
 * 共有ブラウザの context の貸し出しの失敗と client 向け固定文言
 *
 * - `ContextLeaseTimeoutError`: 貸し出しの待ちが `SHARED_BROWSER_LEASE_WAIT_MS` を超えた（`BROWSER_BUSY`）。
 * - `BrowserVramCapError`: VRAM の hard cap でページが閉じられた（`BROWSER_VRAM_CAP`）。
 *
 * 判定は型（instanceof）に加えて name と固定文言でも行う（二重の sanitize・IPC 越しでも保つ。leaf の util で、
 * 他の module を import しない）。
 *
 * - `ContextLeaseTimeoutError`: waiting for a lease exceeded `SHARED_BROWSER_LEASE_WAIT_MS` (`BROWSER_BUSY`).
 * - `BrowserVramCapError`: a page was closed by the VRAM hard cap (`BROWSER_VRAM_CAP`).
 * Predicates match the class, and also the name and fixed text (so they survive a second sanitize or an IPC
 * hop). Leaf util: imports nothing.
 *
 * @module utils/browser-lease-error
 */

/** 貸し出しの待ちの timeout の固定文言 / Fixed text of a lease timeout */
export const BROWSER_BUSY_MESSAGE = "Timed out waiting for a browser context lease";

/** VRAM の hard cap で閉じられたときの固定文言 / Fixed text of a hard-cap closure */
export const BROWSER_VRAM_CAP_MESSAGE =
  "The shared browser page was closed because GPU memory ran out. Retry later.";

export class ContextLeaseTimeoutError extends Error {
  constructor() {
    super(BROWSER_BUSY_MESSAGE);
    this.name = "ContextLeaseTimeoutError";
  }
}

export class BrowserVramCapError extends Error {
  constructor() {
    super(BROWSER_VRAM_CAP_MESSAGE);
    this.name = "BrowserVramCapError";
  }
}

export function isContextLeaseTimeoutError(error: unknown): boolean {
  if (error instanceof ContextLeaseTimeoutError) return true;
  return error instanceof Error && error.message === BROWSER_BUSY_MESSAGE;
}

export function isBrowserVramCapError(error: unknown): boolean {
  if (error instanceof BrowserVramCapError) return true;
  return error instanceof Error && error.message === BROWSER_VRAM_CAP_MESSAGE;
}

/** 直近の hard cap による閉鎖の時刻（ms）。0 = なし / Time (ms) of the last hard-cap closure; 0 = none */
let lastVramCapClosureAt = 0;
/** hard cap の直後に起きた「閉じられた」失敗を hard cap のせいにする窓（ms）/ Window in which a "closed" failure is attributed to the hard cap */
export const VRAM_CAP_ATTRIBUTION_WINDOW_MS = 30_000;

/** hard cap で共有ブラウザを閉じたことを記録する / Record a hard-cap closure */
export function markVramCapClosure(now: number = Date.now()): void {
  lastVramCapClosureAt = now;
}

/** テスト用 / Test hook */
export function resetVramCapClosureForTests(): void {
  lastVramCapClosureAt = 0;
}

/**
 * hard cap の閉鎖の直後に、Playwright が「閉じられた」で失敗したか。Playwright のエラーは型を持たないので、
 * 時間窓（30 秒）と文言（closed）で帰属させる（ベストエフォート。窓の外・他の失敗は従来の分類のまま）。
 * Whether a failure right after a hard-cap closure is Playwright's "closed" error. Playwright errors carry no
 * type, so it is attributed by a 30 s window plus the text (best effort; failures outside it keep their class).
 */
export function isVramCapClosureFailure(error: unknown, now: number = Date.now()): boolean {
  if (lastVramCapClosureAt === 0 || now - lastVramCapClosureAt > VRAM_CAP_ATTRIBUTION_WINDOW_MS) {
    return false;
  }
  return error instanceof Error && /(?:has been |was )?closed|disconnected/i.test(error.message);
}
