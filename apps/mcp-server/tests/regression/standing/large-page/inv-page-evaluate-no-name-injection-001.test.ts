// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-PAGE-EVALUATE-NO-NAME-INJECTION-001 (H)
 *
 * W6 Issue A (part bbox `__name` ReferenceError fix). Asserts that the
 * `page.evaluate` callback **serialized body** of `runBboxPageEvaluate`
 * (`part-bbox-playwright.service.ts`) contains **no `__name(...)` helper call**
 * after a tsx-faithful keepNames transform.
 *
 * 真因 / Root cause: a named arrow `const` binding (`const finalize = (...) => {}`)
 * inside a `page.evaluate` callback is wrapped by esbuild keepNames into
 * `const finalize = __name((...) => {}, "finalize")`. `page.evaluate` serializes
 * the callback via `Function.prototype.toString()`, so `__name(...)` leaks into
 * the browser where the `__name` helper does not exist →
 * `ReferenceError: __name is not defined`. The throw is swallowed by the sweep
 * catch and sanitised → `resolvedCount: 0` on every page. The fix decomposes the
 * named inline helpers into argument-position anonymous callbacks (`.map` /
 * `[selector].map(...)[0]`), which esbuild keepNames does NOT wrap.
 *
 * Host-independent by construction: this is a **transform-level** assertion
 * (esbuild + ts-morph over production source), so the CI host's launch path
 * (tsx vs dist) is irrelevant — it asserts the SOURCE cannot emit `__name` under
 * a tsx keepNames transform, which is true regardless of how a given host
 * launches the worker.
 *
 * **Make-or-break L-11 detail**: the `__name` count is scoped to the **callback
 * body span**, NOT the whole transformed module. The whole-module output also
 * contains the OUTER `runBboxPageEvaluate` function's own keepNames `__name`
 * wrap (and ~16 unrelated wraps elsewhere in the file), so a whole-module count
 * would false-RED a clean fix. The locator scopes to the `page.evaluate`
 * argument-callback body, which is the only place a serialize-injected `__name`
 * is a real browser bug.
 *
 * **non-vacuity 2-guard (M-3)**:
 *   (a) positive-control: a fixture with a named-bound `page.evaluate` callback
 *       MUST emit `__name` in its callback body under the same transform (proves
 *       the 0-count assertion is not vacuous and the transform opts still inject).
 *   (b) locator-guard: the AST-locate MUST extract ≥1 `page.evaluate` callback
 *       from `runBboxPageEvaluate` (proves "0 callbacks found → vacuous GREEN" is
 *       structurally excluded).
 *
 * **L-3 derive-from-tsx**: the transform opts (`keepNames` + `minifyWhitespace`)
 * are pinned to the installed tsx's own frozen transform options via a provenance
 * guard that reads tsx's dist. If a future tsx drops keepNames/minifyWhitespace,
 * the provenance guard RED-flags the drift (forcing re-derivation), so the opts
 * never silently diverge from production tsx (config-drift false-GREEN防止).
 *
 * **Severity**: H (code + CI). The `__name` leak made `resolvePartBoundingBoxes`
 * return `resolvedCount: 0` on every page → part visual embeddings all lost.
 *
 * **Tier**: Tier1 (gating) = `runBboxPageEvaluate`. Tier2 (gating, no allowlist) =
 * every `page.evaluate` / `evaluateHandle` / `evaluateAll` / `addInitScript` / `$eval` /
 * `$$eval` / `waitForFunction` function-callback under `apps/mcp-server/src/**` and
 * `packages/*\/src/**` (H-NEW-02, landed after the motion / animation detectors were
 * made anonymous). Tier2 reuses the Tier1 transform opts, body-span scoping, positive
 * control and locator guard.
 *
 * @see  §6
 * @see  (M-3 / L-2 / L-3 / L-11)
 * @module tests/regression/standing/large-page/inv-page-evaluate-no-name-injection-001
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";
import { transformSync } from "esbuild";
import { Project, SyntaxKind } from "ts-morph";
import type { Node } from "ts-morph";
import { assertInvName } from "../_setup/inv-assert";

// ============================================================================
// Constants / paths (L-2: repo-anchored fixed glob; env/argv cannot redirect)
// ============================================================================

