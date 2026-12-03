// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Phase 0 の動きの記録を `motion_analysis_results`（result_type = 'live_motion_inventory'）に
 * 保存する（ADR-0057 Amendment 1）。1 ページ 1 行で、再解析は置き換え。ページの URL・script の
 * URL・本文は保存しない。保存の失敗はジョブを止めない。
 *
 * Persists the Phase 0 live-motion record into `motion_analysis_results`
 * (result_type = 'live_motion_inventory'; ADR-0057 Amendment 1): one row per page, replaced on
 * re-analysis, never the page URL, a script URL or a body. A save failure never fails the job.
 */
import { describe, expect, it, vi } from "vitest";
import {
  parseLiveMotionPayload,
  type LiveMotionInventory,
} from "../../../src/services/motion/live-motion-capture";
import {
  LIVE_MOTION_ADVISORY_LOCK_CLASS,
  LIVE_MOTION_INVENTORY_SCHEMA_VERSION,
  prepareLiveMotionInventoryMerge,
  saveLiveMotionInventory,
  type LiveMotionPrismaClient,
  type LiveMotionPrismaTx,
} from "../../../src/services/motion/live-motion-persistence.service";
import { RESULT_TYPES } from "../../../src/services/motion/motion-db.service";

const PAGE_ID = "01234567-89ab-7def-8123-456789abcdef";

function inventory(): LiveMotionInventory {
  const inv = parseLiveMotionPayload({
    v: 1,
    hookIntact: true,
    sampledMs: 500,
    rafCalls: 30,
    intersectionObservers: 2,
    runningAnimations: 1,
    contexts: {
      requested: { webgl2: 1 },
      succeeded: { webgl2: 1 },
      failed: {},
      mismatched: {},
    },
    offscreen: { requested: {}, succeeded: {}, failed: {} },
    transferredToOffscreen: 0,
    trackedContexts: 1,
    offDomContexts: 0,
    canvases: {
      total: 1,
      listed: [
        {
          width: 800,
          height: 600,
          cssWidth: 800,
          cssHeight: 600,
          contextType: "webgl2",
          visible: true,
        },
      ],
    },
    videos: { total: 0, listed: [] },
    libraries: [{ id: "three", evidence: ["global"], version: "160", activity: null }],
    probe: { available: true, renderer: "ANGLE (NVIDIA RTX 3060)" },
  });
  if (inv === null) throw new Error("fixture failed validation");
  return inv;
}

interface Fake {
  prisma: LiveMotionPrismaClient;
  calls: string[];
  created: Array<{ data: Record<string, unknown> }>;
  deleted: Array<{ where: Record<string, unknown> }>;
  locks: Array<{ sql: string; values: unknown[] }>;
}

function fakePrisma(options: { failOn?: "lock" | "deleteMany" | "create" } = {}): Fake {
  const locks: Fake["locks"] = [];
  const calls: string[] = [];
  const created: Fake["created"] = [];
  const deleted: Fake["deleted"] = [];
  const delegate = {
    deleteMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
      calls.push("deleteMany");
      deleted.push(args);
      if (options.failOn === "deleteMany") throw new Error("delete failed");
      return { count: 1 };
    }),
    create: vi.fn(async (args: { data: Record<string, unknown> }) => {
      calls.push("create");
      created.push(args);
      if (options.failOn === "create") throw new Error("create failed");
      return { id: String(args.data.id) };
    }),
  };
  const prisma = {
    motionAnalysisResult: delegate,
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push("begin");
      const out = await fn({
        motionAnalysisResult: delegate,
        $executeRaw: vi.fn(async (query: TemplateStringsArray, ...values: unknown[]) => {
          calls.push("lock");
          locks.push({ sql: query.join("?"), values });
          if (options.failOn === "lock") throw new Error("lock failed");
          return 0;
        }),
      });
      calls.push("commit");
      return out;
    }),
  } as unknown as LiveMotionPrismaClient;
  return { prisma, calls, created, deleted, locks };
}

describe("RESULT_TYPES", () => {
  it("names the live inventory row type", () => {
    expect(RESULT_TYPES.LIVE_MOTION_INVENTORY).toBe("live_motion_inventory");
  });
});

