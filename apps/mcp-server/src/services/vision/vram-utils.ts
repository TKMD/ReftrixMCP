// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * VRAM ユーティリティ — nvidia-smi による GPU VRAM 情報取得
 *
 * GpuResourceManager と OllamaReadinessProbe の両方で使用される
 * 共通の VRAM クエリロジック。
 *
 * SEC: execFile 使用（コマンドインジェクション防止）
 *
 * @module services/vision/vram-utils
 */

import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

/** nvidia-smi コマンドタイムアウト (ms) */
const NVIDIA_SMI_TIMEOUT_MS = 5000;

/**
 * GPU VRAM 情報
 */
export interface VramInfo {
  /** VRAM 使用量（MB） */
  usedMb: number;
  /** VRAM 総量（MB） */
  totalMb: number;
  /** VRAM 空き容量（MB） */
  freeMb: number;
  /** GPU 使用率（%） */
  gpuUtilizationPercent: number;
  /**
   * nvidia-smi の GPU の index。index を問い合わせた結果（`queryVramByGpu`）だけが持つ。
   * nvidia-smi's GPU index; present only on results of the indexed query (`queryVramByGpu`).
   */
  index?: number;
}

/**
 * nvidia-smi の問い合わせの結果。「GPU 情報が取れた」「nvidia-smi が無い」「あるが判定できない」を区別する。
 * Result of the nvidia-smi query, telling "read", "no nvidia-smi" and "present but unreadable" apart.
 */
export type VramQueryResult =
  | {
      status: "ok";
      /** 空きが最小の GPU（1 枚なら その GPU）/ The GPU with the least free VRAM (the only one on a single-GPU host) */
      info: VramInfo;
      /**
       * 全 GPU の行（index 付き）。`queryVramByGpu` だけが返す（ADR-0058 Amendment 5、GPU ごとの baseline）。
       * Every GPU's row (with its index); only `queryVramByGpu` returns it (ADR-0058 Amendment 5, per-GPU baseline).
       */
      gpus?: readonly VramInfo[];
    }
  | { status: "no_nvidia_smi" }
  | { status: "error"; reason: "timeout" | "command_failed" | "unparsable" };

/** 1 行（= 1 枚の GPU）を読む。読めなければ null */
function parseGpuLine(line: string): VramInfo | null {
  const parts = line.split(",").map((s) => s.trim());
  if (parts.length < 4) return null;
  const usedMb = parseInt(parts[0]!, 10);
  const totalMb = parseInt(parts[1]!, 10);
  const freeMb = parseInt(parts[2]!, 10);
  const gpuUtilizationPercent = parseInt(parts[3]!, 10);
  if (isNaN(usedMb) || isNaN(totalMb) || isNaN(freeMb) || isNaN(gpuUtilizationPercent)) {
    return null;
  }
  return { usedMb, totalMb, freeMb, gpuUtilizationPercent };
}

/** 標準出力の 1 行目（= 1 枚目の GPU）を読む。読めなければ null */
function parseFirstGpuLine(stdout: string): VramInfo | null {
  const line = stdout.trim().split("\n")[0];
  return line ? parseGpuLine(line) : null;
}

/**
 * 標準出力の全行（全 GPU）を読み、空きが最小の GPU を返す。1 行でも読めなければ null（空きが判定できない）。
 * Reads every line (every GPU) and returns the one with the least free VRAM; null when any line
 * cannot be read (the headroom is then unknown).
 */
function parseMostConstrainedGpu(stdout: string): VramInfo | null {
  const lines = stdout
    .trim()
    .split("\n")
    .filter((l) => l.trim() !== "");
  let worst: VramInfo | null = null;
  for (const line of lines) {
    const info = parseGpuLine(line);
    if (info === null) return null;
    if (worst === null || info.freeMb < worst.freeMb) worst = info;
  }
  return worst;
}

/** execFile の失敗を、nvidia-smi が無い（ENOENT）か、時間切れか、それ以外（ドライバのエラー等）に分ける */
function classifyQueryError(error: unknown): VramQueryResult {
  const e = error as { code?: unknown; killed?: unknown; signal?: unknown } | null;
  if (e?.code === "ENOENT") return { status: "no_nvidia_smi" };
  if (e?.killed === true || (typeof e?.signal === "string" && e.signal.length > 0)) {
    return { status: "error", reason: "timeout" };
  }
  return { status: "error", reason: "command_failed" };
}

/** 従来の問い合わせの列 / Columns of the existing query */
const VRAM_QUERY_FIELDS = "memory.used,memory.total,memory.free,utilization.gpu";
/** GPU の index を先頭に付けた問い合わせの列 / Columns of the indexed query (index first) */
const INDEXED_VRAM_QUERY_FIELDS = `index,${VRAM_QUERY_FIELDS}`;

/** nvidia-smi を実行して標準出力を返す。失敗は VramQueryResult の error / no_nvidia_smi で返す */
async function runNvidiaSmi(
  fields: string = VRAM_QUERY_FIELDS
): Promise<{ stdout: string } | VramQueryResult> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      [`--query-gpu=${fields}`, "--format=csv,noheader,nounits"],
      {
        timeout: NVIDIA_SMI_TIMEOUT_MS,
      }
    );
    return { stdout };
  } catch (error) {
    return classifyQueryError(error);
  }
}

