# AI review queue quick fixes — 10 December 2026

The [adversarial review](ai-review-adversarial-review.md) records reproduced
issues, their fixes and verification of this branch.

Implements the 9 December PRD, “AI review queue: quick fixes,” on the
`codex/ai-review-quick-fixes` branches in the backend and dashboard repositories.
The two releases belong together. Existing warehouse values and the Verified
field are unchanged by sending, approving, dismissing or stamping a review.

**Rollout status, 18 December:** the additive Reviewed migration was applied to
the authorized live database on 16 December. The updated dashboard/backend are
available locally against that database for UX acceptance. Read-only checks of
filter options, stage counts and stamp-table availability pass; no additional
migration is needed for the subsequent chip and filter changes. The latest
changes are not pushed or deployed. Real model inference and production-scale
capacity still require the deployed smoke check below. The dashboard branch
includes the newer main-branch tests through `c33654a`.

## PRD coverage

| PRD | Delivered behavior |
| --- | --- |
| 1 | Admin bulk selection by multiple uploaders, city, multiple micromarkets and optional inclusive IST dates. A fixed, expiring preview shows the eligible count before confirmation. Only never-submitted eligible warehouses are admitted, with a second check under admission locks. |
| 2, 11 | Dashboard cards have a Send to AI review action, stage and flag count. Review findings opens the existing AI review modal over the dashboard, including comments and the ordinary employee-assignment confirmation. |
| 3–5 | Shared entered-by, saved batch sender (including Auto), and AI/manual stage filters combine with warehouse search, city/type/size and Reviewed status. Stage counts use matching warehouses per stage, including retained history; one warehouse may have history in several stages. |
| 6 | Independent Reviewed / Not reviewed header chip records the admin and date. Database triggers invalidate it on root or nested warehouse edits; the UI refreshes it after an edit. Optimistic revision checks reject a stamp against changed evidence. Clearing checks the saved stamp version and atomically records the actor in audit_logs; prior stamp events are retained. |
| 7, 12 | Mixed batches admit valid warehouses and return IDs grouped as sent, already in review, already reviewed (bulk only), not PEB, broker or not found. The send action, bulk dialog and Run QA show these outcomes. Out-of-scope dashboard cards explain why they cannot be sent. |
| 8 | Run QA starts empty, accepts comma/space/newline IDs or a named ID column in CSV/XLSX, deduplicates and displays the count. Partial retries retain successful chunks. |
| 9, 10, 13 | AI and manual review lists share dashboard search, four sort modes, uploader metadata and elapsed review days. |
| 14 | Selected AI reviews can be approved or dismissed with a count confirmation and comment. Dismissal requires a reason. Per-item conflicts remain visible; approval leaves employee assignment to its existing confirmation. |

Fresh admin authorization protects AI mutations, processing and decisions.
Review filter options/counts, warehouse summaries and review query parameters
on warehouse/map reads require fresh reviewer authorization (admins also have
this capability) and warehouse access. Options and counts respect the caller's
warehouse viewing scope, including searches and sender history. Ordinary users
cannot access those AI endpoints. The existing manual field flags and original
reviewer notes remain visible to warehouse viewers. Reviewer
summaries retain the existing own-entry, adjudicated-outcome scope, even with
view-all access; pending AI flags remain admin-only. Email matching treats SQL
wildcard characters literally. The dashboard and both review queues keep the
shared review controls inside their Filters panels.

## Limits and execution

- Bulk selections and ID imports: 10,000 unique positive warehouse IDs; CSV/XLSX:
  2 MB, one Warehouse ID/WH ID/ID column in the first sheet. Formulas, ambiguous
  headers and oversized expanded workbooks are rejected.
- A bulk preview expires after 15 minutes and is bound to the requesting admin.
  Requests reserve a durable operation ID and create runs of at most 100 items;
  retries reuse child run IDs, including after a lost response.
- AI evaluation uses the existing durable, bounded worker. The response queues
  work; it does not wait for all inference to finish. The queue and dashboard
  advance/poll pending runs. Unattended processing still depends on the existing
  deployment's worker/cron configuration; this change does not provision a new
  scheduler.
- Existing PEB/broker eligibility, model policy, field-review assignment,
  evidence freshness and employee verification rules remain in force. Both bulk
  decisions check the entire QA snapshot. On changed evidence the service saves
  the old decision in history, reports a conflict and schedules a new evaluation
  if the warehouse still exists. Only explicit handoff can create an assignment.
- Large sends are chunked and retryable, not an all-or-nothing transaction.
  Bulk approve/dismiss accepts at most 100 selected reviews and reports each
  success/conflict separately.

