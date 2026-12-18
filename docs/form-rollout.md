# Warehouse form rollout

## Deferred warehouse retry release

**18 December 2026 · Deployment on hold.** Keep the three `codex/warehouse-retry-20261218` branches off `main` until the team resumes this work. The API and Dashboard deploy independently on pushes to `main`. The retry changes use the existing `StagedWarehouse` table.

The companion branches are [Dashboard](https://github.com/WareOnGo/WAG_Dashboard/tree/codex/warehouse-retry-20261218) and [Scout](https://github.com/WareOnGo/Scout-Frontend/tree/codex/warehouse-retry-20261218). The tested application commits were API `c5b518c`, Dashboard `c8ae57b` and Scout `c268aac`. Dashboard also has a test-only fix in `90621da`.

### When work resumes

- [ ] Decide how to handle permanent deletion. In local PostgreSQL, deleting an approved staging row left its master warehouse live. Retrying the same form then published a second warehouse. The proposed fix is to prevent permanent deletion while the linked warehouse exists. Agree on the behavior and add a regression test before release.
- [ ] Compare all three branches with current `main`. Rerun the [release checks](#release-checks) and verify that existing clients still work with the updated API.
- [ ] After approval, deploy the API first. On 18 December, both production preflights returned HTTP 200 but omitted `Idempotency-Key` from the allowed headers. Recheck `OPTIONS /api/warehouses` and `OPTIONS /api/warehouses/scout` from their actual client origins. Confirm the proxy forwards the header in a deployment test environment.
- [ ] Release the clients only after both checks pass. Verify a lost response and retry creates one submission. If rollback is needed, roll the clients back first. Remove the hold notices when the rollout is complete.

## Warehouse form requirements

The Scout and dashboard forms and their API routes enforce the required PPT v3 answers, with the BTS exceptions below. There is no environment flag or activation step. Outside those exceptions, existing blanks and unchanged legacy formats remain saveable; saved answers cannot be cleared. Measurements still use the existing string columns, for example `50 feet`; this release needs no schema migration.

Google pin verification is deferred on new Scout/dashboard submissions. Editing an existing Maps URL refreshes its coordinates before saving; unresolved links block that edit. Unchanged URLs do not trigger a lookup. Partner ingest keeps its existing coordinate enrichment.

Older clients cannot submit incomplete new records and need to reload to edit protected answers with the required snapshot. Let users finish or copy unfinished entries before refreshing because the dashboard does not persist unfinished edits across reloads.

Tests cover rejected incomplete new submissions, preserved legacy edits, international contact numbers, unit display and saving while Maps is unavailable.

## Retrying a warehouse creation

Deploy the API first, then both clients. No new table, migration or backfill is needed. The API derives the existing `StagedWarehouse.id` from the authenticated submitter, form source and random `Idempotency-Key` header. The primary key admits one insert. The original pending receipt, a fingerprint of the validated payload and a temporary processing ID are saved in `reviewMeta.submission` with the form. The review endpoints omit those internal fields. Other review metadata and the original `rawPayload` stay intact.

- After an uncertain result, retry the unchanged form. Keep the Dashboard editor open or restore the same Scout draft in the same browser. Closing the Dashboard editor, clearing browser storage or starting another form can generate a new key. A new key deliberately allows a second submission with identical details. A voice recording already attached to another form cannot be reused.
- Only the first writer attempts automatic approval. Publication and the approved receipt commit in the same database statement. A replay returns the original HTTP 201 receipt. For the current decision, look up the submission in the review queue. Edits, rejection, manual approval and reopening preserve the original receipt.
- A changed retry returns HTTP 409. Check the original submission before starting another form. If the first save is still processing, a retry waits up to two seconds before returning 409. Retry the same form shortly. After a one-minute interruption a retry can finalize a pending receipt for manual review. A delayed worker cannot then publish that submission automatically.
- Permanent deletion removes the only retry history. Deletion during an active save or a conflicting approval returns 409. After deletion, another attempt can create a duplicate even if the original master warehouse still exists. Keep staging rows for as long as a retry is possible. Use rejection for a review decision.

### Release checks

1. Check that the deployed API and proxy accept the `Idempotency-Key` header on both create routes, including browser preflight. Older clients and proxies that drop the header leave requests without retry protection. Partner ingestion and warehouse edits use their existing contracts.
2. In a disposable environment, discard a successful response and retry from each client with automatic approval both on and off. Expect identical receipt IDs, one staging row, a single create audit entry for a normally completed request, and zero or one new master warehouse according to the setting.
3. Run `npm run test:integration -- pptForm.test.js reopen.test.js promote.test.js` against disposable `warehouse_qa` databases with PostgreSQL set to UTC and Asia/Kolkata. Run Scout Playwright and Dashboard's `e2e/form.e2e.mjs` against the same backend version.

## BTS requirements

When Warehouse Type is BTS, Rate per sq ft, Compliances, Clear Height, Plinth Height, Number of Docks, Canopy Type, Flooring Type, Floor Strength, Ventilation Type, Power, Washroom Count, Fire NOC Available and Fire Safety Measures are optional. They stay visible, can be cleared intentionally, and still validate supplied values. Switching types never erases answers.

Land Parcel Size becomes mandatory for BTS. Listing Type, contact person and number, Address/State/City, Google Location URL, Land Type, Warehouse Type and Offered Area remain mandatory. Scout still requires Employee ID; the dashboard records the authenticated user. Handover remains mandatory; both modes remain available.

New submissions, full BTS form edits and BTS approvals require these answers. Unrelated partial edits, including availability-only saves, leave untouched legacy site details alone. Switching a saved BTS to another type revalidates the resulting requirements even for previously blank specifications. Conditional writes guard the warehouse type and dependent answers against concurrent changes.

Unanswered rate and compliances use empty strings in their existing non-null text columns; nullable building specifications remain null. No schema migration, backfill or fabricated zero/No answers are needed. Updated snapshots add land parcel size, listing type and compliances; these keys are optional for older client snapshots. Deploy the backend before or alongside both client updates.

## PPT v3 requirements outside BTS

The dashboard and Scout forms now also require the PPT v3 specification answers on new submissions:

- Clear height, flooring type, floor strength, dock count, plinth height, canopy and ventilation.
- Power (a measurement or the explicit **As per requirement** choice).
- At least one known washroom count; zero means there are none.
- An explicit Yes/No Fire NOC answer and fire safety measures (enter **None** when applicable).
- A handover date, or a whole-number lead time from 1–120 plus Days/Weeks/Months.

Warehouse type, address, Google Location, land type, offered area and rent remain required. Insulation and building stability certification are excluded from v3. V3 toilets now displays the stored washroom answer or **Unconfirmed** for old missing data; TCI is unchanged.

The form and API checks apply immediately. The old PPT and land/location rollout switches have been removed; leftover environment values do not disable validation. Requirements stay in the application, not the Prisma/PostgreSQL schema.

An existing saved blank may stay blank, including on pending submissions created before enforcement. Unchanged legacy formats remain saveable. Once a value is saved, neither an ordinary edit nor a staged or field-review correction can clear it. Corrections must supply valid replacements. Male and Female washroom counts are protected individually: `Male: 3; Female: 2` cannot become just `Female: 2`, but `Male: 0; Female: 2` is valid. A previously unknown count may remain unknown. Handover is validated as one selected timing answer; switching modes requires complete replacement timing, while saved inactive dates and lead times remain protected. Field-review mode switches retain the latest inactive timing. Omitted fields in partial edits are left alone. Old pending submissions may still be approved; partner ingest retains its existing contract.

These are application validations, with no Prisma/PostgreSQL schema change, backfill or ID/date cutoff. Existing warehouses without a `WarehouseData` row can save edits and fill their missing details: a nested upsert creates the relation when needed. Field-review verification rechecks the live, locked row, including proposals submitted before enforcement.

The updated forms freeze `expectedFormValues` from the original record when opened. This request-only metadata contains every protected PPT answer and all four handover values; it is validated and never persisted. Background contact refreshes do not replace this baseline. The API removes unchanged protected answers from the update, so saving an Address edit from an older form cannot revert a newer Power answer. An intentional conflicting edit returns HTTP 409 / `FORM_FIELDS_CHANGED`; the draft stays open and the user must refresh the list, reopen the record and check the latest answers. Retrying an already-applied answer is safe. Conditional update predicates also close the gap between the service read and database write, including simultaneous nested edits and creation of a missing details row. This concurrency contract covers the protected PPT fields and handover; it does not extend to every unrelated warehouse field.

Protected-field edits without `expectedFormValues` return HTTP 409 with instructions to reopen the form. An older loaded JavaScript bundle needs a page refresh before reopening. Existing records may still retain their old blanks; their age does not bypass validation when a saved answer changes.

Scout drafts retain the existing storage key and move to version 3. A pre-v3 draft's default `false` Fire NOC value is reset to unanswered, since the old switch could not distinguish an explicit No from no answer. Other draft data and uploads are retained. Final submission revalidates every step.

The backend's pure `src/utils/pptFormPolicy.js` is the canonical rule body. Regenerate the dashboard and Scout copies with `node scripts/syncPptFormPolicy.cjs --write` from the backend; only CommonJS versus ESM exports differ. Before releasing, run `npm run check:form-policy` with `Backend_Repository`, `Frontend_Repository` and `Scout_Frontend` checked out beside one another. The check fails for missing or different copies. Each repository also has the same field-by-field contract tests; both clients validate their serialized control values. API validation accepts only the writable request paths, so read-shaped or stale nested objects cannot satisfy missing form answers.

Checks cover every required field on create and edit, legacy blanks, valid replacements, zero/No/None, units, partial handovers, drafts, manual and automatic approval, stale field-review proposals, individual washroom clearing, missing details rows, simultaneous saves, two-tab stale edits, idempotent retries, and v3 display. Run the normal unit suites in all three repositories, backend `test:integration` for `pptForm.test.js` and `fieldReview.test.js`, dashboard `e2e/form.e2e.mjs`, and Scout `e2e/readiness.e2e.mjs`, plus `check:form-policy` and both frontend production builds. Integration/browser tests require the guarded disposable local `warehouse_qa` database; they never use the checkout's live `.env`.
