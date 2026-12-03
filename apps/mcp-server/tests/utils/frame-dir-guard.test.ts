// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * frame-dir-guard: 許可範囲の判定、専用一時ディレクトリ、書き込み（PR #263 audit H-A / H-B / SEC M-1）
 */
import { describe, it, expect, afterEach, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FRAME_FILENAME_PATTERN_REGEX,
  FrameDirNotAllowedError,
  allowedFrameRoots,
  assertFrameDirAllowed,
  canonicalize,
  createPrivateFrameDir,
  frameDirTtlMs,
  removeCallDir,
  resolveAllowedFrameDir,
  verifyCreatedFrameDir,
  writeFrameFileExclusive,
  FRAME_DIR_TTL_DEFAULT_MS,
} from "../../src/utils/frame-dir-guard";

const made: string[] = [];
const mk = (prefix = "fdg-"): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

describe("assertFrameDirAllowed", () => {
  it("tmpdir 配下の絶対 path を正規化して返す", () => {
    const d = mk();
    expect(assertFrameDirAllowed(d)).toBe(fs.realpathSync(d));
  });

  it("存在しない tmpdir 配下の path も許可する（作成は呼び出し側）", () => {
    const d = path.join(os.tmpdir(), "fdg-not-yet", "sub");
    expect(assertFrameDirAllowed(d)).toBe(canonicalize(d));
  });

  it.each(["/etc", "/var/log", "/home", "/root", "/"])("範囲外の絶対 path %s を拒否する", (p) => {
    expect(() => assertFrameDirAllowed(p)).toThrow(FrameDirNotAllowedError);
  });

  it("作業ディレクトリ（cwd）は許可 root ではない: cwd 配下を拒否する", () => {
    expect(allowedFrameRoots()).not.toContain(fs.realpathSync(process.cwd()));
    expect(() => assertFrameDirAllowed(path.join(process.cwd(), "src"))).toThrow(
      FrameDirNotAllowedError
    );
  });

  it("接頭辞だけ一致する兄弟 path（/tmpevil）を拒否する", () => {
    expect(() => assertFrameDirAllowed("/tmpevil/frames")).toThrow(FrameDirNotAllowedError);
  });

  it("'..' と NUL を拒否する", () => {
    expect(() => assertFrameDirAllowed(`${os.tmpdir()}/a/../../etc`)).toThrow(
      FrameDirNotAllowedError
    );
    expect(() => assertFrameDirAllowed(`${os.tmpdir()}/a\0b`)).toThrow(FrameDirNotAllowedError);
  });

  it("tmpdir 内の symlink が範囲外を指す場合は拒否する（存在する dir）", () => {
    const d = mk("fdg-link-");
    const link = path.join(d, "escape");
    fs.symlinkSync("/etc", link);
    expect(() => assertFrameDirAllowed(link)).toThrow(FrameDirNotAllowedError);
  });

  it("symlink の先がまだ無い path でも、最も近い存在する祖先の realpath で拒否する", () => {
    const d = mk("fdg-link2-");
    const link = path.join(d, "escape");
    fs.symlinkSync("/etc", link);
    expect(() => assertFrameDirAllowed(path.join(link, "not-yet", "frames"))).toThrow(
      FrameDirNotAllowedError
    );
  });

  it("group / other が書ける既存 dir を拒否する", () => {
    const d = mk("fdg-perm-");
    fs.chmodSync(d, 0o777);
    expect(() => assertFrameDirAllowed(d)).toThrow(FrameDirNotAllowedError);
    fs.chmodSync(d, 0o755);
    expect(assertFrameDirAllowed(d)).toBe(fs.realpathSync(d));
  });

  it("エラー文に path も root の一覧も含めない", () => {
    try {
      assertFrameDirAllowed("/etc/secret-dir");
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-dir");
      expect((e as Error).message).not.toContain(os.tmpdir() + ",");
    }
  });
});

describe("REFTRIX_FRAME_ROOT", () => {
  it("存在する root 以外の dir を追加の許可 root として受け入れる（realpath）", () => {
    const root = mk("fdg-root-");
    vi.stubEnv("REFTRIX_FRAME_ROOT", root);
    expect(allowedFrameRoots()).toContain(fs.realpathSync(root));
  });

  it("filesystem root・存在しない path・dir でない path は警告して無視する", () => {
    const file = path.join(mk("fdg-file-"), "f");
    fs.writeFileSync(file, "x");
    for (const bad of ["/", "/nonexistent-root-xyz", file]) {
      vi.stubEnv("REFTRIX_FRAME_ROOT", bad);
      expect(allowedFrameRoots()).toEqual([canonicalize(os.tmpdir())]);
    }
  });
});

