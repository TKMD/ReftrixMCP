// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Ollama `/api/generate` の streaming (NDJSON) 応答を読み取るヘルパー。
 * Reads a streamed (NDJSON) Ollama `/api/generate` response.
 *
 * `stream: false` では Ollama は生成が終わるまで response header を送らない。Node の fetch (undici) は
 * header を 300 秒 (headersTimeout) 待つと `UND_ERR_HEADERS_TIMEOUT` で失敗するため、CPU 上の vision
 * 推論のような長い呼び出しは呼び出し側の timeout より先に失敗していた。`stream: true` では header は
 * 最初の token（最初の NDJSON 行）とともに届き、その後は token ごとに行が届く。本文の読み取り全体は
 * 呼び出し側の AbortController が覆う。最初の token まで 300 秒を超える場合や chunk の間が 300 秒を
 * 超える場合は undici の timeout に掛かるので、呼び出し側は `isUndiciTimeoutError` で timeout として扱う。
 *
 * With `stream: false` Ollama sends no response headers until generation ends, and Node's fetch
 * (undici) fails after 300 s without headers (`UND_ERR_HEADERS_TIMEOUT`), so long calls such as
 * CPU vision inference failed before the caller's own timeout. With `stream: true` the headers
 * arrive with the first token (the first NDJSON line) and then a line per token; the caller's
 * AbortController covers the whole body read. A first token after more than 300 s, or a gap of
 * more than 300 s between chunks, still trips undici's timeouts; callers classify those as a
 * timeout through `isUndiciTimeoutError`.
 *
 * @module services/vision/ollama-generate-stream
 */

/** Ollama `/api/generate` の最終結果（`response` は全 chunk を連結した文字列） / Final result */
export interface OllamaGenerateResult {
  /** 全 chunk の `response` を連結した文字列 / Concatenated `response` of every chunk */
  response: string;
  done: boolean;
  model?: string;
  total_duration?: number;
  eval_count?: number;
}

/** stream の失敗の種類 / Kind of stream failure */
export type OllamaStreamErrorKind = "error_object" | "incomplete" | "malformed" | "too_large";

/**
 * 読み取る本文の上限（文字数）。連結した `response` と、改行を待っている未完の行のそれぞれに掛かる。
 * 生成量は、adapter の経路では `num_predict` 4096 token（数十 KB）、`num_predict` を送らない client の経路
 * （`format: "json"`、Ollama の既定は上限なし）では request の timeout で抑えられる。最終行の `context` は
 * 実際に使った token の ID 列で、使った token 数に比例する（256k context を使い切っても約 1.8M 文字）。
 * 上限を超えた stream は読み取りを止めて `OllamaStreamError("too_large")` にする（従来の `json()` には
 * 上限が無く、壊れたサーバーが送り続けると全部をメモリに持っていた）。
 *
 * Cap (in characters) on what a stream may hold: applies to the joined `response` and to the
 * pending line still waiting for a newline. Generation is bounded by `num_predict` 4096 on the
 * adapter path (tens of KB) and by the request timeout on the client path, which sends no
 * `num_predict` (`format: "json"`; Ollama's default is unlimited). The final line's `context` holds
 * the IDs of the tokens actually used, so it grows with them (about 1.8M characters even for a
 * fully used 256k context). A stream over the cap stops reading
 * with `OllamaStreamError("too_large")` (the former `json()` had no cap, so a broken server that
 * kept sending was held in memory in full).
 */
export const OLLAMA_STREAM_MAX_CHARS = 8 * 1024 * 1024;

/**
 * Ollama の stream を読めなかったときのエラー。
 * Error raised when an Ollama stream cannot be read to completion.
 */
export class OllamaStreamError extends Error {
  readonly kind: OllamaStreamErrorKind;

  constructor(message: string, kind: OllamaStreamErrorKind) {
    super(message);
    this.name = "OllamaStreamError";
    this.kind = kind;
  }

  /**
   * リトライで直る見込みがあるか。壊れた行と上限超えは同じ応答が返るだけなので false。
   * Whether a retry may help: false for a malformed line or an over-cap stream.
   */
  get retryable(): boolean {
    return this.kind === "error_object" || this.kind === "incomplete";
  }
}

