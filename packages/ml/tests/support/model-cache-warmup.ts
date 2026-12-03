// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CO-R2-98: cold model cache warm-up for the vitest run.
 *
 * @huggingface/transformers 3.8.1 writes a downloaded model file straight to its final path, and a
 * reader treats "the file exists" as a hit. With an empty cache, the fork workers (maxWorkers 3)
 * download at the same time, and one reads a half-written file ("Protobuf parsing failed").
 *
 * Fix: before any fork worker starts, ONE process makes sure the model is in the cache.
 *  - warm cache (file exists with the expected size): nothing is loaded. (The global setup still
 *    imports @huggingface/transformers to find `env.cacheDir`.)
 *  - cold cache: the model is downloaded once (~1.1GB) after a notice on stderr, unless
 *    REFTRIX_ML_TEST_NO_DOWNLOAD=1, which fails fast instead.
 *  - a file with the wrong size is reported as corrupt and is never deleted here
 *    (repair: `packages/ml/scripts/repair-e5-cache.ts --repair`).
 *
 * This module takes its I/O as arguments so the decision logic is unit tested with fakes.
 */

/** Size of `onnx/model.onnx` (HF `x-linked-size`); same value as EXPECTED_SIZE_BYTES in scripts/repair-e5-cache.ts. */
export const EXPECTED_MODEL_SIZE_BYTES = 1_110_059_084;

export const NO_DOWNLOAD_ENV = "REFTRIX_ML_TEST_NO_DOWNLOAD";

export const DOWNLOAD_NOTICE = "[ml globalSetup] model not cached; downloading ~1.1GB from HF";

export interface WarmupDeps {
  /** Absolute path of the model file the tests read (the file that can be half written). */
  modelFilePath: string;
  /** Size in bytes of the file, or null when it does not exist. */
  fileSize: (filePath: string) => number | null;
  /** Loads the model once, which fills the cache. Must resolve only when the files are complete. */
  loadModel: () => Promise<void>;
  /** true = never download: a cold cache is an error (REFTRIX_ML_TEST_NO_DOWNLOAD=1). */
  noDownload?: boolean;
  /** Notice sink (stderr). */
  log?: (message: string) => void;
  /** Expected size; defaults to EXPECTED_MODEL_SIZE_BYTES. */
  expectedSize?: number;
}

export type WarmupResult = "warm" | "loaded";

/** Loads the model once when it is not cached yet. A failure is thrown (fail loud, early). */
export async function ensureModelCached(deps: WarmupDeps): Promise<WarmupResult> {
  const expected = deps.expectedSize ?? EXPECTED_MODEL_SIZE_BYTES;
  const size = deps.fileSize(deps.modelFilePath);

  if (size !== null) {
    if (size === expected) return "warm";
    throw new Error(
      `[ml globalSetup] cached model is corrupt (size ${size}, expected ${expected}): ${deps.modelFilePath}. ` +
        "It was not deleted. Repair: pnpm dlx tsx packages/ml/scripts/repair-e5-cache.ts --repair"
    );
  }

  if (deps.noDownload) {
    throw new Error(
      `[ml globalSetup] model not cached and ${NO_DOWNLOAD_ENV}=1 forbids a download: ${deps.modelFilePath}`
    );
  }

  (deps.log ?? ((m: string) => console.error(m)))(DOWNLOAD_NOTICE);
  await deps.loadModel();
  return "loaded";
}
