// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-ML-TRANSFORMERS-SHARP-DECLARED-RANGE-001
 *
 * `@reftrixmcp/ml` を npm で入れた利用者に、脆弱な sharp (0.35.5 未満。GHSA-f88m-g3jw-g9cj /
 * GHSA-rgj7-g3m4-5g8c / GHSA-wq5f-xc86-pv6w) が届かないことを、ml の **宣言レンジ** で守る。
 * root の `pnpm.overrides.sharp` はこの monorepo の install にしか効かず、npm 利用者には届かない。
 * 利用者に届くのは ml が宣言するレンジと、そこから辿れる依存の宣言レンジだけである。
 *
 * Guards, through ml's **declared ranges**, that npm users of `@reftrixmcp/ml` cannot receive a
 * vulnerable sharp (< 0.35.5). The root `pnpm.overrides.sharp` only affects installs inside this
 * monorepo; npm users only see the ranges ml declares and the ranges of what those resolve to.
 *
 * ## 4 leg / The four legs
 *
 * | leg | 対象 / target | 契約 / contract |
 * | --- | --- | --- |
 * | (a) | `packages/ml` の `@huggingface/transformers` 宣言 | 契約表のうち、sharp レンジが 0.35.4 未満を admit する transformers 版を 1 つも admit しない |
 * | (b) | install 済み transformers の manifest | 版が契約表にあり、宣言 sharp レンジが契約表と一致し、0.35.4 未満を admit しない |
 * | (c) | `packages/ml` の `sharp` 直接宣言 | floor >= 0.35.5 で、0.35.5 未満を 1 つも admit しない |
 * | (d) | transformers 宣言の形と ORT の版合わせ | ml の transformers 宣言は `~` か完全一致（将来の minor が別の `onnxruntime-node` を固定しても npm 利用者に届かない）。install 済み transformers の `onnxruntime-node` と、ml / mcp-server の `onnxruntime-node` 宣言が完全一致する（2 つの ORT が同じ process に載ると V8 FATAL、ADR-0014 Amendment 1） |
 *
 * leg (c) が残余を塞ぐ。transformers 4.3.x の `^0.35.4` は 0.35.4 (GHSA-wq5f の対象) を admit する。
 * ml が `sharp: ^0.35.5` を直接宣言すると、npm は同じ sharp を ml と transformers の双方が満たす
 * 1 つの版 (>= 0.35.5) に dedupe する。0.35.4 は ml の edge を満たさないので置けない。
 * Leg (c) closes the residual: transformers 4.3.x declares `^0.35.4`, which admits 0.35.4
 * (affected by GHSA-wq5f). With ml declaring `sharp: ^0.35.5` directly, npm has to place one
 * sharp that satisfies both edges (>= 0.35.5); 0.35.4 cannot satisfy ml's edge.
 *
 * ## 契約表 / The contract table
 *
 * `TRANSFORMERS_SHARP_RANGES` は `npm view @huggingface/transformers@<v> dependencies.sharp`
 * (2026-11-09 取得) の写し。3.x はすべて `^0.33.5` か `^0.34.1`、4.0.0〜4.2.0 は `^0.34.5`、
 * 4.3.0〜4.3.2 は `^0.35.4`。leg (b) が install 済みの版の manifest と照合するため、表が実物と
 * ずれると RED になる。表に無い新しい版へ上げた場合も RED になり、npm view の結果を表に足す必要がある。
 * The table copies `npm view ... dependencies.sharp` (retrieved 2026-11-09). Leg (b) checks the
 * installed version's manifest against it, so a table that drifts from reality goes RED, and a
 * bump to a version missing from the table goes RED until its npm view result is added.
 *
 * 既知の限界 / Known limits: `~4.3.2` は将来の 4.3.x patch も admit する。その patch が別の
 * `onnxruntime-node` を完全一致で固定すると、npm 利用者の process に ORT が 2 つ載りうる。
 * leg (d) は repo の install 済みの版しか見ないので、公開後に出た patch は検出できない。
 * 4.3.x の patch で ORT を変えた前例は無いので、この残りの可能性は受容する。sharp については
 * leg (c) の直接宣言が、未知の patch でも ml 側から 0.35.5 未満を排除する。
 * `~4.3.2` still admits future 4.3.x patches. A patch that pinned a different `onnxruntime-node`
 * could put two ORT copies in an npm user's process, and leg (d) only sees the version installed
 * in the repo, so it cannot catch a patch released after publishing. No 4.3.x patch has changed
 * the ORT pin so far, so this residual risk is accepted. For sharp, leg (c) still excludes
 * < 0.35.5 from ml's side even for an unknown patch.
 *
 * 新規依存なし (手書き parser は `../_shared/semver-lockfile`)。実 manifest は変更しない。
 * No new dependency (hand-written parser from `../_shared/semver-lockfile`); real manifests are
 * never mutated — the mutation controls write fixture trees under `os.tmpdir()`.
 *
 * Task: CO-R2-80. Regression domain: large-page.
 */

