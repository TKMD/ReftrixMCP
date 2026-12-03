// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Regression domain: none (zod 4 bump contract; SEC-PRE-05, CWE-770)
 *
 * INV-ZOD-NO-V3-IMPORT-001: zod 4.6.7 still ships `zod/v3`, and that copy walks every array element
 * before it reports (the oversized-array flaw that the bump removed). `pnpm audit` rates the
 * package as 4.6.7 and does not see a `zod/v3` import, so nothing under apps/mcp-server/src or
 * packages/<pkg>/src may import, re-export, require or dynamically import `zod/v3`. Tests may
 * (the default-order golden compares against it on purpose); they are not scanned.
 *
 *  (a) positive controls: static import, side-effect import, re-export, require, dynamic import,
 *      `import x = require()` and a deeper path are detected; `zod` and `zod/v4` are not
 *  (b) the source trees contain none
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";

import { ZOD_SCAN_ROOTS, walkTsFiles, walkUnscannedSourceFiles } from "./support/zod-scan-common";

const SCAN_ROOTS = ZOD_SCAN_ROOTS;

const isV3 = (spec: string): boolean => spec === "zod/v3" || spec.startsWith("zod/v3/");

const isCreateRequireCall = (n: ts.Node): boolean =>
  ts.isCallExpression(n) &&
  ((ts.isIdentifier(n.expression) && n.expression.text === "createRequire") ||
    (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "createRequire"));

/**
 * Local names bound to a loader: a `createRequire(...)` result (`const r = createRequire(import.meta.url)`),
 * or `require` itself / `module.require` (`const r = require`), or another such name.
 */
function createRequireNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = n.initializer;
      const isRequireRef =
        (ts.isIdentifier(init) && (init.text === "require" || names.has(init.text))) ||
        (ts.isPropertyAccessExpression(init) && init.name.text === "require");
      if (isCreateRequireCall(init) || isRequireRef) names.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/**
 * Positions of every module specifier that names `zod/v3`, and of every loader call whose
 * specifier is not a string literal (it cannot be proven not to be `zod/v3`). Loader calls are
 * `require()`, `import()`, a `createRequire()` result (bound or called in place) and its
 * `.resolve()`. `typeof import("zod/v3")` types are included.
 */
function v3Imports(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const requireNames = createRequireNames(sf);
  const found: string[] = [];
  const at = (n: ts.Node): string =>
    `${fileName}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const isLoader = (callee: ts.Expression): boolean => {
    if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
    if (ts.isIdentifier(callee)) return callee.text === "require" || requireNames.has(callee.text);
    if (isCreateRequireCall(callee)) return true;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve") {
      return isLoader(callee.expression);
    }
    return false;
  };
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteralLike(n.moduleSpecifier) &&
      isV3(n.moduleSpecifier.text)
    ) {
      found.push(at(n));
    }
    if (
      ts.isImportEqualsDeclaration(n) &&
      ts.isExternalModuleReference(n.moduleReference) &&
      ts.isStringLiteralLike(n.moduleReference.expression) &&
      isV3(n.moduleReference.expression.text)
    ) {
      found.push(at(n));
    }
    if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      ts.isStringLiteralLike(n.argument.literal) &&
      isV3(n.argument.literal.text)
    ) {
      found.push(at(n));
    }
    if (ts.isCallExpression(n) && n.arguments.length >= 1 && isLoader(n.expression)) {
      const arg = n.arguments[0];
      if (arg && (!ts.isStringLiteralLike(arg) || isV3(arg.text))) found.push(at(n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("INV-ZOD-NO-V3-IMPORT-001", () => {
  it.each([
    ["static import", 'import { z } from "zod/v3";'],
    ["side-effect import", 'import "zod/v3";'],
    ["re-export", 'export * from "zod/v3";'],
    ["named re-export", 'export { z } from "zod/v3";'],
    ["require", 'const z = require("zod/v3");'],
    ["dynamic import", 'const m = await import("zod/v3");'],
    ["import equals", 'import z = require("zod/v3");'],
    ["deeper path", 'import { x } from "zod/v3/types";'],
    ["createRequire called in place", 'createRequire(import.meta.url)("zod/v3");'],
    ["bound createRequire", 'const r = createRequire(import.meta.url);\nconst z = r("zod/v3");'],
    [
      "bound createRequire resolve",
      'import * as m from "node:module";\nconst r = m.createRequire(u);\nr.resolve("zod/v3");',
    ],
    ["require alias", 'const r = require;\nr("zod/v3");'],
    ["require alias chain", 'const a = require;\nconst b = a;\nb("zod/v3");'],
    ["module.require alias", 'const r = module.require;\nr("zod/v3");'],
    ["variable specifier (import)", "const m = await import(spec);"],
    ["variable specifier (require)", "const m = require(spec);"],
    ["variable specifier (createRequire)", "const r = createRequire(u);\nr(spec);"],
    ["typeof import type", 'type Z = typeof import("zod/v3");'],
  ])("(a) positive control: %s is detected", (_name, code) => {
    expect(v3Imports("fixture.ts", code)).toHaveLength(1);
  });

  it("(a) negative control: zod, zod/v4 and lookalikes are not detected", () => {
    const code = [
      'import { z } from "zod";',
      'import { z as z4 } from "zod/v4";',
      'import { y } from "zod/v3-compat";',
      'const a = require("zod");',
      'const b = await import("zod/v4");',
      'const c = "zod/v3";',
      'const r = createRequire(u);\nr.resolve("onnxruntime-node");',
      'type Z = typeof import("zod");',
      "const other = (x: string) => x;\nother(spec);",
    ].join("\n");
    expect(v3Imports("fixture.ts", code)).toEqual([]);
  });

  it("(b) the source trees import no zod/v3", () => {
    const files = SCAN_ROOTS.flatMap((root) => walkTsFiles(root));
    expect(SCAN_ROOTS.length).toBeGreaterThanOrEqual(5);
    // the scanners read .ts only: a .tsx / .mts / .cts / .jsx file would be an unscanned hole
    expect(SCAN_ROOTS.flatMap((root) => walkUnscannedSourceFiles(root))).toEqual([]);
    expect(files.length).toBeGreaterThan(490);
    expect(files.flatMap((f) => v3Imports(f, fs.readFileSync(f, "utf8")))).toEqual([]);
  });
});
