// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-FRAME-DIR-RETENTION-001
 *
 * **frame 用の一時ディレクトリは有界に保持される**
 * **Frame temp directories have bounded retention**
 *
 * 契約 / Contract (PR #263 audit H-A):
 *   - capture 用の専用 dir（`reftrix-frames-*`）は、TTL を過ぎたもの、または新しい順に 20 件を超えたものが
 *     回収され、25 件の古い dir は 20 件以下に収束する。
 *     Stale capture dirs (older than the TTL, or beyond the newest 20) are removed; 25 old dirs
 *     converge to 20 or fewer.
 *   - 接頭辞が違う dir、走査 root の外の dir、symlink、他 uid の dir、この process が作った dir は消さない。
 *     Dirs with another prefix, outside the scanned root, symlinks, other-uid dirs and dirs this
 *     process created are never touched.
 *   - WebGL の frame dir は、成功しても失敗しても呼び出しの後に残らない。
 *     The WebGL frame dir is gone after a call, on success and on failure.
 *
 * 走査は使い捨ての sandbox で行い、実際の /tmp は触らない。
 * The sweep runs in a throwaway sandbox; the real /tmp is not touched.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { assertInvName } from "../_setup/inv-assert";
import {
  FRAME_DIR_KEEP_NEWEST,
  FRAME_DIR_MIN_AGE_MS,
  FRAME_DIR_TTL_DEFAULT_MS,
  createPrivateFrameDir,
  sweepStaleFrameDirs,
} from "../../../../src/utils/frame-dir-guard";
import { WebGLAnimationDetectorService } from "../../../../src/services/motion/webgl-animation-detector.service";

const INV = "INV-FRAME-DIR-RETENTION-001";
const HOUR = 60 * 60 * 1000;

let sandbox: string;
let outside: string;

function fakeDir(root: string, name: string, ageMs: number): string {
  const d = path.join(root, name);
  fs.mkdirSync(d, { mode: 0o700 });
  fs.writeFileSync(path.join(d, "frame-0000.png"), "x");
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(d, t, t);
  return d;
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "inv-frame-ret-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "inv-frame-out-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe(`${INV}: bounded retention of frame temp dirs`, () => {
  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV));

  it(`${INV}: 25 old dirs converge to ${FRAME_DIR_KEEP_NEWEST} or fewer`, () => {
    for (let i = 0; i < 25; i++) {
      // TTL 内だが猶予（5 分）より古い。mtime を 1 時間 + i 分にして新旧を付ける
      fakeDir(sandbox, `reftrix-frames-aaaa${String(i).padStart(2, "0")}`, HOUR + i * 60_000);
    }
    const result = sweepStaleFrameDirs({ tmpRoot: sandbox });
    const left = fs.readdirSync(sandbox).filter((n) => n.startsWith("reftrix-frames-"));
    expect(left.length).toBeLessThanOrEqual(FRAME_DIR_KEEP_NEWEST);
    expect(result.removed).toBe(25 - left.length);
    // 残るのは新しい方（i が小さい方）
    expect(left).toContain("reftrix-frames-aaaa00");
    expect(left).not.toContain("reftrix-frames-aaaa24");
  });

  it(`${INV}: a dir older than the TTL is removed even within the newest ${FRAME_DIR_KEEP_NEWEST}`, () => {
    fakeDir(sandbox, "reftrix-frames-old001", FRAME_DIR_TTL_DEFAULT_MS + HOUR);
    fakeDir(sandbox, "reftrix-frames-new001", HOUR);
    sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(fs.existsSync(path.join(sandbox, "reftrix-frames-old001"))).toBe(false);
    expect(fs.existsSync(path.join(sandbox, "reftrix-frames-new001"))).toBe(true);
  });

  it(`${INV}: a dir younger than the grace window is kept even beyond the newest ${FRAME_DIR_KEEP_NEWEST}`, () => {
    for (let i = 0; i < 25; i++) {
      fakeDir(sandbox, `reftrix-frames-bbbb${String(i).padStart(2, "0")}`, 1000 + i);
    }
    expect(FRAME_DIR_MIN_AGE_MS).toBeGreaterThan(1000 + 25);
    const result = sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(result.removed).toBe(0);
  });

  it(`${INV}: other prefixes, symlinks, outside-root dirs and other-uid dirs are untouched`, () => {
    const otherPrefix = fakeDir(sandbox, "someone-elses-dir", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const similar = fakeDir(sandbox, "reftrix-frames-toolongsuffix", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const elsewhere = fakeDir(outside, "reftrix-frames-zzzzzz", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const victim = fakeDir(outside, "victim", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    fs.symlinkSync(victim, path.join(sandbox, "reftrix-frames-lnk001"));

    sweepStaleFrameDirs({ tmpRoot: sandbox });

    expect(fs.existsSync(otherPrefix)).toBe(true);
    expect(fs.existsSync(similar)).toBe(true);
    expect(fs.existsSync(elsewhere)).toBe(true);
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.lstatSync(path.join(sandbox, "reftrix-frames-lnk001")).isSymbolicLink()).toBe(true);

    // 他 uid の dir: process.getuid を差し替えて「自分の dir ではない」状態にする
    const mine = fakeDir(sandbox, "reftrix-frames-mine01", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const uid = process.getuid?.() ?? 0;
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(fs.existsSync(mine)).toBe(true);
    vi.restoreAllMocks();
    sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(fs.existsSync(mine)).toBe(false);
  });

  it(`${INV}: 41 same-process createPrivateFrameDir calls converge to ${FRAME_DIR_KEEP_NEWEST} or fewer`, async () => {
    vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
    const created: string[] = [];
    for (let i = 0; i < 41; i++) created.push(await createPrivateFrameDir());
    // 長寿命の stdio server を想定: 全て同じ process が作った dir。mtime を古くしてから回収する
    created.forEach((d, i) => {
      const t = new Date(Date.now() - HOUR - i * 60_000);
      fs.utimesSync(d, t, t);
    });
    const result = sweepStaleFrameDirs({ tmpRoot: sandbox });
    const left = fs.readdirSync(sandbox).filter((n) => n.startsWith("reftrix-frames-"));
    expect(result.scanned).toBe(41);
    expect(left.length).toBeLessThanOrEqual(FRAME_DIR_KEEP_NEWEST);
    expect(result.removed).toBe(41 - left.length);
  });

  it(`${INV}: a same-process dir younger than the grace window (in flight) is kept`, async () => {
    vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
    const dirs: string[] = [];
    for (let i = 0; i < 25; i++) dirs.push(await createPrivateFrameDir());
    const result = sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(result.removed).toBe(0);
    for (const d of dirs) expect(fs.existsSync(d)).toBe(true);
  });

  it(`${INV}: crashed WebGL dirs (reftrix-webgl-frames-*) are reaped too, other prefixes are not`, () => {
    const webgl = fakeDir(sandbox, "reftrix-webgl-frames-abc123", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const other = fakeDir(sandbox, "reftrix-webgl-other-abc123", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    sweepStaleFrameDirs({ tmpRoot: sandbox });
    expect(fs.existsSync(webgl)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  });

  it(`${INV}: createPrivateFrameDir sweeps stale dirs before it creates a new one`, async () => {
    vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
    const stale = fakeDir(sandbox, "reftrix-frames-stale1", 3 * FRAME_DIR_TTL_DEFAULT_MS);
    const created = await createPrivateFrameDir();
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(created)).toBe(true);
  });
});

describe(`${INV}: the WebGL frame dir does not outlive a call`, () => {
  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV));

  type Internals = {
    frameAnalysisService: { analyze: () => Promise<unknown> };
    captureCanvasFrames: (
      page: Page,
      canvas: { selector: string },
      options: Record<string, unknown>
    ) => Promise<unknown>;
  };
  const baseOptions = {
    sampleFrames: 3,
    sampleIntervalMs: 1,
    changeThreshold: 0.01,
    outputDir: "",
  };

  function pageWith(shot: () => Promise<Buffer>): Page {
    return {
      locator: () => ({ first: () => ({ screenshot: shot }) }),
      waitForTimeout: () => Promise.resolve(),
    } as unknown as Page;
  }

  it(`${INV}: gone after a successful call`, async () => {
    vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
    const svc = new WebGLAnimationDetectorService() as unknown as Internals;
    let seenDir: string | undefined;
    svc.frameAnalysisService = {
      analyze: () => {
        seenDir = fs.readdirSync(sandbox).find((n) => n.startsWith("reftrix-webgl-frames-"));
        return Promise.resolve({ success: true });
      },
    };
    await svc.captureCanvasFrames(
      pageWith(() => Promise.resolve(Buffer.from("png"))),
      { selector: "canvas" },
      baseOptions
    );
    expect(seenDir).toBeDefined(); // 呼び出し中には存在した
    expect(fs.readdirSync(sandbox)).toEqual([]);
  });

  it(`${INV}: gone after a failing call`, async () => {
    vi.spyOn(os, "tmpdir").mockReturnValue(sandbox);
    const svc = new WebGLAnimationDetectorService() as unknown as Internals;
    svc.frameAnalysisService = { analyze: () => Promise.resolve({ success: true }) };
    const result = (await svc.captureCanvasFrames(
      pageWith(() => Promise.reject(new Error("boom"))),
      { selector: "canvas" },
      baseOptions
    )) as { success: boolean };
    expect(result.success).toBe(false);
    expect(fs.readdirSync(sandbox)).toEqual([]);
  });
});
