// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * JS アニメーション検出は Phase 2 の締め切りの信号で止まる。abort された後はパターンも Embedding も
 * 保存せず、context（専用ブラウザならブラウザも）を閉じる（internal task 01a20e04 L-1a）。
 *
 * The JS animation detection stops on the Phase 2 deadline signal: once aborted it saves no pattern
 * and no embedding, and closes the context (and a dedicated browser) (internal task 01a20e04 L-1a).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { launchMock, newContextMock, detectMock, generateBatch } = vi.hoisted(() => ({
  launchMock: vi.fn(),
  newContextMock: vi.fn(),
  detectMock: vi.fn(),
  generateBatch: vi.fn(),
}));

vi.mock("../../../../../src/utils/launch-chromium", () => ({ launchChromium: launchMock }));
vi.mock("../../../../../src/services/shared-browser-manager", () => ({
  newLeasedContext: newContextMock,
}));
vi.mock("../../../../../src/utils/browser-user-agent", () => ({ browserUserAgent: () => "ua" }));
vi.mock("../../../../../src/services/motion/live-motion-capture", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  installLiveMotionHook: vi.fn(async () => undefined),
}));
vi.mock("../../../../../src/tools/motion/di-factories", () => ({
  getJSAnimationDetectorService: vi.fn(() => ({
    detect: detectMock,
    cleanup: vi.fn(async () => undefined),
  })),
}));
vi.mock(
  "../../../../../src/services/motion/js-animation-embedding.service",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    createJSAnimationEmbeddingService: vi.fn(() => ({ generateBatchEmbeddings: generateBatch })),
  })
);
vi.mock("../../../../../src/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  isDevelopment: () => false,
}));

import { executeJSAnimationMode } from "../../../../../src/tools/page/handlers/js-animation-handler";
import { logger } from "../../../../../src/utils/logger";

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

function cdpAnimation(id: string): Record<string, unknown> {
  return {
    id,
    name: `fade-${id}`,
    pausedState: false,
    playState: "running",
    playbackRate: 1,
    startTime: 0,
    currentTime: 0,
    type: "CSSAnimation",
    source: { duration: 1000, delay: 0, iterations: 1, direction: "normal", easing: "ease" },
  };
}

function detection(count: number): Record<string, unknown> {
  return {
    cdpAnimations: Array.from({ length: count }, (_, i) => cdpAnimation(`a${i}`)),
    webAnimations: [],
    libraries: {
      gsap: { detected: false },
      framerMotion: { detected: false },
      anime: { detected: false },
      three: { detected: false },
      lottie: { detected: false },
    },
    detectionTimeMs: 1,
    totalDetected: count,
  };
}

/** パターンの保存と Embedding の保存を数えるだけの prisma / A prisma that only counts the saves */
function fakePrisma(onTransaction: () => void = () => undefined): {
  prisma: Record<string, unknown>;
  transaction: ReturnType<typeof vi.fn>;
  insertEmbedding: ReturnType<typeof vi.fn>;
} {
  const tx = {
    jSAnimationPattern: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async (args: { data: unknown[] }) => ({ count: args.data.length })),
    },
  };
  const transaction = vi.fn(async (fn: (t: typeof tx) => Promise<number>) => {
    const count = await fn(tx);
    onTransaction();
    return count;
  });
  const insertEmbedding = vi.fn(async () => 1);
  return {
    prisma: {
      $transaction: transaction,
      $executeRawUnsafe: insertEmbedding,
      jSAnimationPattern: {
        findMany: vi.fn(async () => [
          { id: "11111111-1111-4111-8111-111111111111" },
          { id: "22222222-2222-4222-8222-222222222222" },
        ]),
      },
    },
    transaction,
    insertEmbedding,
  };
}

function embeddings(count: number): unknown[] {
  return Array.from({ length: count }, () => ({
    embedding: [0.1, 0.2],
    textRepresentation: "text",
    modelVersion: "e5",
  }));
}

