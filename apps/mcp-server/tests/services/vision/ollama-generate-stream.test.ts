// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Ollama `/api/generate` streaming (NDJSON) の読み取りテスト。
 * Tests for reading the streamed (NDJSON) Ollama `/api/generate` response.
 *
 * `stream: false` では Ollama は生成が終わるまで header を送らず、Node の fetch は 300 秒で
 * `UND_ERR_HEADERS_TIMEOUT` になる。呼び出し側が `stream: true` を送り、NDJSON を連結することを、
 * header をすぐ返して本文をゆっくり流すローカルのサーバーで確かめる（実 Ollama は呼ばない）。
 *
 * With `stream: false` Ollama sends no headers until generation ends and Node's fetch fails after
 * 300 s (`UND_ERR_HEADERS_TIMEOUT`). A local server that sends headers at once and streams the
 * body slowly checks that callers send `stream: true` and join the NDJSON (no real Ollama).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  OLLAMA_STREAM_MAX_CHARS,
  OllamaNdjsonAccumulator,
  OllamaStreamError,
  readOllamaGenerateStream,
} from "../../../src/services/vision/ollama-generate-stream.js";
import { OllamaVisionClient } from "../../../src/services/vision/ollama-vision-client.js";
import { VisionAnalysisError } from "../../../src/services/vision/vision.errors.js";
import { LlamaVisionAdapter } from "../../../src/services/vision-adapter/llama-vision.adapter.js";

// =============================================================================
// Accumulator
// =============================================================================

describe("OllamaNdjsonAccumulator", () => {
  it("joins `response` across lines split over chunks and keeps the done stats", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push('{"response":"he');
    acc.push('llo","done":false}\n{"respo');
    acc.push('nse":" world","done":false}\n');
    acc.push('{"response":"","done":true,"model":"m","eval_count":7,"total_duration":99}');
    const result = acc.finish();
    expect(result).toEqual({
      response: "hello world",
      done: true,
      model: "m",
      eval_count: 7,
      total_duration: 99,
    });
  });

  it("ignores blank lines and CRLF line endings", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push('\n{"response":"a","done":false}\r\n\r\n{"response":"b","done":true}\r\n');
    expect(acc.finish().response).toBe("ab");
  });

  it("ignores lines after done:true", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push('{"response":"a","done":true}\n{"response":"zzz"}\n');
    expect(acc.finish().response).toBe("a");
  });

  it("throws incomplete when the stream ends without done:true", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push('{"response":"partial","done":false}\n');
    expect(() => acc.finish()).toThrowError(
      expect.objectContaining({ name: "OllamaStreamError", kind: "incomplete" })
    );
  });

  it("throws incomplete for an empty stream", () => {
    expect(() => new OllamaNdjsonAccumulator().finish()).toThrow(OllamaStreamError);
  });

  it("throws error_object for an `error` line", () => {
    const acc = new OllamaNdjsonAccumulator();
    let caught: unknown;
    try {
      acc.push(
        '{"response":"a","done":false}\n{"error":"model runner has unexpectedly stopped"}\n'
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OllamaStreamError);
    expect((caught as OllamaStreamError).kind).toBe("error_object");
    expect((caught as OllamaStreamError).message).toContain(
      "model runner has unexpectedly stopped"
    );
  });

  it("throws malformed for a non-JSON or non-object line", () => {
    expect(() => new OllamaNdjsonAccumulator().push("not json\n")).toThrowError(
      expect.objectContaining({ kind: "malformed" })
    );
    expect(() => new OllamaNdjsonAccumulator().push("[1,2]\n")).toThrowError(
      expect.objectContaining({ kind: "malformed" })
    );
  });

  it("parses a trailing line without newline at finish", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push('{"response":"x","done":true}');
    expect(acc.finish().response).toBe("x");
  });

  it("uses a cap of 8 Mi characters", () => {
    expect(OLLAMA_STREAM_MAX_CHARS).toBe(8 * 1024 * 1024);
  });

  it("throws too_large when a pending line without newline exceeds the cap", () => {
    const acc = new OllamaNdjsonAccumulator();
    acc.push(`{"response":"${"a".repeat(OLLAMA_STREAM_MAX_CHARS - 20)}`);
    expect(() => acc.push("a".repeat(64))).toThrowError(
      expect.objectContaining({ name: "OllamaStreamError", kind: "too_large" })
    );
  });

  it("throws too_large when the joined response exceeds the cap", () => {
    const acc = new OllamaNdjsonAccumulator();
    const half = "b".repeat(OLLAMA_STREAM_MAX_CHARS / 2);
    acc.push(`{"response":"${half}","done":false}\n`);
    acc.push(`{"response":"${half}","done":false}\n`);
    expect(() => acc.push('{"response":"c","done":false}\n')).toThrowError(
      expect.objectContaining({ kind: "too_large" })
    );
  });

  it("treats only error_object and incomplete as retryable", () => {
    const retryable = (kind: OllamaStreamError["kind"]): boolean =>
      new OllamaStreamError("x", kind).retryable;
    expect(retryable("error_object")).toBe(true);
    expect(retryable("incomplete")).toBe(true);
    expect(retryable("malformed")).toBe(false);
    expect(retryable("too_large")).toBe(false);
  });
});

