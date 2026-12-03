-- SPDX-License-Identifier: AGPL-3.0-only
-- ADR-0018 Amendment 13 addendum (transient-recapture-convergence, TPA decision
-- 01a239e3, Hydlogger task 01a2398e): additively extend the section
-- `section_embeddings.vision_skip_reason` CHECK constraint with the new value
-- `section_visual_recapture_transient` (NON-terminal, section-only). Section:
-- 7 -> 8 values. The part `component_part_embeddings.visual_skip_reason` CHECK is
-- deliberately NOT touched (this reason exists only on the section side).
--
-- INV-SCHEMA-ENUM-004: the CHECK equals "the full set of WRITABLE section skip
-- reasons" = terminal subset ∪ {screenshot_truncated, section_visual_recapture_transient}
-- (= `EMBEDDING_SECTION_VISUAL_WRITABLE_SKIP_REASONS`, excluding NULL).
-- `section_visual_recapture_transient` is WRITABLE but NON-terminal: it is NOT in the
-- terminal subset, so `sectionVisualPendingExclusionPredicate` (3-way NOT IN terminal)
-- keeps such a row pending.
--
-- Root cause (ryohin-keikaku.jp): in every embedding-backfill `section_visual` job the
-- dynamic-fallback re-capture of one blank-crop section got HTTP 429. Only PERMANENT
-- re-capture failures were marked, so the section stayed `vision_skip_reason IS NULL`
-- and pending, the page stayed `in_progress`, was later misattributed
-- `supervisor_restart_orphan` by the reconciliation and ended `failed` after ~5h. Each
-- category runs in its own job/process, so the marker has to be persisted on the row.
-- The new marker lets the last job's `writeResidualBackfillStatus` route a page whose
-- only pending rows are non-terminally marked to the `skipped_fork_error` retry bucket;
-- at the retry cap the page goes terminal `failed` (the row keeps its marker; no
-- `_expired` value exists because no vector was ever generated).
--
-- Companion decision: Hydlogger TPA decision 01a239e3.
-- Precedent: 20260608120000_add_screenshot_truncated_skip_reasons (section DROP/ADD, 5 -> 7)
-- Precedent: 20260531090000_add_section_visual_blank_no_position_skip_reasons (section DROP/ADD, 3 -> 5)
-- Precedent: 20260530120000_add_section_visual_pii_excluded_skip_reason (section DROP/ADD, 2 -> 3)
--
-- The literal set MUST stay in lockstep with the TS SSOT
-- `EMBEDDING_SECTION_VISUAL_WRITABLE_SKIP_REASONS`; INV-SCHEMA-ENUM-004 pins the
-- migration CHECK <-> TS writable-set equality.
--
-- Non-breaking additive migration: the CHECK is re-created with one additional allowed
-- literal. Existing rows are unaffected (NULL stays valid, all prior values stay valid);
-- no row is rejected by the widened constraint, so this cannot fail on existing data.
-- SQL injection surface: none — the literal set is enum-bound, no user-input
-- interpolation. The partial index from migration 20260524192012 already covers all
-- non-NULL rows and is value-agnostic (no change).
--
-- Rollback: db:restore from the db:migrate:safe auto-backup, OR
--   `prisma migrate resolve --rolled-back 20261203120000_add_section_visual_recapture_transient`
--   after clearing the new value (UPDATE section_embeddings SET vision_skip_reason = NULL
--   WHERE vision_skip_reason = 'section_visual_recapture_transient';) and re-creating the
--   CHECK with only the prior 7 values:
--     ALTER TABLE "section_embeddings"
--       DROP CONSTRAINT IF EXISTS "section_embeddings_vision_skip_reason_check";
--     ALTER TABLE "section_embeddings"
--       ADD CONSTRAINT "section_embeddings_vision_skip_reason_check"
--       CHECK ("vision_skip_reason" IS NULL
--         OR "vision_skip_reason" IN ('section_visual_uncroppable', 'section_visual_duplicate', 'section_visual_pii_excluded', 'section_visual_blank', 'section_visual_no_position', 'screenshot_truncated_expired', 'screenshot_truncated'));
--
-- Privacy (mirrors precedent migrations 20260608120000 / 20260531090000):
-- vision_skip_reason stores only an enum value, no PII; the NEW value
-- (`section_visual_recapture_transient`) is NON-PII degraded-coverage TECHNICAL metadata
-- (GDPR Recital 26 / Art.4(1): it identifies no natural person, not personal data).
-- CASCADE-deleted with the parent section_patterns -> web_pages row; no independent
-- retention horizon; subsumed by GDPR Art.17 data.delete row deletion (no additional
-- erasure step). It MUST NOT be conflated with `section_visual_pii_excluded` (a GDPR
-- Art.5(1)(c) data-minimisation PII exclusion).

ALTER TABLE "section_embeddings"
  DROP CONSTRAINT IF EXISTS "section_embeddings_vision_skip_reason_check";
ALTER TABLE "section_embeddings"
  ADD CONSTRAINT "section_embeddings_vision_skip_reason_check"
  CHECK ("vision_skip_reason" IS NULL
    OR "vision_skip_reason" IN ('section_visual_uncroppable', 'section_visual_duplicate', 'section_visual_pii_excluded', 'section_visual_blank', 'section_visual_no_position', 'screenshot_truncated_expired', 'screenshot_truncated', 'section_visual_recapture_transient'));
