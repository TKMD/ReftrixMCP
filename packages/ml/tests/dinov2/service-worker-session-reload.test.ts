// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * DINOv2Service (worker thread): the session comes back after dispose().
 *
 * `dispose()` releases the ONNX session inside the worker thread but keeps the
 * thread. `initialize()` used to return on `workerReady` without sending `init`
 * again, so after `recycle()` or the dynamic-fallback dispose / re-init every
 * inference failed with "DINOv2 session not initialized" (2026-11-09; sections
 * were left without a vision embedding and the page stayed `in_progress`).
 *
 * The mock worker keeps session state like `worker-thread.ts`: `infer` fails
 * while no session is loaded.
 *
 * dispose 後に initialize / recycle するとセッションが戻ることを、セッション状態を
 * 持つ偽の worker で確かめる。
 */
import type * as NodeEvents from "node:events";
import type * as NodeUrl from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { SessionWorker, workers, behavior } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: Emitter } = require("node:events") as typeof NodeEvents;
  const created: Array<{ initCount: number; hasSession: boolean }> = [];
  // Next init: answer with an error, or crash the thread (exit code 1).
  const next = { initError: false, initCrash: false };
  class Mock extends Emitter {
    state = { initCount: 0, hasSession: false };
    constructor() {
      super();
      created.push(this.state);
    }
    postMessage(msg: unknown): void {
      const m = msg as { type: string; requestId: string };
      setImmediate(() => {
        if (m.type === "init" && next.initCrash) {
          next.initCrash = false;
          this.emit("exit", 1);
        } else if (m.type === "init" && next.initError) {
          next.initError = false;
          this.emit("message", {
            type: "error",
            requestId: m.requestId,
            error: "load failed",
            originalType: "init",
          });
        } else if (m.type === "init") {
          this.state.initCount++;
          this.state.hasSession = true;
          this.emit("message", {
            type: "init",
            requestId: m.requestId,
            success: true,
            loadTimeMs: 1,
          });
        } else if (m.type === "dispose") {
          this.state.hasSession = false;
          this.emit("message", { type: "dispose", requestId: m.requestId, success: true });
        } else if (m.type === "infer") {
          if (!this.state.hasSession) {
            this.emit("message", {
              type: "error",
              requestId: m.requestId,
              error: "DINOv2 session not initialized",
              originalType: "infer",
            });
          } else {
            this.emit("message", {
              type: "infer",
              requestId: m.requestId,
              success: true,
              embedding: Array.from({ length: 768 }, () => 0.01),
              inferenceTimeMs: 1,
            });
          }
        }
      });
    }
    async terminate(): Promise<number> {
      return 0;
    }
  }
  return { SessionWorker: Mock, workers: created, behavior: next };
});

vi.mock("node:worker_threads", () => ({ Worker: SessionWorker }));
vi.mock("node:url", async (orig) => ({
  ...(await orig<typeof NodeUrl>()),
  fileURLToPath: (): string => "/fake/path/service.js",
}));

import { DINOv2Service } from "../../src/dinov2/service.js";

describe("DINOv2Service worker thread: session reload after dispose", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    workers.length = 0;
    behavior.initError = false;
    behavior.initCrash = false;
    delete process.env.VITEST;
    delete process.env.VITEST_WORKER_ID;
    process.env.DINOV2_WORKER_THREAD = "true";
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  function newService(): DINOv2Service {
    const svc = new DINOv2Service({ modelPath: "/tmp/test.onnx" });
    process.env = { ...saved }; // the mode is fixed at construction
    expect(svc.isUsingWorkerThread()).toBe(true);
    return svc;
  }

  const image = Buffer.alloc(224 * 224 * 3, 128);

  it("dispose() then initialize() sends init again and inference works", async () => {
    const svc = newService();
    await svc.initialize();
    await svc.dispose();
    await svc.initialize();

    await expect(svc.generateEmbedding(image)).resolves.toHaveLength(768);
    expect(workers).toHaveLength(1); // same thread, no respawn
    expect(workers[0]!.initCount).toBe(2);
    await svc.terminate();
  });

  it("recycle() keeps inference working", async () => {
    const svc = newService();
    await svc.initialize();
    await svc.generateEmbedding(image);
    await svc.recycle();

    await expect(svc.generateEmbedding(image)).resolves.toHaveLength(768);
    expect(workers[0]!.initCount).toBe(2);
    await svc.terminate();
  });

  it("concurrent initialize() after dispose sends a single init", async () => {
    const svc = newService();
    await svc.initialize();
    await svc.dispose();
    await Promise.all([svc.initialize(), svc.initialize(), svc.generateEmbedding(image)]);

    expect(workers[0]!.initCount).toBe(2);
    await svc.terminate();
  });

  it("a reload that fails is retried on the next initialize()", async () => {
    const svc = newService();
    await svc.initialize();
    await svc.dispose();
    behavior.initError = true;
    await expect(svc.initialize()).rejects.toThrow(/re-initialize/);
    await svc.initialize();

    await expect(svc.generateEmbedding(image)).resolves.toHaveLength(768);
    expect(workers).toHaveLength(1);
    await svc.terminate();
  });

  it("a crash during reload respawns a fresh thread on the next call", async () => {
    const svc = newService();
    await svc.initialize();
    await svc.dispose();
    behavior.initCrash = true;
    await expect(svc.initialize()).rejects.toThrow();

    // The crash cooldown (3 s) applies before the respawn.
    await expect(svc.generateEmbedding(image)).resolves.toHaveLength(768);
    expect(workers).toHaveLength(2);
    expect(workers[1]!.hasSession).toBe(true);
    await svc.terminate();
  }, 15_000);
});
