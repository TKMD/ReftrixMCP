// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * complexity-ratchet-eval.mjs — pure logic behind complexity-ratchet.mjs.
 * No I/O, no dependencies: node built-ins only, so it can be unit-tested directly.
 *
 * A baseline is `{ "<repo-relative file>": { values: [n, ...] } }`: the complexities of the
 * functions of that file that exceed the ESLint `complexity` limit, sorted descending. No line
 * numbers and no function names are stored, so moving code does not disturb the baseline, while a
 * single function growing (even under the file's maximum) is caught by the element comparison.
 */

/** ESLint `complexity` message → the measured complexity (null when it is not one). */
export function parseComplexity(message) {
  const m = /has a complexity of (\d+)\./.exec(message);
  return m ? Number(m[1]) : null;
}

/**
 * ESLint results (`[{ filePath, messages: [{ ruleId, message }] }]`) → a baseline-shaped map.
 * Only `complexity` messages count. `toRelative` turns an absolute path into a repo-relative one.
 */
export function summarize(results, toRelative) {
  const out = {};
  for (const r of results) {
    for (const msg of r.messages) {
      if (msg.ruleId !== "complexity") continue;
      const value = parseComplexity(msg.message);
      if (value === null) continue;
      (out[toRelative(r.filePath)] ??= { values: [] }).values.push(value);
    }
  }
  for (const entry of Object.values(out)) entry.values.sort((a, b) => b - a);
  return sortKeys(out);
}

/** Sorted keys give a stable, diff-friendly baseline file. */
export function sortKeys(map) {
  return Object.fromEntries(Object.entries(map).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Whether a baseline entry has the expected shape. */
export function isValidBaseline(baseline) {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return false;
  return Object.values(baseline).every(
    (e) =>
      e &&
      Array.isArray(e.values) &&
      e.values.every((v, i) => Number.isInteger(v) && (i === 0 || e.values[i - 1] >= v))
  );
}

/**
 * Compare the current measurement with the baseline.
 *   violations   — a new file, more over-limit functions, or any element above the baseline
 *                  element at the same index (both arrays are sorted descending).
 *   improvements — anything that got lower or shorter, or a file that is clean now. The CLI
 *                  fails on these in check mode so the baseline is tightened and cannot be
 *                  re-spent later.
 */
export function compare(baseline, current) {
  const violations = [];
  const improvements = [];
  for (const [file, cur] of Object.entries(current)) {
    const base = baseline[file];
    if (!base) {
      violations.push(
        `${file}: new file with ${cur.values.length} function(s) over the limit (${cur.values.join(", ")})`
      );
      continue;
    }
    if (cur.values.length > base.values.length) {
      violations.push(`${file}: count grew ${base.values.length} -> ${cur.values.length}`);
    }
    const grown = cur.values.findIndex((v, i) => i < base.values.length && v > base.values[i]);
    if (grown >= 0) {
      violations.push(
        `${file}: a function grew (${base.values[grown]} -> ${cur.values[grown]}; baseline [${base.values.join(", ")}], now [${cur.values.join(", ")}])`
      );
    }
    const lower =
      cur.values.length < base.values.length ||
      cur.values.some((v, i) => i < base.values.length && v < base.values[i]);
    if (lower) {
      improvements.push(`${file}: [${base.values.join(", ")}] -> [${cur.values.join(", ")}]`);
    }
  }
  for (const [file, base] of Object.entries(baseline)) {
    if (!current[file]) improvements.push(`${file}: clean now (was [${base.values.join(", ")}])`);
  }
  return { violations, improvements };
}

/** Totals for the one-line report. */
export function totals(map) {
  let count = 0;
  for (const e of Object.values(map)) count += e.values.length;
  return { files: Object.keys(map).length, count };
}
