// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-SHARED-BROWSER-LEASE-001: src の context 作成は `newLeasedContext` を通る（ADR-0058 Amendment 3）
 *
 * 共有の取り込みブラウザの context を貸し出し（上限・VRAM の guard）の外で作ると、上限が実際より甘くなる。
 * src で `.newContext(` を呼んでよいのは貸し出しの実装（shared-browser-manager.ts）だけ。
 *
 * @module tests/services/shared-browser-lease-callsites.test
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(__dirname, "../../src");
const ALLOWED = new Set([path.join(SRC, "services/shared-browser-manager.ts")]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** コメントを除いたコード行（行頭のコメントと行末の `// ...`）/ Code lines without comments (leading comments and trailing `// ...`) */
function codeLines(file: string): Array<{ n: number; text: string }> {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((text, i) => ({ n: i + 1, text: text.replace(/\s\/\/.*$/, "") }))
    .filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
}

describe("INV-SHARED-BROWSER-LEASE-001", () => {
  it("`newContext` という語は貸し出しの実装以外の src のコードに現れない（呼び出し・括弧表記・別名・分割代入を含む）", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (ALLOWED.has(file)) continue;
      for (const { n, text } of codeLines(file)) {
        if (/\bnewContext\b/.test(text)) offenders.push(`${path.relative(SRC, file)}:${n}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("browser.newPage()（暗黙の context を作る）を src で呼ばない", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (ALLOWED.has(file)) continue;
      for (const { n, text } of codeLines(file)) {
        if (/rowser\??\.newPage\(/.test(text)) {
          offenders.push(`${path.relative(SRC, file)}:${n}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("newLeasedContext を使う全てのファイルが貸し出しの module から import している", () => {
    const missing: string[] = [];
    for (const file of walk(SRC)) {
      if (ALLOWED.has(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      if (!/newLeasedContext\(/.test(text)) continue;
      if (!/import[^;]*newLeasedContext[^;]*from\s+"[^"]*shared-browser-manager"/s.test(text)) {
        missing.push(path.relative(SRC, file));
      }
    }
    expect(missing).toEqual([]);
  });
});