// INV-ML-TRANSFORMERS-SHARP-DECLARED-RANGE-001

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type SemVer,
  compareVersion,
  formatVersion,
  parseSimpleRange,
  parseVersion,
  rangeAdmits,
  readJson,
  REPO_ROOT,
} from "../_shared/semver-lockfile";

const TRANSFORMERS = "@huggingface/transformers";

/** transformers の sharp レンジが admit してはならない下限 / floor for transformers' sharp range */
const TRANSFORMERS_SHARP_FLOOR: SemVer = { major: 0, minor: 35, patch: 4 };

/** ml の直接宣言の patched floor (GHSA-wq5f-xc86-pv6w は < 0.35.5) / ml's direct floor */
const PATCHED_FLOOR: SemVer = { major: 0, minor: 35, patch: 5 };

/** ml の sharp 宣言が admit してはならない版 / must-not-admit probes for ml's sharp range */
const VULNERABLE_SHARP_PROBES = ["0.33.5", "0.34.1", "0.34.5", "0.35.0", "0.35.3", "0.35.4"];

/**
 * `npm view @huggingface/transformers@<v> dependencies.sharp` の写し (2026-11-09)。
 * Copy of `npm view @huggingface/transformers@<v> dependencies.sharp` (2026-11-09).
 */
const TRANSFORMERS_SHARP_RANGES: Readonly<Record<string, string>> = {
  "3.0.0": "^0.33.5",
  "3.8.1": "^0.34.1",
  "4.0.0": "^0.34.5",
  "4.0.1": "^0.34.5",
  "4.1.0": "^0.34.5",
  "4.2.0": "^0.34.5",
  "4.3.0": "^0.35.4",
  "4.3.1": "^0.35.4",
  "4.3.2": "^0.35.4",
};

/** sharp レンジが 0.35.4 未満を admit するか (floor が下回るか、解釈不能なら true) */
function sharpRangeAdmitsBelowFloor(range: string): boolean {
  const spec = parseSimpleRange(range);
  return spec === null || compareVersion(spec.floor, TRANSFORMERS_SHARP_FLOOR) < 0;
}

function mlManifest(repoRoot: string): Record<string, unknown> {
  return readJson(join(repoRoot, "packages", "ml", "package.json"));
}

/** leg (a): ml の transformers 宣言が、危険な transformers 版を admit しない */
function checkTransformersDeclaredRange(repoRoot: string = REPO_ROOT): string[] {
  const deps = mlManifest(repoRoot).dependencies as Record<string, string> | undefined;
  const declared = deps?.[TRANSFORMERS];
  if (typeof declared !== "string") {
    return [`packages/ml/package.json: dependencies["${TRANSFORMERS}"] が宣言されていない`];
  }
  const spec = parseSimpleRange(declared);
  if (spec === null) {
    return [
      `packages/ml/package.json: ${TRANSFORMERS} レンジ "${declared}" は本 guard の対応形 (^ / ~ / >= / 完全一致) ではない`,
    ];
  }
  const violations: string[] = [];
  for (const [version, sharpRange] of Object.entries(TRANSFORMERS_SHARP_RANGES)) {
    const parsed = parseVersion(version);
    if (parsed === null) {
      violations.push(`契約表の版 "${version}" を解釈できない`);
      continue;
    }
    if (rangeAdmits(spec, parsed) && sharpRangeAdmitsBelowFloor(sharpRange)) {
      violations.push(
        `packages/ml/package.json: ${TRANSFORMERS} レンジ "${declared}" が ${version} を admit し、その sharp レンジ "${sharpRange}" は ${formatVersion(TRANSFORMERS_SHARP_FLOOR)} 未満を admit する`
      );
    }
  }
  return violations;
}

