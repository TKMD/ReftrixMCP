// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * MCP Server - StdIO Transport
 * StdioServerTransportのラッパー
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logger, isDevelopment } from "./utils/logger";

/**
 * StdIOトランスポートを作成
 * Claude Desktop等のMCPクライアントとの通信に使用
 */
export function createTransport(): StdioServerTransport {
  if (isDevelopment()) {
    logger.info("Creating StdIO transport");
  }

  const transport = new StdioServerTransport();

  if (isDevelopment()) {
    logger.info("StdIO transport created successfully");
  }

  return transport;
}

/**
 * `installStdioFailFast` が必要とする Server の最小形 (sdk の `Protocol` が持つ `onclose`)
 * The minimal Server shape needed by `installStdioFailFast` (sdk `Protocol.onclose`)
 */
export interface StdioFailFastServer {
  onclose?: () => void;
}

export interface StdioFailFastHandle {
  /** 計画的な shutdown の開始を知らせる。以後の close は想定内として fail-fast しない */
  beginShutdown(): void;
}

/** log に出す message の上限 (文字数) / max message characters written to the log */
const TRANSPORT_ERROR_MESSAGE_LOG_LIMIT = 200;

/**
 * stdio transport error の log 用要約 (SEC M-1)。
 *
 * stdin の 1 行は攻撃者が選べる。JSON としては正しいが JSON-RPC として不正な行は ZodError になり、
 * その message は入力の key を丸ごと写す (6 MB の入力が 48 MB の stderr になり、入力中の
 * メールアドレス等も残る)。ZodError は issue の code と件数だけ、SyntaxError は message を出さず
 * (入力の断片を含みうる)、その他は先頭 200 文字だけを出す。いずれも `messageLength` を付ける。
 *
 * Bounded log summary of a stdio transport error. Zod errors echo attacker-chosen keys, so a
 * ZodError logs only issue codes and counts, a SyntaxError logs no message (it can quote the
 * input), and anything else logs at most the first 200 characters.
 */
export function summarizeTransportError(error: Error): Record<string, unknown> {
  const messageLength = typeof error.message === "string" ? error.message.length : 0;
  const issues = (error as { issues?: unknown }).issues;
  if (error.name === "ZodError" && Array.isArray(issues)) {
    const issueCodes: Record<string, number> = {};
    for (const issue of issues) {
      const code =
        typeof issue === "object" &&
        issue !== null &&
        typeof (issue as { code?: unknown }).code === "string"
          ? (issue as { code: string }).code
          : "unknown";
      issueCodes[code] = (issueCodes[code] ?? 0) + 1;
    }
    return { name: error.name, issueCount: issues.length, issueCodes, messageLength };
  }
  if (error.name === "SyntaxError") {
    return { name: error.name, messageLength };
  }
  return {
    name: error.name,
    error: String(error.message).slice(0, TRANSPORT_ERROR_MESSAGE_LOG_LIMIT),
    messageLength,
  };
}

/**
 * stdio transport の error を記録し、想定外の close で fail-fast する (CO-R2-99)
 *
 * sdk >= 1.30.0 の StdioServerTransport は 1 行が 10 MiB を超えると `onerror` → `close()` する。
 * 以前は handler が無く、log 0 行のまま実行中 request が無応答になり、環境によっては exit 0 で
 * client から正常終了に見えた。ここで error を記録し、shutdown 以外の close は `onUnexpectedClose`
 * に渡す (本番は graceful shutdown の後に非 0 で終了する)。stdio MCP server の標準は
 * 「落ちて client に再起動させる」こと。sdk の既定上限 (10 MiB) は変えない。
 * `server.connect()` より前に呼ぶこと (Protocol.connect が既存の `transport.onerror` を連鎖させる)。
 *
 * Logs stdio transport errors and fails fast on an unexpected close. Call it BEFORE
 * `server.connect()` (Protocol.connect chains an existing `transport.onerror`).
 */
export function installStdioFailFast(
  server: StdioFailFastServer,
  transport: StdioServerTransport,
  onUnexpectedClose: () => void
): StdioFailFastHandle {
  let shuttingDown = false;
  let fired = false;

  transport.onerror = (error: Error): void => {
    // 入力由来の message は有界・要約だけを出す (SEC M-1: 不正な JSON-RPC 行の ZodError は
    // 攻撃者が選んだ key を message に写し、2 MB の key が 16 MB の log になる)
    logger.error("stdio transport error", summarizeTransportError(error));
  };

  server.onclose = (): void => {
    if (shuttingDown || fired) {
      return;
    }
    fired = true;
    logger.error(
      "stdio transport closed unexpectedly (e.g. a stdin line over the 10 MiB read limit); failing fast so the client can restart the server"
    );
    onUnexpectedClose();
  };

  return {
    beginShutdown(): void {
      shuttingDown = true;
    },
  };
}

/**
 * トランスポートの接続状態を確認
 */
export function isTransportConnected(transport: StdioServerTransport): boolean {
  // StdioServerTransportはstdin/stdoutを使用するため、
  // 接続状態は基本的に常にtrue（プロセスが生きている限り）
  return transport !== null && transport !== undefined;
}

/**
 * トランスポート関連のユーティリティ
 */
export const transportUtils = {
  /**
   * トランスポートを作成して返す
   */
  create: createTransport,

  /**
   * 接続状態を確認
   */
  isConnected: isTransportConnected,
};

export { StdioServerTransport };