// =============================================================================
// readOllamaGenerateStream
// =============================================================================

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
}

describe("readOllamaGenerateStream", () => {
  it("reads a multi-chunk NDJSON body", async () => {
    const result = await readOllamaGenerateStream(
      streamResponse(['{"response":"{\\"a\\":', '1}","done":false}\n{"response":"","done":true}\n'])
    );
    expect(result.response).toBe('{"a":1}');
  });

  it("decodes a multi-byte character split across chunks", async () => {
    const bytes = new TextEncoder().encode('{"response":"日本","done":true}\n');
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(bytes.slice(0, 15));
        controller.enqueue(bytes.slice(15));
        controller.close();
      },
    });
    const result = await readOllamaGenerateStream(new Response(body));
    expect(result.response).toBe("日本");
  });

  it("rejects a body that ends without done:true", async () => {
    await expect(
      readOllamaGenerateStream(streamResponse(['{"response":"a","done":false}\n']))
    ).rejects.toMatchObject({ kind: "incomplete" });
  });

  it("rejects a body-less response as incomplete without reading it as JSON", async () => {
    const json = vi.fn(async () => ({ response: "plain", done: true }));
    const fake = { body: null, json } as unknown as Response;
    await expect(readOllamaGenerateStream(fake)).rejects.toMatchObject({
      name: "OllamaStreamError",
      kind: "incomplete",
    });
    expect(json).not.toHaveBeenCalled();
  });
});

// =============================================================================
// Reader release on failure / 失敗時の reader の解放
// =============================================================================

/**
 * pull のたびに `next()` を流す本文。cancel と pull の回数を数える。
 * A body that enqueues `next()` on every pull, counting pulls and cancels.
 */
function endlessResponse(next: (pull: number) => string): {
  response: Response;
  pulls: () => number;
  cancelReasons: unknown[];
} {
  const encoder = new TextEncoder();
  let pulls = 0;
  const cancelReasons: unknown[] = [];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        pulls += 1;
        controller.enqueue(encoder.encode(next(pulls)));
      },
      cancel(reason): void {
        cancelReasons.push(reason);
      },
    },
    { highWaterMark: 0 }
  );
  return { response: new Response(body), pulls: () => pulls, cancelReasons };
}

