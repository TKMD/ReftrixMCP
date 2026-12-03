// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * complexity-ratchet.mjs — ESLint `complexity > 10` ratchet for the packages that still carry a
 * backlog (apps/mcp-server, packages/webdesign-core). Tracked issue:
 * .claude/specs/tracked-issues/complexity.md
 *
 *   node scripts/ci/complexity-ratchet.mjs            check against scripts/ci/complexity-baseline.json
 *   --baseline <file>                                  use another baseline file (tests)
 *   node scripts/ci/complexity-ratchet.mjs --update   rewrite the baseline (shrinking only)
 *   node scripts/ci/complexity-ratchet.mjs --update --allow-increase   rewrite even when it grows
 *                                                     (never for a normal PR; say why in the PR body)
 *
 * The check fails when a file is new, has more over-limit functions, or any function's complexity
 * is above its baseline element (sorted descending, compared by index). A shrink also fails until
 * the baseline is tightened with --update, so improvements are locked in. Inline
 * `eslint-disable complexity` comments are ignored here (noInlineConfig), so they cannot be used
 * to dodge the ratchet. The other packages enforce `complexity: ["error", 10]` directly through
 * packages/config/eslint/index.js. Exit 0 pass, 1 fail, 2 bad input.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  compare,
  isValidBaseline,
  sortKeys,
  summarize,
  totals,
} from "./complexity-ratchet-eval.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const baselineArg = process.argv.indexOf("--baseline");
const BASELINE_PATH =
  baselineArg >= 0 && process.argv[baselineArg + 1]
    ? resolve(process.argv[baselineArg + 1])
    : join(ROOT, "scripts/ci/complexity-baseline.json");
// packages/core, ml, database and apps/cli have an empty baseline: they must stay at 0 even with an
// inline `eslint-disable complexity` (which the normal lint run would honour).
// apps/mcp-server/scripts (operator scripts, outside `eslint src`) is measured too, so the backlog
// there cannot grow unseen.
const TARGETS = [
  "apps/mcp-server/src",
  "apps/mcp-server/scripts",
  "packages/webdesign-core/src",
  "packages/core/src",
  "packages/ml/src",
  "packages/database/src",
  "apps/cli/src",
];
const LIMIT = 10;

const update = process.argv.includes("--update");
const allowIncrease = process.argv.includes("--allow-increase");

/** Prettier-stable JSON: one `values` array per line, so `pnpm format:check` agrees. */
function serialize(map) {
  const entries = Object.entries(map).map(
    ([file, e]) => `  ${JSON.stringify(file)}: {\n    "values": [${e.values.join(", ")}]\n  }`
  );
  return entries.length > 0 ? `{\n${entries.join(",\n")}\n}\n` : "{}\n";
}

async function measure() {
  // eslint is a dependency of packages/config; resolve it from there.
  const req = createRequire(join(ROOT, "packages/config/package.json"));
  const { ESLint } = await import(pathToFileURL(req.resolve("eslint")).href);
  const eslint = new ESLint({
    cwd: ROOT,
    errorOnUnmatchedPattern: false,
    ruleFilter: ({ ruleId }) => ruleId === "complexity",
    overrideConfig: [
      {
        files: ["**/*.ts"],
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
        rules: { complexity: ["error", LIMIT] },
      },
    ],
  });
  const results = await eslint.lintFiles(TARGETS);
  const fatal = results.flatMap((r) => r.messages.filter((m) => m.fatal));
  if (fatal.length > 0) {
    console.error(`ERROR: ESLint could not parse ${fatal.length} file(s): ${fatal[0].message}`);
    process.exit(2);
  }
  return summarize(results, (p) => relative(ROOT, p).split("\\").join("/"));
}

function readBaseline() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  } catch (error) {
    console.error(`ERROR: cannot read ${relative(ROOT, BASELINE_PATH)}: ${error.message}`);
    process.exit(2);
  }
  if (!isValidBaseline(parsed)) {
    console.error(
      `ERROR: ${relative(ROOT, BASELINE_PATH)} is not a valid baseline ({ file: { values: [...] } })`
    );
    process.exit(2);
  }
  return parsed;
}

const current = await measure();

if (update) {
  let baseline = {};
  if (existsSync(BASELINE_PATH)) baseline = readBaseline();
  const { violations } = compare(baseline, current);
  if (violations.length > 0 && !allowIncrease && Object.keys(baseline).length > 0) {
    console.error("Refusing to raise the baseline (a ratchet only shrinks):");
    for (const v of violations) console.error(`  - ${v}`);
    console.error("Fix the code, or pass --allow-increase and justify it in the PR body.");
    process.exit(1);
  }
  writeFileSync(BASELINE_PATH, serialize(sortKeys(current)));
  const t = totals(current);
  console.log(`complexity baseline written: ${t.count} function(s) in ${t.files} file(s)`);
  process.exit(0);
}

const baseline = readBaseline();
const { violations, improvements } = compare(baseline, current);
const t = totals(current);
const b = totals(baseline);
console.log(
  `complexity ratchet (limit ${LIMIT}): ${t.count} over in ${t.files} file(s), baseline ${b.count} in ${b.files}`
);
if (violations.length > 0) {
  console.error("FAIL: complexity grew beyond the baseline:");
  for (const v of violations) console.error(`  - ${v}`);
  console.error(
    "Refactor so the function stays at complexity <= 10 (extract a helper). The baseline only shrinks."
  );
  process.exit(1);
}
if (improvements.length > 0) {
  console.error("FAIL: complexity improved; lock it in so it cannot be spent again:");
  for (const i of improvements) console.error(`  - ${i}`);
  console.error(
    "Run `pnpm lint:complexity:update` and commit scripts/ci/complexity-baseline.json."
  );
  process.exit(1);
}