/** leg (b): install 済み transformers の manifest が契約表と一致し、安全なレンジを宣言する */
function checkInstalledTransformersManifest(repoRoot: string = REPO_ROOT): string[] {
  const path = join(repoRoot, "packages", "ml", "node_modules", "@huggingface", "transformers");
  const manifest = readJson(join(path, "package.json"));
  const version = manifest.version;
  const sharpRange = (manifest.dependencies as Record<string, string> | undefined)?.sharp;
  if (typeof version !== "string" || typeof sharpRange !== "string") {
    return [
      `install 済み ${TRANSFORMERS} の manifest から version / dependencies.sharp を読めない`,
    ];
  }
  const violations: string[] = [];
  const expected = TRANSFORMERS_SHARP_RANGES[version];
  if (expected === undefined) {
    violations.push(
      `install 済み ${TRANSFORMERS}@${version} が契約表に無い (npm view の結果を TRANSFORMERS_SHARP_RANGES に足す)`
    );
  } else if (expected !== sharpRange) {
    violations.push(
      `${TRANSFORMERS}@${version} の宣言 sharp レンジ "${sharpRange}" が契約表 "${expected}" と一致しない`
    );
  }
  if (sharpRangeAdmitsBelowFloor(sharpRange)) {
    violations.push(
      `${TRANSFORMERS}@${version} の sharp レンジ "${sharpRange}" が ${formatVersion(TRANSFORMERS_SHARP_FLOOR)} 未満を admit する`
    );
  }
  return violations;
}

