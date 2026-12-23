const { randomBytes, randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { createSchema } = require('../helpers/fieldReviewDatabase');
const url = require('../helpers/testDatabaseUrl')(process.env.TEST_DATABASE_URL);
const schema = 'behavior_qa_' + randomBytes(8).toString('hex');
const root = new PrismaClient({ datasources: { db: { url } } });
const db = new PrismaClient({ datasources: { db: { url: url + '?schema=' + schema } } });
const { QaRepository } = require('../../src/warehouseQa/repository');
const { QaSource } = require('../../src/warehouseQa/source');
const { QaService } = require('../../src/warehouseQa/service');
const { QaOperations } = require('../../src/warehouseQa/operations');
const { FieldReviewService } = require('../../src/fieldReview/service');
const { result } = require('../fixtures/warehouseQa');
const repository = new QaRepository(db);
const source = new QaSource({ repository, sourceDb: () => db, mode: 'warehouse' });
const service = new QaService({ repository, source, worker: { drain: async () => {} }, handoffMode: 'field-review', fieldReviews: new FieldReviewService(db) });
const ops = new QaOperations(service);
const WarehouseModel = require('../../src/models/warehouseModel');
const WarehouseService = require('../../src/services/warehouseService');
const dashboard = new WarehouseService(new WarehouseModel(db));
const displayedWarehouse = async id => (await dashboard.getAllWarehouses({ ids: String(id) })).data[0];
const admin = { id: 1, name: 'Nihas', email: 'nihas@example.com', isAdmin: true };
const employee = { id: 2, name: 'Prem', email: 'prem@example.com', isAdmin: false };
const send = ids => service.create({ request_id: randomUUID(), warehouse_ids: ids, mode: 'BACKFILL', model: 'gpt-6.2-sol' }, admin);
beforeAll(async () => {
  await root.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  await createSchema(db);
  await require('../../scripts/migrateFieldReview').migrate(db, true);
  await require('../../scripts/migrateWarehouseQa').migrate(db, true);
  await require('../../scripts/migrateWarehouseReviewStamp').migrate(db, true);
  await require('../../scripts/migrateWarehouseReviewStamp').migrate(db, true); // repeatable
});
afterAll(async () => { await db.$disconnect(); await root.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`); await root.$disconnect(); });
beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE "WarehouseQaEvent","WarehouseQaItem","WarehouseQaRun","WarehouseQaCache","WarehouseQaCursor","WarehouseReviewStampEvent","WarehouseFieldReview",audit_logs CASCADE');
  await db.warehouse.deleteMany(); await db.verifiedNumber.deleteMany();
  await db.verifiedNumber.createMany({ data: [
    { id: 1, name: admin.name, email: admin.email, phone_number: 'test-admin', is_active: true, adminAccess: true },
    { id: 2, name: employee.name, email: employee.email, phone_number: 'test-employee', is_active: true, dashboardAccess: true, viewOwnWarehouseEntries: true }
  ] });
  const { warehouseData, ...form } = require('../fixtures/pptForm').completePptForm();
  for (const id of [101, 102, 103]) await db.warehouse.create({ data: { ...form, id, zone: 'North',
    handoverDate: new Date(form.handoverDate), warehouseType: id === 103 ? 'RCC' : 'PEB',
    uploadedBy: id === 102 ? 'other@example.com' : employee.email, city: 'Bhiwandi', micromarket: ['Bhiwandi North'],
    contactPerson: 'Saffron Logistics', contactNumber: '+91 98765 43210', createdAt: new Date('2026-12-08T18:30:00Z'),
    WarehouseData: { create: { ...warehouseData, powerKva: '5' } } } });
});
async function complete() { let item; while ((item = await repository.claim())) await repository.finish(item, { result: result(item.snapshot) }); }
test('bulk previews combine employee, city, micromarket and IST dates and sends replay without duplicate work', async () => {
  const preview = await ops.preview({ enteredBy: employee.email, city: 'Bhiwandi', micromarket: 'Bhiwandi North', enteredFrom: '2026-12-09', enteredTo: '2026-12-09' }, admin);
  expect(preview).toMatchObject({ count: 1, matched: 2, summary: { sent: [101], not_peb: [103] } });
  const body = { request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: 1 };
  const sent = await ops.send(body, admin);
  expect(sent).toMatchObject({ queued: 1, skipped: 1, summary: { sent: [101], not_peb: [103] } });
  expect(await ops.send(body, admin)).toMatchObject({ ...sent, replayed: true });
  await expect(ops.send(body, { ...admin, id: 3 })).rejects.toMatchObject({ status: 404 });
  expect((await repository.items(sent.runs[0])).length).toBe(1);
});
test('a Shed follows the same bulk preview, queue, approval and visibility rules as a PEB listing', async () => {
  await db.warehouse.update({ where: { id: 101 }, data: { warehouseType: 'Shed', totalSpaceSqft: [250000] } });
  const preview = await ops.preview({ enteredBy: employee.email }, admin);
  expect(preview).toMatchObject({ count: 1, summary: { sent: [101], not_peb: [103] } });
  const submitted = await ops.send({ request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: 1 }, admin);
  await complete();
  const run = submitted.runs[0];
  const review = await service.detail(run, 101, admin);
  expect(review.candidates).toContainEqual(expect.objectContaining({ field_key: 'warehouseType', verdict: 'BAD' }));
  expect(review.stage).toBe('AI_REVIEW');
  expect(review.entered_by).toBe(employee.email);
  expect(review.fields.contactNumber).toEqual({ validation: 'PHONE_VALID' });
  expect(await ops.counts({})).toMatchObject({ APPROVED: 0, AI_REVIEW: 1 });
  await service.mutate(run, 101, 'approve', { request_id: randomUUID(), expected_version: 0, note: 'Checked type and area.' }, admin);
  expect(await ops.counts({})).toMatchObject({ APPROVED: 1, AI_REVIEW: 0 });
  expect(await source.matchingIds({ reviewStage: 'APPROVED' })).toEqual([101]);
  expect(await db.warehouseFieldReview.count()).toBe(0);
});
test('preview-to-send races skip newly pending items while still admitting the rest', async () => {
  const preview = await ops.preview({}, admin);
  await send([101]);
  expect(await ops.send({ request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: 2 }, admin))
    .toMatchObject({ queued: 1, skipped: 2, summary: { sent: [102], already_in_review: [101], not_peb: [103] } });
});
test('bulk sends skip a review completed and dismissed after the preview', async () => {
  const preview = await ops.preview({}, admin);
  const run = await send([101]); await complete();
  await service.mutate(run.id, 101, 'dismiss', { request_id: randomUUID(), expected_version: 0, reason: 'NOT_ACTIONABLE', note: 'Resolved.' }, admin);
  expect(await ops.send({ request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: 2 }, admin))
    .toMatchObject({ queued: 1, skipped: 2, summary: { sent: [102], already_reviewed: [101], not_peb: [103] } });
});
test('queue full search, sender filters, employee filters, sorting and counts agree with the stored review stage', async () => {
  const run = await send([101, 102]); await complete();
  expect((await service.list('inbox', { search: 'Saffron', enteredBy: employee.email, sentBy: admin.email, sort: 'oldest' })).warehouses.map(r => r.warehouse_id)).toEqual([101]);
  expect((await service.list('inbox', { search: '9876543210' })).total).toBe(2);
  expect((await service.list('inbox', { sentBy: 'auto' })).total).toBe(0);
  await service.mutate(run.id, 101, 'approve', { request_id: randomUUID(), expected_version: 0, note: 'Checked.' }, admin);
  expect((await service.list('inbox', { stage: 'APPROVED' })).warehouses.map(r => r.warehouse_id)).toEqual([101]);
  expect(await ops.counts({})).toMatchObject({ APPROVED: 1, AI_REVIEW: 1 });
  expect(await source.matchingIds({ reviewStage: 'APPROVED' })).toEqual([101]);
});
test('historic out-of-scope evaluations stay out of the stage filter, queue and card', async () => {
  await send([101, 102]); await complete();
  await db.$executeRaw`UPDATE "WarehouseQaItem" SET snapshot=jsonb_set(snapshot, '{fields,warehouseType}', '"RCC"') WHERE "warehouseId"=102`;
  expect((await service.list('inbox', { stage: 'AI_REVIEW' })).total).toBe(1);
  expect(await ops.counts({})).toMatchObject({ AI_REVIEW: 1 });
  expect(await source.matchingIds({ reviewStage: 'AI_REVIEW' })).toEqual([101]);
  expect((await ops.summaries([102], admin))[0]).not.toHaveProperty('review');
});
test('restricted reviewers only get counts and filter suggestions from their own warehouses', async () => {
  await db.warehouse.update({ where: { id: 102 }, data: { city: 'Pune', micromarket: ['Hidden area'] } });
  await send([101]);
  await service.create({ request_id: randomUUID(), warehouse_ids: [102], mode: 'BACKFILL' }, { ...admin, id: 3, email: 'other-sender@example.com' });
  await complete();
  const scope = { uploadedBy: { equals: employee.email, mode: 'insensitive' } };
  expect(await ops.counts({}, scope)).toMatchObject({ AI_REVIEW: 1 });
  expect(await ops.counts({ search: '102' }, scope)).toMatchObject({ AI_REVIEW: 0 });
  const options = await ops.options(scope);
  expect(options.cities).toEqual(['Bhiwandi']);
  expect(options.micromarkets).toEqual(['Bhiwandi North']);
  expect(options.employees.map(person => person.value)).toEqual([employee.email]);
  expect(options.senders.map(person => person.value)).toEqual(['auto', admin.email]);
});
test('stage counts and dashboard filters keep a sender attached to the same review, including history', async () => {
  const first = await send([101]); await complete();
  await service.mutate(first.id, 101, 'dismiss', { request_id: randomUUID(), expected_version: 0, reason: 'NOT_ACTIONABLE', note: 'Resolved.' }, admin);
  await service.create({ request_id: randomUUID(), warehouse_ids: [101], mode: 'BACKFILL' }, { ...admin, id: 3, email: 'dhaval@example.com' });
  await complete();
  expect((await service.list('inbox', { sentBy: admin.email, stage: 'DISMISSED' })).total).toBe(1);
  expect(await ops.counts({ sentBy: admin.email })).toMatchObject({ AI_REVIEW: 0, DISMISSED: 1 });
  expect(await source.matchingIds({ sentBy: admin.email, reviewStage: 'AI_REVIEW' })).toEqual([]);
  expect(await source.matchingIds({ sentBy: admin.email, reviewStage: 'DISMISSED' })).toEqual([101]);
});
test('a nested edit holding the detail lock conflicts with stamping without blocking the editor', async () => {
  const before = await displayedWarehouse(101);
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "WarehouseData" WHERE "warehouseId"=101 FOR UPDATE`;
    await expect(ops.stamp(101, { expected_revision: before.review_revision }, admin))
      .rejects.toMatchObject({ status: 409, code: 'QA_SOURCE_CHANGED' });
    await tx.$executeRaw`UPDATE "WarehouseData" SET "powerKva"='99' WHERE "warehouseId"=101`;
  });
  expect((await ops.summaries([101], admin))[0].reviewed).toBeNull();
});
test('Reviewed is independent of Verified and clears after root and nested edits, with stale stamps rejected', async () => {
  const before = await displayedWarehouse(101);
  const stamp = await ops.stamp(101, { expected_revision: before.review_revision }, admin);
  expect(stamp.by).toBe(admin.name);
  expect(await source.matchingIds({ reviewedStatus: 'reviewed' })).toEqual([101]);
  await db.warehouse.update({ where: { id: 101 }, data: { city: 'Mumbai' } });
  expect((await ops.summaries([101], admin))[0].reviewed).toBeNull();
  await expect(ops.stamp(101, { expected_revision: before.review_revision }, admin)).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
  await ops.stamp(101, { expected_revision: (await displayedWarehouse(101)).review_revision }, admin);
  await db.warehouseData.update({ where: { warehouseId: 101 }, data: { powerKva: '200' } });
  expect(await source.matchingIds({ reviewedStatus: 'reviewed' })).toEqual([]);
  expect(await db.$queryRaw`SELECT count(*)::int AS n FROM "WarehouseReviewStampEvent"`).toEqual([{ n: 2 }]);
});
test('employees see neither pending AI flags nor another uploader’s reviewed result', async () => {
  const run = await send([101, 102]); await complete();
  const hidden = await ops.summaries([101, 102], employee);
  expect(hidden).toEqual([{ warehouse_id: 101, reviewed: null }]);
  for (const warehouseId of [101, 102]) await service.mutate(run.id, warehouseId, 'approve', { request_id: randomUUID(), expected_version: 0, note: 'Checked.' }, admin);
  const visible = await ops.summaries([101, 102], employee);
  expect(visible).toHaveLength(1); expect(visible[0]).toMatchObject({ warehouse_id: 101, review: { stage: 'APPROVED' } });
  expect(visible[0].revision).toBeUndefined();
});

