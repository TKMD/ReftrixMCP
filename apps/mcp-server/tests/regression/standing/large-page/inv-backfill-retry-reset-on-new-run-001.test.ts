// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-BACKFILL-RETRY-RESET-ON-NEW-RUN-001
 *
 * 背景: 再解析したページの backfill が、前回までの解析で上限（5）に達した
 * `embedding_backfill_retry_count` を持ったまま始まっていた。worker の再起動で
 * `supervisor_restart_orphan` になると、recovery cron は上限を理由に一度も
 * 入れ直さず `failed` で確定していた（開発環境の再解析 258 件中 52 件）。
 *
 * Context: a re-analysed page started its backfill with the
 * `embedding_backfill_retry_count` left at the cap (5) by earlier runs. After a
 * worker restart marked it `supervisor_restart_orphan`, the recovery cron settled
 * it as `failed` without a single retry (52 of 258 pages in a dev re-analysis).
 *
 * 不変条件 / Invariant:
 *   - 新しい解析が backfill の状態を書くとき、retry 回数は 0、失敗理由と失敗時刻は
 *     null に戻る。状態・開始時刻・skip 時刻の扱いは従来どおり。
 *   - 新しい解析は開始時に retry 回数を 0 に戻す。Phase 5 の状態を書かずに終わる
 *     解析でも前回までの回数は残らない。
 *   - page-analyze-worker が `embeddingBackfillStatus` を書くのは
 *     `updateEmbeddingBackfillStatus`（helper 経由）と `dispatchSkipRecoveryBackfill`
 *     （CAS で `queued`）だけ。skip recovery に到達しない上限の分岐は無い。
 *   - embedding backfill worker の `completed` は前の失敗の失敗理由・失敗時刻を残さない。
 *     開始時刻と skip 時刻は残し、後続 job の状態だけの書き込みも stale 判定に拾われる。
 *
 *   When a new analysis run writes its backfill status, the retry count is reset
 *   to 0 and the failure reason and time to null; status, start time and skip
 *   time keep their previous semantics. A new analysis also resets the retry
 *   count when it starts, so an analysis that writes no Phase 5 status does not
 *   keep the count of earlier runs. The page-analyze worker writes
 *   `embeddingBackfillStatus` only in `updateEmbeddingBackfillStatus` (through the
 *   helper) and `dispatchSkipRecoveryBackfill` (CAS to `queued`); the unreachable
 *   skip-recovery cap branch is gone. The embedding backfill worker's `completed`
 *   keeps no failure reason or time from an earlier failure; it keeps the start
 *   and skip times, so a later job's status-only write still matches the stale checks.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import {
  buildBackfillCompletedStatusData,
  buildNewRunBackfillStatusData,
  resetBackfillRetryBudgetForNewRun,
} from "../../../../src/workers/phases/backfill-status-update";
import { assertInvName } from "../_setup/inv-assert";
import { addMcpServerSourceFile, createAstProject } from "../schema-enum-sync/_extractors";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    webPage: {
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@reftrixmcp/database", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, prisma: mockPrisma };
});

import {
  resetBackfillRetryBudgetAtRunStart,
  updateEmbeddingBackfillStatus as updatePageAnalyzeBackfillStatus,
} from "../../../../src/workers/page-analyze-worker";
import { updateEmbeddingBackfillStatus as updateBackfillWorkerStatus } from "../../../../src/workers/embedding-backfill-worker";

const INV = "INV-BACKFILL-RETRY-RESET-ON-NEW-RUN-001";
const NOW = new Date("2026-11-24T00:00:00.000Z");
const PAGE_ID = "01900000-0000-7000-8000-000000000001";
const STATUSES = [
  "not_required",
  "queued",
  "in_progress",
  "completed",
  "failed",
  "skipped_memory_pressure",
  "skipped_fork_error",
  "skipped_screenshot_missing",
  "failed_with_known_reason",
] as const;

/** Functions of page-analyze-worker allowed to write `embeddingBackfillStatus`. */
const STATUS_WRITERS = new Set(["updateEmbeddingBackfillStatus", "dispatchSkipRecoveryBackfill"]);

function loadSource(relPath: string): SourceFile {
  return addMcpServerSourceFile(createAstProject(), relPath);
}