interface FakeContext {
  context: { newPage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
  goto: ReturnType<typeof vi.fn>;
}

/** goto は context が閉じられるまで返らない（hang するページ）/ goto hangs until the context closes */
function hangingContext(): FakeContext {
  let rejectGoto: (e: Error) => void = () => undefined;
  const goto = vi.fn(() => new Promise((_, reject) => (rejectGoto = reject)));
  const page = { goto, waitForTimeout: vi.fn(async () => undefined), close: vi.fn() };
  const context = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => rejectGoto(new Error("context closed"))),
  };
  return { context, goto };
}

function readyContext(): FakeContext {
  const goto = vi.fn(async () => null);
  const page = { goto, waitForTimeout: vi.fn(async () => undefined), close: vi.fn() };
  return {
    context: { newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) },
    goto,
  };
}

const sharedBrowser = { close: vi.fn(async () => undefined) };

describe("JS animation detection on abort", () => {
  beforeEach(() => {
    launchMock.mockReset();
    newContextMock.mockReset();
    detectMock.mockReset();
    generateBatch.mockReset();
    sharedBrowser.close.mockClear();
    vi.mocked(logger.warn).mockClear();
  });

  it("saves no pattern or embedding when aborted during detection", async () => {
    const { context } = readyContext();
    newContextMock.mockResolvedValue(context);
    const ac = new AbortController();
    detectMock.mockImplementation(async () => {
      ac.abort();
      return detection(2);
    });
    const db = fakePrisma();
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      ac.signal
    );
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.insertEmbedding).not.toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
    expect(result.savedPatternCount).toBeUndefined();
    expect(context.close).toHaveBeenCalled();
    expect(sharedBrowser.close).not.toHaveBeenCalled();
  });

  it("generates no embedding when aborted right after the pattern save", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const ac = new AbortController();
    const db = fakePrisma(() => ac.abort());
    generateBatch.mockResolvedValue(embeddings(2));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      ac.signal
    );
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(generateBatch).not.toHaveBeenCalled();
    expect(db.insertEmbedding).not.toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
  });

  it("stops inserting embeddings once aborted mid-loop", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const ac = new AbortController();
    const db = fakePrisma();
    db.insertEmbedding.mockImplementation(async () => {
      ac.abort();
      return 1;
    });
    generateBatch.mockResolvedValue(embeddings(2));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      ac.signal
    );
    expect(db.insertEmbedding).toHaveBeenCalledTimes(1);
    expect(result.js_animation_error).toBeDefined();
  });

  it("saves the patterns and every embedding when not aborted", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const db = fakePrisma();
    generateBatch.mockResolvedValue(embeddings(2));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      new AbortController().signal
    );
    expect(result.js_animation_error).toBeUndefined();
    expect(result.savedPatternCount).toBe(2);
    expect(db.insertEmbedding).toHaveBeenCalledTimes(2);
  });

  it("closes the context (not the shared browser) when aborted while the page hangs", async () => {
    const { context } = hangingContext();
    newContextMock.mockResolvedValue(context);
    const ac = new AbortController();
    const pending = executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      sharedBrowser as never,
      ac.signal
    );
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    const result = await pending;
    expect(context.close).toHaveBeenCalled();
    expect(sharedBrowser.close).not.toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
    expect(detectMock).not.toHaveBeenCalled();
  }, 5_000);

  it("closes a dedicated browser when aborted while the page hangs", async () => {
    const { context } = hangingContext();
    newContextMock.mockResolvedValue(context);
    const dedicated = { close: vi.fn(async () => undefined) };
    launchMock.mockResolvedValue(dedicated);
    const ac = new AbortController();
    const pending = executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      undefined,
      ac.signal
    );
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    const result = await pending;
    expect(dedicated.close).toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
  }, 5_000);

  it("opens nothing for an already-aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      undefined,
      ac.signal
    );
    expect(launchMock).not.toHaveBeenCalled();
    expect(newContextMock).not.toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
  });

  // 中断は保存の失敗として記録しない（internal task 01a20e04、#347 の TDA L-2）
  // An abort is not logged as a save failure (internal task 01a20e04, #347 TDA L-2)
  it("reports an abort right after the pattern save as an abort, not a DB save failure", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const ac = new AbortController();
    const db = fakePrisma(() => ac.abort());
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      ac.signal
    );
    const messages = vi.mocked(logger.warn).mock.calls.map((c) => c[0]);
    expect(messages).not.toContain(
      "[js-animation-handler] Failed to save patterns to DB, continuing"
    );
    expect(result.embedding_error).toBeUndefined();
    expect(result.js_animation_error?.code).toBe("JS_ANIMATION_ABORTED");
  });

  it("reports an abort mid-embedding-loop as an abort, not an embedding failure", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const ac = new AbortController();
    const db = fakePrisma();
    db.insertEmbedding.mockImplementation(async () => {
      ac.abort();
      return 1;
    });
    generateBatch.mockResolvedValue(embeddings(2));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      ac.signal
    );
    const messages = vi.mocked(logger.warn).mock.calls.map((c) => c[0]);
    expect(messages).not.toContain("[js-animation-handler] Failed to generate/save embeddings");
    expect(messages).not.toContain("[js-animation-handler] Embedding generation error");
    expect(messages).not.toContain(
      "[js-animation-handler] Failed to save patterns to DB, continuing"
    );
    expect(result.js_animation_error?.code).toBe("JS_ANIMATION_ABORTED");
  });

  it("still reports a real DB save error as a save failure", async () => {
    newContextMock.mockResolvedValue(readyContext().context);
    detectMock.mockResolvedValue(detection(2));
    const db = fakePrisma();
    db.transaction.mockRejectedValue(new Error("db down"));
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      { prisma: db.prisma as never, webPageId: PAGE_ID, sourceUrl: "https://example.com" },
      sharedBrowser as never,
      new AbortController().signal
    );
    expect(result.js_animation_error).toBeUndefined();
    expect(result.embedding_error?.code).toBe("DB_SAVE_ERROR");
  });

  // 専用ブラウザの起動中の中断と、完了後の中断（#347 の TDA L-4）
  // An abort during a dedicated-browser launch and an abort after completion (#347 TDA L-4)
  it("closes a dedicated browser that finishes launching after the abort, once", async () => {
    const dedicated = { close: vi.fn(async () => undefined) };
    let resolveLaunch: (b: unknown) => void = () => undefined;
    launchMock.mockReturnValue(new Promise((r) => (resolveLaunch = r)));
    const ac = new AbortController();
    const pending = executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      undefined,
      ac.signal
    );
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    expect(dedicated.close).not.toHaveBeenCalled();
    resolveLaunch(dedicated);
    const result = await pending;
    expect(dedicated.close).toHaveBeenCalledTimes(1);
    expect(newContextMock).not.toHaveBeenCalled();
    expect(result.js_animation_error).toBeDefined();
  }, 5_000);

  it("closes nothing on an abort after a normal completion (the listener is removed)", async () => {
    const { context } = readyContext();
    newContextMock.mockResolvedValue(context);
    const dedicated = { close: vi.fn(async () => undefined) };
    launchMock.mockResolvedValue(dedicated);
    detectMock.mockResolvedValue(detection(0));
    const ac = new AbortController();
    const result = await executeJSAnimationMode(
      "https://example.com",
      true,
      undefined,
      undefined,
      undefined,
      ac.signal
    );
    expect(result.js_animation_error).toBeUndefined();
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(dedicated.close).toHaveBeenCalledTimes(1);
    ac.abort();
    await new Promise((r) => setTimeout(r, 0));
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(dedicated.close).toHaveBeenCalledTimes(1);
  });
});
