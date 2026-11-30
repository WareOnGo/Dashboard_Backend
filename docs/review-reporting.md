# Context Engine review reporting projections

`scripts/migrateReviewReporting.js` is the source-owned, read-only boundary for Context Engine's warehouse review reports. It creates `context_review_reporting.reviews`, `.fields`, and `.events` in the same database as native field reviews and warehouse QA. It does not change business rows, operational triggers, or the AI execution fingerprint.

Install the native field-review and warehouse-QA migrations and provision `context_engine_runtime` first. Then supply an explicit owner `REVIEW_REPORTING_DATABASE_URL` through the existing secret workflow:

```sh
node scripts/migrateReviewReporting.js
node scripts/migrateReviewReporting.js --apply
```

Without `--apply`, it prints the plan only. With `--apply`, all DDL and permission verification share one transaction. Existing reporting objects must belong to the migration owner. PUBLIC access is revoked; the restricted runtime role receives schema usage and SELECT on only these three views. Existing runtime write/raw-source access or API-role grants fail the migration. No role password is created or changed. Source permissions and RLS remain owned by the native migrations.

The views project workflow identifiers, stages, counts, organizational actors and bounded-history inputs. They deliberately exclude warehouse values, snapshots, contacts, artifacts, raw audit payloads and worker/provider errors. Free-text comments, response explanations and reviewer reasons are selected as dedicated columns; AI notes prefer nonblank admin notes, otherwise distinct `findings[].explanation` text. Context Engine must redact and bound these before presenting them. AI events include initial `QA_QUEUED` and manual `RETRY`, and field identifiers come from `payload.operation.field_key`. The views are an internal reader boundary, not a public API or sanitized data export.

Native stage precedence matches the field-review workflow: closed first, then any field awaiting an admin, then employee work. Origin is derived from immutable CREATED field snapshots and remains unknown when missing. Wait timestamps use current response/return/reopen evidence; missing history is not inferred. Native timestamps without a timezone represent UTC and are converted explicitly. AI eligibility uses the backend's existing policy exports, including its whitespace and broker rules. Failed evaluations with a retained `AI_REVIEW` result are `ai_failed`, aged from their failure event; superseded failures remain history. Candidate approval, confirmed handoff and native verification are separate steps. `ASSIGNED_LOCAL` is staged only, and `linked_review_id` identifies a created native review.

The consumer implementation and report definitions are documented in `Context_Engine/docs/review-pipeline.md`. It grants `reviews:read` eligibility to current admins **and Analysts**, intersects explicit credentials, and exposes only summary/search/detail operations. Credential migrations and renewed grants are separate from these projection grants.

Reapply the reporting migration when AI eligibility policy changes, so the stored view predicate follows the updated source policy. A migration login still subject to source RLS is rejected, preventing partial visibility from appearing as complete totals.

The real PostgreSQL consumer contract test lives in `Context_Engine/tests/review-pipeline-postgres.test.ts`. It installs these actual migrations on synthetic local data and verifies permissions, idempotency, unchanged source rows, eligibility parity, stage/history/count semantics, pagination and privacy. Run it with `CONTEXT_REVIEWS_TEST_DATABASE_URL` targeting an empty local `context_review_pipeline_test` database; `REVIEW_REPORTING_BACKEND_ROOT` can point to this checkout. Never target a source or production database.