/** Name of the nearest enclosing function declaration, or "<module>". */
function enclosingFunctionName(node: Node): string {
  const fn = node.getFirstAncestorByKind(SyntaxKind.FunctionDeclaration);
  return fn?.getName() ?? "<module>";
}

/**
 * Name of the nearest enclosing property assignment among `data` / `where` /
 * `select` (Prisma argument keys), or undefined when there is none.
 */
function prismaArgumentKey(node: Node): string | undefined {
  for (const ancestor of node.getAncestors()) {
    if (Node.isPropertyAssignment(ancestor)) {
      const name = ancestor.getName();
      if (name === "data" || name === "where" || name === "select") return name;
    }
  }
  return undefined;
}

/** `embeddingBackfillStatus` properties that are not in a `where` / `select` argument. */
function statusWrites(sf: SourceFile): Node[] {
  const props = [
    ...sf.getDescendantsOfKind(SyntaxKind.PropertyAssignment),
    ...sf.getDescendantsOfKind(SyntaxKind.ShorthandPropertyAssignment),
  ].filter((p) => p.getName() === "embeddingBackfillStatus");
  return props.filter((p) => {
    const key = prismaArgumentKey(p);
    return key !== "where" && key !== "select";
  });
}

function callsNamed(node: Node, name: string): Node[] {
  return node
    .getDescendantsOfKind(SyntaxKind.CallExpression)
    .filter((c) => c.getExpression().getText() === name);
}

function functionDecl(sf: SourceFile, name: string): Node {
  const fn = sf
    .getDescendantsOfKind(SyntaxKind.FunctionDeclaration)
    .find((f) => f.getName() === name);
  expect(fn, `${name} must be declared`).toBeTruthy();
  return fn!;
}