test('Reviewed can be cleared and restored without changing warehouse data or deleting its history', async () => {
  const before = await displayedWarehouse(101);
  const stamp = await ops.stamp(101, { expected_revision: before.review_revision }, admin);
  const summary = (await ops.summaries([101], admin))[0];
  expect(summary.reviewed.version).toBe(stamp.version);
  expect(stamp.version).toMatch(/^[a-f0-9]{32}$/);
  await ops.clearStamp(101, { expected_version: stamp.version }, admin);
  expect((await ops.summaries([101], admin))[0].reviewed).toBeNull();
  expect(await source.matchingIds({ reviewedStatus: 'reviewed' })).toEqual([]);
  expect(await source.matchingIds({ reviewedStatus: 'not_reviewed' })).toContain(101);
  expect((await displayedWarehouse(101)).review_revision).toBe(before.review_revision);
  expect(await db.$queryRaw`SELECT count(*)::int AS n FROM "WarehouseReviewStampEvent"`).toEqual([{ n: 1 }]);
  const audit = await db.auditLog.findFirst({ where: { action: 'REVIEW_STAMP_CLEARED' } });
  expect(audit).toMatchObject({ entityId: '101', userEmail: admin.email, metadata: { version: stamp.version, previousReviewer: { email: admin.email } } });
  await ops.clearStamp(101, { expected_version: stamp.version }, admin);
  expect(await db.auditLog.count({ where: { action: 'REVIEW_STAMP_CLEARED' } })).toBe(1);
  const restored = await ops.stamp(101, { expected_revision: before.review_revision }, admin);
  expect(restored.version).not.toBe(stamp.version);
  await expect(ops.clearStamp(101, { expected_version: stamp.version }, admin)).rejects.toMatchObject({ code: 'QA_REVIEW_CHANGED' });
  expect((await ops.summaries([101], admin))[0].reviewed.version).toBe(restored.version);
});