const MCP_SERVER_ROOT = path.resolve(__dirname, "../../../..");
const SRC_ROOT = path.resolve(MCP_SERVER_ROOT, "src");
const BBOX_SERVICE_FILE = path.resolve(SRC_ROOT, "services/part/part-bbox-playwright.service.ts");

/** The function whose `page.evaluate` body is the gating subject. */
const GATE_FUNCTION = "runBboxPageEvaluate";

/** `__name(` helper-call detector (word-boundary, optional whitespace). */
const NAME_CALL_RE = /\b__name\s*\(/g;

// ============================================================================
// L-3 — transform opts derived/pinned from tsx's own frozen transform options
// ============================================================================

/**
 * tsx (4.x) transforms every `.ts` module with esbuild using its frozen options
 * `{ target: node<ver>, loader: "default", sourcemap, sourcesContent,
 * minifyWhitespace: true, keepNames: true }` (ESM format). The two options that
 * govern `__name` injection are `keepNames` + `minifyWhitespace`. We replicate
 * those here and pin them to the installed tsx via `assertTsxKeepNamesProvenance`.
 */
const TSX_DERIVED_TRANSFORM = {
  loader: "ts",
  format: "esm",
  target: `node${process.versions.node}`,
  minifyWhitespace: true,
  keepNames: true,
  sourcemap: false,
} as const;

/**
 * L-3 provenance guard: read the installed tsx's dist transform module and
 * assert it still uses `keepNames` + `minifyWhitespace`. If a future tsx changes
 * these, this RED-flags the drift so `TSX_DERIVED_TRANSFORM` cannot silently
 * diverge from production tsx behavior.
 */
function assertTsxKeepNamesProvenance(): { distFilesChecked: number; matched: number } {
  const require = createRequire(path.join(MCP_SERVER_ROOT, "package.json"));
  const tsxPkgJson = require.resolve("tsx/package.json");
  const tsxDist = path.join(path.dirname(tsxPkgJson), "dist");
  const distFiles = fs
    .readdirSync(tsxDist)
    .filter((f) => /^index-.*\.(cjs|mjs)$/.test(f))
    .map((f) => path.join(tsxDist, f));
  // esbuild minified booleans: `true` → `!0`. tsx frozen options literal is
  // `minifyWhitespace:!0,keepNames:!0` (whitespace-tolerant).
  const provenanceRe = /minifyWhitespace:\s*!0\s*,\s*keepNames:\s*!0/;
  let matched = 0;
  for (const f of distFiles) {
    if (provenanceRe.test(fs.readFileSync(f, "utf8"))) matched++;
  }
  return { distFilesChecked: distFiles.length, matched };
}

// ============================================================================
// Transform + AST-locate helpers (L-11: callback body span scoping)
// ============================================================================

function transformLikeTsx(src: string): string {
  return transformSync(src, TSX_DERIVED_TRANSFORM).code;
}

/**
 * Count `__name(` occurrences inside the body span of every `page.evaluate` /
 * `page.evaluateHandle` argument-callback that lives inside `fnName`. The body
 * span scoping (L-11) excludes the OUTER `fnName` keepNames wrap and any
 * unrelated wraps elsewhere in the module — only a serialize-injected `__name`
 * inside the callback body is a real browser bug.
 *
 * @param jsCode  tsx-transformed JS (whole module).
 * @param fnName  the function whose evaluate-callbacks are inspected (undefined =
 *                whole module — used only for the standalone positive-control fixture).
 */
function countNameInEvaluateCallbacks(
  jsCode: string,
  fnName?: string
): { callbacks: number; nameInBody: number } {
  const project = new Project({ useInMemoryFileSystem: true });
  const sf = project.createSourceFile("transformed.js", jsCode, { overwrite: true });

  let scope: Node = sf;
  if (fnName) {
    const fn = sf.getFunction(fnName);
    if (!fn) {
      throw new Error(
        `[INV-PAGE-EVALUATE-NO-NAME-INJECTION-001] ${fnName} not found in transformed output ` +
          `(keepNames should preserve the function name)`
      );
    }
    scope = fn;
  }

  const calls = scope.getDescendantsOfKind(SyntaxKind.CallExpression);
  let callbacks = 0;
  let nameInBody = 0;
  for (const call of calls) {
    const exprText = call.getExpression().getText();
    if (!exprText.endsWith(".evaluate") && !exprText.endsWith(".evaluateHandle")) continue;
    const arg0 = call.getArguments()[0];
    if (!arg0) continue;
    const kind = arg0.getKind();
    if (kind !== SyntaxKind.ArrowFunction && kind !== SyntaxKind.FunctionExpression) continue;
    callbacks++;
    const body = arg0.asKindOrThrow(kind).getBody();
    nameInBody += (body.getText().match(NAME_CALL_RE) || []).length;
  }
  return { callbacks, nameInBody };
}

// ============================================================================
// Tier2 — codebase-wide scan helpers
// ============================================================================

/**
 * Playwright methods whose function argument is serialized with
 * `Function.prototype.toString()` and run in the browser. Value = the argument
 * index of the callback (`$eval(selector, fn)` / `$$eval(selector, fn)` take it second).
 */
const SERIALIZED_CALLBACK_METHODS: Readonly<Record<string, number>> = {
  evaluate: 0,
  evaluateHandle: 0,
  evaluateAll: 0,
  addInitScript: 0,
  waitForFunction: 0,
  $eval: 1,
  $$eval: 1,
};

/** Cheap pre-filter so only candidate files are transformed. */
const CANDIDATE_RE = /evaluate|addInitScript|\$eval|\$\$eval|waitForFunction/;

interface EvaluateCallbackReport {
  method: string;
  nameInBody: number;
  /** The binding names esbuild wrapped (`__name(<fn>, "<name>")`), for the offender message. */
  wrappedNames: string[];
  /**
   * Set when the argument is neither a function nor a string script this scan can see
   * through (property access, an identifier that does not resolve to a function or a
   * string const, ...). Such an argument is an offender: fail closed, never skipped.
   */
  unresolved?: string;
}

/**
 * Receivers that look like a Playwright `Page` / `Frame` / `Locator` / handle. Only these
 * make an unresolvable (non-function) argument an offender: `service.evaluate(html)` on a
 * non-Playwright service is not serialized into a browser. Function arguments are scanned
 * whatever the receiver is.
 */
const PLAYWRIGHT_RECEIVER_RE = /(page|frame|locator|handle|worker|context)\w*$/i;

type FunctionLike = Node & { getBody(): Node | undefined };

/**
 * tsx keepNames turns `const fn = () => {}` into `const fn = __name(() => {}, "fn")` and a
 * named function expression into `__name(function f() {}, "f")`. Look through those wrappers
 * (and parentheses) to the function itself.
 */
function unwrapName(node: Node): Node {
  let cur: Node = node;
  for (;;) {
    if (cur.getKind() === SyntaxKind.ParenthesizedExpression) {
      cur = cur.asKindOrThrow(SyntaxKind.ParenthesizedExpression).getExpression();
      continue;
    }
    if (cur.getKind() === SyntaxKind.CallExpression) {
      const call = cur.asKindOrThrow(SyntaxKind.CallExpression);
      const first = call.getArguments()[0];
      if (call.getExpression().getText() === "__name" && first) {
        cur = first;
        continue;
      }
    }
    return cur;
  }
}

function isFunctionLike(node: Node): boolean {
  const k = node.getKind();
  return (
    k === SyntaxKind.ArrowFunction ||
    k === SyntaxKind.FunctionExpression ||
    k === SyntaxKind.FunctionDeclaration
  );
}

function isStringScript(node: Node): boolean {
  const k = node.getKind();
  return (
    k === SyntaxKind.StringLiteral ||
    k === SyntaxKind.NoSubstitutionTemplateLiteral ||
    k === SyntaxKind.TemplateExpression
  );
}

/**
 * Resolve an identifier argument to same-file function values. A name that only ever
 * resolves to string / template consts is a string script (skipped); a name that resolves
 * to nothing, or to anything else, is unresolved (the caller fails closed).
 */
function resolveIdentifier(name: string, sf: Node): { fns: FunctionLike[]; stringOnly: boolean } {
  const fns: FunctionLike[] = [];
  let strings = 0;
  let others = 0;
  for (const decl of sf.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    if (decl.getName() === name) fns.push(decl as unknown as FunctionLike);
  }
  for (const decl of sf.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    if (decl.getName() !== name) continue;
    const init = decl.getInitializer();
    const target = init ? unwrapName(init) : undefined;
    if (target && isFunctionLike(target)) fns.push(target as unknown as FunctionLike);
    else if (target && isStringScript(target)) strings++;
    else others++;
  }
  return { fns, stringOnly: fns.length === 0 && strings > 0 && others === 0 };
}

function reportFor(method: string, fn: FunctionLike): EvaluateCallbackReport {
  const body = fn.getBody();
  const wrappedNames = (body?.getDescendantsOfKind(SyntaxKind.CallExpression) ?? [])
    .filter((c) => c.getExpression().getText() === "__name")
    .map((c) => c.getArguments()[1]?.getText() ?? "?");
  return {
    method,
    nameInBody: ((body?.getText() ?? "").match(NAME_CALL_RE) || []).length,
    wrappedNames,
  };
}

/**
 * Report every serialized callback in a (tsx-transformed) module: inline arrow / function
 * expressions, `__name(...)`-wrapped functions, and identifiers that resolve to a function in
 * the same file. String scripts (`page.evaluate(SCRIPT)`, template literals) are not
 * serialized through `toString()` and are skipped. Anything else passed to a Playwright-like
 * receiver (a property access, an unresolvable identifier, a call result) is reported as
 * `unresolved`. `__name(` is counted in the callback BODY span only (L-11).
 */
function collectEvaluateCallbacks(jsCode: string): EvaluateCallbackReport[] {
  const project = new Project({ useInMemoryFileSystem: true });
  const sf = project.createSourceFile("transformed.js", jsCode, { overwrite: true });
  const reports: EvaluateCallbackReport[] = [];
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const callee = call.getExpression();
    if (callee.getKind() !== SyntaxKind.PropertyAccessExpression) continue;
    const access = callee.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    const method = access.getName();
    if (!Object.prototype.hasOwnProperty.call(SERIALIZED_CALLBACK_METHODS, method)) continue;
    const rawArg = call.getArguments()[SERIALIZED_CALLBACK_METHODS[method] as number];
    if (!rawArg) continue;
    const arg = unwrapName(rawArg);
    if (isFunctionLike(arg)) {
      reports.push(reportFor(method, arg as unknown as FunctionLike));
      continue;
    }
    if (isStringScript(arg)) continue;
    if (arg.getKind() === SyntaxKind.Identifier) {
      const { fns, stringOnly } = resolveIdentifier(arg.getText(), sf);
      if (fns.length > 0) {
        for (const fn of fns) reports.push(reportFor(method, fn));
        continue;
      }
      if (stringOnly) continue;
    }
    if (!PLAYWRIGHT_RECEIVER_RE.test(access.getExpression().getText())) continue;
    reports.push({
      method,
      nameInBody: 0,
      wrappedNames: [],
      unresolved: arg.getText().slice(0, 60),
    });
  }
  return reports;
}

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist") listSourceFiles(full, out);
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Fixed, repo-anchored roots (L-2): `apps/mcp-server/src`, `apps/mcp-server/scripts`,
 * `apps/cli/src` and every `packages/*\/src`. The scripts run under tsx too.
 */