describe("readOllamaGenerateStream releases the reader on failure", () => {
  it("cancels the body and unlocks it after a malformed line", async () => {
    const source = endlessResponse((n) =>
      n === 1 ? "not json\n" : '{"response":"x","done":false}\n'
    );

    await expect(readOllamaGenerateStream(source.response)).rejects.toMatchObject({
      kind: "malformed",
    });

    expect(source.cancelReasons).toHaveLength(1);
    expect(source.response.body?.locked).toBe(false);
  });

  it("cancels the body after an error line", async () => {
    const source = endlessResponse((n) =>
      n === 1 ? '{"error":"runner stopped"}\n' : '{"response":"x","done":false}\n'
    );

    await expect(readOllamaGenerateStream(source.response)).rejects.toMatchObject({
      kind: "error_object",
    });

    expect(source.cancelReasons).toHaveLength(1);
    expect(source.response.body?.locked).toBe(false);
  });

  it("stops reading an endless body without newlines at the cap and cancels it", async () => {
    const chunk = "a".repeat(1024 * 1024);
    const source = endlessResponse((n) => (n === 1 ? `{"response":"${chunk}` : chunk));

    await expect(readOllamaGenerateStream(source.response)).rejects.toMatchObject({
      kind: "too_large",
    });

    expect(source.cancelReasons).toHaveLength(1);
    expect(source.pulls()).toBeLessThanOrEqual(OLLAMA_STREAM_MAX_CHARS / chunk.length + 2);
    expect(source.response.body?.locked).toBe(false);
  });

  it("unlocks the body when the read itself fails", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller): void {
        controller.error(new TypeError("terminated"));
      },
    });
    const response = new Response(body);

    await expect(readOllamaGenerateStream(response)).rejects.toThrow("terminated");

    expect(response.body?.locked).toBe(false);
  });
});

// =============================================================================
// Callers against a local streaming server
// =============================================================================

interface FakeOllama {
  url: string;
  requests: Array<Record<string, unknown>>;
  /** client 側が閉じた応答の数 / Responses closed by the client */
  closedResponses: () => number;
  close: () => Promise<void>;
}

/**
 * Header をすぐ返し、`lines` を `gapMs` ごとに 1 行ずつ流すサーバー。`stallAfter` 行で止まる。
 * Sends headers at once, then one line every `gapMs`; stops sending after `stallAfter` lines.
 */
async function startFakeOllama(
  lines: string[],
  options: { gapMs?: number; stallAfter?: number } = {}
): Promise<FakeOllama> {
  const requests: Array<Record<string, unknown>> = [];
  const sockets = new Set<Socket>();
  let closedResponses = 0;
  const server = http.createServer((req, res) => {
    res.on("close", () => {
      if (!res.writableEnded) closedResponses += 1;
    });
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.flushHeaders();
      const limit = options.stallAfter ?? lines.length;
      let index = 0;
      const sendNext = (): void => {
        if (index >= limit) {
          if (options.stallAfter === undefined) res.end();
          return;
        }
        res.write(`${lines[index]}\n`);
        index += 1;
        setTimeout(sendNext, options.gapMs ?? 20);
      };
      sendNext();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    closedResponses: () => closedResponses,
    close: async (): Promise<void> => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const JSON_LINES = [
  '{"model":"llama3.2-vision","response":"{\\"mood\\":","done":false}',
  '{"model":"llama3.2-vision","response":" \\"calm\\"","done":false}',
  '{"model":"llama3.2-vision","response":"}","done":false}',
  '{"model":"llama3.2-vision","response":"","done":true,"eval_count":3,"total_duration":1000}',
];

describe("OllamaVisionClient against a streaming server", () => {
  let fake: FakeOllama | undefined;

  beforeEach(() => {
    fake = undefined;
  });

  afterEach(async () => {
    await fake?.close();
  });

  it("sends stream:true and joins the streamed chunks", async () => {
    fake = await startFakeOllama(JSON_LINES);
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 5000,
      enableRetry: false,
    });

    const text = await client.generateWithImageSize("aW1hZ2U=", "prompt", 1000);

    expect(text).toBe('{"mood": "calm"}');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.stream).toBe(true);
    expect(fake.requests[0]?.format).toBe("json");
  });

  it("parses the joined JSON in generateJSONWithImageSize", async () => {
    fake = await startFakeOllama(JSON_LINES);
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 5000,
      enableRetry: false,
    });

    await expect(client.generateJSONWithImageSize("aW1hZ2U=", "p", 1000)).resolves.toEqual({
      mood: "calm",
    });
  });

  it("maps an error object in the stream to a retryable OLLAMA_UNAVAILABLE error", async () => {
    fake = await startFakeOllama(['{"response":"a","done":false}', '{"error":"runner stopped"}']);
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 5000,
      enableRetry: false,
    });

    const error = await client.generate("aW1hZ2U=", "p").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VisionAnalysisError);
    expect((error as VisionAnalysisError).code).toBe("OLLAMA_UNAVAILABLE");
    expect((error as VisionAnalysisError).isRetryable).toBe(true);
    expect((error as VisionAnalysisError).message).toContain("runner stopped");
    expect((error as VisionAnalysisError).message).not.toContain("Cannot connect");
  });

  it("fails a stream that ends without done:true", async () => {
    fake = await startFakeOllama(['{"response":"a","done":false}']);
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 5000,
      enableRetry: false,
    });

    await expect(client.generate("aW1hZ2U=", "p")).rejects.toMatchObject({
      code: "OLLAMA_UNAVAILABLE",
      message: expect.stringContaining("ended before done"),
    });
  });

  it("closes the connection after a malformed line while the server keeps it open", async () => {
    fake = await startFakeOllama(['{"response":"a","done":false}', "not json"], {
      stallAfter: 2,
    });
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 5000,
      enableRetry: false,
    });

    await expect(client.generate("aW1hZ2U=", "p")).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });

    const server = fake;
    await vi.waitFor(() => expect(server.closedResponses()).toBe(1), { timeout: 2000 });
  });

  it("maps an over-cap response to a non-retryable INVALID_RESPONSE", async () => {
    fake = await startFakeOllama([
      `{"response":"${"z".repeat(OLLAMA_STREAM_MAX_CHARS + 1)}","done":false}`,
    ]);
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 10_000,
      enableRetry: true,
    });

    const error = await client.generate("aW1hZ2U=", "p").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(VisionAnalysisError);
    expect((error as VisionAnalysisError).code).toBe("INVALID_RESPONSE");
    expect((error as VisionAnalysisError).isRetryable).toBe(false);
    expect(fake.requests).toHaveLength(1);
  });

  it("times out (TIMEOUT) when the stream stalls mid-body", async () => {
    fake = await startFakeOllama(JSON_LINES, { stallAfter: 1 });
    const client = new OllamaVisionClient({
      ollamaUrl: fake.url,
      timeout: 300,
      enableRetry: false,
    });

    await expect(client.generateWithImageSize("aW1hZ2U=", "p", 1000)).rejects.toMatchObject({
      code: "TIMEOUT",
      message: "Request timeout after 300ms",
    });
  });
});

