// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Regression domain: none (test infrastructure, CO-R2-98)
 *
 * The warm-up decision is tested with fakes: nothing here downloads or loads a model.
 */
import { describe, it, expect, vi } from "vitest";

import {
  DOWNLOAD_NOTICE,
  EXPECTED_MODEL_SIZE_BYTES,
  NO_DOWNLOAD_ENV,
  ensureModelCached,
} from "./support/model-cache-warmup";
import { modelFilePath } from "./support/model-cache-path";

const FILE = "/cache/m/onnx/model.onnx";
const FULL = EXPECTED_MODEL_SIZE_BYTES;

describe("ensureModelCached (CO-R2-98)", () => {
  it("does nothing when the model file is cached with the expected size", async () => {
    const loadModel = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();

    const result = await ensureModelCached({
      modelFilePath: FILE,
      fileSize: () => FULL,
      loadModel,
      log,
    });

    expect(result).toBe("warm");
    expect(loadModel).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("announces the download, then loads the model exactly once when the file is missing", async () => {
    const order: string[] = [];
    const loadModel = vi.fn(async () => {
      order.push("load");
    });

    const result = await ensureModelCached({
      modelFilePath: FILE,
      fileSize: () => null,
      loadModel,
      log: (m) => order.push(m),
    });

    expect(result).toBe("loaded");
    expect(loadModel).toHaveBeenCalledTimes(1);
    expect(order).toEqual([DOWNLOAD_NOTICE, "load"]);
    expect(DOWNLOAD_NOTICE).toBe("[ml globalSetup] model not cached; downloading ~1.1GB from HF");
  });

  it("fails fast on a cold cache when downloads are forbidden, without loading", async () => {
    const loadModel = vi.fn();

    await expect(
      ensureModelCached({ modelFilePath: FILE, fileSize: () => null, loadModel, noDownload: true })
    ).rejects.toThrow(new RegExp(`${NO_DOWNLOAD_ENV}=1`));
    expect(loadModel).not.toHaveBeenCalled();
  });

  it("noDownload does not affect a warm cache", async () => {
    await expect(
      ensureModelCached({
        modelFilePath: FILE,
        fileSize: () => FULL,
        loadModel: vi.fn(),
        noDownload: true,
      })
    ).resolves.toBe("warm");
  });

  it.each([0, 1, FULL - 1, FULL + 1])(
    "reports a %i-byte file as corrupt and neither loads nor deletes it",
    async (size) => {
      const loadModel = vi.fn();

      await expect(
        ensureModelCached({ modelFilePath: FILE, fileSize: () => size, loadModel })
      ).rejects.toThrow(/corrupt.*not deleted/s);
      expect(loadModel).not.toHaveBeenCalled();
    }
  );

  it("checks the exact file path it was given", async () => {
    const fileSize = vi.fn().mockReturnValue(FULL);

    await ensureModelCached({ modelFilePath: FILE, fileSize, loadModel: vi.fn() });

    expect(fileSize).toHaveBeenCalledWith(FILE);
  });

  it("propagates a load failure so the run stops before the workers start", async () => {
    await expect(
      ensureModelCached({
        modelFilePath: FILE,
        fileSize: () => null,
        loadModel: () => Promise.reject(new Error("download failed")),
        log: vi.fn(),
      })
    ).rejects.toThrow("download failed");
  });

  it("returns only after the load promise settles (workers must not start earlier)", async () => {
    const order: string[] = [];

    await ensureModelCached({
      modelFilePath: FILE,
      fileSize: () => null,
      log: vi.fn(),
      loadModel: async () => {
        await Promise.resolve();
        order.push("loaded");
      },
    });
    order.push("returned");

    expect(order).toEqual(["loaded", "returned"]);
  });
});

describe("modelFilePath", () => {
  it("is <cacheDir>/Xenova/multilingual-e5-base/onnx/model.onnx", () => {
    expect(modelFilePath("/c")).toBe("/c/Xenova/multilingual-e5-base/onnx/model.onnx");
  });
});
