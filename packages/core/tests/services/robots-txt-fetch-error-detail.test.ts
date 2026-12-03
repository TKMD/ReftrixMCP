// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * robots.txt の fetch_error に原因 (detail) が付くこと (task 01a22540 / TPA M-01)
 * A robots.txt fetch_error carries its cause (detail).
 *
 * 実際の HTTP は 127.0.0.1 の使い捨てサーバーで行う。名前解決は egress の resolver を差し替え、
 * fetch は dispatcher を外してローカルサーバーへ転送する (非公開アドレスへは本物の dispatcher で
 * 接続できないため)。SSRF の経路は resolver が非公開アドレスを返すことで再現する。
 *
 * Real HTTP goes to throwaway servers on 127.0.0.1. The egress resolver is replaced, and fetch is
 * forwarded to the local server without the dispatcher (the real dispatcher refuses non-public
 * addresses). The SSRF paths are reproduced by having the resolver return a non-public address.
 */

import http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RobotsTxtService } from "../../src/services/robots-txt.service";
import { ROBOTS_TXT } from "../../src/constants";
import { ROBOTS_FETCH_ERROR_DETAILS } from "../../src/types";
import { clearEgressCacheForTesting, setEgressResolverForTesting } from "../../src/net/egress";

vi.mock("../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let port = 0;
let handler: Handler = (_q, r) => r.end("");
const realFetch = globalThis.fetch;

beforeAll(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** 公開ホスト名はローカルサーバーへ転送する / Forward public host names to the local server */
function forwardToLocal(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const local = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
  const { dispatcher: _dispatcher, ...rest } = (init ?? {}) as RequestInit & {
    dispatcher?: unknown;
  };
  return realFetch(local, rest);
}

describe("robots.txt fetch_error detail", () => {
  let service: RobotsTxtService;

  beforeEach(() => {
    vi.unstubAllEnvs();
    // inside.test だけ非公開アドレスに解決する / only inside.test resolves to a private address
    setEgressResolverForTesting(async (host) =>
      host === "inside.test"
        ? [{ address: "10.0.0.5", family: 4 }]
        : [{ address: "93.184.215.14", family: 4 }]
    );
    vi.stubGlobal("fetch", vi.fn(forwardToLocal));
    service = new RobotsTxtService();
  });

  afterEach(() => {
    service.dispose();
    setEgressResolverForTesting(null);
    clearEgressCacheForTesting();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    server.closeAllConnections();
    handler = (_q, r) => r.end("");
  });

  it("the detail set is exactly the five mapped causes", () => {
    expect([...ROBOTS_FETCH_ERROR_DETAILS]).toEqual([
      "ssrf_blocked",
      "timeout",
      "transport",
      "server_error",
      "too_large",
    ]);
  });

  it("a host that resolves to a non-public address → ssrf_blocked", async () => {
    const result = await service.isAllowed("https://inside.test/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "ssrf_blocked" });
  });

  it("an unresolvable name → ssrf_blocked, identical to a non-public address (never split: internal-name oracle)", async () => {
    // inside.test は非公開、missing.test は名前解決に失敗する / private vs. NXDOMAIN
    setEgressResolverForTesting(async (host) => {
      if (host === "missing.test") {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND missing.test"), { code: "ENOTFOUND" });
      }
      return [{ address: "10.0.0.5", family: 4 }];
    });
    const missing = await service.isAllowed("https://missing.test/page");
    const inside = await service.isAllowed("https://inside.test/page");
    expect(missing).toMatchObject({
      allowed: false,
      reason: "fetch_error",
      detail: "ssrf_blocked",
    });
    // domain 以外は全く同じ (client から区別できない) / everything but the domain is identical
    const { domain: _d1, ...missingRest } = missing;
    const { domain: _d2, ...insideRest } = inside;
    expect(missingRest).toEqual(insideRest);
  });

  it("a connect-time rebinding refusal (EGRESS_BLOCKED from the dispatcher) → ssrf_blocked", async () => {
    // 本物の fetch と dispatcher を使う。許可キャッシュを毎回失効させ、2 回目の名前解決で loopback を返す
    // Real fetch + dispatcher; the allowed cache expires every time and the second lookup returns loopback
    vi.stubGlobal("fetch", realFetch);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 60_000));
    let calls = 0;
    setEgressResolverForTesting(async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.215.14", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    });
    let hits = 0;
    handler = (_q, r) => {
      hits += 1;
      r.end("");
    };
    try {
      const result = await service.isAllowed(`http://rebind.test:${port}/page`);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(hits).toBe(0);
      expect(result).toMatchObject({
        allowed: false,
        reason: "fetch_error",
        detail: "ssrf_blocked",
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("a blocked IP literal host → ssrf_blocked", async () => {
    const result = await service.isAllowed("http://169.254.169.254/latest");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "ssrf_blocked" });
  });

  it("a redirect to a non-public host → ssrf_blocked", async () => {
    handler = (_q, r) => {
      r.writeHead(302, { location: "https://inside.test/robots.txt" });
      r.end();
    };
    const result = await service.isAllowed("https://redirect.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "ssrf_blocked" });
  });

  it("a server that never answers → timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    handler = () => undefined; // 応答しない / never respond
    const pending = service.isAllowed("https://slow.example/page");
    await vi.advanceTimersByTimeAsync(ROBOTS_TXT.FETCH_TIMEOUT_MS + 10);
    const result = await pending;
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "timeout" });
  });

  it("a response header past the client limit → transport", async () => {
    handler = (req, res) => {
      // 200 KB のヘッダ (undici の上限を超える) / a 200 KB header, past undici's limit
      req.socket.write(
        `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nX-Big: ${"a".repeat(200 * 1024)}\r\n\r\n`
      );
      req.socket.end();
      void res;
    };
    const result = await service.isAllowed("https://bighead.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "transport" });
  });

  it("a connection reset → transport", async () => {
    handler = (req) => req.socket.destroy();
    const result = await service.isAllowed("https://reset.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "transport" });
  });

  it("503 → server_error", async () => {
    handler = (_q, r) => {
      r.writeHead(503, { "content-type": "text/plain" });
      r.end("down");
    };
    const result = await service.isAllowed("https://down.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "server_error" });
  });

  it("Content-Length past the cap → too_large", async () => {
    handler = (_q, r) => {
      r.writeHead(200, {
        "content-type": "text/plain",
        "content-length": String(ROBOTS_TXT.MAX_FILE_SIZE + 1),
      });
      r.end();
    };
    const result = await service.isAllowed("https://big.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "too_large" });
  });

  it("a chunked body past the cap → too_large", async () => {
    handler = (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain" });
      r.end("#".repeat(ROBOTS_TXT.MAX_FILE_SIZE + 1024));
    };
    const result = await service.isAllowed("https://chunked.example/page");
    expect(result).toMatchObject({ allowed: false, reason: "fetch_error", detail: "too_large" });
  });

  it("non-text content is not a fetch_error (no restrictions, no detail)", async () => {
    handler = (_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.end("{}");
    };
    const result = await service.isAllowed("https://json.example/page");
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe("allowed");
    expect(result.detail).toBeUndefined();
  });

  it("a successful fetch carries no detail", async () => {
    handler = (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain" });
      r.end("User-agent: *\nDisallow: /private/\n");
    };
    const result = await service.isAllowed("https://ok.example/private/x");
    expect(result).toMatchObject({ allowed: false, reason: "disallowed" });
    expect(result.detail).toBeUndefined();
  });

  it("a fetch failure is not cached: the next check fetches again and reports the new cause", async () => {
    let calls = 0;
    handler = (_q, r) => {
      calls += 1;
      if (calls === 1) {
        r.writeHead(503);
        r.end();
        return;
      }
      r.writeHead(200, { "content-type": "text/plain" });
      r.end("User-agent: *\nAllow: /\n");
    };
    const first = await service.isAllowed("https://flaky.example/page");
    expect(first).toMatchObject({ reason: "fetch_error", detail: "server_error", cached: false });
    const second = await service.isAllowed("https://flaky.example/page");
    expect(second).toMatchObject({ allowed: true, reason: "allowed", cached: false });
    expect(second.detail).toBeUndefined();
    expect(calls).toBe(2);
    const third = await service.isAllowed("https://flaky.example/page");
    expect(third.cached).toBe(true);
  });
});
