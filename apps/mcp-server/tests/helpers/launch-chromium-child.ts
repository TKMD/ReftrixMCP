// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Child-process script for the "full build is missing" test: launches the given build with whatever
 * PLAYWRIGHT_BROWSERS_PATH the parent set (an empty directory) and prints the outcome as one JSON line.
 * 「full 版が無い」テストの子プロセス用: 親が設定した PLAYWRIGHT_BROWSERS_PATH（空の dir）で起動し、結果を JSON 1 行で出す。
 *
 * @module tests/helpers/launch-chromium-child
 */
import { launchChromium } from "../../src/utils/launch-chromium";

const build = process.argv[2] === "full" ? "full" : "headless-shell";

launchChromium({ headless: true }, build).then(
  async (browser) => {
    await browser.close();
    process.stdout.write(JSON.stringify({ launched: true }) + "\n");
    process.exit(0);
  },
  (error: unknown) => {
    const e = error as Error & { cause?: unknown };
    process.stdout.write(
      JSON.stringify({
        launched: false,
        name: e.name,
        message: e.message,
        hasCause: e.cause !== undefined,
      }) + "\n"
    );
    process.exit(0);
  }
);
