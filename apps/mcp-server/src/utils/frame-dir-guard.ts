// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors

/**
 * frame ディレクトリの許可範囲、専用一時ディレクトリの作成、古いディレクトリの回収。
 * 読み取り側（frame_dir）と書き込み側（output_dir）が同じ許可範囲を使う。
 * 許可 root は os.tmpdir() と、任意の REFTRIX_FRAME_ROOT だけ（cwd は含めない）。
 * 予測できる共有 path には書かず、mkdtemp（0o700）の専用ディレクトリを使う。
 *
 * Allowed roots for frame directories, private temp dir creation and stale dir sweeping. The
 * read side (frame_dir) and the write side (output_dir) share one allowed range: os.tmpdir()
 * plus an optional REFTRIX_FRAME_ROOT (the working directory is NOT a root). Writes never go
 * to a predictable shared path; a mkdtemp (0o700) directory is used instead.
 *
 * @see PR #263 audit (H-A retention, H-B cwd root, SEC M-1)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Logger } from "./logger";

// logger は使う時に作る（logger を部分 mock するテストが、この module の import だけで落ちないように）
let cachedLogger: Logger | undefined;
const getLogger = (): Logger => (cachedLogger ??= new Logger("FrameDirGuard"));

/** 旧既定の共有 path。出力先に指定されたら専用ディレクトリに置き換える / Legacy shared default */
export const LEGACY_FRAME_DIR = "/tmp/reftrix-frames/";

/** capture 用の専用ディレクトリの接頭辞 / Prefix of private capture dirs */
export const FRAME_DIR_PREFIX = "reftrix-frames-";

/** 固定文。path も root の一覧も含めない / Fixed text; never contains a path or the root list */
export const FRAME_DIR_OUTSIDE_MESSAGE =
  "Frame directory must be inside the system temporary directory or REFTRIX_FRAME_ROOT.";

/**
 * frame ファイル名パターン。連番の placeholder（{0000} など）を必ず含み、英数字・_・- と
 * 画像拡張子（png / jpg / jpeg）だけを許す。固定名（index.ts など）での上書きを防ぐ。
 * Frame filename pattern: must contain a counter placeholder and only [A-Za-z0-9_-] plus a
 * png / jpg / jpeg extension, so a fixed name (such as index.ts) cannot be overwritten.
 */
export const FRAME_FILENAME_PATTERN_REGEX = /^[A-Za-z0-9_-]*\{0+\}[A-Za-z0-9_-]*\.(png|jpe?g)$/;
export const FRAME_FILENAME_PATTERN_MESSAGE =
  "filename_patternは英数字・_・-、連番の{0000}形式、拡張子 png/jpg/jpeg のみ使用できます";

export class FrameDirNotAllowedError extends Error {
  constructor() {
    super(FRAME_DIR_OUTSIDE_MESSAGE);
    this.name = "FrameDirNotAllowedError";
  }
}

// ---------------------------------------------------------------------------
// 許可 root / Allowed roots
// ---------------------------------------------------------------------------

/**
 * 実在する最も近い祖先を realpath し、残りを付け直す（まだ無い path でも symlink を解決できる）。
 * Resolves the nearest existing ancestor with realpath and re-appends the rest, so symlinks are
 * resolved even for a directory that does not exist yet.
 */