test('stamp versions distinguish changes within the same JavaScript millisecond', async () => {
  await ops.stamp(101, { expected_revision: (await displayedWarehouse(101)).review_revision }, admin);
  await db.$executeRaw`UPDATE "WarehouseReviewStamp" SET "reviewedAt"='2026-12-16 10:00:00.123001+00'::timestamptz WHERE "warehouseId"=101`;
  const first = (await ops.summaries([101], admin))[0].reviewed;
  await db.$executeRaw`UPDATE "WarehouseReviewStamp" SET "reviewedAt"='2026-12-16 10:00:00.123999+00'::timestamptz WHERE "warehouseId"=101`;
  const second = (await ops.summaries([101], admin))[0].reviewed;
  expect(first.at).toEqual(second.at);
  expect(first.version).not.toBe(second.version);
  await expect(ops.clearStamp(101, { expected_version: first.version }, admin)).rejects.toMatchObject({ code: 'QA_REVIEW_CHANGED' });
  await ops.clearStamp(101, { expected_version: second.version }, admin);
  expect((await ops.summaries([101], admin))[0].reviewed).toBeNull();
});

test('failure to save the clear audit record leaves the Reviewed stamp active', async () => {
  const stamp = await ops.stamp(101, { expected_revision: (await displayedWarehouse(101)).review_revision }, admin);
  await db.$executeRawUnsafe(`CREATE FUNCTION reject_stamp_clear_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.action='REVIEW_STAMP_CLEARED' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$`);
  await db.$executeRawUnsafe('CREATE TRIGGER reject_stamp_clear_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_stamp_clear_audit()');
  try {
    await expect(ops.clearStamp(101, { expected_version: stamp.version }, admin)).rejects.toThrow();
    expect((await ops.summaries([101], admin))[0].reviewed.version).toBe(stamp.version);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER reject_stamp_clear_audit ON audit_logs');
    await db.$executeRawUnsafe('DROP FUNCTION reject_stamp_clear_audit()');
  }
});
test('bulk dismissal uses freshness checks and preserves per-item conflicts', async () => {
  const run = await send([101, 102]); await complete();
  await db.warehouse.update({ where: { id: 102 }, data: { clearHeightFt: '99 feet' } });
  const outcome = await ops.resolve({ request_id: randomUUID(), action: 'dismiss', reason: 'NOT_ACTIONABLE', note: 'Checked with the owner.',
    items: [101, 102].map(warehouse_id => ({ warehouse_id, run_id: run.id, expected_version: 0 })) }, admin);
  expect(outcome.succeeded).toEqual([101]); expect(outcome.failed[0]).toMatchObject({ warehouse_id: 102, code: 'QA_SOURCE_CHANGED' });
  expect((await repository.item(run.id, 101)).result.stage).toBe('DISMISSED');
  expect((await repository.item(run.id, 102)).result.stage).toBe('STALE');
  for (const [stage, id] of [['DISMISSED', 101], ['STALE', 102]]) {
    const filtered = await service.list('inbox', { stage, reviewerEmail: admin.email });
    expect(filtered.warehouses.map(row => row.warehouse_id)).toEqual([id]);
    expect((await service.list('inbox', { stage, reviewerEmail: employee.email })).total).toEqual(0);
  }
});

