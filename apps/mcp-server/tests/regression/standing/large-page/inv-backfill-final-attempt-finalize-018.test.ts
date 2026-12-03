// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * INV-BACKFILL-FINAL-ATTEMPT-018 (large-page) — behavioral half.
 *
 * `finalizeBackfillJob(job, error)` on the last attempt must move the page to
 * `failed_with_known_reason` with reason `job_exception`; on an earlier attempt
 * it must leave the page alone (BullMQ retries). Runs against the standing
 * testcontainer Postgres. The post-job memory gate is disabled
 * (`WORKER_MAX_JOBS_BEFORE_RESTART=0`) so it can never exit the test process.
 * (tracked-issues/testing.md §47 (1), §45)
 *
 * 最後の attempt の失敗でページが `failed_with_known_reason`（理由 `job_exception`）
 * になり、それより前の attempt では変わらないことを実 DB で確かめる。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Job } from "bullmq";
import { assertInvName } from "../_setup/inv-assert";

vi.hoisted(() => {
  process.env.WORKER_MAX_JOBS_BEFORE_RESTART = "0";
});

import { finalizeBackfillJob } from "../../../../src/workers/embedding-backfill-worker";

const INV_NAME = "INV-BACKFILL-FINAL-ATTEMPT-018";

describe(`${INV_NAME}: finalizeBackfillJob marks the page on the last attempt only`, () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    if (!process.env.DATABASE_URL) {
      throw new Error(`[${INV_NAME}] DATABASE_URL is required (standing globalSetup provides it)`);
    }
    const { PrismaClient: Client } = await import("@prisma/client");
    prisma = new Client({ datasources: { db: { url: process.env.DATABASE_URL } } });
    await prisma.$connect();
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect().catch(() => undefined);
  });

  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV_NAME));

  async function seedInProgress(): Promise<string> {
    const id = crypto.randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO web_pages (id, url, source_type, usage_scope, embedding_backfill_status, updated_at)
       VALUES ($1::uuid, $2, 'user_provided', 'inspiration_only', 'in_progress'::"EmbeddingBackfillStatus", NOW())`,
      id,
      `https://inv-final-attempt-finalize-018.invalid/${id}`
    );
    return id;
  }

  function fakeJob(webPageId: string, attemptsMade: number, attempts: number): Job {
    return {
      id: `${webPageId}__part_visual`,
      data: { webPageId, category: "part_visual" },
      attemptsMade,
      opts: { attempts },
    } as unknown as Job;
  }

  async function read(id: string): Promise<{ status: string | null; reason: string | null }> {
    const row = await prisma.webPage.findUnique({
      where: { id },
      select: { embeddingBackfillStatus: true, embeddingBackfillFailureReason: true },
    });
    return {
      status: row?.embeddingBackfillStatus ?? null,
      reason: row?.embeddingBackfillFailureReason ?? null,
    };
  }

  it(`${INV_NAME}: last attempt (attemptsMade 0, attempts 1) → failed_with_known_reason / job_exception`, async () => {
    const id = await seedInProgress();
    try {
      await finalizeBackfillJob(
        fakeJob(id, 0, 1) as Parameters<typeof finalizeBackfillJob>[0],
        new Error("DINOv2 session not initialized")
      );
      expect(await read(id)).toEqual({
        status: "failed_with_known_reason",
        reason: "job_exception",
      });
    } finally {
      await prisma.webPage.deleteMany({ where: { id } });
    }
  });

  it(`${INV_NAME}: earlier attempt (attemptsMade 0, attempts 2) → unchanged (BullMQ retries)`, async () => {
    const id = await seedInProgress();
    try {
      await finalizeBackfillJob(
        fakeJob(id, 0, 2) as Parameters<typeof finalizeBackfillJob>[0],
        new Error("transient")
      );
      expect(await read(id)).toEqual({ status: "in_progress", reason: null });
    } finally {
      await prisma.webPage.deleteMany({ where: { id } });
    }
  });
});
