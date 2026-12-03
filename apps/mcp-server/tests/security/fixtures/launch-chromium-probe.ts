// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Child process for inv-sec-chromium-sandbox-003.test.ts: launches Chromium through the wrapper
 * and prints one JSON line. Run as (mapped) root in a user namespace, where the sandbox cannot start.
 */
import { launchChromium } from "../../../src/utils/launch-chromium";

async function main(): Promise<void> {
  try {
    const browser = await launchChromium({ headless: true });
    await browser.close();
    process.stdout.write(`${JSON.stringify({ launched: true })}\n`);
  } catch (error) {
    const e = error as Error;
    process.stdout.write(
      `${JSON.stringify({ launched: false, name: e.name, message: e.message })}\n`
    );
  }
  process.exit(0);
}

void main();
