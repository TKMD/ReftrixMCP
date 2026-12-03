// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-LINT-COMPLEXITY-RATCHET-001 — scripts/ci/complexity-ratchet.mjs
 *
 * The ESLint `complexity > 10` backlog of apps/mcp-server and packages/webdesign-core may only
 * shrink. The evaluator (complexity-ratchet-eval.mjs) must:
 *   (a) fail on a new file, a higher count, or a higher max complexity
 *   (b) pass, and report an improvement, when a file shrinks or becomes clean
 *   (c) count only `complexity` messages
 * and the CLI must exit 1 when the committed baseline is lower than the tree (a function got worse).
 *
 * Tracked issue:
 *
 * @module tests/scripts/complexity-ratchet.test
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "../../../..");
const EVAL_URL = pathToFileURL(join(REPO_ROOT, "scripts/ci/complexity-ratchet-eval.mjs")).href;
const CLI = join(REPO_ROOT, "scripts/ci/complexity-ratchet.mjs");
const BASELINE = join(REPO_ROOT, "scripts/ci/complexity-baseline.json");

type Entry = { values: number[] };
type Evaluator = {
  parseComplexity(message: string): number | null;
  summarize(
    results: Array<{
      filePath: string;
      messages: Array<{ ruleId: string | null; message: string }>;
    }>,
    toRelative: (p: string) => string
  ): Record<string, Entry>;
  compare(
    baseline: Record<string, Entry>,
    current: Record<string, Entry>
  ): { violations: string[]; improvements: string[] };
  isValidBaseline(baseline: unknown): boolean;
};

async function load(): Promise<Evaluator> {
  return (await import(EVAL_URL)) as Evaluator;
}

const msg = (n: number): { ruleId: string; message: string } => ({
  ruleId: "complexity",
  message: `Function 'f' has a complexity of ${n}. Maximum allowed is 10.`,
});

describe("INV-LINT-COMPLEXITY-RATCHET-001 evaluator", () => {
  it("parses the complexity out of the ESLint message", async () => {
    const { parseComplexity } = await load();
    expect(parseComplexity("Async method 'x' has a complexity of 24. Maximum allowed is 10.")).toBe(
      24
    );
    expect(parseComplexity("something else")).toBeNull();
  });

  it("counts only complexity messages, sorted descending per file", async () => {
    const { summarize } = await load();
    const out = summarize(
      [
        {
          filePath: "/r/a.ts",
          messages: [msg(12), msg(15), { ruleId: "no-console", message: "Unexpected console." }],
        },
        { filePath: "/r/b.ts", messages: [{ ruleId: "no-console", message: "x" }] },
      ],
      (p) => p.replace("/r/", "")
    );
    expect(out).toEqual({ "a.ts": { values: [15, 12] } });
  });

  it("fails on a new file or more over-limit functions", async () => {
    const { compare } = await load();
    const baseline = { "a.ts": { values: [15, 12] } };
    expect(compare(baseline, { ...baseline, "new.ts": { values: [11] } }).violations).toHaveLength(
      1
    );
    expect(compare(baseline, { "a.ts": { values: [15, 12, 11] } }).violations).toHaveLength(1);
  });

  it("fails when an inner function grew with the same count and the same max", async () => {
    const { compare } = await load();
    // 11 -> 26 under the file max 30: count and max are unchanged
    const baseline = { "a.ts": { values: [30, 11] } };
    const r = compare(baseline, { "a.ts": { values: [30, 26] } });
    expect(r.violations).toHaveLength(1);
    expect(r.improvements).toEqual([]);
  });

  it("fails when the biggest function grew", async () => {
    const { compare } = await load();
    expect(
      compare({ "a.ts": { values: [15, 12] } }, { "a.ts": { values: [16, 12] } }).violations
    ).toHaveLength(1);
  });

  it("reports an improvement (and no violation) when a file shrinks or becomes clean", async () => {
    const { compare } = await load();
    const baseline = { "a.ts": { values: [15, 12] }, "b.ts": { values: [12] } };
    const r = compare(baseline, { "a.ts": { values: [12] } });
    expect(r.violations).toEqual([]);
    expect(r.improvements).toHaveLength(2);
    expect(compare(baseline, baseline)).toEqual({ violations: [], improvements: [] });
  });

  it("validates the baseline shape", async () => {
    const { isValidBaseline } = await load();
    expect(isValidBaseline({ "a.ts": { values: [15, 12] } })).toBe(true);
    expect(isValidBaseline({})).toBe(true);
    expect(isValidBaseline({ "a.ts": { count: 1, max: 12 } })).toBe(false);
    expect(isValidBaseline({ "a.ts": { values: [12, 15] } })).toBe(false);
    expect(isValidBaseline([])).toBe(false);
    expect(isValidBaseline(null)).toBe(false);
  });
});

describe("INV-LINT-COMPLEXITY-RATCHET-001 CLI", () => {
  const committed = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, Entry>;
  const first = Object.keys(committed)[0] as string;

  function run(
    baseline: unknown | string,
    ...args: string[]
  ): { status: number | null; stderr: string; stdout: string; file: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "complexity-ratchet-"));
    const file = join(dir, "baseline.json");
    writeFileSync(file, typeof baseline === "string" ? baseline : JSON.stringify(baseline));
    const r = spawnSync(process.execPath, [CLI, "--baseline", file, ...args], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    return { status: r.status, stderr: r.stderr, stdout: r.stdout, file, dir };
  }

  it("exits 1 when the baseline is lower than the tree", () => {
    const tampered = { ...committed };
    delete tampered[first];
    const r = run(tampered);
    try {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(first);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("exits 1 on an improvement and tells to run lint:complexity:update", () => {
    const loose = { ...committed, [first]: { values: [...(committed[first]?.values ?? []), 10] } };
    const r = run(loose);
    try {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("pnpm lint:complexity:update");
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses --update after an increase and leaves the baseline unchanged", () => {
    const tampered = { ...committed };
    delete tampered[first];
    const before = JSON.stringify(tampered);
    const r = run(before, "--update");
    try {
      expect(r.status).toBe(1);
      expect(readFileSync(r.file, "utf8")).toBe(before);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("accepts --update --allow-increase", () => {
    const tampered = { ...committed };
    delete tampered[first];
    const r = run(JSON.stringify(tampered), "--update", "--allow-increase");
    try {
      expect(r.status).toBe(0);
      const written = JSON.parse(readFileSync(r.file, "utf8")) as Record<string, Entry>;
      expect(written[first]).toEqual(committed[first]);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("exits 2 on a corrupt baseline", () => {
    const r = run("{ not json");
    const shape = run({ "a.ts": { count: 1, max: 12 } });
    try {
      expect(r.status).toBe(2);
      expect(shape.status).toBe(2);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
      rmSync(shape.dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps packages/core, ml, database and cli at zero (no baseline entry)", () => {
    const zero = /^(packages\/(core|ml|database)|apps\/cli)\//;
    expect(Object.keys(committed).filter((f) => zero.test(f))).toEqual([]);
  });
});