function tier2ScanRoots(): string[] {
  const packagesDir = path.resolve(MCP_SERVER_ROOT, "../../packages");
  const pkgSrc = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(packagesDir, e.name, "src"))
    .filter((p) => fs.existsSync(p));
  const extra = [
    path.resolve(MCP_SERVER_ROOT, "scripts"),
    path.resolve(MCP_SERVER_ROOT, "../cli/src"),
  ];
  return [SRC_ROOT, ...extra.filter((p) => fs.existsSync(p)), ...pkgSrc];
}

function scanTier2(): {
  filesScanned: number;
  callbacks: number;
  callbackFiles: string[];
  offenders: string[];
} {
  const repoRoot = path.resolve(MCP_SERVER_ROOT, "../..");
  let filesScanned = 0;
  let callbacks = 0;
  const callbackFiles: string[] = [];
  const offenders: string[] = [];
  for (const root of tier2ScanRoots()) {
    for (const file of listSourceFiles(root)) {
      filesScanned++;
      const src = fs.readFileSync(file, "utf8");
      if (!CANDIDATE_RE.test(src)) continue;
      const code = transformSync(src, {
        ...TSX_DERIVED_TRANSFORM,
        loader: file.endsWith("x") ? "tsx" : "ts",
      }).code;
      const reports = collectEvaluateCallbacks(code);
      if (reports.length === 0) continue;
      const rel = path.relative(repoRoot, file).split(path.sep).join("/");
      callbacks += reports.length;
      callbackFiles.push(rel);
      for (const r of reports) {
        if (r.unresolved !== undefined) {
          offenders.push(
            `${rel} [${r.method}] unresolved callback argument (fail closed): ${r.unresolved}`
          );
        } else if (r.nameInBody > 0) {
          offenders.push(
            `${rel} [${r.method}] __name x${r.nameInBody} wraps: ${r.wrappedNames.join(", ")}`
          );
        }
      }
    }
  }
  return { filesScanned, callbacks, callbackFiles, offenders };
}