describe("saveLiveMotionInventory", () => {
  it("replaces the page's previous row with one new row in a single transaction", async () => {
    const f = fakePrisma();
    const result = await saveLiveMotionInventory(f.prisma, PAGE_ID, inventory());
    expect(result).toEqual({ saved: true });
    // lock は最初（deleteMany より前）/ the lock comes first, before deleteMany
    expect(f.calls).toEqual(["begin", "lock", "deleteMany", "create", "commit"]);
    expect(f.locks).toHaveLength(1);
    expect(f.locks[0]?.sql).toContain("pg_advisory_xact_lock");
    expect(f.locks[0]?.values).toEqual([LIVE_MOTION_ADVISORY_LOCK_CLASS, PAGE_ID]);
    expect(f.deleted[0]?.where).toEqual({
      webPageId: PAGE_ID,
      resultType: "live_motion_inventory",
    });
    expect(f.created).toHaveLength(1);
  });

  it("writes the validated inventory and nothing site-identifying", async () => {
    const f = fakePrisma();
    const inv = inventory();
    await saveLiveMotionInventory(f.prisma, PAGE_ID, inv);
    const data = f.created[0]!.data;
    expect(data).toMatchObject({
      webPageId: PAGE_ID,
      resultType: "live_motion_inventory",
      frameIndex: 0,
      affectedRegions: [],
      usageScope: "inspiration_only",
    });
    expect(data).not.toHaveProperty("sourceUrl");
    expect(data.metadata).toEqual({
      schemaVersion: LIVE_MOTION_INVENTORY_SCHEMA_VERSION,
      source: "phase-0-live-motion",
    });
    expect(data.resultData).toEqual(JSON.parse(JSON.stringify(inv)));
    const text = JSON.stringify(data);
    expect(text).not.toMatch(/https?:/);
    // renderer 名は分類にだけ使い、保存しない / the renderer name is not kept
    expect(text).not.toContain("NVIDIA");
    expect(text).not.toContain("ANGLE");
  });

  it("uses a UUID for the row id", async () => {
    const f = fakePrisma();
    await saveLiveMotionInventory(f.prisma, PAGE_ID, inventory());
    expect(String(f.created[0]!.data.id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
  });

  it("does not touch the database without a page id", async () => {
    const f = fakePrisma();
    expect(await saveLiveMotionInventory(f.prisma, undefined, inventory())).toEqual({
      saved: false,
      skipped: "no_web_page_id",
    });
    expect(f.calls).toEqual([]);
  });

  it("does not touch the database for a malformed page id", async () => {
    const f = fakePrisma();
    expect(await saveLiveMotionInventory(f.prisma, "not-a-uuid", inventory())).toEqual({
      saved: false,
      skipped: "no_web_page_id",
    });
    expect(f.calls).toEqual([]);
  });

  it("does not touch the database when there is no record", async () => {
    const f = fakePrisma();
    expect(await saveLiveMotionInventory(f.prisma, PAGE_ID, null)).toEqual({
      saved: false,
      skipped: "no_live_record",
    });
    expect(f.calls).toEqual([]);
  });

  it.each(["lock", "deleteMany", "create"] as const)(
    "returns the failure instead of throwing (%s)",
    async (failOn) => {
      const f = fakePrisma({ failOn });
      const result = await saveLiveMotionInventory(f.prisma, PAGE_ID, inventory());
      expect(result.saved).toBe(false);
      expect(result.error).toBe(`${failOn === "deleteMany" ? "delete" : failOn} failed`);
      // 失敗したら commit しない（transaction の中で投げる）/ no commit when a step failed
      expect(f.calls).not.toContain("commit");
    }
  );
});

describe("prepareLiveMotionInventoryMerge (duplicate-URL merge, tracked-issues testing.md §56)", () => {
  const CANONICAL = "11111111-2222-7333-8444-555555555555";
  const DUPLICATE = "66666666-7777-7888-8999-aaaaaaaaaaaa";

  function fakeTx(duplicateLive: number): {
    tx: LiveMotionPrismaTx;
    calls: string[];
    deleted: Array<Record<string, unknown>>;
  } {
    const calls: string[] = [];
    const deleted: Array<Record<string, unknown>> = [];
    const tx = {
      $executeRaw: vi.fn(async (_query: TemplateStringsArray, ...values: unknown[]) => {
        calls.push(`lock:${String(values[1])}`);
        return 0;
      }),
      motionAnalysisResult: {
        count: vi.fn(async (args: { where: Record<string, unknown> }) => {
          calls.push(`count:${String(args.where.webPageId)}`);
          return duplicateLive;
        }),
        deleteMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
          calls.push("deleteMany");
          deleted.push(args.where);
          return { count: 1 };
        }),
        create: vi.fn(),
      },
    } as unknown as LiveMotionPrismaTx;
    return { tx, calls, deleted };
  }

  it("locks both pages in ascending id order, then clears the target's live row when the duplicate holds one", async () => {
    const f = fakeTx(1);
    expect(await prepareLiveMotionInventoryMerge(f.tx, CANONICAL, DUPLICATE)).toBe(1);
    expect(f.calls).toEqual([
      `lock:${CANONICAL}`,
      `lock:${DUPLICATE}`,
      `count:${DUPLICATE}`,
      "deleteMany",
    ]);
    expect(f.deleted).toEqual([{ webPageId: CANONICAL, resultType: "live_motion_inventory" }]);
  });

  it("takes the same lock order whichever page is the target (no merge waits on the opposite one)", async () => {
    const f = fakeTx(0);
    // 向きを入れ替えても lock の順序は同じ / swapping the roles keeps the lock order
    expect(await prepareLiveMotionInventoryMerge(f.tx, DUPLICATE, CANONICAL)).toBe(0);
    expect(f.calls.slice(0, 2)).toEqual([`lock:${CANONICAL}`, `lock:${DUPLICATE}`]);
  });

  it("deletes nothing when the duplicate has no live row", async () => {
    const f = fakeTx(0);
    expect(await prepareLiveMotionInventoryMerge(f.tx, CANONICAL, DUPLICATE)).toBe(0);
    expect(f.calls).toEqual([`lock:${CANONICAL}`, `lock:${DUPLICATE}`, `count:${DUPLICATE}`]);
    expect(f.deleted).toEqual([]);
  });
});
