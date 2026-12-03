// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * stdio 受信上限超過の fail-fast test (CO-R2-99、Regression domain: none)
 *
 * sdk >= 1.30.0 の `StdioServerTransport` は 1 行が 10 MiB を超えると `onerror` → `close()` で
 * transport を閉じる。以前の Reftrix は `onerror` / `onclose` を持たず、log 0 行のまま client から
 * 正常終了に見える形で止まった。`installStdioFailFast` が (1) error を log し (2) 想定外の close
 * で fail-fast (非 0 終了) し (3) 計画的な shutdown では発火しないことを pin する。
 * 上限そのもの (sdk 既定の 10 MiB) は変えない。
 *
 * Over-limit stdin lines used to stop the server with no log and a clean-looking exit.
 * `installStdioFailFast` logs the error, fails fast with a non-zero exit on an unexpected
 * close, and stays silent during a planned shutdown. The limit itself (the sdk default of
 * 10 MiB) is unchanged.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { installStdioFailFast, summarizeTransportError } from "../src/transport";
import { logger } from "../src/utils/logger";

const CHUNK = 65_536;

function overLimitLine(payloadBytes: number): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "x", arguments: { html: "a".repeat(payloadBytes) } },
  })}\n`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("installStdioFailFast (in-process)", () => {
  async function setup(): Promise<{
    server: Server;
    stdin: PassThrough;
    onUnexpectedClose: ReturnType<typeof vi.fn>;
    failFast: ReturnType<typeof installStdioFailFast>;
  }> {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const transport = new StdioServerTransport(stdin, stdout);
    const server = new Server({ name: "t", version: "0.0.0" }, { capabilities: {} });
    const onUnexpectedClose = vi.fn();
    const failFast = installStdioFailFast(server, transport, onUnexpectedClose);
    await server.connect(transport);
    return { server, stdin, onUnexpectedClose, failFast };
  }

  it("11 MB の行 → error を log し、onUnexpectedClose が 1 回呼ばれる", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { stdin, onUnexpectedClose } = await setup();
    const line = overLimitLine(11_000_000);
    for (let i = 0; i < line.length; i += CHUNK) stdin.write(line.slice(i, i + CHUNK));
    await waitFor(() => onUnexpectedClose.mock.calls.length > 0);
    expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
    const messages = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => m.includes("stdio transport error"))).toBe(true);
    expect(messages.some((m) => m.includes("stdio transport closed unexpectedly"))).toBe(true);
    stdin.end();
  });

  it("beginShutdown 後の server.close() では onUnexpectedClose が呼ばれない", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { server, onUnexpectedClose, failFast } = await setup();
    failFast.beginShutdown();
    await server.close();
    expect(onUnexpectedClose).not.toHaveBeenCalled();
  });

  it("onUnexpectedClose が複数回の close でも 1 回だけ呼ばれる", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { server, onUnexpectedClose } = await setup();
    await server.close();
    await server.close();
    expect(onUnexpectedClose).toHaveBeenCalledTimes(1);
  });
});

describe("stdio 受信上限超過の終了 (実 process) / real child process exit", () => {
  it("11 MB の行 → stderr に error log、非 0 で終了する (silent exit 0 ではない)", async () => {
    const appDir = path.resolve(__dirname, "..");
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.join(appDir, "tests/fixtures/stdio/fail-fast-child.ts")],
      {
        cwd: appDir,
        stdio: ["pipe", "ignore", "pipe"],
        // test 環境の logger は既定で無音。error log を stderr で観測するため有効化する
        // The logger is silent under NODE_ENV=test by default; enable it to observe stderr
        env: { ...process.env, ENABLE_TEST_LOGS: "true" },
      }
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });
    child.stdin.on("error", () => undefined); // EPIPE は想定内 / EPIPE is expected
    // 子の起動 (server.connect) 完了を ready 行で待ってから送る / wait for the ready line
    await waitFor(() => stderr.includes("fail-fast-fixture ready"), 30_000);
    expect(stderr).toContain("fail-fast-fixture ready");
    const line = overLimitLine(11_000_000);
    for (let i = 0; i < line.length; i += CHUNK) child.stdin.write(line.slice(i, i + CHUNK));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const code = await exited;
    clearTimeout(timer);
    expect(code).toBe(1);
    // Linux では pipe への stderr 書き込みは同期なので、process.exit(1) の前の log も
    // 欠けずに届く。非同期 stream の環境ではこの assert は不安定になりうる。
    // On Linux, writes to a stderr pipe are synchronous, so logs written before
    // process.exit(1) are not lost; on platforms with async stderr this could be flaky.
    expect(stderr).toContain("stdio transport error");
    expect(stderr).toContain("stdio transport closed unexpectedly");
  }, 40_000);
});

describe("transport error log is bounded and does not echo input (SEC M-1)", () => {
  const KEY_MARK = "SECRETKEYCONTENT";

  /** 2 MB の key を持つ、JSON としては正しいが JSON-RPC として不正な 1 行 */
  function malformedLine(): string {
    const key = KEY_MARK.repeat(Math.ceil(2_000_000 / KEY_MARK.length));
    return `${JSON.stringify({ jsonrpc: "2.0", [key]: "x@example.com" })}\n`;
  }

  it("3 本の不正な JSON-RPC 行 (key 2 MB) → stderr は小さく、key の中身を含まない", async () => {
    const previous = process.env.ENABLE_TEST_LOGS;
    process.env.ENABLE_TEST_LOGS = "true";
    const written: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      written.push(args.map((a) => String(a)).join(" "));
    });
    const stdin = new PassThrough();
    const transport = new StdioServerTransport(stdin, new PassThrough());
    const server = new Server({ name: "t", version: "0.0.0" }, { capabilities: {} });
    const onUnexpectedClose = vi.fn();
    installStdioFailFast(server, transport, onUnexpectedClose);
    await server.connect(transport);
    try {
      for (let i = 0; i < 3; i++) {
        const line = malformedLine();
        for (let j = 0; j < line.length; j += CHUNK) stdin.write(line.slice(j, j + CHUNK));
      }
      await waitFor(() => written.filter((w) => w.includes("stdio transport error")).length >= 3);
      const all = written.join("\n");
      expect(
        written.filter((w) => w.includes("stdio transport error")).length
      ).toBeGreaterThanOrEqual(3);
      expect(all.length).toBeLessThan(10_000);
      expect(all).not.toContain(KEY_MARK);
      expect(all).not.toContain("x@example.com");
      expect(onUnexpectedClose).not.toHaveBeenCalled();
    } finally {
      stdin.end();
      await transport.close();
      if (previous === undefined) delete process.env.ENABLE_TEST_LOGS;
      else process.env.ENABLE_TEST_LOGS = previous;
    }
  }, 30_000);

  it("summarizeTransportError: ZodError は issue code と件数だけ、長い message は 200 文字に切る", () => {
    const zodLike = Object.assign(new Error(`bad ${KEY_MARK}`.repeat(1000)), {
      name: "ZodError",
      issues: [{ code: "invalid_type" }, { code: "invalid_type" }, { code: "unrecognized_keys" }],
    });
    const summary = summarizeTransportError(zodLike);
    expect(summary).toEqual({
      name: "ZodError",
      issueCount: 3,
      issueCodes: { invalid_type: 2, unrecognized_keys: 1 },
      messageLength: zodLike.message.length,
    });
    const plain = summarizeTransportError(new Error("x".repeat(5000)));
    expect(plain.name).toBe("Error");
    expect(String(plain.error).length).toBeLessThanOrEqual(200);
    expect(plain.messageLength).toBe(5000);
    // SyntaxError の message は入力の断片を含みうるので出さない
    const syntax = summarizeTransportError(new SyntaxError(`Unexpected token "${KEY_MARK}"`));
    expect(JSON.stringify(syntax)).not.toContain(KEY_MARK);
  });
});

describe("production wiring in src/index.ts (TDA M-2)", () => {
  const source = readFileSync(path.resolve(__dirname, "../src/index.ts"), "utf8");

  it("installStdioFailFast( は await start(server, transport) より前にある", () => {
    const install = source.indexOf("installStdioFailFast(");
    const start = source.indexOf("await start(server, transport)");
    expect(install).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(-1);
    expect(install).toBeLessThan(start);
  });

  it("想定外の close は shutdownHandler(1) で終わり、handleShutdown は exitCode で終了する", () => {
    expect(source).toContain("shutdownHandler(1)");
    expect(source).toContain("process.exit(exitCode)");
    expect(source).toMatch(/shutdownHandler = handleShutdown;/);
  });

  it("handleShutdown は最初に beginShutdown() を呼ぶ", () => {
    const start = source.indexOf("const handleShutdown = async");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start);
    const firstStatement = body.slice(body.indexOf("{") + 1).trimStart();
    expect(firstStatement.startsWith("failFast.beginShutdown();")).toBe(true);
  });
});
