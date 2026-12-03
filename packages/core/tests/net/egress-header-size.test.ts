// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

// INV-SEC-SSRF-EGRESS-GUARD-001 (Node fetch path: response header size cap)

/**
 * 固定 dispatcher の応答ヘッダの上限 / Response header cap of the pinned dispatcher.
 *
 * 実サイト (webflow.com) は CSP 2 本で 16,531 bytes のヘッダを返し、undici の既定 16 KiB では
 * UND_ERR_HEADERS_OVERFLOW で robots.txt の取得が失敗していた (fetch_error = 保守的な拒否)。
 * 上限を EGRESS_MAX_HEADER_SIZE_BYTES に上げ、超えた応答は引き続き失敗にする (fail-closed)。
 *
 * 接続は本物の getEgressDispatcher() と egressLookup を通る。テストは検査を通った公開アドレスを
 * 接続の直前にローカルのテストサーバーへ差し替えるだけで、外部サイトには接続しない。
 *
 * Real sites (webflow.com) send 16,531 bytes of headers (two CSPs); undici's 16 KiB default
 * failed the robots.txt fetch with UND_ERR_HEADERS_OVERFLOW (fetch_error = conservative deny).
 * The cap is now EGRESS_MAX_HEADER_SIZE_BYTES and a response over it still fails.
 * Connections go through the real getEgressDispatcher() and egressLookup; the test only swaps
 * the checked public address for the local test server right before connecting.
 */

import http from "node:http";
import net from "node:net";
import type { AddressInfo, LookupFunction } from "node:net";
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import {
  EGRESS_MAX_HEADER_SIZE_BYTES,
  clearEgressCacheForTesting,
  safeFetch,
  setEgressResolverForTesting,
} from "../../src/net/egress";
import {
  isUrlAllowedByRobotsTxt,
  resetRobotsTxtService,
} from "../../src/services/robots-txt.service";

const PUBLIC_ADDRESS = "93.184.215.14";
const PAD_HEADER_BYTES = 7_000;
const ROBOTS_BODY = "User-agent: *\nAllow: /\n";

/** 合計 padBytes 程度のヘッダを返すサーバー / Server answering with about padBytes of headers */
function startServer(padBytes: number): Promise<{ server: http.Server; port: number }> {
  const count = Math.ceil(padBytes / PAD_HEADER_BYTES);
  const server = http.createServer((_req, res) => {
    for (let i = 0; i < count; i += 1) res.setHeader(`x-pad-${i}`, "a".repeat(PAD_HEADER_BYTES));
    res.setHeader("content-type", "text/plain");
    res.end(ROBOTS_BODY);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as AddressInfo).port })
    )
  );
}

const lookupMock = vi.fn(async (_host: string) => [
  { address: PUBLIC_ADDRESS, family: 4 as const },
]);
const servers: http.Server[] = [];
const originalConnect = net.connect.bind(net);

beforeAll(() => {
  setEgressResolverForTesting((h) => lookupMock(h));
  // egressLookup が検査済みの公開アドレスを返した後で、それをテストサーバーに差し替える
  // After egressLookup returns the checked public address, swap it for the test server
  vi.spyOn(net, "connect").mockImplementation(((options: net.NetConnectOpts) => {
    const opts = options as net.TcpNetConnectOpts;
    const checked = opts.lookup as LookupFunction | undefined;
    if (!checked) return originalConnect(options);
    const swapped: LookupFunction = (host, lookupOptions, callback) =>
      checked(host, lookupOptions, (err, address, family) => {
        if (err) return callback(err, "", 4);
        if (Array.isArray(address)) {
          expect(address.map((a) => a.address)).toEqual([PUBLIC_ADDRESS]);
          (callback as unknown as (e: null, a: unknown[]) => void)(null, [
            { address: "127.0.0.1", family: 4 },
          ]);
        } else {
          expect(address).toBe(PUBLIC_ADDRESS);
          callback(null, "127.0.0.1", family ?? 4);
        }
      });
    return originalConnect({ ...opts, lookup: swapped });
  }) as typeof net.connect);
});

afterAll(async () => {
  vi.restoreAllMocks();
  setEgressResolverForTesting(null);
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

afterEach(() => {
  lookupMock.mockClear();
  clearEgressCacheForTesting();
  resetRobotsTxtService();
});

async function serve(padBytes: number): Promise<number> {
  const { server, port } = await startServer(padBytes);
  servers.push(server);
  return port;
}

describe("INV-SEC-SSRF-EGRESS-GUARD-001: response header cap of the pinned dispatcher", () => {
  it("keeps the cap bounded and above undici's 16 KiB default", () => {
    expect(EGRESS_MAX_HEADER_SIZE_BYTES).toBeGreaterThan(16 * 1024);
    expect(EGRESS_MAX_HEADER_SIZE_BYTES).toBeLessThanOrEqual(64 * 1024);
  });

  it("allows a robots.txt whose response carries about 20 KB of headers", async () => {
    const port = await serve(20_000);
    const result = await isUrlAllowedByRobotsTxt(`http://csp-heavy.test:${port}/page`);
    expect(result).toMatchObject({ allowed: true, reason: "allowed" });
    // 接続時の名前解決も検査を通った / the connect-time lookup went through the check
    expect(lookupMock).toHaveBeenCalledWith("csp-heavy.test");
  });

  it("safeFetch accepts a response with about 20 KB of headers", async () => {
    const port = await serve(20_000);
    const response = await safeFetch(`http://csp-heavy-safe.test:${port}/robots.txt`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ROBOTS_BODY);
  });

  it("still fails closed (fetch_error) when the headers exceed the cap", async () => {
    const port = await serve(EGRESS_MAX_HEADER_SIZE_BYTES + 4 * PAD_HEADER_BYTES);
    const result = await isUrlAllowedByRobotsTxt(`http://header-flood.test:${port}/page`);
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error" });
    // 失敗の原因は上限で、検査済みの接続は実際に張られた / the cap failed it on a checked connection
    expect(lookupMock).toHaveBeenCalledWith("header-flood.test");
  });

  it("safeFetch rejects a response over the cap with UND_ERR_HEADERS_OVERFLOW", async () => {
    const port = await serve(EGRESS_MAX_HEADER_SIZE_BYTES + 4 * PAD_HEADER_BYTES);
    const error = await safeFetch(`http://header-flood-safe.test:${port}/robots.txt`).then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as { cause?: { code?: string } }).cause?.code).toBe("UND_ERR_HEADERS_OVERFLOW");
  });
});