## Deployment

1. Deploy from both feature branches through the normal review/CI process.
   The existing QA and field-review migrations/configuration must already be
   installed. This release requires `AI_QA_SOURCE=warehouse`,
   `AI_QA_HANDOFF=field-review`, and QA storage in the application database/schema.
2. Before serving the new frontend, use the backend database role and explicitly
   set `AI_QA_DATABASE_URL` to that same database/schema. Run:

   ```sh
   node scripts/migrateWarehouseReviewStamp.js
   node scripts/migrateWarehouseReviewStamp.js --apply
   ```

   The first command prints the plan. Apply is transactional and repeatable,
   uses a five-second lock timeout, and verifies backend access, RLS, and the
   absence of public/API-role grants. It adds two tables and invalidation
   triggers; it does not backfill or mark existing warehouses Reviewed.
3. Build/install the backend normally (`npm ci` generates its Prisma client),
   release the backend, then release the matching dashboard. Retain the existing
   backend-only AI secrets and worker concurrency settings.
   Stamp revisions now accompany warehouse details, and status responses no
   longer supply a separate revision. Cached older dashboards safely disable
   Reviewed until users load the matching frontend.
4. In the deployed environment, check admin config/health, then use an authorized
   small PEB/non-PEB selection to verify the send summary, worker completion,
   Reviewed/edit invalidation and restricted employee result visibility.
   Local tests use synthetic inference; deployed credentials, provider behavior
   and production-scale latency still require the normal rollout smoke check.

Rollback the dashboard before the backend. Retain the additive tables, triggers
and audit history; existing employee assignments continue through their normal
workflow. The migration has been applied to the authorized live database; the
updated application has not been deployed to production.

## Initial implementation verification

New/modified unit tests accompany admission, filters, imports, bulk operations,
authorization, queue controls and retry handling. Disposable PostGIS integration
tests cover preview/send races, idempotency, sender/history matching, all sort
modes, shared manual stages, stamp invalidation and employee visibility.

| Final check | Result |
| --- | --- |
| Backend `npm run test:ci` | 117 suites, 2,442 tests passed; coverage thresholds passed |
| Full PostgreSQL integration suite | 17 suites, 453 tests passed using disposable Podman PostGIS |
| Dashboard `npm run test:coverage` | 73 files, 821 tests passed; global and per-file thresholds passed |
| Final UI regression checks after the browser-discovered receipt fix | 2 files, 9 tests passed |
| Dashboard lint and production build | Passed |
| Prisma schema and diff whitespace | Passed |
| End-to-end browser scenario | Passed against real API/database services with fixture inference; desktop/mobile screenshots, no horizontal overflow or browser runtime errors |

The first full dashboard coverage attempt had five 15-second test timeouts.
The final full run passed with a 30-second jsdom test budget, retaining the
assertions and coverage thresholds. Backend tests retain the existing unrelated
PPT Supertest open-handle diagnostic and exit successfully. Existing Ant Design
test warnings and the frontend bundle-size warning remain.

One comprehensive browser scenario was run, with debugging reruns. It exposed
a dashboard refresh that unmounted a card's send receipt; the receipt now lives
in the dashboard provider and has a unit regression. Subsequent test-only fixes
made uploader permissions explicit and used unambiguous, keyboard-accessible
Ant Design dropdown interactions. The final scenario passed, including the
fixture production build and waiting for the responsive layout before capture.
It also verifies that view-all uploaders see AI outcomes only on their own entries.
Optional WhatsApp delivery is not configured in this browser fixture; its
existing unavailable-state control is visible in the screenshots.

The backend and dashboard form-policy copies match. The separate workspace
Scout checkout has a pre-existing uncommitted policy edit, so the optional
three-repository `check:form-policy` command reports Scout drift. This change
does not modify or release Scout; that edit must be reconciled before a joint
three-repository release. Prisma schema validation passes.

Repeatable commands (use a disposable database for the last two):

```sh
npm run test:ci
TEST_DATABASE_URL=postgresql://... npm run test:integration
# From the matching dashboard checkout:
npm run lint
npm run test:coverage
npm run build
TEST_DATABASE_URL=postgresql://... npm run test:e2e -- e2e/ai-review-quick-fixes.e2e.mjs
```

The browser test builds the real dashboard, starts real Express services and a
fresh migrated PostgreSQL schema, and uses fixture inference. It exercises the
admin dashboard, uploader visibility, bulk/filter/file flows and bulk resolution,
then captures desktop and mobile views. It drops its schema on completion.
