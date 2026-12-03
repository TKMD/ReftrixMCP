// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクションのラベル（正解データ）の形式・読み込み・HTML の骨格ハッシュ。
 * ラベルには型と縦の帯（文書座標の px、ラベルのビューポート）だけを持ち、HTML や画像は持たない。
 *
 * Section label format, loading and the HTML skeleton hash. A label holds only types and vertical
 * bands (document px at the label's viewport); never HTML or images.
 *
 * @module tests/benchmark/sections/labels
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as cheerio from "cheerio";
import { z } from "zod";
import { SectionTypeSchema } from "@reftrixmcp/webdesign-core";
import { stripPartPids } from "../../../src/utils/part-pid";

/** 骨格ハッシュの方式の版。正規化を変えたら上げる / Bump when the normalization changes */
export const HTML_HASH_VERSION = 1;

export const labelledSectionSchema = z
  .object({
    type: SectionTypeSchema,
    yStart: z.number().finite().nonnegative(),
    yEnd: z.number().finite().nonnegative(),
    /** 人が読むための手がかり（採点には使わない）/ Human hint; not used for scoring */
    selectorHint: z.string().max(200).optional(),
  })
  .refine((s) => s.yEnd > s.yStart, { message: "yEnd must be greater than yStart" });

export const sectionLabelFileSchema = z
  .object({
    url: z.url(),
    fetchedAt: z.iso.datetime(),
    viewport: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    }),
    /** ラベルを作ったときの文書の高さ（px）/ Document height when labelled */
    documentHeight: z.number().finite().positive(),
    htmlHash: z.object({
      version: z.number().int().positive(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    sections: z.array(labelledSectionSchema).min(1),
    /**
     * development = 検出器の規則・語を作るときに見たサイト、holdout = 見ていないサイト（汎化の確認用。
     * 規則を直すときに holdout のラベルや出力を見たら development に移す）。既定は development。
     * development = sites looked at while writing the detector rules and words; holdout = sites not
     * looked at (generalisation check; move a site to development once its labels or output were used
     * to change the rules). Defaults to development.
     */
    split: z.enum(["development", "holdout"]).default("development"),
  })
  .refine((f) => f.sections.every((s, i, all) => i === 0 || s.yStart >= all[i - 1]!.yStart), {
    message: "sections must be sorted by yStart",
  });

export type SectionLabelFile = z.infer<typeof sectionLabelFileSchema>;
export type LabelledSection = z.infer<typeof labelledSectionSchema>;

/**
 * 帯の規則の違反（README「帯は重ねない」）: ある帯の yEnd が次の帯の yStart より後、または yEnd が
 * documentHeight より後。接するだけ（yEnd == 次の yStart）は可。違反が無ければ空。
 * Band-rule problems (README "bands do not overlap"): a band ending after the next one starts, or
 * ending past documentHeight. Touching bands are fine. Empty when there is none.
 */
export function labelBandProblems(label: SectionLabelFile): string[] {
  const problems: string[] = [];
  label.sections.forEach((s, i) => {
    const next = label.sections[i + 1];
    if (next && s.yEnd > next.yStart) {
      problems.push(`[${i}] ${s.type} ends at ${s.yEnd} after [${i + 1}] starts at ${next.yStart}`);
    }
    if (s.yEnd > label.documentHeight) {
      problems.push(
        `[${i}] ${s.type} ends at ${s.yEnd} past documentHeight ${label.documentHeight}`
      );
    }
  });
  return problems;
}

export interface LoadedLabel {
  file: string;
  label: SectionLabelFile;
}

/**
 * ラベルの置き場所。`REFTRIX_SECTION_LABELS_DIR` があればそれ、無ければリポジトリ内の既定の場所。
 * Label directory: `REFTRIX_SECTION_LABELS_DIR`, else the in-repo default.
 */
export function defaultLabelsDir(repoRoot: string): string {
  const fromEnv = process.env.REFTRIX_SECTION_LABELS_DIR;
  if (fromEnv && fromEnv.length > 0) return path.resolve(fromEnv);
  return path.join(repoRoot, ".claude", "specs", "fixtures", "section-labels");
}

/** ディレクトリ内の `*.json` をすべて読み、検証する / Load and validate every `*.json` */
export function loadLabels(dir: string): LoadedLabel[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const parsed = sectionLabelFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (!parsed.success) {
        throw new Error(`Invalid label file ${name}: ${parsed.error.message}`);
      }
      return { file, label: parsed.data };
    });
}

/**
 * 中身ごと捨てる要素。計測用のピクセル画像のように後から body に足される画像やメディアは取得ごとに
 * 数が変わるので、画像・メディアも使わない。
 * Elements dropped with their content. Images and media are dropped too: tracking pixels and
 * similar late additions change in number between captures.
 */
const DROPPED_ELEMENTS =
  "script, style, noscript, template, iframe, svg, link, meta, img, picture, source, video, audio, canvas, br";

/**
 * HTML の骨格（要素名と class の並び）。文字列・属性値・script などは使わない。
 * スライダーの状態のような class は変わりうるので、`is-` / `swiper-slide-` / `slick-` で始まる
 * class と数字を含む class は除く。
 *
 * HTML skeleton (element names with classes, in document order). Text, ids, other attribute values
 * and scripts are ignored; state-like classes (`is-*`, `swiper-slide-*`, `slick-*`) and classes
 * containing digits are dropped because they change between renders.
 */
export function htmlSkeleton(html: string): string {
  const $ = cheerio.load(stripPartPids(html));
  $(DROPPED_ELEMENTS).remove();
  const out: string[] = [];
  const walk = (el: ReturnType<typeof $>, depth: number): void => {
    el.children().each((_, child) => {
      const node = $(child);
      const tag = (child as { tagName?: string }).tagName?.toLowerCase() ?? "";
      const classes = (node.attr("class") ?? "")
        .split(/\s+/)
        .filter((c) => c.length > 0 && !/\d/.test(c) && !/^(is-|swiper-slide-|slick-)/.test(c))
        .sort()
        .join(".");
      out.push(`${depth}:${tag}${classes ? `.${classes}` : ""}`);
      walk(node, depth + 1);
    });
  };
  walk($("body"), 0);
  return out.join("\n");
}

/** 骨格の SHA-256 / SHA-256 of the skeleton */
export function htmlSkeletonSha256(html: string): string {
  return createHash("sha256").update(htmlSkeleton(html)).digest("hex");
}

/**
 * ラベルが古いか（骨格ハッシュの版か値が違う）。古いラベルは集計から外し、件数を報告する。
 * Whether a label is stale (hash version or value differs); stale labels are excluded from the
 * aggregate and counted.
 */
export function isStale(label: SectionLabelFile, currentSha256: string): boolean {
  return label.htmlHash.version !== HTML_HASH_VERSION || label.htmlHash.sha256 !== currentSha256;
}
