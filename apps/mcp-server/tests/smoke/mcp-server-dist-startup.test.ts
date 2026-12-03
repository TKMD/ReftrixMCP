// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-MCP-DIST-STARTUP-001
 *
 * ビルド済みの `dist/index.js` を `node` で起動し、MCP の `initialize` に応答することを確かめる。
 * vitest は import を巻き上げる ESM 変換で動くため、CommonJS の `require` の順序で起きる
 * 初期化前アクセス（#263 の `frame-dir-guard` で起動がすべて落ちた）は、ソースを import
 * するテストでは再現しない。dist が無ければ失敗する（`pnpm test` の前に build が要る）。
 * DB と Redis は到達できないアドレスにする（開発用の 26432 / 27379 に触れない）。
 * サーバーはそれでも `initialize` に応答する。
 *
 * Start the built `dist/index.js` with `node` and check that it answers MCP `initialize`.
 * vitest runs an ESM transform that hoists imports, so a CommonJS `require`-order access
 * before initialisation (which stopped every start after #263's `frame-dir-guard` import)
 * cannot show up in tests that import the source. Fails when dist is missing (`pnpm test`
 * needs a build first). DB and Redis point at unreachable addresses (never the dev 26432 /
 * 27379); the server still answers `initialize`.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const DIST_ENTRY = path.resolve(__dirname, "../../dist/index.js");
const REPLY_TIMEOUT_MS = 30_000;

interface StartupOutcome {
  reply: string | null;
  stderr: string;
  exitCode: number | null;
}

function startAndInitialize(): Promise<StartupOutcome> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST_ENTRY], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://reftrix:unused@127.0.0.1:1/reftrix",
        REDIS_URL: "redis://127.0.0.1:1",
        BULLMQ_UI_ENABLED: "false",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (reply: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve({ reply, stderr, exitCode: child.exitCode });
    };
    const timer = setTimeout(() => finish(null), REPLY_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      const line = stdout.split("\n").find((l) => l.includes('"id":1'));
      if (line) finish(line);
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("exit", () => finish(null));
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "inv-mcp-dist-startup", version: "0" },
        },
      }) + "\n"
    );
  });
}

describe("INV-MCP-DIST-STARTUP-001: the built MCP server starts and answers initialize", () => {
  it("dist/index.js exists (run the build before the tests)", () => {
    expect(existsSync(DIST_ENTRY), `${DIST_ENTRY} is missing`).toBe(true);
  });

  it("answers initialize without an initialisation-order error", async () => {
    const outcome = await startAndInitialize();
    expect(outcome.stderr).not.toMatch(/before initialization|ReferenceError/);
    expect(outcome.reply, `no initialize reply; exit=${outcome.exitCode}`).not.toBeNull();
    const parsed = JSON.parse(outcome.reply ?? "{}") as {
      result?: { serverInfo?: { name?: string } };
    };
    expect(parsed.result?.serverInfo?.name).toBe("reftrix-mcp-server");
  }, 60_000);
});
