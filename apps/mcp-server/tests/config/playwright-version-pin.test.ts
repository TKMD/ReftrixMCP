// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * `@playwright/test` と runner の `playwright` の版が一致することを確かめる（tracked-issues/testing.md §55、SEC L-3）。
 * 版が違うと `test.describe()` が「two different versions of @playwright/test」で失敗し、suite が 0 件になる。
 * Checks that `@playwright/test` matches the runner `playwright` (§55, SEC L-3): a mismatch makes
 * `test.describe()` fail with "two different versions of @playwright/test" and the suite lists 0 tests.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPackageJson(relative: string): PackageJson {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8")
  ) as PackageJson;
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

describe("Playwright version pin (§55)", () => {
  const pkg = readPackageJson("../../package.json");
  const root = readPackageJson("../../../../package.json");
  const runner = pkg.dependencies?.["playwright"];
  const testRunner = pkg.devDependencies?.["@playwright/test"];

  it("pins both packages to an exact version", () => {
    expect(runner).toMatch(EXACT_VERSION);
    expect(testRunner).toMatch(EXACT_VERSION);
  });

  it("keeps @playwright/test at the same version as playwright", () => {
    expect(testRunner).toBe(runner);
  });

  it("keeps the root playwright pin at the same version", () => {
    expect(root.devDependencies?.["playwright"]).toBe(runner);
  });
});
