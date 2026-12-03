// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-MCP-INDEX-IMPORT-ORDER-001
 *
 * `src/index.ts` は CommonJS にコンパイルされ、`import` は書いた位置の `require` になる。
 * `main()` の呼び出しより後ろに値の import があると、`main()` がその変数を使う時点で
 * まだ初期化されておらず、起動時に `ReferenceError: Cannot access '<name>_1' before
 * initialization` で落ちる（#263 の `frame-dir-guard` の import で MCP サーバーが起動
 * しなくなった）。import 宣言はすべて、import 以外の最初の文より前に置く。
 *
 * `src/index.ts` compiles to CommonJS, where each `import` becomes a `require` at the
 * place it is written. A value import placed after the `main()` call is still
 * uninitialised when `main()` reaches it, and startup dies with `ReferenceError: Cannot
 * access '<name>_1' before initialization` (the `frame-dir-guard` import of #263 stopped
 * the MCP server from starting). Every import declaration must precede the first
 * non-import statement.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const INDEX = path.resolve(__dirname, "../src/index.ts");

describe("INV-MCP-INDEX-IMPORT-ORDER-001: src/index.ts imports precede all other statements", () => {
  it("has no import declaration after the first non-import statement", () => {
    const source = ts.createSourceFile(
      INDEX,
      readFileSync(INDEX, "utf-8"),
      ts.ScriptTarget.Latest,
      true
    );
    const statements = source.statements;
    const firstOther = statements.findIndex((s) => !ts.isImportDeclaration(s));
    expect(firstOther).toBeGreaterThan(0);
    const late = statements
      .slice(firstOther)
      .filter(ts.isImportDeclaration)
      .map((s) => {
        const line = source.getLineAndCharacterOfPosition(s.getStart()).line + 1;
        return `${line}: ${(s.moduleSpecifier as ts.StringLiteral).text}`;
      });
    expect(late, "imports placed after the first non-import statement").toEqual([]);
  });
});