describe("resolveAllowedFrameDir", () => {
  it("範囲外のときだけ onReject のエラーを投げる", () => {
    class Mine extends Error {}
    expect(() => resolveAllowedFrameDir("/etc", () => new Mine("x"))).toThrow(Mine);
    expect(resolveAllowedFrameDir(mk(), () => new Mine("x"))).toBeTypeOf("string");
  });
});

describe("verifyCreatedFrameDir", () => {
  it("作成後に symlink へ差し替えられた dir を拒否する", () => {
    const d = mk("fdg-swap-");
    const target = path.join(d, "real");
    fs.mkdirSync(target, { mode: 0o700 });
    const link = path.join(d, "link");
    fs.symlinkSync("/etc", link);
    expect(() => verifyCreatedFrameDir(link)).toThrow(FrameDirNotAllowedError);
    expect(verifyCreatedFrameDir(target)).toBe(fs.realpathSync(target));
  });
});

describe("createPrivateFrameDir / removeCallDir", () => {
  it("呼ぶたびに別の dir を mode 0o700 で作り、tmpdir 配下で末尾に / を付ける", async () => {
    const a = await createPrivateFrameDir();
    const b = await createPrivateFrameDir();
    made.push(a, b);
    expect(a).not.toBe(b);
    expect(a.endsWith("/")).toBe(true);
    expect(path.basename(a.slice(0, -1))).toMatch(/^reftrix-frames-[A-Za-z0-9]{6}$/);
    expect(fs.statSync(a).mode & 0o777).toBe(0o700);
  });

  it("removeCallDir は自分が作った dir を消し、root・範囲外・symlink は消さない", async () => {
    const d = await createPrivateFrameDir("reftrix-webgl-frames-");
    await removeCallDir(d);
    expect(fs.existsSync(d)).toBe(false);

    await removeCallDir(os.tmpdir());
    expect(fs.existsSync(os.tmpdir())).toBe(true);

    const keep = mk("fdg-keep-");
    const link = path.join(mk("fdg-lnk-"), "l");
    fs.symlinkSync(keep, link);
    await removeCallDir(link);
    expect(fs.existsSync(keep)).toBe(true);
    await removeCallDir("/etc");
    expect(fs.existsSync("/etc")).toBe(true);
  });
});

describe("frameDirTtlMs", () => {
  it("既定は 24 時間、範囲外・非整数は警告して既定に戻す", () => {
    expect(frameDirTtlMs({})).toBe(FRAME_DIR_TTL_DEFAULT_MS);
    expect(frameDirTtlMs({ REFTRIX_FRAME_DIR_TTL_MS: "3600000" })).toBe(3_600_000);
    for (const bad of ["abc", "1.5", "0", "-1", "100", "99999999999999"]) {
      expect(frameDirTtlMs({ REFTRIX_FRAME_DIR_TTL_MS: bad })).toBe(FRAME_DIR_TTL_DEFAULT_MS);
    }
  });
});

describe("writeFrameFileExclusive", () => {
  let dir: string;
  beforeEach(() => {
    dir = mk("fdg-write-");
  });

  it("新規ファイルを 0o600 で書く", async () => {
    const f = path.join(dir, "frame-0000.png");
    await writeFrameFileExclusive(f, Buffer.from("png"));
    expect(fs.readFileSync(f, "utf8")).toBe("png");
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  it("同名の symlink を辿らず、先のファイルを書き換えない", async () => {
    const victim = path.join(dir, "victim.txt");
    fs.writeFileSync(victim, "original");
    const f = path.join(dir, "frame-0001.png");
    fs.symlinkSync(victim, f);
    await writeFrameFileExclusive(f, Buffer.from("png"));
    expect(fs.readFileSync(victim, "utf8")).toBe("original");
    expect(fs.lstatSync(f).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(f, "utf8")).toBe("png");
  });
});

describe("FRAME_FILENAME_PATTERN_REGEX", () => {
  it.each([
    "frame-{0000}.png",
    "capture-{000}.png",
    "shot_{00}.jpg",
    "frame-{0000}.jpeg",
    "{0}.png",
  ])("%s を受理する", (p) => expect(FRAME_FILENAME_PATTERN_REGEX.test(p)).toBe(true));
  it.each([
    "index.ts",
    "index.png",
    "frame.png",
    "frame-{0000}.ts",
    "../frame-{0000}.png",
    "a/b-{0000}.png",
    "frame-{0000}.png.ts",
    "fr ame-{0000}.png",
    ".bashrc{0}.png",
    "{abc}.png",
  ])("%s を拒否する", (p) => expect(FRAME_FILENAME_PATTERN_REGEX.test(p)).toBe(false));
});
