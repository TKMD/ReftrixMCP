// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Process tree of a Chromium browser identified by a marker argument (Linux only).
 * marker 引数で特定した Chromium の process 木（Linux のみ）。Seccomp・実行ファイル・cmdline を読む実 Chromium テストが使う。
 *
 * @module tests/helpers/browser-process-tree
 */
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";

export interface BrowserProc {
  pid: number;
  /** `browser`、`renderer`、`gpu-process`、`utility:network.mojom.NetworkService` など */
  type: string;
  /** `/proc/<pid>/status` の Seccomp（2 = filter あり）/ Seccomp of `/proc/<pid>/status` (2 = filtered) */
  seccomp: number;
  exe: string;
  /** NUL 区切りを空白に直した cmdline / cmdline with NULs turned into spaces */
  cmdline: string;
}

/** NetworkService の utility process の type / `type` of the NetworkService utility process */
export const NETWORK_SERVICE_TYPE = "utility:network.mojom.NetworkService";

/** marker を引数に持つブラウザの process 木（root = `--type=` の無い process）/ Tree of the browser carrying the marker */
export function browserTree(marker: string): BrowserProc[] {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] ?? "" }));
  const root = rows.find((r) => r.cmd.includes(marker) && !r.cmd.includes("--type="));
  if (!root) return [];
  const all = [root.pid];
  for (let i = 0; i < all.length; i++) {
    for (const r of rows) if (r.ppid === all[i]) all.push(r.pid);
  }
  const out: BrowserProc[] = [];
  for (const pid of all) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const type = /--type=([\w-]+)/.exec(raw)?.[1] ?? "browser";
      const sub = /--utility-sub-type=([\w.]+)/.exec(raw)?.[1];
      const m = /Seccomp:\s+(\d)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
      out.push({
        pid,
        type: sub ? `${type}:${sub}` : type,
        seccomp: Number(m?.[1] ?? -1),
        exe: fs.readlinkSync(`/proc/${pid}/exe`),
        cmdline: raw.split("\0").join(" "),
      });
    } catch {
      /* the process went away */
    }
  }
  return out;
}
