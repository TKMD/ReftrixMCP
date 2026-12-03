-- SPDX-License-Identifier: AGPL-3.0-only
-- Drop the legacy crop path columns (ADR-0044 Amendment 3).
--
-- Crop writes ended on 2026-10-26 (release 0.7.0; crops were written by 0.6.0 and
-- 0.6.1) and the last reader (`hasCrop` in section-detail.service.ts) is removed in
-- the same change, so nothing reads `section_embeddings.crop_storage_path` or
-- `component_part_embeddings.crop_storage_path`.
--
-- Guard: the migration stops before changing anything while either column still
-- holds a value. A stored value means a legacy crop file may still be on disk, and
-- dropping the column would lose the record of where it is. The guard only sees the
-- database, not the disk.
--
-- Before deploying, a deployment that still has values does this (DATA_RETENTION.md
-- §9.7):
--   (1) back up: pnpm db:backup
--   (2) find the crop directories from the stored values (the root in effect when the
--       crops were written, which may differ from the current shell environment):
--         SELECT DISTINCT regexp_replace(crop_storage_path, '/crops/.*$', '/crops') AS dir
--           FROM section_embeddings WHERE crop_storage_path IS NOT NULL
--         UNION
--         SELECT DISTINCT regexp_replace(crop_storage_path, '/crops/.*$', '/crops')
--           FROM component_part_embeddings WHERE crop_storage_path IS NOT NULL;
--       delete each listed directory, and check that it is gone
--   (3) UPDATE section_embeddings SET crop_storage_path = NULL WHERE crop_storage_path IS NOT NULL;
--       UPDATE component_part_embeddings SET crop_storage_path = NULL WHERE crop_storage_path IS NOT NULL;
--   (4) deploy.
-- If the guard already failed: `pnpm db:migrate:safe` restored its own backup (the
-- failed migration is not recorded), so do (2)-(4). After a plain
-- `prisma migrate deploy`, run `prisma migrate resolve --rolled-back
-- 20261120120000_drop_crop_storage_path` after (2)-(3), then deploy again.
--
-- Rollback: the guard drops only columns that are all NULL, so no stored value is
-- lost. To undo, add a migration that re-adds both columns as nullable TEXT
-- (`ALTER TABLE ... ADD COLUMN "crop_storage_path" TEXT NULL`, as in
-- 20260624000000_add_crop_storage_path), or restore the backup that
-- `pnpm db:migrate:safe` took before running this migration.
--
-- crop の書込みは 2026-10-26 に終了し、最後の読み手（hasCrop）も同じ変更で外した。
-- どちらかの列に値が残っている間は何も変えずに失敗する（guard は DB だけを見る）。
-- 手順・rollback は上記と DATA_RETENTION.md §9.7。
--
-- The guard resolves each table the same way as ALTER TABLE does (search_path via
-- to_regclass) and checks the column in pg_attribute. It raises before either DROP
-- COLUMN runs, so a failed guard leaves the schema unchanged. Re-running where the
-- columns are already gone is a no-op (no column found, DROP COLUMN IF EXISTS).

DO $$
DECLARE
  remaining bigint := 0;
  n bigint;
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['section_embeddings', 'component_part_embeddings'] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass(quote_ident(t))
         AND attname = 'crop_storage_path'
         AND NOT attisdropped
    ) THEN
      EXECUTE format('SELECT COUNT(*) FROM %I WHERE crop_storage_path IS NOT NULL', t) INTO n;
      remaining := remaining + n;
    END IF;
  END LOOP;
  IF remaining > 0 THEN
    RAISE EXCEPTION 'drop_crop_storage_path: % row(s) still hold a crop_storage_path value. Back up (pnpm db:backup), delete the crop directories listed by the SELECT in this migration''s header, then run: UPDATE section_embeddings SET crop_storage_path = NULL WHERE crop_storage_path IS NOT NULL; UPDATE component_part_embeddings SET crop_storage_path = NULL WHERE crop_storage_path IS NOT NULL; After a plain prisma migrate deploy also run: prisma migrate resolve --rolled-back 20261120120000_drop_crop_storage_path (not needed after pnpm db:migrate:safe, which restores its backup). Then deploy again. See DATA_RETENTION.md §9.7.', remaining;
  END IF;
END
$$;

ALTER TABLE "section_embeddings" DROP COLUMN IF EXISTS "crop_storage_path";
ALTER TABLE "component_part_embeddings" DROP COLUMN IF EXISTS "crop_storage_path";
