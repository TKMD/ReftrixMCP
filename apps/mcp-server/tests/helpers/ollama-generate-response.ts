// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * fetch のモック用: Ollama `/api/generate` の streaming (NDJSON) 応答。
 * A fetch-mock value for an Ollama `/api/generate` streamed (NDJSON) response.
 *
 * 本番の `readOllamaGenerateStream` は本文の stream だけを読む（`json()` は読まない）。この応答の `body` は
 * 実際の `Response` の本文で、`payload` を 1 行の NDJSON として流す。`done` が無ければ `done: true` を補う
 * （Ollama の最後の行と同じ）。`body` は読むたびに新しい stream を返すので、`mockResolvedValue` で同じ値を
 * 何度返しても（リトライなど）読める。本物の `Response` との違い: 本物は `body` を何度読んでも同じ stream を返し、
 * 2 回目は読み済み（locked）になる。このため、本番のコードが本文を 2 回読むように変わってもここでは通ってしまう。
 *
 * The production `readOllamaGenerateStream` reads only the body stream (never `json()`). This
 * value's `body` is a real `Response` body that streams `payload` as one NDJSON line, adding
 * `done: true` when `done` is absent (as Ollama's last line does). Each read of `body` returns a
 * fresh stream, so the same value can be returned many times through `mockResolvedValue`
 * (retries and the like). Unlike a real `Response`, whose `body` is the same stream on every
 * access and is locked or consumed on the second read, so production code that started reading
 * the body twice would still pass here.
 */
export function ollamaGenerateResponse(payload: Record<string, unknown>): Response {
  return ollamaGenerateStreamResponse([{ done: true, ...payload }]);
}

/**
 * 複数の NDJSON 行を流す応答（行はそのまま送る。`done` は補わない）。
 * A response streaming several NDJSON lines as given (no `done` is added).
 */
export function ollamaGenerateStreamResponse(lines: Array<Record<string, unknown>>): Response {
  const text = lines.map((line) => `${JSON.stringify(line)}\n`).join("");
  const headers = new Headers({ "Content-Type": "application/x-ndjson" });
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers,
    get body(): ReadableStream<Uint8Array> | null {
      return new Response(text).body;
    },
  } as unknown as Response;
}