/**
 * nvidia-smi で GPU VRAM 情報を取得し、失敗の種類も返す。複数 GPU の host では、空きが最小の GPU を返す
 * （Chromium がどの GPU を使うか分からないので、最も余裕のない GPU で判断する）。1 行でも読めなければ
 * `unparsable`。
 * Queries nvidia-smi and also reports the kind of failure. On a multi-GPU host it returns the GPU with
 * the least free VRAM (Chromium may use any GPU, so the decision is made on the most constrained one);
 * any unreadable row gives `unparsable`.
 */
export async function queryVramDetailed(): Promise<VramQueryResult> {
  const out = await runNvidiaSmi();
  if (!("stdout" in out)) return out;
  const info = parseMostConstrainedGpu(out.stdout);
  return info ? { status: "ok", info } : { status: "error", reason: "unparsable" };
}

/** index 付きの 1 行（index, used, total, free, util）を読む。読めなければ null */
function parseIndexedGpuLine(line: string): VramInfo | null {
  const comma = line.indexOf(",");
  if (comma < 0) return null;
  const indexText = line.slice(0, comma).trim();
  if (!/^\d+$/.test(indexText)) return null;
  const info = parseGpuLine(line.slice(comma + 1));
  return info ? { ...info, index: Number(indexText) } : null;
}

/** 全行を index 付きで読む。1 行でも読めなければ null / Read every row with its index; null when any row is unreadable */
function parseIndexedGpus(stdout: string): VramInfo[] | null {
  const rows: VramInfo[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const info = parseIndexedGpuLine(line);
    if (info === null) return null;
    rows.push(info);
  }
  return rows.length > 0 ? rows : null;
}

/**
 * `queryVramDetailed` と同じ判断（空きが最小の GPU を `info` に）に、全 GPU の行を index 付きで `gpus` に添える。
 * 共有ブラウザの VRAM の guard が GPU ごとに baseline を持つために使う（ADR-0058 Amendment 5）。
 * Same decision as `queryVramDetailed` (the most constrained GPU in `info`) plus every GPU's row with its
 * index in `gpus`, so the shared browser's VRAM guard can keep a baseline per GPU (ADR-0058 Amendment 5).
 */
export async function queryVramByGpu(): Promise<VramQueryResult> {
  const out = await runNvidiaSmi(INDEXED_VRAM_QUERY_FIELDS);
  if (!("stdout" in out)) return out;
  const gpus = parseIndexedGpus(out.stdout);
  if (gpus === null) return { status: "error", reason: "unparsable" };
  let worst = gpus[0]!;
  for (const g of gpus) if (g.freeMb < worst.freeMb) worst = g;
  return { status: "ok", info: worst, gpus };
}

/**
 * nvidia-smi で GPU VRAM 情報を取得
 *
 * SEC: execFile 使用（コマンドインジェクション防止）
 *
 * @returns 1 枚目の GPU の VRAM 情報（従来どおり）。GPU 非搭載 / nvidia-smi 未対応時は null（失敗の種類や
 *   全 GPU の判断が要る呼び出し元は `queryVramDetailed` を使う）
 */
export async function queryVram(): Promise<VramInfo | null> {
  const out = await runNvidiaSmi();
  return "stdout" in out ? parseFirstGpuLine(out.stdout) : null;
}

/**
 * 空き VRAM の判定結果（`judgeVramHeadroom`）。live motion の GPU mode と共有の取り込みブラウザが同じ規則で使う。
 * Result of judging the free-VRAM headroom (`judgeVramHeadroom`), shared by the live-motion GPU mode and
 * the shared ingest browser so both apply the same rule.
 */
export type VramHeadroom =
  | { kind: "enough" }
  | { kind: "no_nvidia_smi" }
  | { kind: "unjudgeable"; reason: "timeout" | "command_failed" | "unparsable" }
  | { kind: "low"; freeMb: number | null };

/**
 * 問い合わせを例外で落とさずに実行する（例外は `command_failed`）。
 * Runs the query without letting a throw escape (a throw becomes `command_failed`).
 */
export async function queryVramSafely(
  query: () => Promise<VramQueryResult>
): Promise<VramQueryResult> {
  try {
    return await query();
  } catch {
    return { status: "error", reason: "command_failed" };
  }
}

/**
 * 空きが `minFreeMb` 以上か。nvidia-smi が無い（ENOENT）ときだけ量が分からず `no_nvidia_smi`（呼び出し側が
 * 続行するか決める）、あるのに判定できないときは `unjudgeable`。
 * Whether at least `minFreeMb` is free. Only a missing nvidia-smi (ENOENT) is `no_nvidia_smi` (the caller
 * decides to proceed); an existing but unreadable one is `unjudgeable`.
 */
export function judgeVramHeadroom(result: VramQueryResult, minFreeMb: number): VramHeadroom {
  if (result.status === "no_nvidia_smi") return { kind: "no_nvidia_smi" };
  if (result.status === "error") return { kind: "unjudgeable", reason: result.reason };
  const freeMb = result.info.freeMb;
  if (Number.isFinite(freeMb) && freeMb >= minFreeMb) return { kind: "enough" };
  return { kind: "low", freeMb: Number.isFinite(freeMb) ? Math.round(freeMb) : null };
}