test('bulk approval rejects changed evidence, schedules a single recheck and never assigns an employee', async () => {
  const run = await send([101, 102]); await complete();
  await db.warehouse.update({ where: { id: 102 }, data: { clearHeightFt: '99 feet' } });
  const body = { request_id: randomUUID(), action: 'approve', note: 'Checked the original.',
    items: [101, 102].map(warehouse_id => ({ warehouse_id, run_id: run.id, expected_version: 0 })) };
  const outcome = await ops.resolve(body, admin);
  expect(outcome.succeeded).toEqual([101]);
  expect(outcome.failed).toMatchObject([{ warehouse_id: 102, code: 'QA_SOURCE_CHANGED' }]);
  expect((await repository.item(run.id, 102)).result).toMatchObject({ stage: 'STALE', recheck_run_id: expect.any(String) });
  expect((await service.list('inbox', { stage: 'STALE', reviewerEmail: admin.email })).total).toBe(1);
  expect(await ops.resolve(body, admin)).toEqual(outcome);
  expect((await repository.runs())).toHaveLength(2);
  expect(await db.warehouseFieldReview.count()).toBe(0);
});

test('ownership and employee matching treat email wildcards literally', async () => {
  await db.warehouse.update({ where: { id: 101 }, data: { uploadedBy: 'a_b@example.com' } });
  await db.warehouse.update({ where: { id: 102 }, data: { uploadedBy: 'axb@example.com' } });
  expect((await ops.summaries([101, 102], { email: 'a_b@example.com', isAdmin: false })).map(r => r.warehouse_id)).toEqual([101]);
  expect(await source.matchingIds({ enteredBy: 'a_b@example.com' })).toEqual([101]);
});

