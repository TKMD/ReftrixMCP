// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — gdpr-delete / INV-CROP-BULK-DELETE-001
 * (the legacy crop path columns are gone, and nothing reads or writes them)
 *
 * History: this invariant first pinned the result of the legacy crop bulk-deletion
 * script (`purge-legacy-crops.ts --confirm`: no crop directory, no stored path, one
 * audit row). After the script ran on real data, the `crop_storage_path` columns were
 * dropped and the script was deleted (ADR-0044 Amendment 3). The invariant now pins
 * the end state:
 *
 *   (a) the migrated database has no `crop_storage_path` column in any table,
 *   (b) `schema.prisma` declares no `cropStoragePath` / `crop_storage_path` field on
 *       `SectionEmbedding` or `ComponentPartEmbedding`,
 *   (c) no code line under `apps/mcp-server/src` or `apps/mcp-server/scripts` names
 *       the column (comments excluded),
 *   (d) the bulk-deletion script is not present,
 *   (e) the drop migration's guard: with a value present it raises and both columns
 *       remain; with all values NULL it drops both; a re-run is a no-op. It runs on
 *       scratch tables in a scratch schema inside one transaction (search_path set
 *       locally), so the real tables are never touched.
 *
 * 履歴: 当初は legacy crop 一括削除 script の結果を固定していた。script を実データで
 * 実行した後に列を drop し script を削除したので、今は「列が無い・誰も読み書きしない」
 * 終状態を固定する。
 *
 * Positive controls: (a) the same catalog query finds `vision_skip_reason` /
 * `visual_skip_reason`, so a zero is not a broken query; (b) the same model block
 * holds those fields; (c) the scanner flags a synthetic code line.
 *
 * Real database (testcontainer, migrated by globalSetup) + source reads.
 * `.skip()` / `.todo()` are prohibited.
 *
 * @see packages/database/prisma/migrations/20261120120000_drop_crop_storage_path/migration.sql
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertInvName } from "../_setup/inv-assert";
import { createTestPrismaClient } from "../_setup/gdpr-test-fixtures";

const MCP_ROOT = path.resolve(__dirname, "../../../..");
const SCHEMA_PATH = path.resolve(MCP_ROOT, "../../packages/database/prisma/schema.prisma");
const MIGRATION_PATH = path.resolve(
  MCP_ROOT,
  "../../packages/database/prisma/migrations/20261120120000_drop_crop_storage_path/migration.sql"
);
const COLUMN_PATTERN = /\b(crop_storage_path|cropStoragePath)\b/;

let prisma: PrismaClient;

async function columnCount(columnName: string, tableName?: string): Promise<number> {
  const rows = tableName
    ? await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name = $1 AND table_name = $2`,
        columnName,
        tableName
      )
    : await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name = $1`,
        columnName
      );
  return Number(rows[0]!.n);
}

/** Return the body of `model <name> { ... }` from schema.prisma, or throw when absent. */
function modelBlock(schema: string, name: string): string {
  const m = new RegExp(`\\nmodel\\s+${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(schema);
  if (!m) throw new Error(`[inv-crop-bulk-delete-001] model ${name} not found in schema.prisma`);
  return m[1]!;
}

/**
 * Lines that name the column in code. Block comments (also when they open or close
 * in the middle of a line, with code before or after them), `//` comments and `*`
 * JSDoc continuation lines are ignored.
 */
function findColumnReferences(src: string): string[] {
  const hits: string[] = [];
  let inBlock = false;
  for (const raw of src.split("\n")) {
    let code = "";
    let i = 0;
    while (i < raw.length) {
      if (inBlock) {
        const end = raw.indexOf("*/", i);
        if (end < 0) break;
        inBlock = false;
        i = end + 2;
        continue;
      }
      const block = raw.indexOf("/*", i);
      const lineComment = raw.indexOf("//", i);
      if (lineComment >= 0 && (block < 0 || lineComment < block)) {
        code += raw.slice(i, lineComment);
        break;
      }
      if (block >= 0) {
        code += raw.slice(i, block);
        inBlock = true;
        i = block + 2;
        continue;
      }
      code += raw.slice(i);
      break;
    }
    if (code.trim().startsWith("*")) continue;
    if (COLUMN_PATTERN.test(code)) hits.push(raw.trim());
  }
  return hits;
}

/**
 * Split the drop migration into executable statements: the DO block (ends at `$$;`)
 * and the statements after it. Comment lines are removed first.
 */
function migrationStatements(): string[] {
  const sql = fs
    .readFileSync(MIGRATION_PATH, "utf8")
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
  const end = sql.indexOf("$$;");
  if (end < 0) throw new Error("[inv-crop-bulk-delete-001] DO block not found in the migration");
  const doBlock = sql.slice(0, end + 2).trim();
  const rest = sql
    .slice(end + 3)
    .split(";")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  return [doBlock, ...rest];
}

function listCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listCodeFiles(full));
    else if (/\.(ts|mts|cts|js|mjs|cjs|sh)$/.test(e.name)) out.push(full);
  }
  return out;
}