describe(INV, () => {
  beforeEach(() => {
    mockPrisma.webPage.update.mockReset().mockResolvedValue({});
    mockPrisma.webPage.updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  describe("helpers", () => {
    it.each(STATUSES)(`${INV}: status %s resets the retry budget and failure fields`, (status) => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const data = buildNewRunBackfillStatusData(status, NOW);
      expect(data.embeddingBackfillStatus).toBe(status);
      expect(data.embeddingBackfillRetryCount).toBe(0);
      expect(data.embeddingBackfillFailureReason).toBeNull();
      expect(data.embeddingBackfillFailedAt).toBeNull();
    });

    it(`${INV}: start time only for active states, skip time only for skipped states`, () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      for (const status of STATUSES) {
        const data = buildNewRunBackfillStatusData(status, NOW);
        const active = status === "queued" || status === "in_progress";
        const skipped = status === "skipped_fork_error" || status === "skipped_memory_pressure";
        expect(data.embeddingBackfillStartedAt).toBe(active ? NOW : null);
        expect(data.embeddingBackfillSkippedAt).toBe(skipped ? NOW : null);
      }
    });

    it(`${INV}: the run-start reset writes only the retry count and tolerates a missing row`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      await expect(resetBackfillRetryBudgetForNewRun(mockPrisma, PAGE_ID)).resolves.toBe(1);
      expect(mockPrisma.webPage.updateMany).toHaveBeenCalledWith({
        where: { id: PAGE_ID },
        data: { embeddingBackfillRetryCount: 0 },
      });
      mockPrisma.webPage.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(resetBackfillRetryBudgetForNewRun(mockPrisma, PAGE_ID)).resolves.toBe(0);
    });

    it(`${INV}: completed data clears failure reason and time and keeps start and skip time`, () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      expect(buildBackfillCompletedStatusData()).toEqual({
        embeddingBackfillStatus: "completed",
        embeddingBackfillFailureReason: null,
        embeddingBackfillFailedAt: null,
      });
    });
  });

  describe("page-analyze-worker (prisma mock)", () => {
    it(`${INV}: the Phase 5 status write resets the retry count and failure fields`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      await updatePageAnalyzeBackfillStatus(PAGE_ID, "skipped_fork_error", {
        url: "https://example.com/",
        reason: "text_fork_failed",
      });
      expect(mockPrisma.webPage.update).toHaveBeenCalledTimes(1);
      const args = mockPrisma.webPage.update.mock.calls[0]![0] as {
        where: { id: string };
        data: Record<string, unknown>;
      };
      expect(args.where).toEqual({ id: PAGE_ID });
      expect(args.data).toMatchObject({
        embeddingBackfillStatus: "skipped_fork_error",
        embeddingBackfillRetryCount: 0,
        embeddingBackfillFailureReason: null,
        embeddingBackfillFailedAt: null,
        embeddingBackfillStartedAt: null,
      });
      expect(args.data.embeddingBackfillSkippedAt).toBeInstanceOf(Date);
    });

    it(`${INV}: the run-start reset sets the retry count to 0 and a DB error is non-fatal`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      await resetBackfillRetryBudgetAtRunStart(PAGE_ID);
      expect(mockPrisma.webPage.updateMany).toHaveBeenCalledWith({
        where: { id: PAGE_ID },
        data: { embeddingBackfillRetryCount: 0 },
      });
      expect(mockPrisma.webPage.update).not.toHaveBeenCalled();
      mockPrisma.webPage.updateMany.mockRejectedValueOnce(new Error("db down"));
      await expect(resetBackfillRetryBudgetAtRunStart(PAGE_ID)).resolves.toBeUndefined();
    });
  });

  describe("embedding-backfill-worker (prisma mock)", () => {
    it(`${INV}: completed clears the failure reason and time of an earlier failure`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      await updateBackfillWorkerStatus(PAGE_ID, "completed");
      expect(mockPrisma.webPage.update).toHaveBeenCalledWith({
        where: { id: PAGE_ID },
        data: {
          embeddingBackfillStatus: "completed",
          embeddingBackfillFailureReason: null,
          embeddingBackfillFailedAt: null,
        },
      });
    });

    // completed はページ全体の判定なので、後から同じページの別カテゴリの job が動き、
    // 状態だけの in_progress / skipped_fork_error を書く。その job が死んでも、行は
    // stale 判定（`embeddingBackfillStartedAt: { lt: cutoff, not: null }` と
    // `embeddingBackfillSkippedAt` の 7 日 TTL）に拾われなければならない。
    // Completion is page-wide, so a later category job of the same page writes a
    // status-only in_progress / skipped_fork_error afterwards. If that job dies, the
    // row must still match the stale checks.
    it(`${INV}: a status-only write after completed stays visible to the stale checks`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const startedAt = new Date("2026-11-24T00:00:00.000Z");
      const skippedAt = new Date("2026-11-10T00:00:00.000Z");
      const row: Record<string, unknown> = {
        embeddingBackfillStatus: "in_progress",
        embeddingBackfillStartedAt: startedAt,
        embeddingBackfillSkippedAt: skippedAt,
        embeddingBackfillFailureReason: "job_exception",
        embeddingBackfillFailedAt: new Date("2026-11-23T00:00:00.000Z"),
      };
      // Apply each write to the in-memory row (the in_progress guard included).
      const apply = (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const guard = args.where.embeddingBackfillStatus as { not?: string } | undefined;
        if (guard?.not !== undefined && row.embeddingBackfillStatus === guard.not) {
          return { count: 0 };
        }
        Object.assign(row, args.data);
        return { count: 1 };
      };
      mockPrisma.webPage.update.mockImplementation(async (args) => apply(args));
      mockPrisma.webPage.updateMany.mockImplementation(async (args) => apply(args));

      await updateBackfillWorkerStatus(PAGE_ID, "completed");
      expect(row.embeddingBackfillFailureReason).toBeNull();
      expect(row.embeddingBackfillFailedAt).toBeNull();

      await updateBackfillWorkerStatus(PAGE_ID, "in_progress");
      const staleCutoff = new Date("2026-11-25T00:00:00.000Z");
      const inProgressStale =
        row.embeddingBackfillStatus === "in_progress" &&
        row.embeddingBackfillStartedAt instanceof Date &&
        row.embeddingBackfillStartedAt < staleCutoff;
      expect(inProgressStale, "stale in_progress reconcilers must still see the row").toBe(true);

      await updateBackfillWorkerStatus(PAGE_ID, "completed");
      await updateBackfillWorkerStatus(PAGE_ID, "skipped_fork_error");
      const ttlCutoff = new Date("2026-11-18T00:00:00.000Z");
      const skippedExpired =
        row.embeddingBackfillStatus === "skipped_fork_error" &&
        row.embeddingBackfillSkippedAt instanceof Date &&
        row.embeddingBackfillSkippedAt < ttlCutoff;
      expect(skippedExpired, "the skipped_* 7-day TTL must still see the row").toBe(true);
    });

    it(`${INV}: non-completed writes keep their previous shape`, async () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      await updateBackfillWorkerStatus(PAGE_ID, "skipped_fork_error");
      expect(mockPrisma.webPage.update).toHaveBeenCalledWith({
        where: { id: PAGE_ID },
        data: { embeddingBackfillStatus: "skipped_fork_error" },
      });
      await updateBackfillWorkerStatus(PAGE_ID, "in_progress");
      expect(mockPrisma.webPage.updateMany).toHaveBeenCalledWith({
        where: { id: PAGE_ID, embeddingBackfillStatus: { not: "failed_with_known_reason" } },
        data: { embeddingBackfillStatus: "in_progress" },
      });
    });
  });

  describe("page-analyze-worker source (AST)", () => {
    const WORKER = "src/workers/page-analyze-worker.ts";

    it(`${INV}: embeddingBackfillStatus is written only by the two allowed functions`, () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const sf = loadSource(WORKER);
      const writers = statusWrites(sf).map(enclosingFunctionName);
      const outside = writers.filter((name) => !STATUS_WRITERS.has(name));
      expect(outside, "embeddingBackfillStatus writes outside the allowed functions").toEqual([]);
      // The helper builds the status write in updateEmbeddingBackfillStatus.
      const helperCalls = callsNamed(sf, "buildNewRunBackfillStatusData").map(
        enclosingFunctionName
      );
      expect(helperCalls).toEqual(["updateEmbeddingBackfillStatus"]);
      // updateEmbeddingBackfillStatus passes the helper result as `data`.
      const update = functionDecl(sf, "updateEmbeddingBackfillStatus");
      const dataProps = update
        .getDescendantsOfKind(SyntaxKind.PropertyAssignment)
        .filter((p) => p.getName() === "data");
      expect(dataProps).toHaveLength(1);
      const init = dataProps[0]!.getInitializer();
      expect(
        init && Node.isCallExpression(init) ? init.getExpression().getText() : init?.getText()
      ).toBe("buildNewRunBackfillStatusData");
    });

    it(`${INV}: dispatchSkipRecoveryBackfill only moves the page to queued (no cap branch)`, () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const sf = loadSource(WORKER);
      const dispatch = functionDecl(sf, "dispatchSkipRecoveryBackfill");
      const values = statusWrites(sf)
        .filter((p) => enclosingFunctionName(p) === "dispatchSkipRecoveryBackfill")
        .map((p) => (Node.isPropertyAssignment(p) ? p.getInitializer()?.getText() : p.getText()));
      expect(values).toEqual(['"queued"']);
      // The retry count is reset by the same analysis before this runs, so a cap
      // check here can never fire (ADR-0008 §8 addendum); the cron owns the cap.
      const capChecks = dispatch
        .getDescendantsOfKind(SyntaxKind.Identifier)
        .filter((id) => id.getText() === "SKIP_RECOVERY_RETRY_CAP");
      expect(capChecks).toHaveLength(0);
    });

    it(`${INV}: the job resets the retry count after markAnalysisStarted and before any Phase 5 status write`, () => {
      assertInvName(expect.getState().currentTestName ?? "", INV);
      const sf = loadSource(WORKER);
      const job = functionDecl(sf, "processPageAnalyzeJob");
      const resets = callsNamed(job, "resetBackfillRetryBudgetAtRunStart");
      expect(resets).toHaveLength(1);
      expect(resets[0]!.getText()).toBe(
        "resetBackfillRetryBudgetAtRunStart(state.actualWebPageId)"
      );
      const started = callsNamed(job, "phasedDb.markAnalysisStarted");
      expect(started).toHaveLength(1);
      const statusCalls = callsNamed(job, "updateEmbeddingBackfillStatus");
      expect(statusCalls.length).toBeGreaterThan(0);
      const resetPos = resets[0]!.getStart();
      expect(resetPos).toBeGreaterThan(started[0]!.getStart());
      for (const call of statusCalls) {
        expect(resetPos).toBeLessThan(call.getStart());
      }
      // The wrapper delegates to the shared helper.
      const wrapper = functionDecl(sf, "resetBackfillRetryBudgetAtRunStart");
      expect(callsNamed(wrapper, "resetBackfillRetryBudgetForNewRun")).toHaveLength(1);
    });
  });
});
