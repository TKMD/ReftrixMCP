// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * BullMQ cron pattern guard / BullMQ の cron 式の不使用を固定する
 *
 * `pnpm.overrides` は bullmq 5 の cron-parser を 4.9.0 から 5.x に上げている（4.x に脆弱性の修正版が無い）。
 * bullmq 5 は 5.x に無い `parseExpression` を呼ぶため、cron 式を使う繰り返し job と Job Scheduler は動かない。
 * src がそれらを使い始めたら、このテストが落ちる。先に bullmq 6 へ移行すること。
 * The override raises bullmq 5's cron-parser from 4.9.0 to 5.x (4.x has no fixed release). bullmq 5 calls
 * `parseExpression`, which 5.x removed, so repeatable jobs with a cron pattern and Job Schedulers do not
 * work. This test fails when src starts using them; migrate to bullmq 6 first.
 *
 * `src` の静的な照合で、文字列の組み立てや別名は検出しない。Bull Board の管理者が追加する job も対象外。
 * Static matching over `src`; built-up strings, aliases and jobs added by a Bull Board operator are not covered.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "..", "src");

/**
 * 利用者向けの Framer Motion / GSAP のコードを文字列で出力する file（`repeat` は job の設定ではない）
 * Emits Framer Motion / GSAP code as strings; its `repeat` is not a job option.
 */
const MOTION_CODE_GENERATOR = join("tools", "motion", "code-generators.ts");

/** 繰り返し job と Job Scheduler の API / repeatable-job and Job Scheduler APIs */
const REPEAT_API_RE =
  /\b(upsertJobScheduler|JobScheduler|removeJobScheduler|getRepeatableJobs|removeRepeatable\w*)\b|(?<![-\w])repeat\b["']?\s*(:(?!\s*["'])|[,}])|\.repeat\s*=(?!=)/;

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name));
}

describe("BullMQ cron pattern guard", () => {
  it.each([
    `await queue.upsertJobScheduler("x", { pattern: "0 3 * * *" });`,
    `await queue.add("x", {}, { repeat: { pattern: "0 3 * * *" } });`,
    `repeat: repeatOptions,`,
    `await queue.add("x", {}, { repeat });`,
    `const opts = { "repeat": { every: 1000 } };`,
    `repeat:\n  { every: 1000 }`,
    `opts.repeat = { every: 1000 };`,
  ])("検出式が一致する / detector matches: %s", (line) => {
    expect(REPEAT_API_RE.test(line)).toBe(true);
  });

  it.each([`"-".repeat(80)`, `backgroundRepeat: value`, `repeat: "no-repeat"`])(
    "検出式が一致しない / detector does not match: %s",
    (line) => {
      expect(REPEAT_API_RE.test(line)).toBe(false);
    }
  );

  it("src は繰り返し job と Job Scheduler を使わない / src uses no repeatable jobs or Job Schedulers", () => {
    const files = sourceFiles();
    const texts = files.map((file) => ({ file, text: readFileSync(file, "utf8") }));
    // 非空虚: bullmq を import する src を走査している / non-vacuity: files importing bullmq are scanned
    expect(texts.some(({ text }) => /from ["']bullmq["']/.test(text))).toBe(true);
    const generator = texts.find(({ file }) => relative(SRC, file) === MOTION_CODE_GENERATOR);
    expect(generator?.text).toBeDefined();
    expect(generator?.text).not.toMatch(/bullmq/i);

    const hits = texts
      .filter((t) => t !== generator && REPEAT_API_RE.test(t.text))
      .map(({ file, text }) => `${relative(SRC, file)}: ${REPEAT_API_RE.exec(text)?.[0]}`);
    expect(hits).toEqual([]);
  });
});