// ============================================================================
// Tier1 — runBboxPageEvaluate gating
// ============================================================================

describe("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: Tier1 bbox gate", () => {
  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: runBboxPageEvaluate page.evaluate callback body emits no __name under tsx keepNames transform", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const src = fs.readFileSync(BBOX_SERVICE_FILE, "utf8");
    const transformed = transformLikeTsx(src);
    const { callbacks, nameInBody } = countNameInEvaluateCallbacks(transformed, GATE_FUNCTION);
    // M-3(b) locator-guard: a page.evaluate callback MUST be found inside the gate
    // function (else "0 found → vacuous GREEN").
    expect(callbacks).toBeGreaterThanOrEqual(1);
    // Tier1 gating assertion: zero serialize-injected `__name` in the callback body.
    expect(nameInBody).toBe(0);
  });
});

// ============================================================================
// Tier2 — codebase-wide gating (H-NEW-02, no allowlist)
// ============================================================================

describe("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: Tier2 codebase-wide gate", () => {
  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: no serialized page callback under apps/mcp-server/src or packages/*/src emits __name under tsx keepNames", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const { filesScanned, callbacks, callbackFiles, offenders } = scanTier2();
    // locator guard: the walk must see real source and real callbacks
    // (never "0 found → vacuous GREEN").
    expect(filesScanned).toBeGreaterThanOrEqual(100);
    expect(callbacks).toBeGreaterThanOrEqual(45);
    // the two detectors that motivated H-NEW-02 must stay inside the scan
    expect(callbackFiles).toContain(
      "apps/mcp-server/src/services/motion/webgl-animation-detector.service.ts"
    );
    expect(callbackFiles).toContain(
      "apps/mcp-server/src/services/page/runtime-animation-detector.service.ts"
    );
    expect(callbackFiles).toContain(
      "apps/mcp-server/src/services/motion/three-js-scene-extractor.ts"
    );
    // gating assertion: no offenders (the list names every file / callback)
    expect(offenders).toEqual([]);
  });
});

// ============================================================================
// non-vacuity 2-guard (M-3)
// ============================================================================

describe("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: non-vacuity guards", () => {
  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (M-3a positive-control) a named-bound page.evaluate callback DOES emit __name under the same transform", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    // A deliberately named const arrow inside a page.evaluate callback. If the
    // transform opts ever stop injecting `__name` (e.g. a tsx keepNames change),
    // THIS guard RED-flags it, proving the Tier1 0-count is not vacuous.
    const fixture = [
      "async function pcFixture(page, selectors) {",
      "  return page.evaluate((data) => {",
      "    const finalize = (x) => x.id;",
      "    return data.map(finalize);",
      "  }, selectors);",
      "}",
    ].join("\n");
    const transformed = transformLikeTsx(fixture);
    const { callbacks, nameInBody } = countNameInEvaluateCallbacks(transformed, "pcFixture");
    expect(callbacks).toBeGreaterThanOrEqual(1);
    expect(nameInBody).toBeGreaterThanOrEqual(1);
  });

  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (Tier2 positive-control) every serialized-callback method form DOES emit __name when it holds a named binding, and anonymous forms emit none", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const dirty = [
      "async function t(page, frame, loc) {",
      "  await page.evaluate(() => { const a = (x) => x; return a(1); });",
      "  await page.evaluateHandle(() => { const b = (x) => x; return b(1); });",
      "  await page.addInitScript(() => { const c = (x) => x; c(1); });",
      "  await page.$eval('a', () => { const d = (x) => x; return d(1); });",
      "  await page.$$eval('a', () => { const e = (x) => x; return e(1); });",
      "  await loc.evaluateAll(() => { const f = (x) => x; return f(1); });",
      "  await frame.waitForFunction(() => { const g = (x) => x; return g(1); });",
      "}",
    ].join("\n");
    const reports = collectEvaluateCallbacks(transformLikeTsx(dirty));
    expect(reports.map((r) => r.method).sort()).toEqual(
      [
        "$$eval",
        "$eval",
        "addInitScript",
        "evaluate",
        "evaluateAll",
        "evaluateHandle",
        "waitForFunction",
      ].sort()
    );
    for (const r of reports) expect(r.nameInBody).toBeGreaterThanOrEqual(1);

    const clean = [
      "async function t(page) {",
      "  await page.evaluate(() => [1, 2].map((x) => x + 1));",
      "  await page.evaluate('(() => { const z = () => 1; return z(); })()');",
      "}",
    ].join("\n");
    const cleanReports = collectEvaluateCallbacks(transformLikeTsx(clean));
    expect(cleanReports).toHaveLength(1);
    expect(cleanReports[0]?.nameInBody).toBe(0);
  });

  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (Tier2 positive-control, TDA M-1) a callback held in a variable is unwrapped from __name(...) and its body is scanned", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    // keepNames: `const held = __name(() => {...}, "held")`. Without unwrapping, the
    // identifier never resolves to a function and the body is never looked at.
    const fixture = [
      "async function t(page) {",
      "  const held = () => { const inner = (x) => x; return inner(1); };",
      "  await page.evaluate(held);",
      "}",
    ].join("\n");
    const reports = collectEvaluateCallbacks(transformLikeTsx(fixture));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.unresolved).toBeUndefined();
    expect(reports[0]?.nameInBody).toBeGreaterThanOrEqual(1);
    expect(reports[0]?.wrappedNames).toContain('"inner"');
  });

  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (Tier2 positive-control, TDA M-1) a named function expression is unwrapped from __name(...) and its body is scanned", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const fixture = [
      "async function t(page) {",
      "  await page.evaluate(function named() { const inner = (x) => x; return inner(1); });",
      "}",
    ].join("\n");
    const reports = collectEvaluateCallbacks(transformLikeTsx(fixture));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.unresolved).toBeUndefined();
    expect(reports[0]?.nameInBody).toBeGreaterThanOrEqual(1);
  });

  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (Tier2 positive-control, TDA M-1) a property access or an unresolvable identifier on a page-like receiver fails closed; string consts and non-page receivers do not", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const failClosed = [
      "async function t(page, helpers, injected) {",
      "  await page.evaluate(helpers.fn);",
      "  await page.evaluate(injected);",
      "  await page.evaluate(makeFn());",
      "}",
    ].join("\n");
    const closed = collectEvaluateCallbacks(transformLikeTsx(failClosed));
    expect(closed.map((r) => r.unresolved)).toEqual(["helpers.fn", "injected", "makeFn()"]);

    const allowed = [
      "const SCRIPT = `(() => 1)()`;",
      "async function t(page, service, html) {",
      "  await page.evaluate(SCRIPT);",
      "  await page.evaluate('(() => 2)()');",
      "  await service.evaluate(html, {});",
      "  await service.evaluate(service.options);",
      "}",
    ].join("\n");
    expect(collectEvaluateCallbacks(transformLikeTsx(allowed))).toEqual([]);
  });

  it("INV-PAGE-EVALUATE-NO-NAME-INJECTION-001: (L-3 provenance) installed tsx still uses keepNames + minifyWhitespace (opts pinned to tsx)", () => {
    assertInvName(
      expect.getState().currentTestName ?? "",
      "INV-PAGE-EVALUATE-NO-NAME-INJECTION-001"
    );
    const { distFilesChecked, matched } = assertTsxKeepNamesProvenance();
    // tsx ships ≥1 dist transform module; at least one must carry the frozen
    // `minifyWhitespace:!0,keepNames:!0` options literal we replicate.
    expect(distFilesChecked).toBeGreaterThanOrEqual(1);
    expect(matched).toBeGreaterThanOrEqual(1);
  });
});