describe("INV-CROP-BULK-DELETE-001: the legacy crop path columns are gone and nothing reads or writes them", () => {
  beforeAll(async () => {
    prisma = createTestPrismaClient();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("INV-CROP-BULK-DELETE-001: (a) the migrated database has no crop_storage_path column (positive control: the skip-reason columns are found)", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-CROP-BULK-DELETE-001");
    expect(await columnCount("vision_skip_reason", "section_embeddings")).toBe(1);
    expect(await columnCount("visual_skip_reason", "component_part_embeddings")).toBe(1);

    expect(await columnCount("crop_storage_path")).toBe(0);
  }, 60_000);

  it("INV-CROP-BULK-DELETE-001: (b) schema.prisma declares no crop path field on the embedding models", () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-CROP-BULK-DELETE-001");
    const schema = fs.readFileSync(SCHEMA_PATH, "utf8");
    const section = modelBlock(schema, "SectionEmbedding");
    const part = modelBlock(schema, "ComponentPartEmbedding");
    expect(section).toMatch(/\bvisionSkipReason\b/);
    expect(part).toMatch(/\bvisualSkipReason\b/);

    expect(findColumnReferences(section)).toEqual([]);
    expect(findColumnReferences(part)).toEqual([]);
    expect(findColumnReferences(schema)).toEqual([]);
  });

  it("INV-CROP-BULK-DELETE-001: (c) no code line in src or scripts names the column (positive control: the scanner flags a code line)", () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-CROP-BULK-DELETE-001");
    expect(findColumnReferences("const x = row.cropStoragePath;")).toHaveLength(1);
    expect(findColumnReferences("SELECT crop_storage_path FROM t")).toHaveLength(1);
    expect(findColumnReferences("// crop_storage_path\n * cropStoragePath")).toEqual([]);
    expect(findColumnReferences("/* c */ const a = row.cropStoragePath;")).toHaveLength(1);
    expect(findColumnReferences("/* a\n b */ const a = row.cropStoragePath;")).toHaveLength(1);
    expect(findColumnReferences("const a = 1; /* crop_storage_path */")).toEqual([]);

    const files = [
      ...listCodeFiles(path.join(MCP_ROOT, "src")),
      ...listCodeFiles(path.join(MCP_ROOT, "scripts")),
    ];
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((f) =>
      findColumnReferences(fs.readFileSync(f, "utf8")).map(
        (l) => `${path.relative(MCP_ROOT, f)}: ${l}`
      )
    );
    expect(offenders).toEqual([]);
  });

  it("INV-CROP-BULK-DELETE-001: (d) the bulk-deletion script is not present", () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-CROP-BULK-DELETE-001");
    expect(fs.existsSync(path.join(MCP_ROOT, "scripts", "purge-legacy-crops.ts"))).toBe(false);
  });

  it("INV-CROP-BULK-DELETE-001: (e) the migration guard raises while a value remains, drops all-NULL columns, and a re-run is a no-op", async () => {
    assertInvName(expect.getState().currentTestName ?? "", "INV-CROP-BULK-DELETE-001");
    const statements = migrationStatements();
    expect(statements[0]).toMatch(/^DO \$\$/);
    expect(statements).toHaveLength(3);
    const schema = `inv_crop_guard_${Date.now().toString(36)}`;
    const colsLeft = async (tx: PrismaClient): Promise<number> => {
      const r = await tx.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = $1 AND column_name = 'crop_storage_path'`,
        schema
      );
      return Number(r[0]!.n);
    };

    let guardError = "";
    let afterGuard = -1;
    let afterDrop = -1;
    let afterRerun = -1;
    await prisma.$transaction(
      async (t) => {
        const tx = t as unknown as PrismaClient;
        await tx.$executeRawUnsafe(`CREATE SCHEMA ${schema}`);
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${schema}`);
        await tx.$executeRawUnsafe(
          `CREATE TABLE section_embeddings (id int, crop_storage_path text)`
        );
        await tx.$executeRawUnsafe(
          `CREATE TABLE component_part_embeddings (id int, crop_storage_path text)`
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO section_embeddings VALUES (1, NULL), (2, '/x/crops/a/s.png')`
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO component_part_embeddings VALUES (1, '/x/crops/a/p.png')`
        );

        // value present: the DO block raises; roll back to the savepoint, both columns remain
        await tx.$executeRawUnsafe(`SAVEPOINT guard`);
        try {
          for (const st of statements) await tx.$executeRawUnsafe(st);
        } catch (e) {
          guardError = String((e as Error).message);
        }
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT guard`);
        afterGuard = await colsLeft(tx);

        // all NULL: both columns are dropped
        await tx.$executeRawUnsafe(`UPDATE section_embeddings SET crop_storage_path = NULL`);
        await tx.$executeRawUnsafe(`UPDATE component_part_embeddings SET crop_storage_path = NULL`);
        for (const st of statements) await tx.$executeRawUnsafe(st);
        afterDrop = await colsLeft(tx);

        // re-run where the columns are gone: no error
        for (const st of statements) await tx.$executeRawUnsafe(st);
        afterRerun = await colsLeft(tx);

        await tx.$executeRawUnsafe(`DROP SCHEMA ${schema} CASCADE`);
      },
      { timeout: 30_000 }
    );

    expect(guardError).toMatch(/2 row\(s\) still hold a crop_storage_path value/);
    expect(guardError).toContain(
      "prisma migrate resolve --rolled-back 20261120120000_drop_crop_storage_path"
    );
    expect(afterGuard).toBe(2);
    expect(afterDrop).toBe(0);
    expect(afterRerun).toBe(0);
  }, 60_000);
});
