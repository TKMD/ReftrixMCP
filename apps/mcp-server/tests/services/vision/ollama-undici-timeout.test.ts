// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * undici の headersTimeout / bodyTimeout（300 秒）を timeout として扱うテスト。
 * Tests that undici's headersTimeout / bodyTimeout (300 s) are treated as a timeout.
 *
 * `stream: true` でも header は最初の token とともに届くため、最初の token まで 300 秒を超えると fetch は
 * `TypeError("fetch failed", { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } })` で失敗し、chunk の間が
 * 300 秒を超えると本文の読み取りが `TypeError("terminated", { cause: { code: "UND_ERR_BODY_TIMEOUT" } })`
 * で失敗する。global fetch の undici の timeout は短くできないので、この形のエラーを stub の fetch から
 * 返す（実 Ollama は呼ばない）。TIMEOUT としてリトライされ、スクロール vision の打ち切りに数えられること。
 *
 * Headers arrive with the first token even with `stream: true`, so a first token after 300 s fails
 * fetch with the shape above and a 300 s gap between chunks fails the body read. Global fetch's
 * undici timeouts cannot be shortened, so a stubbed fetch returns that error shape (no real
 * Ollama). They must be a retried TIMEOUT that the scroll-vision circuit breaker counts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Phase 2.5 runs on CPU and does not re-encode the capture (same as the standing watchdog test).
// Phase 2.5 は CPU で動き、キャプチャを再圧縮しない（常設の watchdog テストと同じ）。
vi.mock("../../../src/services/vision/hardware-detector", async (orig) => {
  const actual = await orig<{ HardwareType: { CPU: string } } & Record<string, unknown>>();
  class CpuOnlyDetector {
    detect(): Promise<unknown> {
      return Promise.resolve({
        type: actual.HardwareType.CPU,
        vramBytes: 0,
        isGpuAvailable: false,
      });
    }
    clearCache(): void {}
  }
  return { ...actual, HardwareDetector: CpuOnlyDetector };
});

vi.mock("../../../src/services/vision/image-optimizer", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  class NoopOptimizer {
    optimizeForCPU(): Promise<unknown> {
      return Promise.resolve({ skipped: true, reason: "test" });
    }
  }
  return { ...actual, ImageOptimizer: NoopOptimizer };
});

import { isUndiciTimeoutError } from "../../../src/services/vision/ollama-generate-stream.js";
import { OllamaVisionClient } from "../../../src/services/vision/ollama-vision-client.js";
import { VisionAnalysisError } from "../../../src/services/vision/vision.errors.js";
import { OLLAMA_VISION_MAX_RETRIES } from "../../../src/services/vision/ollama-retry-policy.js";
import { analyzeScrollCaptures } from "../../../src/services/vision/scroll-vision.analyzer.js";
import { LlamaVisionAdapter } from "../../../src/services/vision-adapter/llama-vision.adapter.js";

const MINUTE = 60_000;

function headersTimeoutError(): TypeError {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
  });
}

function bodyTimeoutError(): TypeError {
  return new TypeError("terminated", {
    cause: Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" }),
  });
}

/** 最初の行の後、本文の読み取りが bodyTimeout で失敗する応答 / Body fails with bodyTimeout after one line */
function stalledBodyResponse(): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller): void {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"response":"{","done":false}\n'));
        return;
      }
      controller.error(bodyTimeoutError());
    },
  });
  return new Response(body, { status: 200 });
}

/**
 * `/api/tags` はすぐ答え、`/api/generate` は `generate()` の結果を返す fetch を差し込む。
 * Stubs fetch: `/api/tags` answers at once, `/api/generate` returns `generate()`.
 */
function stubFetch(generate: () => Promise<Response>): { generateCalls: () => number } {
  let calls = 0;
  vi.stubGlobal("fetch", (url: unknown): Promise<Response> => {
    if (!String(url).endsWith("/api/generate")) {
      return Promise.resolve(new Response('{"models":[]}', { status: 200 }));
    }
    calls += 1;
    return generate();
  });
  return { generateCalls: () => calls };
}

