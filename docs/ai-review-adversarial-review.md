# AI review quick fixes: adversarial review, 10 December 2026

The review reproduced five issues in backend `ae21c96` / dashboard `91e088a`.
All five have been corrected on `codex/ai-review-quick-fixes`, with regression
tests that failed before the corresponding fixes. No production data, migration,
deployment or external model invocation was used.

| Finding | Reproduction and correction |
| --- | --- |
| Pending outcome exposed after retry | A retry advances the review version without an admin decision. A clean result could then pass the uploader visibility check. Visibility now requires completed evaluation and actual adjudication; admins also receive the pending indicator for retries that retain an earlier failed result. The database regression exercises failure, retry, clean completion, and explicit approval. |
| Reviewed could cover unseen edits | Dashboard details and review status arrive in separate requests. An edit between them made the old confirmation stamp the newer database state. Each warehouse response now carries a server-signed revision of that exact snapshot. The dialog captures that revision when opened; stamping compares it with the locked current data. The browser regression changes nested data between the details and status requests and verifies rejection before a successful refresh and retry. |
| Manual sender filters borrowed older reviews | A warehouse with an old review from admin A and an open review from admin B appeared in A's employee queue. Queue rows, dashboard stage filters and stage counts now constrain the sender on the same manual review. Sender options also include manual-only senders. |
| Clean bulk approval remained Pending | An evaluation with zero candidates had no decision from which to derive Approved. Bulk approval now records the approver, timestamp and note; SQL filters, counts and response stages recognise this record. Later review edits clear it. Approval still does not create an employee assignment. |
| Large inventory broke counts and queue listing | A 40,000-ID selection exceeded Prisma's 32,767 SQL parameter limit. Counts, queue pages and queue metrics now bind the selected IDs as one JSON value. Stage counts aggregate in PostgreSQL instead of returning full evaluation documents to Node. |

The revision uses the existing backend `JWT_SECRET` with a distinct HMAC domain.
An ordinary public hash could expose redacted contact values to offline guessing.
Dates and nested values participate in the revision. Secret rotation safely
requires loading fresh warehouse details before stamping again. Existing
Reviewed stamps and audit records remain valid; no additional migration is needed
beyond the original release's stamp migration.

The inventory regression supplies 40,000 selected IDs to real database queries
with a small fixture dataset. It proves the parameter-limit fix; it is not a
production-volume performance benchmark.

Reproduction, verification and browser artifacts are saved in the workspace at
`reports/ai-review-adversarial-2026-12-10/`. Red logs retain the demonstrated
failures. Final verification and rollout verdict are recorded below.

The requested anti-pattern cleanup on 15 December also:

- Removes the duplicate stamp revision from status responses. Older dashboard
  clients consequently cannot stamp using a newer, unseen status snapshot.
  Only the revision attached to displayed warehouse details is supported.
- Validates send admission once, inside its transaction. Expiry immediately
  after admission no longer contradicts an accepted send.
- Copies receipt arrays instead of mutating the cached preview, preserving the
  original selection during retries and cache reuse.
- Fetches only needed warehouse/item columns for status and uses indexed maps
  for repeated lookups. Counts already aggregate in the database.
- Refreshes dashboard status when warehouse IDs or source revisions change,
  rather than whenever a parent allocates a new array. Each refresh event
  increments the refresh state once.
- Keeps snapshot signing in a self-contained utility with canonical JSON and
  HMAC, and uses the backend's existing model constant in bulk sends.

The new cache, expiry, duplicate-revision and redundant-refetch regression tests
all reproduced the original behavior before these fixes. Final cleanup evidence
is in `reports/ai-review-antipatterns-2026-12-15/`.

Final verification on 15 December, after the cleanup:

| Check | Result |
| --- | --- |
| Complete backend unit suite and coverage | 118 suites, 2,458 tests passed; coverage floors passed; exit 0 |
| Complete database integration suite | 17 suites, 457 tests passed; exit 0 |
| Affected dashboard and API-client tests | 4 files, 23 tests passed; exit 0 |
| Dashboard lint and production build | Passed; exit 0 |
| Final browser E2E | One execution, passed in 31.4 seconds overall; desktop/mobile screenshots; no browser runtime errors |

The earlier adversarial pass also ran 159 related UI tests successfully. The
final targeted UI run includes the new stable-revision/refetch regressions.
Existing PPT-test open-handle diagnostics and Vite bundle-size warnings remain;
the relevant commands completed successfully.

**Verdict: no known code blockers remain in this reviewed scope; ready for a
controlled backend/dashboard rollout after the stamp migration and deployed
smoke test.** Follow the deployment order in `ai-review-quick-fixes.md`. The
deployed smoke must exercise real model credentials/inference, a small authorized
send, worker completion, stale Reviewed rejection/edit invalidation, and employee
visibility. The local E2E uses fixture inference with real API/database behavior.
Production infrastructure and sustained production-volume load have not been
validated. Nothing was pushed, deployed or migrated in production.
