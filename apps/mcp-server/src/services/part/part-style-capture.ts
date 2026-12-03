// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Part computed styles, measured at ingest without part live geometry
 * パーツ実測（`PART_LIVE_GEOMETRY_ENABLED`）が無効でも、番号の付いたパーツ候補の computed style を測る
 *
 * 背景: `component_parts.computed_styles` は、パーツ実測が無効（既定）だと抽出が `{}` を保存していた。
 * パーツ実測を有効にすると位置・見えているかの確認まで挙動が変わるため、ここでは別経路で style だけを
 * 取る。Phase 0 で番号を振った（ADR-0056）ページの、パーツ種別に当たる要素の style を 1 回の
 * `page.evaluate` で読み、Node 側で許可キー・長さを検証し直して返す。位置・候補の選別・保存する
 * bounding box には関与しない（それらは従来どおり）。
 *
 * Why: with part live geometry off (the default) extraction stored `{}` in
 * `component_parts.computed_styles`. Turning part live geometry on changes more (positions, the
 * visibility check), so this is a separate, styles-only path: one `page.evaluate` reads the styles
 * of the part-type elements of a page numbered in Phase 0 (ADR-0056), and Node re-validates the
 * allow-listed keys and lengths. It does not touch positions, candidate selection or the stored
 * bounding box.
 *
 * ページ由来の値は信用しない（`getComputedStyle` はページの JavaScript 環境で動く）。
 * 失敗・時間切れは例外を出さず null（従来どおり `{}`）にする。
 * Page-returned values are untrusted; a failure or timeout yields null (the previous `{}`) and
 * never throws.
 *
 * @module services/part/part-style-capture
 */

import type { Page } from "playwright";
import { logger } from "../../utils/logger";
import { PART_PID_ATTR } from "../../utils/part-pid";
import { PART_COMPUTED_STYLE_KEYS, PART_COMPUTED_STYLE_MAX_CHARS } from "./types";
import { sanitizePartComputedStyles } from "./part-live-geometry";

/** pid → 許可キーだけの computed style / pid → allow-listed computed styles */
export type PartStylesMap = Map<number, Record<string, string>>;

/** 1 回の取り込みで測るパーツ候補の上限 / Max part candidates read per ingest */
export const PART_STYLES_MAX_CANDIDATES = 5_000;

/** style 測定にかける時間の上限（ms）/ Time budget for the style read (ms) */
export const PART_STYLES_TIMEOUT_MS = 5_000;

/** 取り込みの締め切りの手前に残す余裕（ms）/ Margin kept before the ingest deadline (ms) */
export const PART_STYLES_DEADLINE_MARGIN_MS = 5_000;

/** ブラウザ内で経過時間を確かめる間隔（要素数）/ Elements between in-page time checks */
const IN_PAGE_TIME_CHECK_EVERY = 128;

export interface CapturePartStylesOptions {
  /** 時間の上限（ms）。既定は `PART_STYLES_TIMEOUT_MS` / time budget, default `PART_STYLES_TIMEOUT_MS` */
  timeoutMs?: number;
  /** 取り込みの締め切り（epoch ms）。残りが余裕以下なら測らない / ingest deadline (epoch ms) */
  deadlineAt?: number;
  /** 同じ番号が 2 回以上現れた要素（使わない）/ pids that occur more than once (skipped) */
  duplicates?: ReadonlySet<number>;
}

type RawStyleRow = [number, unknown];

/** 重複を除き、上限までの番号を昇順に / Deduplicated pids, capped, ascending */
function selectWanted(candidatePids: readonly number[], duplicates: ReadonlySet<number>): number[] {
  const wanted = new Set<number>();
  for (const pid of candidatePids) {
    if (wanted.size >= PART_STYLES_MAX_CANDIDATES) break;
    if (Number.isInteger(pid) && !duplicates.has(pid)) wanted.add(pid);
  }
  return [...wanted].sort((a, b) => a - b);
}

/** 使える時間（ms）。締め切りまでの残りから余裕を引く / Usable time, after the deadline margin */
function budgetFor(options: CapturePartStylesOptions): number {
  const timeoutMs = options.timeoutMs ?? PART_STYLES_TIMEOUT_MS;
  if (options.deadlineAt === undefined) return timeoutMs;
  return Math.min(timeoutMs, options.deadlineAt - Date.now() - PART_STYLES_DEADLINE_MARGIN_MS);
}