test('manual queue sorting, full search and the shared stage counts match the warehouse list', async () => {
  await db.verifiedNumber.update({ where: { id: 2 }, data: { editOwnWarehouseEntries: true } });
  await db.warehouse.update({ where: { id: 102 }, data: { uploadedBy: employee.email } });
  const reviews = [];
  for (const id of [101, 102]) reviews.push(await service.fieldReviews.create({ requestId: randomUUID(), warehouseId: id,
    fields: (id === 101 ? ['ratePerSqft'] : ['ratePerSqft', 'clearHeightFt']).map(key => ({ key, comment: 'Please confirm.' })) }, admin));
  await db.warehouseFieldReview.update({ where: { id: reviews[0].id }, data: { createdAt: new Date('2026-12-01T00:00:00Z') } });
  const ids = async sort => (await service.fieldReviews.list(admin, { view: 'employee', sort, search: 'Saffron', enteredBy: employee.email })).data.map(r => r.warehouseId);
  expect(await ids('most_flags')).toEqual([102, 101]);
  expect(await ids('least_flags')).toEqual([101, 102]);
  expect(await ids('oldest')).toEqual([101, 102]);
  expect(await ids('newest')).toEqual([102, 101]);
  expect(await ops.counts({})).toMatchObject({ employee: 2, verify: 0 });
  await db.warehouseFieldFlag.update({ where: { id: reviews[1].flags[0].id }, data: { status: 'AWAITING_ADMIN' } });
  expect(await ops.counts({})).toMatchObject({ employee: 1, verify: 1 });
  expect(await source.matchingIds({ reviewStage: 'verify' })).toEqual([102]);
  expect(await source.matchingIds({ reviewStage: 'employee' })).toEqual([101]);
});

