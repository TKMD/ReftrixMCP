// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ベンチが使う `@reftrixmcp/webdesign-core` の dist が source より古くないかを確かめる（ADR-0056
 * Amendment 10、TDA M-2）。ベンチは検出器を dist から読み、作り直さない。source を変えたあとに
 * dist を作り直さずに採点すると、古い検出器の数値が出る（型だけの再判定の 0.57 と、作り直した
 * dist の 0.62 の食い違いの疑い）。source の最も新しい `.ts` の更新時刻が、dist の最も新しい
 * `.js` より新しければ古いとみなし、採点を止める。
 *
 * Checks that the `@reftrixmcp/webdesign-core` dist the bench loads is not older than its source
 * (ADR-0056 Amendment 10, TDA M-2). The bench reads the detector from dist and does not rebuild it;
 * scoring after a source change without a rebuild reports the old detector (the suspected cause of
 * the type-only judgement's 0.57 against 0.62 on a rebuilt dist). The dist is stale when the newest
 * `.ts` under src was modified after the newest `.js` under dist; scoring then stops.
 *
 * @module tests/benchmark/sections/dist-freshness
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** 古い dist のときの固定の文言 / Fixed message for a stale dist */
export const STALE_DIST_MESSAGE =
  "@reftrixmcp/webdesign-core dist is older than its source (or missing): run `pnpm --filter @reftrixmcp/webdesign-core build` (tsc directly, no cache) before scoring. `--allow-stale-dist` skips this check for debugging only and is refused with --include-holdout.";

export interface NewestFile {
  file: string;
  mtimeMs: number;
}

export interface DistFreshness {
  stale: boolean;
  /** source の最も新しい `.ts`（無ければ null）/ Newest `.ts` under src (null when none) */
  src: NewestFile | null;
  /** dist の最も新しい `.js`（無ければ null）/ Newest `.js` under dist (null when none) */
  dist: NewestFile | null;
}

/** `dir` 以下で `accept` を満たす最も新しいファイル（無ければ null）/ Newest accepted file under dir */
export function newestFile(dir: string, accept: (name: string) => boolean): NewestFile | null {
  if (!existsSync(dir)) return null;
  let newest: NewestFile | null = null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const candidate = candidateOf(path.join(dir, entry.name), entry.isDirectory(), accept);
    if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) newest = candidate;
  }
  return newest;
}

/** ディレクトリなら中の最も新しいもの、ファイルなら受け入れるときだけ自分 / One entry's candidate */
function candidateOf(
  full: string,
  isDirectory: boolean,
  accept: (name: string) => boolean
): NewestFile | null {
  if (isDirectory) return newestFile(full, accept);
  return accept(path.basename(full)) ? { file: full, mtimeMs: statSync(full).mtimeMs } : null;
}

const isSourceTs = (name: string): boolean => name.endsWith(".ts") && !name.endsWith(".d.ts");
const isDistJs = (name: string): boolean => name.endsWith(".js");

/**
 * dist が source より古いか。dist に `.js` が無ければ古い（作っていない）とみなす。
 * Whether the dist is older than the source; a dist without any `.js` counts as stale (not built).
 */
export function checkDistFreshness(packageDir: string): DistFreshness {
  const src = newestFile(path.join(packageDir, "src"), isSourceTs);
  const dist = newestFile(path.join(packageDir, "dist"), isDistJs);
  const stale = dist === null || (src !== null && src.mtimeMs > dist.mtimeMs);
  return { stale, src, dist };
}

/**
 * 古い dist なら固定の文言で throw する。`allowStale` のときは throw せず警告の文を返す
 * （holdout と一緒には使えない。引数の解析で止める）。
 * Throws the fixed message for a stale dist; with `allowStale` it returns a warning line instead
 * (refused together with holdout by the argument parser).
 */
export function assertFreshDist(freshness: DistFreshness, allowStale: boolean): string | null {
  if (!freshness.stale) return null;
  if (!allowStale) throw new Error(STALE_DIST_MESSAGE);
  return `WARNING: --allow-stale-dist: scoring with a stale @reftrixmcp/webdesign-core dist (debugging only; not comparable with any baseline)`;
}