/** leg (c): ml の sharp 直接宣言 */
function checkMlDirectSharp(repoRoot: string = REPO_ROOT): string[] {
  const deps = mlManifest(repoRoot).dependencies as Record<string, string> | undefined;
  const declared = deps?.sharp;
  if (typeof declared !== "string") {
    return ["packages/ml/package.json: dependencies.sharp が宣言されていない"];
  }
  const spec = parseSimpleRange(declared);
  if (spec === null) {
    return [`packages/ml/package.json: sharp レンジ "${declared}" は本 guard の対応形ではない`];
  }
  const violations: string[] = [];
  if (compareVersion(spec.floor, PATCHED_FLOOR) < 0) {
    violations.push(
      `packages/ml/package.json: sharp レンジ "${declared}" の floor が ${formatVersion(PATCHED_FLOOR)} 未満`
    );
  }
  for (const probe of VULNERABLE_SHARP_PROBES) {
    const parsed = parseVersion(probe);
    if (parsed !== null && rangeAdmits(spec, parsed)) {
      violations.push(
        `packages/ml/package.json: sharp レンジ "${declared}" が脆弱版 ${probe} を admit する`
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// mutation control 用 fixture tree (os.tmpdir、実 repo は不変)

const ORT = "onnxruntime-node";

function declaredOrt(manifest: Record<string, unknown>): string | undefined {
  const opt = manifest.optionalDependencies as Record<string, string> | undefined;
  const deps = manifest.dependencies as Record<string, string> | undefined;
  return opt?.[ORT] ?? deps?.[ORT];
}

/** leg (d): transformers 宣言の形と、onnxruntime-node の版合わせ / declaration shape and ORT pin alignment */
function checkOrtAlignment(repoRoot: string = REPO_ROOT): string[] {
  const violations: string[] = [];
  const ml = mlManifest(repoRoot);
  const declared = (ml.dependencies as Record<string, string> | undefined)?.[TRANSFORMERS];
  if (declared === undefined || !/^(~|=)?\s*\d+\.\d+\.\d+$/.test(declared.trim())) {
    violations.push(
      `ml の ${TRANSFORMERS} 宣言 ${String(declared)} は ~ か完全一致でない (将来の minor の ORT 固定が npm 利用者に届く)`
    );
  }
  const installedPath = join(
    repoRoot,
    "packages",
    "ml",
    "node_modules",
    "@huggingface",
    "transformers"
  );
  const installed = readJson(join(installedPath, "package.json"));
  const pinned = (installed.dependencies as Record<string, string> | undefined)?.[ORT];
  if (pinned === undefined) {
    violations.push(`install 済み ${TRANSFORMERS} の manifest に ${ORT} が無い`);
    return violations;
  }
  const targets: Array<[string, Record<string, unknown>]> = [
    ["packages/ml", ml],
    ["apps/mcp-server", readJson(join(repoRoot, "apps", "mcp-server", "package.json"))],
  ];
  for (const [name, manifest] of targets) {
    const own = declaredOrt(manifest);
    if (own !== pinned) {
      violations.push(
        `${name} の ${ORT} 宣言 ${String(own)} が transformers の固定 ${pinned} と一致しない`
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------

const fixtureRoots: string[] = [];

interface FixtureOptions {
  /** ml の transformers 宣言。`null` で落とす */
  transformers?: string | null;
  /** ml の sharp 宣言。`null` で落とす */
  sharp?: string | null;
  /** install 済み transformers の版と sharp レンジ */
  installed?: { version: string; sharp: string; ort?: string };
  /** ml の onnxruntime-node 宣言 (optional)。`null` で落とす */
  mlOrt?: string | null;
  /** mcp-server の onnxruntime-node 宣言 (optional) */
  serverOrt?: string;
}

function writeFixtureRoot(options: FixtureOptions = {}): string {
  const {
    transformers = "~4.3.2",
    sharp = "^0.35.5",
    installed = { version: "4.3.2", sharp: "^0.35.4", ort: "1.30.0" },
    mlOrt = "1.30.0",
    serverOrt = "1.30.0",
  } = options;
  const root = mkdtempSync(join(tmpdir(), "inv-ml-transformers-sharp-"));
  fixtureRoots.push(root);

  const deps: Record<string, string> = { zod: "^4.6.7" };
  if (transformers !== null) deps[TRANSFORMERS] = transformers;
  if (sharp !== null) deps.sharp = sharp;
  mkdirSync(join(root, "packages", "ml"), { recursive: true });
  writeFileSync(
    join(root, "packages", "ml", "package.json"),
    `${JSON.stringify(
      {
        name: "@reftrixmcp/ml",
        dependencies: deps,
        ...(mlOrt === null ? {} : { optionalDependencies: { [ORT]: mlOrt } }),
      },
      null,
      2
    )}\n`
  );
  mkdirSync(join(root, "apps", "mcp-server"), { recursive: true });
  writeFileSync(
    join(root, "apps", "mcp-server", "package.json"),
    `${JSON.stringify({ name: "@reftrixmcp/mcp-server", optionalDependencies: { [ORT]: serverOrt } }, null, 2)}\n`
  );

  const installedDir = join(root, "packages", "ml", "node_modules", "@huggingface", "transformers");
  mkdirSync(installedDir, { recursive: true });
  writeFileSync(
    join(installedDir, "package.json"),
    `${JSON.stringify({ name: TRANSFORMERS, version: installed.version, dependencies: { sharp: installed.sharp, ...(installed.ort ? { [ORT]: installed.ort } : {}) } }, null, 2)}\n`
  );
  return root;
}

afterAll(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 実 assert / the real asserts
// ---------------------------------------------------------------------------

describe("INV-ML-TRANSFORMERS-SHARP-DECLARED-RANGE-001 (large-page)", () => {
  it("(a) ml の transformers 宣言は、sharp < 0.35.4 を admit する transformers 版を admit しない", () => {
    expect(checkTransformersDeclaredRange()).toEqual([]);
  });

  it("(b) install 済み transformers の宣言 sharp レンジは契約表と一致し、0.35.4 未満を admit しない", () => {
    expect(checkInstalledTransformersManifest()).toEqual([]);
  });

  it("(c) ml は sharp を >= 0.35.5 で直接宣言し、0.35.5 未満を admit しない", () => {
    expect(checkMlDirectSharp()).toEqual([]);
  });

  it("(d) ml の transformers 宣言は ~ か完全一致で、ORT の版が transformers の固定と一致する", () => {
    expect(checkOrtAlignment()).toEqual([]);
  });

  describe("mutation controls (非空虚性 / non-vacuity)", () => {
    it("positive control: 健全な fixture では 4 leg とも違反 0", () => {
      const root = writeFixtureRoot();
      expect(checkTransformersDeclaredRange(root)).toEqual([]);
      expect(checkInstalledTransformersManifest(root)).toEqual([]);
      expect(checkMlDirectSharp(root)).toEqual([]);
      expect(checkOrtAlignment(root)).toEqual([]);
    });

    it("(d) transformers を ^4.3.2 にすると RED (将来の minor が別の ORT を固定しうる)", () => {
      const violations = checkOrtAlignment(writeFixtureRoot({ transformers: "^4.3.2" }));
      expect(violations.some((v) => v.includes("^4.3.2"))).toBe(true);
    });

    it("(d) ml の ORT が transformers の固定と違うと RED", () => {
      const violations = checkOrtAlignment(writeFixtureRoot({ mlOrt: "1.21.0" }));
      expect(violations.some((v) => v.includes("packages/ml") && v.includes("1.21.0"))).toBe(true);
    });

    it("(d) mcp-server の ORT が transformers の固定と違うと RED", () => {
      const violations = checkOrtAlignment(writeFixtureRoot({ serverOrt: "1.31.0" }));
      expect(violations.some((v) => v.includes("apps/mcp-server"))).toBe(true);
    });

    it("(a) transformers ^3.8.1 (sharp ^0.34.1) に戻すと RED", () => {
      const violations = checkTransformersDeclaredRange(
        writeFixtureRoot({ transformers: "^3.8.1" })
      );
      expect(violations.some((v) => v.includes("3.8.1") && v.includes("^0.34.1"))).toBe(true);
    });

    it("(a) transformers ^4.0.0 は 4.0.0〜4.2.0 (sharp ^0.34.5) を admit するので RED", () => {
      const violations = checkTransformersDeclaredRange(
        writeFixtureRoot({ transformers: "^4.0.0" })
      );
      expect(violations.some((v) => v.includes("4.2.0"))).toBe(true);
      expect(violations.some((v) => v.includes("4.3.0"))).toBe(false);
    });

    it("(a) transformers 宣言の欠落・未対応形は RED", () => {
      expect(checkTransformersDeclaredRange(writeFixtureRoot({ transformers: null })).length).toBe(
        1
      );
      expect(checkTransformersDeclaredRange(writeFixtureRoot({ transformers: "*" })).length).toBe(
        1
      );
    });

    it("(b) 契約表に無い版が install されていると RED", () => {
      const root = writeFixtureRoot({ installed: { version: "4.4.0", sharp: "^0.35.5" } });
      expect(checkInstalledTransformersManifest(root).some((v) => v.includes("契約表に無い"))).toBe(
        true
      );
    });

    it("(b) manifest の sharp レンジが契約表と違うと RED", () => {
      const root = writeFixtureRoot({ installed: { version: "4.3.2", sharp: "^0.34.5" } });
      const violations = checkInstalledTransformersManifest(root);
      expect(violations.some((v) => v.includes("一致しない"))).toBe(true);
      expect(violations.some((v) => v.includes("未満を admit"))).toBe(true);
    });

    it("(c) ml の sharp 直接宣言が無いと RED", () => {
      expect(checkMlDirectSharp(writeFixtureRoot({ sharp: null })).length).toBe(1);
    });

    it("(c) ml の sharp ^0.35.4 は 0.35.4 を admit するので RED (transformers の残余と同じ)", () => {
      const violations = checkMlDirectSharp(writeFixtureRoot({ sharp: "^0.35.4" }));
      expect(violations.some((v) => v.includes("0.35.4") && v.includes("admit"))).toBe(true);
    });

    it("(c) ml の sharp >=0.34.0 は floor 不足で RED", () => {
      expect(checkMlDirectSharp(writeFixtureRoot({ sharp: ">=0.34.0" })).length).toBeGreaterThan(0);
    });
  });
});