test('manual sender filtering cannot borrow a matching sender from a different historical review', async () => {
  await db.verifiedNumber.update({ where: { id: 2 }, data: { editOwnWarehouseEntries: true } });
  const other = { id: 3, email: 'other-admin@example.com', name: 'Other admin', isAdmin: true };
  await db.verifiedNumber.create({ data: { ...other, isAdmin: undefined, phone_number: 'other-admin', is_active: true, adminAccess: true } });
  const create = who => service.fieldReviews.create({ requestId: randomUUID(), warehouseId: 101,
    fields: [{ key: 'ratePerSqft', comment: 'Please confirm.' }] }, who);
  const old = await create(admin);
  await db.warehouseFieldReview.update({ where: { id: old.id }, data: { closedAt: new Date() } });
  await db.warehouseFieldFlag.updateMany({ where: { reviewId: old.id }, data: { status: 'CANCELLED' } });
  const current = await create(other);
  expect((await service.fieldReviews.list(admin, { view: 'employee', sentBy: admin.email })).data).toEqual([]);
  expect((await service.fieldReviews.list(admin, { view: 'employee', sentBy: other.email })).data.map(r => r.id)).toEqual([current.id]);
  expect(await ops.counts({ sentBy: admin.email })).toMatchObject({ employee: 0, previous: 1 });
  expect(await source.matchingIds({ reviewStage: 'employee', sentBy: admin.email })).toEqual([]);
  expect(await source.matchingIds({ reviewStage: 'previous', sentBy: admin.email })).toEqual([101]);
  expect((await ops.options()).senders.map(s => s.value)).toEqual(expect.arrayContaining([admin.email, other.email]));
});

test('Reviewed rejects an edit between loading dashboard details and loading review status', async () => {
  const displayed = await displayedWarehouse(101);
  expect(displayed.review_revision).toMatch(/^[a-f0-9]{32}$/);
  await db.warehouseData.update({ where: { warehouseId: 101 }, data: { powerKva: '250' } });
  await ops.summaries([101], admin);
  await expect(ops.stamp(101, { expected_revision: displayed.review_revision }, admin)).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
  const refreshed = await displayedWarehouse(101);
  await expect(ops.stamp(101, { expected_revision: refreshed.review_revision }, admin)).resolves.toMatchObject({ by: admin.name });
});

test('stage counts support an inventory larger than the SQL parameter limit', async () => {
  await send([101]); await complete();
  const match = jest.spyOn(source, 'matchingIds').mockResolvedValue(Array.from({ length: 40000 }, (_, index) => index + 1));
  try {
    expect(await ops.counts({})).toMatchObject({ AI_REVIEW: 1 });
    const queue = await service.list('inbox', { stage: 'AI_REVIEW' });
    expect(queue.total).toBe(1);
    expect(queue.warehouses.map(w => w.warehouse_id)).toEqual([101]);
  }
  finally { match.mockRestore(); }
});

test('a failed run retried into a clean evaluation stays private until an admin explicitly approves it', async () => {
  const run = await send([101]);
  const engine = require('../../src/warehouseQa/engine');
  const { QaWorker } = require('../../src/warehouseQa/worker');
  let item = await repository.claim();
  await repository.finish(item, { result: engine.failed(item.snapshot, item.snapshot.as_of_date, 'gpt-6.2-sol', 'QA_OPENAI_HTTP_401'), error: 'QA_OPENAI_HTTP_401' });
  await service.mutate(run.id, 101, 'retry', { request_id: randomUUID(), expected_version: 0 }, admin);
  expect((await ops.summaries([101], admin))[0]).toMatchObject({ pending: true, run_id: run.id });
  expect((await ops.summaries([101], employee))[0]).not.toHaveProperty('review');
  item = await repository.claim();
  const worker = new QaWorker({ repository, inference: { evaluate: async snapshot => ({ result: { ...result(snapshot), candidates: [] } }) } });
  await worker.process(item);
  expect((await ops.summaries([101], employee))[0]).not.toHaveProperty('review');
  await service.mutate(run.id, 101, 'approve', { request_id: randomUUID(), expected_version: 2, note: 'Checked the clean evaluation.' }, admin);
  expect((await ops.summaries([101], employee))[0]).toMatchObject({ review: { stage: 'APPROVED', flag_count: 0 } });
  expect((await service.list('inbox', { stage: 'APPROVED' })).warehouses.map(w => w.warehouse_id)).toEqual([101]);
  expect(await source.matchingIds({ reviewStage: 'APPROVED' })).toEqual([101]);
  expect(await ops.counts({})).toMatchObject({ APPROVED: 1, AI_REVIEW: 0 });
});