describe("LlamaVisionAdapter (vision-adapter) against a streaming server", () => {
  let fake: FakeOllama | undefined;

  afterEach(async () => {
    await fake?.close();
  });

  it("sends stream:true and returns the joined response", async () => {
    fake = await startFakeOllama([
      '{"response":"{\\"layout\\":\\"grid\\",","done":false}',
      '{"response":"\\"mood\\":\\"calm\\"}","done":false}',
      '{"response":"","done":true}',
    ]);
    const adapter = new LlamaVisionAdapter({
      baseUrl: fake.url,
      maxRetries: 0,
      requestTimeout: 5000,
    });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(fake.requests[0]?.stream).toBe(true);
    expect(result.rawResponse).toBe('{"layout":"grid","mood":"calm"}');
  });

  it("does not retry an over-cap response", async () => {
    fake = await startFakeOllama([
      `{"response":"${"z".repeat(OLLAMA_STREAM_MAX_CHARS + 1)}","done":false}`,
    ]);
    const adapter = new LlamaVisionAdapter({
      baseUrl: fake.url,
      maxRetries: 2,
      retryDelay: 1,
      requestTimeout: 10_000,
    });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("exceeded");
    expect(fake.requests).toHaveLength(1);
  });

  it("reports a timeout when the stream stalls mid-body", async () => {
    fake = await startFakeOllama(['{"response":"{","done":false}'], { stallAfter: 1 });
    const adapter = new LlamaVisionAdapter({
      baseUrl: fake.url,
      maxRetries: 0,
      requestTimeout: 300,
    });

    const result = await adapter.analyze({
      imageBuffer: Buffer.from("image"),
      mimeType: "image/png",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Request timeout");
  });
});