export function canonicalize(p: string): string {
  const resolved = path.resolve(p);
  const rest: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** REFTRIX_FRAME_ROOT を検証する。不正なら warn して無視 / Validates the env root; invalid → warn and ignore */
function frameRootFromEnv(): string | null {
  const raw = process.env.REFTRIX_FRAME_ROOT;
  if (raw === undefined || raw === "") return null;
  const real = realDirOrNull(raw);
  if (real === null || real === path.parse(real).root) {
    getLogger().warn("REFTRIX_FRAME_ROOT is not an existing non-root directory; ignored");
    return null;
  }
  return real;
}

function realDirOrNull(p: string): string | null {
  try {
    const real = fs.realpathSync(path.resolve(p));
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** 許可 root（os.tmpdir() と任意の REFTRIX_FRAME_ROOT）。cwd は含めない / Allowed roots; no cwd */
export function allowedFrameRoots(): string[] {
  const roots = [canonicalize(os.tmpdir())];
  const extra = frameRootFromEnv();
  if (extra !== null) roots.push(extra);
  return [...new Set(roots)].filter((r) => r !== path.parse(r).root);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function insideAllowedRoots(target: string): boolean {
  return allowedFrameRoots().some((root) => isInside(root, target));
}

// ---------------------------------------------------------------------------
// 判定 / Checks
// ---------------------------------------------------------------------------

/** 自プロセスの uid（Windows など取得できない環境では null）/ Process uid, null where unavailable */
function processUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * 既存の client 指定ディレクトリは、所有者が自プロセスの uid で、group / other に書込み権が無いこと。
 * root そのもの（共有の /tmp など）は対象外。
 * An existing client-given directory must be owned by the process uid with no group/other write
 * bit. The roots themselves (a shared /tmp) are exempt.
 */
function assertOwnedAndPrivate(target: string): void {
  if (allowedFrameRoots().includes(target)) return;
  let st: fs.Stats;
  try {
    st = fs.statSync(target);
  } catch {
    return; // まだ無い。作成後に verifyCreatedFrameDir で再検査 / not yet created; re-checked after creation
  }
  const uid = processUid();
  if (!st.isDirectory() || (uid !== null && st.uid !== uid) || (st.mode & 0o022) !== 0) {
    throw new FrameDirNotAllowedError();
  }
}

/**
 * dir が許可範囲内なら正規化した絶対 path を返し、範囲外なら FrameDirNotAllowedError。
 * 境界は path.relative で判定する（"/tmpevil" は "/tmp" の配下ではない）。
 * Returns the canonical absolute path when inside the allowed range, throws otherwise. The
 * boundary uses path.relative; symlinks are resolved via the nearest existing ancestor.
 */
export function assertFrameDirAllowed(dir: string): string {
  if (dir.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(dir)) {
    throw new FrameDirNotAllowedError();
  }
  const target = canonicalize(dir);
  if (!insideAllowedRoots(target)) throw new FrameDirNotAllowedError();
  assertOwnedAndPrivate(target);
  return target;
}

/**
 * assertFrameDirAllowed の呼び出し側向け。範囲外のときだけ onReject() が返すエラーを投げる。
 * 変換をここ 1 か所に置く。
 * Caller-facing wrapper: throws the error produced by onReject() only when the dir is outside
 * the allowed range, so the conversion lives in one place.
 */
export function resolveAllowedFrameDir(dir: string, onReject: () => Error): string {
  try {
    return assertFrameDirAllowed(dir);
  } catch (error) {
    if (error instanceof FrameDirNotAllowedError) throw onReject();
    throw error;
  }
}

/**
 * 作成後の再検査。symlink になっていない・realpath が許可範囲内・所有者と権限が正しいこと。
 * Post-creation re-check: not a symlink, realpath inside the roots, owner and mode correct.
 */
export function verifyCreatedFrameDir(dir: string): string {
  const lst = fs.lstatSync(dir);
  if (lst.isSymbolicLink()) throw new FrameDirNotAllowedError();
  const real = fs.realpathSync(dir);
  if (!insideAllowedRoots(real)) throw new FrameDirNotAllowedError();
  assertOwnedAndPrivate(real);
  return real;
}

// ---------------------------------------------------------------------------
// 専用ディレクトリと回収 / Private dirs and sweeping
// ---------------------------------------------------------------------------

/** REFTRIX_FRAME_DIR_TTL_MS の既定と範囲 / Default and range of the TTL */
export const FRAME_DIR_TTL_DEFAULT_MS = 24 * 60 * 60 * 1000;
export const FRAME_DIR_TTL_MIN_MS = 60 * 1000;
export const FRAME_DIR_TTL_MAX_MS = 30 * 24 * 60 * 60 * 1000;
/** 古さに関係なく残す最新の件数 / Newest dirs always kept */
export const FRAME_DIR_KEEP_NEWEST = 20;
/** 件数超過で消す場合も、これより新しい dir は消さない（実行中の capture を守る）/ Grace for the count rule */
export const FRAME_DIR_MIN_AGE_MS = 5 * 60 * 1000;

/** mkdtemp の suffix は 6 文字の英数字 / mkdtemp adds a 6-character alphanumeric suffix */
const PRIVATE_DIR_REGEX = /^(?:reftrix-frames|reftrix-webgl-frames)-[A-Za-z0-9]{6}$/;

export function frameDirTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.REFTRIX_FRAME_DIR_TTL_MS;
  if (raw === undefined || raw === "") return FRAME_DIR_TTL_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < FRAME_DIR_TTL_MIN_MS || n > FRAME_DIR_TTL_MAX_MS) {
    getLogger().warn("REFTRIX_FRAME_DIR_TTL_MS is invalid; using the default", {
      min: FRAME_DIR_TTL_MIN_MS,
      max: FRAME_DIR_TTL_MAX_MS,
    });
    return FRAME_DIR_TTL_DEFAULT_MS;
  }
  return n;
}

export interface FrameDirSweepOptions {
  /** 走査する root。既定は os.tmpdir() / Directory to scan; default os.tmpdir() */
  readonly tmpRoot?: string;
  readonly now?: number;
  readonly ttlMs?: number;
  readonly keepNewest?: number;
}

export interface FrameDirSweepResult {
  readonly scanned: number;
  readonly removed: number;
  readonly kept: number;
}

/**
 * 3 段の whitelist（cache-orphan-sweep.ts と同型）。削除して安全な realpath か null を返す。
 *   Stage 1: NUL / 空 / 非 string を拒否
 *   Stage 2: lstat で symlink を拒否し、realpath を解決
 *   Stage 3: realpath の親が走査 root の realpath と一致し、basename が mkdtemp 形式、所有者が自分
 * 3-stage whitelist mirroring cache-orphan-sweep.ts.
 */
function whitelistCandidate(rootReal: string, entry: string): string | null {
  // Stage 1
  if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0")) return null;
  if (!PRIVATE_DIR_REGEX.test(entry)) return null;
  try {
    const full = path.join(rootReal, entry);
    const lst = fs.lstatSync(full);
    // Stage 2
    if (lst.isSymbolicLink() || !lst.isDirectory() || !isOwnedByProcess(lst)) return null;
    const real = fs.realpathSync(full);
    // Stage 3
    return isDirectChildOf(rootReal, real) ? real : null;
  } catch {
    return null;
  }
}

function isOwnedByProcess(st: fs.Stats): boolean {
  const uid = processUid();
  return uid === null || st.uid === uid;
}

function isDirectChildOf(rootReal: string, real: string): boolean {
  return path.dirname(real) === rootReal && PRIVATE_DIR_REGEX.test(path.basename(real));
}

interface Candidate {
  readonly real: string;
  readonly mtimeMs: number;
}

function listCandidates(rootReal: string): Candidate[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(rootReal);
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const entry of entries) {
    const real = whitelistCandidate(rootReal, entry);
    if (real === null) continue;
    try {
      out.push({ real, mtimeMs: fs.statSync(real).mtimeMs });
    } catch {
      // 走査中に消えた / vanished while scanning
    }
  }
  return out;
}

/**
 * 古い専用ディレクトリ（reftrix-frames-* と reftrix-webgl-frames-*）を回収する。削除するのは、TTL を過ぎたもの、または
 * 新しい順に keepNewest 件を超えたもの。この process が作ったものも対象。FRAME_DIR_MIN_AGE_MS 未満は消さない。
 * Removes stale private dirs: older than the TTL, or beyond the newest keepNewest (never one
 * younger than FRAME_DIR_MIN_AGE_MS). Never throws.
 */
export function sweepStaleFrameDirs(options: FrameDirSweepOptions = {}): FrameDirSweepResult {
  const empty: FrameDirSweepResult = { scanned: 0, removed: 0, kept: 0 };
  try {
    const rootReal = fs.realpathSync(options.tmpRoot ?? os.tmpdir());
    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? frameDirTtlMs();
    const keep = options.keepNewest ?? FRAME_DIR_KEEP_NEWEST;
    const sorted = listCandidates(rootReal).sort((a, b) => b.mtimeMs - a.mtimeMs);
    let removed = 0;
    sorted.forEach((c, index) => {
      const age = now - c.mtimeMs;
      // 実行中の capture を守るため、どちらの規則でも FRAME_DIR_MIN_AGE_MS 未満の dir は消さない。
      // この process が作った dir も同じ規則で回収する（長寿命の stdio server で増え続けないように）
      if (age < FRAME_DIR_MIN_AGE_MS) return;
      const expired = age > ttlMs;
      const beyondNewest = index >= keep;
      if (!expired && !beyondNewest) return;
      try {
        fs.rmSync(c.real, { recursive: true, force: true });
        removed++;
      } catch {
        // 削除できなければ次回に回す / retry next time
      }
    });
    const result = { scanned: sorted.length, removed, kept: sorted.length - removed };
    if (removed > 0) getLogger().info("Swept stale frame dirs", result);
    return result;
  } catch (error) {
    getLogger().warn("Frame dir sweep failed (non-fatal)", {
      error: error instanceof Error ? error.message : String(error),
    });
    return empty;
  }
}

/**
 * 専用の一時ディレクトリ（mkdtemp、mode 0o700）。作る前に古いものを回収する。末尾に "/"。
 * Private temp dir (0o700); stale ones are swept first; trailing slash.
 */
export async function createPrivateFrameDir(prefix = FRAME_DIR_PREFIX): Promise<string> {
  sweepStaleFrameDirs();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  return `${dir}/`;
}

/**
 * この process が作った frame dir（mkdtemp の専用 dir か、許可 root の下に作った子 dir）を消す。
 * 許可 root の外、root そのもの、symlink は消さない。失敗しても throw しない。
 * Removes a frame dir this process created (a mkdtemp private dir or a child dir under an
 * allowed root). Never removes a path outside the roots, a root itself, or a symlink; never throws.
 */
export async function removeCallDir(dir: string): Promise<void> {
  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return;
    const real = fs.realpathSync(dir);
    if (allowedFrameRoots().includes(real) || !insideAllowedRoots(real)) return;
    await fs.promises.rm(real, { recursive: true, force: true });
  } catch {
    // 既に無い / already gone
  }
}

/**
 * 起動時に 1 回呼ぶ。throw しない。
 * Call once at server / worker start. Never throws.
 */
export function sweepStaleFrameDirsAtStart(): FrameDirSweepResult {
  return sweepStaleFrameDirs();
}

// ---------------------------------------------------------------------------
// フレームファイルの書き込み / Writing frame files
// ---------------------------------------------------------------------------

/**
 * フレームを新規ファイルとして書く（O_EXCL + O_NOFOLLOW、mode 0o600）。symlink を辿らない。
 * 同名が既にあれば先に unlink する（unlink は symlink を辿らない）。
 * Writes a frame as a new file (O_EXCL | O_NOFOLLOW, mode 0o600); never follows a symlink. An
 * existing entry of the same name is unlinked first (unlink does not follow symlinks).
 */
export async function writeFrameFileExclusive(filePath: string, data: Buffer): Promise<void> {
  await fs.promises.rm(filePath, { force: true });
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const handle = await fs.promises.open(filePath, flags | noFollow, 0o600);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}
