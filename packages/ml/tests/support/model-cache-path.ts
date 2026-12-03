// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

import * as path from "node:path";

export const MODEL_ID = "Xenova/multilingual-e5-base";

/** Where transformers keeps `onnx/model.onnx` for MODEL_ID, given its `env.cacheDir`. */
export function modelFilePath(cacheDir: string): string {
  return path.join(cacheDir, MODEL_ID, "onnx", "model.onnx");
}