describe("isUndiciTimeoutError", () => {
  it("detects headersTimeout and bodyTimeout through the cause chain", () => {
    expect(isUndiciTimeoutError(headersTimeoutError())).toBe(true);
    expect(isUndiciTimeoutError(bodyTimeoutError())).toBe(true);
    const nested = new Error("outer", { cause: headersTimeoutError() });
    expect(isUndiciTimeoutError(nested)).toBe(true);
  });

  it("does not match a refused connection, a plain error or a cyclic cause", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    expect(isUndiciTimeoutError(refused)).toBe(false);
    expect(isUndiciTimeoutError(new Error("fetch failed"))).toBe(false);
    expect(isUndiciTimeoutError(null)).toBe(false);
    const cyclic = new Error("a") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isUndiciTimeoutError(cyclic)).toBe(false);
  });
});

describe("OllamaVisionClient: undici timeouts are a retried TIMEOUT", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("maps a headersTimeout (first token > 300 s) to TIMEOUT and retries it", async () => {
    const ollama = stubFetch(() => Promise.reject(headersTimeoutError()));
    const client = new OllamaVisionClient({ timeout: 20 * MINUTE });

    const settled = client.generate("aW1hZ2U=", "p").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const error = await settled;

    expect(error).toBeInstanceOf(VisionAnalysisError);
    expect((error as VisionAnalysisError).code).toBe("TIMEOUT");
    expect((error as VisionAnalysisError).isRetryable).toBe(true);
    expect((error as VisionAnalysisError).message).not.toContain("Cannot connect");
    expect(ollama.generateCalls()).toBe(OLLAMA_VISION_MAX_RETRIES + 1);
  });

  it("maps a bodyTimeout mid-stream to TIMEOUT", async () => {
    stubFetch(() => Promise.resolve(stalledBodyResponse()));
    const client = new OllamaVisionClient({ timeout: 20 * MINUTE, enableRetry: false });

    const error = await client.generate("aW1hZ2U=", "p").catch((e: unknown) => e);

    expect((error as VisionAnalysisError).code).toBe("TIMEOUT");
  });

  it("still maps a refused connection to the non-retried Cannot connect", async () => {
    const ollama = stubFetch(() =>
      Promise.reject(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        })
      )
    );
    const client = new OllamaVisionClient({ timeout: 20 * MINUTE });

    const error = await client.generate("aW1hZ2U=", "p").catch((e: unknown) => e);

    expect((error as VisionAnalysisError).message).toBe("Cannot connect to Ollama service");
    expect(ollama.generateCalls()).toBe(1);
  });
});

describe("analyzeScrollCaptures: the circuit breaker counts undici headers timeouts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("skips the remaining captures after 2 captures fail with a headersTimeout", async () => {
    const ollama = stubFetch(() => Promise.reject(headersTimeoutError()));
    const captures = Array.from({ length: 5 }, (_, i) => ({
      scrollY: i * 900,
      sectionIndex: i,
      screenshot: Buffer.alloc(600_000, 1),
      viewportHeight: 900,
      timestamp: 0,
    }));

    const run = analyzeScrollCaptures(captures);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    const result = await run;

    expect(result.analyzedCount).toBe(0);
    expect(ollama.generateCalls()).toBe(2 * (OLLAMA_VISION_MAX_RETRIES + 1));
  });
});

describe("LlamaVisionAdapter (vision-adapter): undici timeouts and malformed lines", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports a headersTimeout as Request timeout and retries it", async () => {
    const ollama = stubFetch(() => Promise.reject(headersTimeoutError()));
    const adapter = new LlamaVisionAdapter({
      baseUrl: "http://127.0.0.1:1",
      maxRetries: 2,
      retryDelay: 1,
    });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Request timeout");
    expect(ollama.generateCalls()).toBe(3);
  });

  it("reports a bodyTimeout mid-stream as Request timeout", async () => {
    stubFetch(() => Promise.resolve(stalledBodyResponse()));
    const adapter = new LlamaVisionAdapter({ baseUrl: "http://127.0.0.1:1", maxRetries: 0 });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(result.error).toBe("Request timeout");
  });

  it("does not retry a malformed NDJSON line", async () => {
    const ollama = stubFetch(() => Promise.resolve(new Response("not json\n", { status: 200 })));
    const adapter = new LlamaVisionAdapter({
      baseUrl: "http://127.0.0.1:1",
      maxRetries: 2,
      retryDelay: 1,
    });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(result.success).toBe(false);
    expect(ollama.generateCalls()).toBe(1);
  });
});
