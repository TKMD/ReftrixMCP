// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * パーツ画像の切り抜きを、スクリーンショットを 1 回だけ decode した画素から行う経路のテスト。
 * 出力は PNG 入力の経路と byte 単位で同じでなければならない（visual_signature は SHA-256 で、
 * `@@unique([sectionPatternId, visualSignature])` の一意キー。INV-SHARP-PIPELINE-PARITY-001 Layer A）。
 *
 * Tests for cropping part images from pixels decoded once per screenshot. The output must be
 * byte-identical to the PNG-input path (visual_signature is a SHA-256 used in the
 * `@@unique([sectionPatternId, visualSignature])` key; INV-SHARP-PIPELINE-PARITY-001 Layer A).
 */
import { describe, expect, it } from "vitest";
import zlib from "node:zlib";
import sharp from "../../../src/utils/sharp-safe";
import {
  CROP_DECODE_ONCE_MAX_PIXELS,
  clampExtractRegion,
  cropAndResizePart,
  decodeScreenshotOnce,
} from "../../../src/services/part/part-extraction.service";
import type { BoundingBox } from "../../../src/services/part/types";

const WIDTH = 320;
const HEIGHT = 900;

/** 高周波の決定的な画像 / Deterministic high-frequency image */
function noise(channels: 3 | 4): Buffer {
  const data = Buffer.alloc(WIDTH * HEIGHT * channels);
  let s = 12345;
  for (let i = 0; i < data.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    data[i] = channels === 4 && i % 4 === 3 ? 128 + (s % 128) : s % 256;
  }
  return data;
}

function chunkTypes(png: Buffer): string[] {
  const out: string[] = [];
  let o = 8;
  while (o < png.length) {
    const len = png.readUInt32BE(o);
    const t = png.toString("latin1", o + 4, o + 8);
    out.push(t);
    if (t === "IDAT") break;
    o += 12 + len;
  }
  return out;
}

/** 指定の chunk を外す（Chromium のスクリーンショットは pHYs を持たない）/ Drops a chunk */
function withoutChunk(png: Buffer, type: string): Buffer {
  let o = 8;
  while (o < png.length) {
    const len = png.readUInt32BE(o);
    if (png.toString("latin1", o + 4, o + 8) === type) {
      return Buffer.concat([png.subarray(0, o), png.subarray(o + 12 + len)]);
    }
    o += 12 + len;
  }
  return png;
}

/** IHDR の直後に tEXt chunk を足す / Inserts a tEXt chunk after IHDR */
function withTextChunk(png: Buffer): Buffer {
  const body = Buffer.from("Comment\0x", "latin1");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write("tEXt", 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
  const ihdrEnd = 8 + 12 + 13;
  return Buffer.concat([png.subarray(0, ihdrEnd), head, body, crc, png.subarray(ihdrEnd)]);
}

async function encode(channels: 3 | 4): Promise<Buffer> {
  return sharp(noise(channels), { raw: { width: WIDTH, height: HEIGHT, channels } })
    .png()
    .toBuffer();
}

/** 従来の経路（PNG を入力にしてパーツごとに decode）/ The usual path (decodes the PNG per part) */
async function reference(png: Buffer, box: BoundingBox): Promise<Buffer> {
  return sharp(png)
    .extract(clampExtractRegion(box, WIDTH, HEIGHT))
    .resize(224, 224, { fit: "cover", kernel: "cubic" })
    .removeAlpha()
    .toColorspace("srgb")
    .toBuffer();
}

const BOXES: BoundingBox[] = [
  { x: 0, y: 0, width: 120, height: 40 },
  { x: 17.4, y: 333.6, width: 211, height: 47 },
  { x: 200, y: 700, width: 400, height: 500 },
  { x: 3, y: 10, width: 2, height: 600 },
];

describe("cropAndResizePart from a once-decoded screenshot", () => {
  for (const [name, make] of [
    ["RGB PNG without pHYs (like Chromium)", async () => withoutChunk(await encode(3), "pHYs")],
    ["RGB PNG with pHYs", async () => encode(3)],
    ["RGBA PNG without pHYs", async () => withoutChunk(await encode(4), "pHYs")],
  ] as const) {
    it(`qualifies and is byte-identical to the PNG-input path: ${name}`, async () => {
      const png = await make();
      expect(await decodeScreenshotOnce(png)).not.toBeNull();
      for (const box of BOXES) {
        const got = await cropAndResizePart(png, box, 224);
        expect(got.equals(await reference(png, box))).toBe(true);
      }
    });
  }

  it("does not qualify a PNG with other chunks before IDAT and still matches", async () => {
    const png = withTextChunk(withoutChunk(await encode(3), "pHYs"));
    expect(chunkTypes(png).slice(0, 2)).toEqual(["IHDR", "tEXt"]);
    expect(await decodeScreenshotOnce(png)).toBeNull();
    for (const box of BOXES) {
      expect((await cropAndResizePart(png, box, 224)).equals(await reference(png, box))).toBe(true);
    }
  });

  it("uses the per-part decode for a screenshot over the pixel cap (TDA M-1)", async () => {
    // 1280 × 20000 = 25.6 MP > 24 MP
    const tall = withoutChunk(
      await sharp({
        create: { width: 1280, height: 20_000, channels: 3, background: { r: 10, g: 120, b: 200 } },
      })
        .png()
        .toBuffer(),
      "pHYs"
    );
    expect(1280 * 20_000).toBeGreaterThan(CROP_DECODE_ONCE_MAX_PIXELS);
    expect(await decodeScreenshotOnce(tall)).toBeNull();
    const box = { x: 100, y: 18_000, width: 300, height: 200 };
    const ref = await sharp(tall)
      .extract(clampExtractRegion(box, 1280, 20_000))
      .resize(224, 224, { fit: "cover", kernel: "cubic" })
      .removeAlpha()
      .toColorspace("srgb")
      .toBuffer();
    expect((await cropAndResizePart(tall, box, 224)).equals(ref)).toBe(true);
  });

  it("does not qualify a 16-bit PNG (TDA L-1) and still matches", async () => {
    const png16 = withoutChunk(
      await sharp(noise(3), { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
        .toColourspace("rgb16")
        .png()
        .toBuffer(),
      "pHYs"
    );
    expect(png16[24]).toBe(16);
    expect(await decodeScreenshotOnce(png16)).toBeNull();
    for (const box of BOXES) {
      expect((await cropAndResizePart(png16, box, 224)).equals(await reference(png16, box))).toBe(
        true
      );
    }
  });

  it("does not qualify a buffer that is not a PNG", async () => {
    expect(await decodeScreenshotOnce(Buffer.from("not a png"))).toBeNull();
  });

  it("decodes each screenshot once", async () => {
    const png = withoutChunk(await encode(3), "pHYs");
    expect(decodeScreenshotOnce(png)).toBe(decodeScreenshotOnce(png));
  });
});
