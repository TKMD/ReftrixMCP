// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * vitest globalSetup (CO-R2-98): runs once in the main process, before the fork workers start.
 * See model-cache-warmup.ts for the race this closes and for what a cold cache does.
 */
import * as fs from "node:fs";

import { NO_DOWNLOAD_ENV, ensureModelCached } from "./model-cache-warmup";
import { MODEL_ID, modelFilePath } from "./model-cache-path";

export default async function setup(): Promise<void> {
  const { env, pipeline } = await import("@huggingface/transformers");
  const cacheDir = env.cacheDir;
  if (typeof cacheDir !== "string") return;

  await ensureModelCached({
    modelFilePath: modelFilePath(cacheDir),
    fileSize: (p) => (fs.existsSync(p) ? fs.statSync(p).size : null),
    noDownload: process.env[NO_DOWNLOAD_ENV] === "1",
    loadModel: async () => {
      const extractor = await pipeline("feature-extraction", MODEL_ID);
      await extractor.dispose();
    },
  });
}
