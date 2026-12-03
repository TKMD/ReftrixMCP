// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CO-R2-99 の子プロセス fixture。本番 (`src/index.ts`) と同じ `installStdioFailFast` を使い、
 * 実 stdin / stdout 上で stdio 受信上限超過の終了コードを実測するためだけに使う。
 * Child-process fixture for CO-R2-99: wires the same `installStdioFailFast` as
 * `src/index.ts` over the real stdin / stdout so the exit code can be measured.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { installStdioFailFast } from "../../../src/transport";

async function run(): Promise<void> {
  const server = new Server({ name: "fail-fast-fixture", version: "0.0.0" }, { capabilities: {} });
  const transport = new StdioServerTransport();
  installStdioFailFast(server, transport, () => {
    process.exit(1);
  });
  await server.connect(transport);
  // 親 test が送信開始を待つための ready 行 / ready line so the parent test knows when to send
  process.stderr.write("fail-fast-fixture ready\n");
  // 実 server と同じく、他に event loop を保持するもの (Redis 接続等) がある状態を模す
  // Keep the event loop alive like the real server does (Redis connections etc.)
  setInterval(() => undefined, 60_000);
}

void run();
