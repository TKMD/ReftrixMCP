// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 画像入力の上限（CO-R2-90 (1)(2)、CO-R2-96、frame sink の limitInputPixels）
 */
import { describe, it, expect } from "vitest";
import {
  FRAME_INPUT_PIXEL_LIMIT,
  FRAME_SHARP_INPUT_OPTIONS,
  FRAME_VIEWPORT_MAX,
  IMAGE_BASE64_MAX_CHARS,
  IMAGE_INPUT_MAX_BYTES,
  normalizeScreenshotBase64,
  readResponseBodyCapped,
} from "../../src/utils/image-format-gate";

function streamOf(chunks: Uint8Array[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  // content-length を付けない応答（CO-R2-90 (1)）
  return new Response(body, { headers: { "content-type": "image/png" } });
}

describe("readResponseBodyCapped (CO-R2-90 (1))", () => {
  it("上限ちょうどは読める", async () => {
    const buf = await readResponseBodyCapped(streamOf([new Uint8Array(10), new Uint8Array(6)]), 16);
    expect(buf.length).toBe(16);
  });

  it("content-length なしでも上限超過で打ち切って throw する", async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new Uint8Array(1024));
        if (pulls > 10_000) c.close(); // 無限に続く応答の代わり
      },
    });
    const res = new Response(body, { headers: { "content-type": "image/png" } });
    await expect(readResponseBodyCapped(res, 4096)).rejects.toThrow(/exceeds maximum/);
    // 上限の直後で止まる（全量を読んでいない）
    expect(pulls).toBeLessThan(100);
  });

  it("slow-drip の body は signal の abort で打ち切る（timeout は body を読み終えるまで有効）", async () => {
    const ac = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        // 1 byte ずつゆっくり出し続ける応答
        await new Promise((r) => setTimeout(r, 20));
        c.enqueue(new Uint8Array(1));
      },
    });
    const res = new Response(body, { headers: { "content-type": "image/png" } });
    const timer = setTimeout(() => ac.abort(), 80);
    const started = Date.now();
    await expect(readResponseBodyCapped(res, 1024 * 1024, ac.signal)).rejects.toThrow(/timed out/);
    clearTimeout(timer);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("すでに abort 済みの signal では読まずに失敗する", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      readResponseBodyCapped(streamOf([new Uint8Array(4)]), 16, ac.signal)
    ).rejects.toThrow(/timed out/);
  });

  it("body が無い応答は空 Buffer", async () => {
    const buf = await readResponseBodyCapped(new Response(null), 16);
    expect(buf.length).toBe(0);
  });
});

describe("上限定数", () => {
  it("base64 の上限は 10 MiB の base64 長 + 256", () => {
    expect(IMAGE_BASE64_MAX_CHARS).toBe(Math.ceil(IMAGE_INPUT_MAX_BYTES / 3) * 4 + 256);
    expect(Buffer.alloc(IMAGE_INPUT_MAX_BYTES).toString("base64").length).toBeLessThan(
      IMAGE_BASE64_MAX_CHARS
    );
  });
});

describe("normalizeScreenshotBase64 (CO-R2-96)", () => {
  it.each([
    "data:image/png;base64,AAAA",
    "DATA:IMAGE/PNG;BASE64,AAAA",
    "data:image/svg+xml;base64,AAAA",
    "data:;base64,AAAA",
  ])("%s の接頭辞を除去する", (s) => {
    expect(normalizeScreenshotBase64(s)).toBe("AAAA");
  });

  it("`;base64` の無い data URI（data:image/png,<b64>）は除去されず、そのまま返る（L-5: 以後は受理されない）", () => {
    expect(normalizeScreenshotBase64("data:image/png,AAAA")).toBe("data:image/png,AAAA");
  });

  it("接頭辞が無ければそのまま", () => {
    expect(normalizeScreenshotBase64("AAAA")).toBe("AAAA");
  });
});

describe("frame sink の limitInputPixels 定数", () => {
  it("上限は最大 viewport の面積で、sharp 既定（約 2.7 億）より小さい", () => {
    expect(FRAME_INPUT_PIXEL_LIMIT).toBe(FRAME_VIEWPORT_MAX.width * FRAME_VIEWPORT_MAX.height);
    expect(FRAME_INPUT_PIXEL_LIMIT).toBeLessThan(268_402_689);
    expect(FRAME_SHARP_INPUT_OPTIONS.limitInputPixels).toBe(FRAME_INPUT_PIXEL_LIMIT);
  });
});