/** undici が fetch に付ける timeout の code / undici timeout codes surfaced through fetch */
const UNDICI_TIMEOUT_CODES: ReadonlySet<string> = new Set([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/** cause をたどる深さの上限（循環参照の防止） / Max cause-chain depth (guards against cycles) */
const MAX_CAUSE_DEPTH = 5;

/**
 * fetch のエラーが undici の headersTimeout / bodyTimeout によるものか（`cause` をたどって `code` を見る）。
 * 例: `TypeError("fetch failed", { cause: HeadersTimeoutError })`、本文では `TypeError("terminated")`。
 *
 * Whether a fetch error comes from undici's headersTimeout / bodyTimeout (walks `cause` for a
 * `code`), e.g. `TypeError("fetch failed", { cause: HeadersTimeoutError })` or `TypeError("terminated")`.
 */
export function isUndiciTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && isRecord(current); depth++) {
    const code = current.code;
    if (typeof code === "string" && UNDICI_TIMEOUT_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * NDJSON の chunk を受け取り、行の途中で切れた chunk も含めて `response` を連結する。
 * Accumulates NDJSON chunks (lines may be split across chunks) into one result.
 *
 * - `error` を持つ行 → `OllamaStreamError("error_object")`
 * - JSON でない行 → `OllamaStreamError("malformed")`
 * - `done: true` の行が来ないまま終わった → `finish()` で `OllamaStreamError("incomplete")`
 * - 連結した `response` か未完の行が `OLLAMA_STREAM_MAX_CHARS` を超えた → `OllamaStreamError("too_large")`
 * - `done: true` の後の行は無視する / lines after `done: true` are ignored
 */
export class OllamaNdjsonAccumulator {
  private buffer = "";
  private text = "";
  private finalChunk: Record<string, unknown> | null = null;

  /** 受け取った文字列を追加し、完結した行を処理する / Add text and consume complete lines */
  push(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line);
      newline = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > OLLAMA_STREAM_MAX_CHARS) {
      throw tooLargeError();
    }
  }

  /** stream の終わり: 残りの行を処理し、最終結果を返す / End of stream: return the final result */
  finish(): OllamaGenerateResult {
    const rest = this.buffer;
    this.buffer = "";
    this.consumeLine(rest);
    if (this.finalChunk === null) {
      throw new OllamaStreamError("Ollama stream ended before done", "incomplete");
    }
    const result: OllamaGenerateResult = { response: this.text, done: true };
    const { model, total_duration, eval_count } = this.finalChunk;
    if (typeof model === "string") result.model = model;
    if (typeof total_duration === "number") result.total_duration = total_duration;
    if (typeof eval_count === "number") result.eval_count = eval_count;
    return result;
  }

  private consumeLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "" || this.finalChunk !== null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new OllamaStreamError("Ollama stream contained a non-JSON line", "malformed");
    }
    if (!isRecord(parsed)) {
      throw new OllamaStreamError("Ollama stream contained a non-object line", "malformed");
    }
    if (typeof parsed.error === "string") {
      throw new OllamaStreamError(`Ollama stream error: ${parsed.error}`, "error_object");
    }
    if (typeof parsed.response === "string") {
      if (this.text.length + parsed.response.length > OLLAMA_STREAM_MAX_CHARS) {
        throw tooLargeError();
      }
      this.text += parsed.response;
    }
    if (parsed.done === true) this.finalChunk = parsed;
  }
}

function tooLargeError(): OllamaStreamError {
  return new OllamaStreamError(
    `Ollama stream exceeded ${OLLAMA_STREAM_MAX_CHARS} characters`,
    "too_large"
  );
}

/**
 * `stream: true` で受けた `/api/generate` の応答本文を最後まで読み、結果を返す。
 * 本文の無い応答は `OllamaStreamError("incomplete")`。読み取り中の abort は fetch と同じ `AbortError`
 * として throw される。失敗したときは reader を cancel して接続を解放する。
 *
 * Reads a `stream: true` `/api/generate` response body to the end. A response without a body is
 * `OllamaStreamError("incomplete")`. An abort while reading throws the same `AbortError` as fetch.
 * On failure the reader is cancelled so the connection is released.
 */
export async function readOllamaGenerateStream(response: Response): Promise<OllamaGenerateResult> {
  const body = response.body;
  if (!body) {
    throw new OllamaStreamError("Ollama response has no body", "incomplete");
  }
  const accumulator = new OllamaNdjsonAccumulator();
  const decoder = new TextDecoder();
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      accumulator.push(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    // 読み取りを止めて接続を解放する / stop reading so the connection is released
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  accumulator.push(decoder.decode());
  return accumulator.finish();
}