/**
 * ページ内で computed style を読む。callback は引数位置の無名関数にする（名前付き関数は tsx の
 * keepNames が `__name` を注入し、ブラウザ側で ReferenceError になる:
 * INV-PAGE-EVALUATE-NO-NAME-INJECTION-001）。
 * Reads the computed styles in the page. The callback is an argument-position anonymous function (a
 * named one gets tsx's `__name` injected and fails in the browser:
 * INV-PAGE-EVALUATE-NO-NAME-INJECTION-001).
 */
function readStylesInPage(page: Page, pids: number[], budgetMs: number): Promise<unknown> {
  return page.evaluate(
    (args: {
      attr: string;
      pids: number[];
      keys: string[];
      maxChars: number;
      budgetMs: number;
      checkEvery: number;
    }) => {
      const started = performance.now();
      const idx = new Map<string, Element>();
      const dup = new Set<string>();
      document.querySelectorAll("[" + args.attr + "]").forEach((e) => {
        const k = e.getAttribute(args.attr) ?? "";
        if (idx.has(k)) dup.add(k);
        idx.set(k, e);
      });
      const out: Array<[number, unknown]> = [];
      for (let i = 0; i < args.pids.length; i++) {
        if (i % args.checkEvery === 0 && performance.now() - started > args.budgetMs) break;
        const pid = args.pids[i] as number;
        const el = dup.has(String(pid)) ? undefined : idx.get(String(pid));
        if (!el) continue;
        const cs = getComputedStyle(el);
        const s: Record<string, string> = {};
        for (const k of args.keys) {
          const v = cs.getPropertyValue(k);
          if (v) s[k] = v.slice(0, args.maxChars);
        }
        out.push([pid, s]);
      }
      return out;
    },
    {
      attr: PART_PID_ATTR,
      pids,
      keys: [...PART_COMPUTED_STYLE_KEYS],
      maxChars: PART_COMPUTED_STYLE_MAX_CHARS,
      // ブラウザ内の打ち切りは Node 側の時間切れより少し手前にする
      // The in-page cut-off is a little before the Node-side timeout
      budgetMs: Math.max(100, Math.floor(budgetMs * 0.8)),
      checkEvery: IN_PAGE_TIME_CHECK_EVERY,
    }
  );
}

/** 時間切れなら reject する。取り残した Promise の失敗は握りつぶす / Rejects on timeout */
async function withTimeout(work: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`part style read timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    // 取り残した Promise の失敗で unhandled rejection を出さない
    // No unhandled rejection from the abandoned promise
    work.catch(() => undefined);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** ページが返した行を Node 側で検証し直す / Re-validates the rows the page returned */
function validateRows(raw: unknown, wanted: ReadonlySet<number>): PartStylesMap | null {
  if (!Array.isArray(raw)) return null;
  const map: PartStylesMap = new Map();
  for (const entry of raw as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [pid, styles] = entry as RawStyleRow;
    if (!Number.isInteger(pid) || !wanted.has(pid) || map.has(pid)) continue;
    const clean = sanitizePartComputedStyles(styles);
    if (clean) map.set(pid, clean);
  }
  return map.size > 0 ? map : null;
}

/**
 * 番号付きのパーツ候補の computed style を読む。ページが返した値は Node 側で検証し直す。
 * Reads the computed styles of the numbered part candidates; values are re-validated in Node.
 *
 * @returns pid → style（1 件も無ければ null）/ pid → styles, or null when nothing was read
 */
export async function capturePartStyles(
  page: Page,
  candidatePids: readonly number[],
  options: CapturePartStylesOptions = {}
): Promise<PartStylesMap | null> {
  const pids = selectWanted(candidatePids, options.duplicates ?? new Set<number>());
  if (pids.length === 0) return null;

  const budgetMs = budgetFor(options);
  if (budgetMs <= 0) {
    logger.warn("[PartStyles] No time left before the ingest deadline; part styles are not read");
    return null;
  }

  try {
    const raw = await withTimeout(readStylesInPage(page, pids, budgetMs), budgetMs);
    return validateRows(raw, new Set(pids));
  } catch (error) {
    logger.warn("[PartStyles] Reading part styles failed; parts keep empty styles", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
