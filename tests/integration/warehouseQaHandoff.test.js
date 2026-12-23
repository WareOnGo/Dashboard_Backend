const { randomBytes, randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { createSchema } = require('../helpers/fieldReviewDatabase');
const testDatabaseUrl = require('../helpers/testDatabaseUrl');
const { migrate: migrateReviews } = require('../../scripts/migrateFieldReview');
const { migrate: migrateQa } = require('../../scripts/migrateWarehouseQa');
const { FieldReviewService } = require('../../src/fieldReview/service');
const { FieldReviewNotifications } = require('../../src/fieldReview/notifications');
const { QaRepository } = require('../../src/warehouseQa/repository');
const { QaSource } = require('../../src/warehouseQa/source');
const { QaService } = require('../../src/warehouseQa/service');
const { QaWorker } = require('../../src/warehouseQa/worker');
const { result } = require('../fixtures/warehouseQa');
const { completePptForm } = require('../fixtures/pptForm');
const { cleanup } = require('../../scripts/cleanupDeletedWarehouseReviews');

const schema = 'behavior_qa_' + randomBytes(8).toString('hex');
const base = testDatabaseUrl(process.env.TEST_DATABASE_URL);
const root = new PrismaClient({ datasources: { db: { url: base } } });
const db = new PrismaClient({ datasources: { db: { url: base + '?schema=' + schema } } });
const repository = new QaRepository(db);
const notifications = new FieldReviewNotifications(db, { config: {
  endpoint: 'https://ramesh.invalid/v1/outbound-messages', key: 'fixture-secret', dashboardUrl: 'https://dashboard.invalid'
} });
notifications.wake = jest.fn();
const fieldReviews = new FieldReviewService(db, null, null, notifications);
const source = new QaSource({ repository, sourceDb: () => db, mode: 'warehouse' });
const idle = { drain: jest.fn().mockResolvedValue() };
const service = new QaService({
  repository,
  source,
  worker: idle,
  fieldReviews,
  handoffMode: 'field-review',
  runBy: 'Raghav'
});
const admin = { id: 1, name: 'Admin fixture', email: 'qa-admin@wareongo.com' };
const employee = { email: 'qa-employee@wareongo.com' };
const whid = 4821;
const power = 'warehouseData.powerKva';
let created = false;

beforeAll(async () => {
  await root.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  created = true;
  await createSchema(db);
  await migrateReviews(db, true);
  await require('../../scripts/migrateFieldReviewNotifications').migrate(db, true);
  await migrateQa(db, true);
});
afterAll(async () => {
  await db.$disconnect();
  if (created) await root.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
  await root.$disconnect();
});
beforeEach(async () => {
  await db.$executeRawUnsafe(
    'TRUNCATE "WarehouseQaEvent","WarehouseQaItem","WarehouseQaRun","WarehouseQaCache","WarehouseQaCursor","WarehouseFieldReviewEvent","WarehouseFieldFlag","WarehouseFieldReview","WarehouseFieldVersion","WarehouseFieldEdit","WarehouseData","Warehouse","VerifiedNumber",audit_logs,app_setting CASCADE'
  );
  await notifications.settings().setQaWhatsAppAlerts(true, admin.email);
  await db.verifiedNumber.createMany({
    data: [
      {
        id: 1,
        name: 'Admin fixture',
        email: admin.email,
        phone_number: 'qa-admin',
        is_active: true,
        adminAccess: true
      },
      {
        id: 2,
        name: 'Employee fixture',
        email: employee.email,
        phone_number: '9876543210',
        is_active: true,
        dashboardAccess: true,
        viewOwnWarehouseEntries: true,
        viewAllWarehouseEntries: true
      },
      {
        id: 3,
        name: 'Other employee',
        email: 'other@wareongo.com',
        phone_number: 'qa-other',
        is_active: true,
        dashboardAccess: true,
        viewOwnWarehouseEntries: true,
        viewAllWarehouseEntries: true
      }
    ]
  });
  const { warehouseData, ...form } = completePptForm();
  await db.warehouse.create({
    data: {
      ...form,
      id: whid,
      uploadedBy: 'Employee fixture',
      zone: 'North',
      handoverDate: new Date(form.handoverDate),
      builtup_area: '10000 sq ft',
      carpet_area: '9000 sq ft',
      WarehouseData: { create: { ...warehouseData, powerKva: '5 watts' } }
    }
  });
});

async function evaluated() {
  const run = await service.create(
    { request_id: randomUUID(), warehouse_ids: [whid], mode: 'BACKFILL', model: 'gpt-6.2-sol' },
    admin
  );
  const item = await repository.claim();
  await repository.finish(item, { result: result(item.snapshot) });
  return { run, review: await service.detail(run.id, whid, admin) };
}
function approval(review, { human = [], approve = [power], assigneeId = 2 } = {}) {
  return {
    request_id: randomUUID(),
    expected_version: review.version,
    assignee_id: assigneeId,
    review: {
      machine: review.candidates.map((candidate) => ({
        field_key: candidate.field_key,
        decision: approve.includes(candidate.field_key) ? 'APPROVED' : 'REJECTED',
        note: 'Reviewed against the source record.',
        reason: approve.includes(candidate.field_key) ? null : 'NOT_ACTIONABLE'
      })),
      human
    }
  };
}
const confirm = (run, body, actor = admin) => service.mutate(run.id, whid, 'confirm', body, actor);

describe('deleted warehouse review cleanup', () => {
  const options = { warehouseIds: [whid], actorEmail: admin.email, runBy: 'Raghav' };
  const queue = () => service.create({ request_id: randomUUID(), warehouse_ids: [whid],
    mode: 'BACKFILL', model: 'gpt-6.2-sol' }, admin);
  const workerFor = (inference) => new QaWorker({ repository, inference, handoffMode: 'field-review' });
  async function removeSource() {
    await db.warehouse.delete({ where: { id: whid } });
    await db.auditLog.create({ data: {
      entity: 'warehouse', entityId: String(whid), action: 'DELETE', userEmail: admin.email
    } });
  }
  async function bothReviews() {
    const evaluatedRow = await evaluated();
    const manual = await fieldReviews.create({
      requestId: randomUUID(), warehouseId: whid, assigneeId: 2,
      fields: [{ key: 'clearHeightFt', comment: 'Preserve this manual review note.' }]
    }, admin);
    return { ...evaluatedRow, manual };
  }

  test('native AI lists and counts hide deletion immediately, while direct snapshots remain available', async () => {
    const { run, review } = await evaluated();
    expect((await service.summary()).pending_reviews).toBe(1);
    await service.mutate(run.id, whid, 'decision', {
      request_id: randomUUID(), expected_version: review.version,
      field_key: review.candidates[0].field_key, decision: 'APPROVED', note: 'Recorded decision.'
    }, admin);
    expect(await service.reviewers('inbox')).toHaveLength(1);
    await removeSource();
    for (const id of ['inbox', run.id]) {
      for (const stage of ['AI_REVIEW', 'all']) {
        const page = await service.list(id, { stage, search: String(whid) });
        expect(page.warehouses).toEqual([]);
        expect(page).toMatchObject({ total: 0, flagged_columns: 0 });
      }
      expect(await service.reviewers(id)).toEqual([]);
    }
    expect(await service.summary()).toMatchObject({ pending_reviews: 0, pending_warehouses: 0, flagged_columns: 0 });
    expect((await service.runs())[0].warehouse_count).toBe(0);
    expect(await service.detail(run.id, whid, admin)).toMatchObject({
      snapshot_id: review.snapshot_id, assignment: { unavailable: true }
    });
  });

  test('historical exports retain deleted snapshots and events before and after cleanup', async () => {
    const { run, review } = await evaluated();
    await service.mutate(run.id, whid, 'decision', {
      request_id: randomUUID(), expected_version: review.version,
      field_key: review.candidates[0].field_key, decision: 'APPROVED', note: 'Keep this historical note.'
    }, admin);
    await removeSource();
    for (const id of [run.id, 'inbox']) {
      const exported = await service.export(id);
      expect(exported).toMatchObject({ total: 1, page: 1, limit: 1000 });
      expect(exported.warehouses[0]).toMatchObject({ warehouse_id: whid, snapshot_id: review.snapshot_id });
      expect(exported.warehouses[0].candidates[0].admin_note).toBe('Keep this historical note.');
      expect(exported.warehouses[0].events.some(event => event.action === 'DECISION')).toBe(true);
      expect((await service.list(id, { stage: 'all' })).total).toBe(0);
    }
    await cleanup(db, { ...options, apply: true });
    const exported = await service.export(run.id);
    expect(exported.warehouses[0]).toMatchObject({ stage: 'STALE', fields: review.fields });
    expect(exported.warehouses[0].events.some(event => event.action === 'WAREHOUSE_DELETED')).toBe(true);
    await expect(service.export('missing-run')).rejects.toMatchObject({ code: 'QA_RUN_NOT_FOUND' });
  });

  test('deleted history still counts toward the export limit instead of returning a truncated archive', async () => {
    const { run } = await evaluated();
    await removeSource();
    await db.$executeRaw`INSERT INTO "WarehouseQaItem" ("runId", "warehouseId", status, snapshot, result)
      SELECT i."runId", n, i.status, jsonb_set(i.snapshot, '{warehouse_id}', to_jsonb(n)),
        jsonb_set(i.result, '{warehouse_id}', to_jsonb(n))
      FROM "WarehouseQaItem" i CROSS JOIN generate_series(1, 999) n WHERE i."runId"=${run.id}`;
    expect((await service.list(run.id, { stage: 'all' })).total).toBe(0);
    const exported = await service.export(run.id);
    expect(exported.total).toBe(1000);
    expect(exported.warehouses).toHaveLength(1000);
    await db.$executeRaw`INSERT INTO "WarehouseQaItem" ("runId", "warehouseId", status, snapshot, result)
      SELECT "runId", 1000, status, jsonb_set(snapshot, '{warehouse_id}', '1000'::jsonb),
        jsonb_set(result, '{warehouse_id}', '1000'::jsonb)
      FROM "WarehouseQaItem" WHERE "runId"=${run.id} AND "warehouseId"=${whid}`;
    for (const id of [run.id, 'inbox'])
      await expect(service.export(id)).rejects.toMatchObject({ status: 413, code: 'QA_EXPORT_TOO_LARGE' });
  });

  test.each(['AI_REVIEW', 'STALE'])('cleanup retires failed %s work without losing its error evidence', async stage => {
    const { run } = await evaluated();
    const before = await repository.item(run.id, whid);
    const saved = { ...before.result, stage, ...(stage === 'STALE'
      ? { staleness: { current: false, reason: 'SOURCE_DELETED', changed_fields: [] } } : {}) };
    await db.warehouseQaItem.update({ where: { runId_warehouseId: { runId: run.id, warehouseId: whid } },
      data: { result: saved, status: 'FAILED', error: 'QA_OPENAI_HTTP_503', artifact: { evidence: 'preserved' } } });
    await removeSource();
    expect((await service.status(run.id)).status).toBe('PARTIAL');
    await cleanup(db, { ...options, apply: true });
    const after = await repository.item(run.id, whid);
    expect(after).toMatchObject({ status: 'SKIPPED', error: null, snapshot: before.snapshot,
      artifact: { evidence: 'preserved' }, result: { stage: 'STALE', candidates: before.result.candidates } });
    expect(await service.status(run.id)).toMatchObject({ status: 'COMPLETED', counts: { FAILED: 0, SKIPPED: 1 } });
    expect((await service.runs()).find(row => row.id === run.id).status).toBe('COMPLETED');
    expect((await repository.queueHealth()).failed).toBe(0);
    expect((await repository.events(run.id, whid)).find(event => event.action === 'WAREHOUSE_DELETED').payload)
      .toMatchObject({ previous_status: 'FAILED', previous_error: 'QA_OPENAI_HTTP_503', previous_stage: stage });
    expect((await cleanup(db, { ...options, apply: true })).changed).toEqual([]);
  });

  test.each(['before claim', 'after claim'])('deletion %s skips inference once and completes the batch', async timing => {
    const run = await queue();
    if (timing === 'before claim') await removeSource();
    const item = await repository.claim();
    if (timing === 'after claim') await removeSource();
    const inference = { evaluate: jest.fn() };
    const worker = workerFor(inference);
    await worker.process(item);
    await worker.process(item);
    expect(inference.evaluate).not.toHaveBeenCalled();
    expect(await repository.item(run.id, whid)).toMatchObject({ status: 'SKIPPED', result: null,
      snapshot: item.snapshot, error: null, leaseToken: null, leaseUntil: null });
    expect(await service.status(run.id)).toMatchObject({ status: 'COMPLETED', counts: { SKIPPED: 1, FAILED: 0 } });
    expect((await service.list(run.id)).total).toBe(0);
    const events = (await repository.events(run.id, whid)).filter(event => event.action === 'QA_SKIPPED');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ reason: 'SOURCE_DELETED', scope: 'PER_WHID', runBy: 'Raghav', warehouse_writes: 0 });
  });

  test.each(['success', 'retryable failure'])('deletion during inference prevents a late %s from creating work', async outcome => {
    const run = await queue();
    const item = await repository.claim();
    const inference = { evaluate: jest.fn(async snapshot => {
      // A real DELETE during the callback also proves no database lock is held across inference.
      await removeSource();
      if (outcome === 'retryable failure') throw new Error('simulated provider failure');
      return { result: result(snapshot) };
    }) };
    await workerFor(inference).process(item);
    expect(inference.evaluate).toHaveBeenCalledTimes(1);
    expect(await repository.item(run.id, whid)).toMatchObject({ status: 'SKIPPED', result: null, error: null });
    const events = await repository.events(run.id, whid);
    expect(events.some(event => ['QA_EVALUATED', 'QA_RETRY_SCHEDULED', 'QA_EVALUATION_FAILED'].includes(event.action))).toBe(false);
    expect(events.filter(event => event.action === 'QA_SKIPPED')).toHaveLength(1);
    expect(await repository.claim()).toBeUndefined();
  });

  test('an expired worker cannot retire a replacement lease; deletion retains earlier retry evidence', async () => {
    const { run } = await evaluated();
    const before = await repository.item(run.id, whid);
    await db.warehouseQaItem.update({ where: { runId_warehouseId: { runId: run.id, warehouseId: whid } },
      data: { artifact: { evidence: 'prior response' } } });
    await repository.requeue(run.id, whid, before.result);
    const old = await repository.claim();
    await db.$executeRaw`UPDATE "WarehouseQaItem" SET "leaseUntil"=now()-interval '1 second' WHERE "runId"=${run.id}`;
    const replacement = await repository.claim();
    await removeSource();
    const inference = { evaluate: jest.fn() };
    const worker = workerFor(inference);
    await worker.process(old);
    expect((await repository.item(run.id, whid)).leaseToken).toBe(replacement.leaseToken);
    expect((await repository.events(run.id, whid)).filter(event => event.action === 'QA_SKIPPED')).toHaveLength(0);
    await worker.process(replacement);
    await worker.process(old);
    const after = await repository.item(run.id, whid);
    expect(after).toMatchObject({ status: 'SKIPPED', artifact: { evidence: 'prior response' }, snapshot: before.snapshot,
      result: { stage: 'STALE', candidates: before.result.candidates, checks: before.result.checks,
        version: before.result.version + 1, staleness: { reason: 'SOURCE_DELETED' } } });
    expect((await repository.events(run.id, whid)).filter(event => event.action === 'QA_SKIPPED')).toHaveLength(1);
    expect(inference.evaluate).not.toHaveBeenCalled();
  });

  test('source-check outages leave work recoverable instead of declaring a deletion', async () => {
    const run = await queue();
    const item = await repository.claim();
    const inference = { evaluate: jest.fn() };
    const check = jest.spyOn(repository, 'sourceExists').mockRejectedValueOnce(new Error('source unavailable'));
    try { await expect(workerFor(inference).process(item)).rejects.toThrow('source unavailable'); }
    finally { check.mockRestore(); }
    expect(inference.evaluate).not.toHaveBeenCalled();
    expect((await repository.item(run.id, whid)).status).toBe('RUNNING');
    expect((await repository.events(run.id, whid)).some(event => event.action === 'QA_SKIPPED')).toBe(false);
  });

  test('a skip and its review retirement roll back together if the audit write fails', async () => {
    const run = await queue();
    const item = await repository.claim();
    await removeSource();
    await db.$executeRawUnsafe(`CREATE FUNCTION reject_deleted_qa_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='QA_SKIPPED' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$`);
    await db.$executeRawUnsafe('CREATE TRIGGER reject_deleted_qa_event BEFORE INSERT ON "WarehouseQaEvent" FOR EACH ROW EXECUTE FUNCTION reject_deleted_qa_event()');
    try {
      await expect(workerFor({ evaluate: jest.fn() }).process(item)).rejects.toThrow();
      expect(await repository.item(run.id, whid)).toEqual(item);
      expect((await repository.events(run.id, whid)).some(event => event.action === 'QA_SKIPPED')).toBe(false);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER reject_deleted_qa_event ON "WarehouseQaEvent"');
      await db.$executeRawUnsafe('DROP FUNCTION reject_deleted_qa_event()');
    }
  });

  test('live native sources still evaluate normally', async () => {
    const run = await queue();
    const item = await repository.claim();
    const inference = { evaluate: jest.fn(async snapshot => ({ result: result(snapshot) })) };
    await workerFor(inference).process(item);
    expect(inference.evaluate).toHaveBeenCalledTimes(1);
    expect((await repository.item(run.id, whid)).status).toBe('COMPLETED');
    expect((await service.list(run.id)).total).toBe(1);
    expect((await repository.events(run.id, whid)).filter(event => event.action === 'QA_EVALUATED')).toHaveLength(1);
  });

  test('the result-save source lock blocks deletion only until that short transaction ends', async () => {
    await repository.transaction(async repo => {
      expect(await repo.sourceExists(whid, true)).toBe(true);
      await expect(db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout='100ms'`;
        await tx.warehouse.delete({ where: { id: whid } });
      })).rejects.toThrow();
    });
    expect(await repository.sourceExists(whid)).toBe(true);
    await removeSource();
    expect(await repository.sourceExists(whid)).toBe(false);
  });

  test('a replacement finishing during admin confirmation cannot deadlock warehouse and QA item locks', async () => {
    const previous = await evaluated();
    const snapshot = (await repository.item(previous.run.id, whid)).snapshot;
    // Older releases admitted overlapping runs. Preserve their valid review history.
    const next = await repository.transaction(repo => service.enqueue(repo, {
      request_id: randomUUID(), warehouse_ids: [whid], mode: 'RECHECK', model: 'gpt-6.2-sol'
    }, admin, [snapshot]));
    await db.$executeRaw`UPDATE "WarehouseQaItem" SET "createdAt"=now()-interval '1 minute'
      WHERE "runId"=${previous.run.id}`;
    const item = await repository.claim();
    const body = approval(previous.review);
    const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
    const sourceLocked = gate(), releaseWorker = gate(), adminStarted = gate();
    const sourceExists = QaRepository.prototype.sourceExists;
    const lock = QaRepository.prototype.lock;
    let adminPid;
    const sourceSpy = jest.spyOn(QaRepository.prototype, 'sourceExists').mockImplementation(async function(id, locked) {
      const found = await sourceExists.call(this, id, locked);
      if (locked) { sourceLocked.resolve(); await releaseWorker.promise; }
      return found;
    });
    const lockSpy = jest.spyOn(QaRepository.prototype, 'lock').mockImplementation(async function(key) {
      await lock.call(this, key);
      if (key === 'qa-review-request:' + body.request_id) {
        [adminPid] = await this.db.$queryRaw`SELECT pg_backend_pid() AS pid`;
        adminStarted.resolve();
      }
    });
    let settled;
    try {
      const processing = workerFor({ evaluate: async row => ({ result: result(row) }) }).process(item);
      await sourceLocked.promise;
      settled = Promise.allSettled([processing, confirm(previous.run, body)]);
      await adminStarted.promise;
      // Wait for a database lock, rather than relying on an arbitrary race delay.
      let blocked = false;
      const deadline = Date.now() + 3000;
      while (!blocked && Date.now() < deadline) {
        const [state] = await db.$queryRaw`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${adminPid.pid}`;
        blocked = state?.wait_event_type === 'Lock';
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      releaseWorker.resolve();
      const [evaluation, confirmation] = await settled;
      expect(confirmation.reason?.meta?.code).not.toBe('40P01');
      expect(evaluation.status).toBe('fulfilled');
      expect(confirmation).toMatchObject({ status: 'rejected', reason: { code: 'QA_REVIEW_CONFLICT' } });
      expect((await repository.item(next.id, whid)).status).toBe('COMPLETED');
      expect((await repository.item(previous.run.id, whid)).result.stage).toBe('SUPERSEDED');
      expect(await db.warehouseFieldReview.count()).toBe(0);
    } finally {
      releaseWorker.resolve();
      if (settled) await settled;
      sourceSpy.mockRestore();
      lockSpy.mockRestore();
    }
  });

  test('the backend runtime wires native deletion checks into the worker used by manual processing', async () => {
    const runtime = require('../../src/warehouseQa/runtime');
    const env = { AI_QA_ENABLED: 'true', AI_QA_SOURCE: 'warehouse', AI_QA_HANDOFF: 'field-review',
      AI_QA_DATABASE_URL: base + '?schema=' + schema, DATABASE_URL: base + '?schema=' + schema };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    let inference;
    try {
      // Queue via the idle fixture, then exercise the actual configured runtime's
      // bounded manual processing path. It shares this disposable database only.
      const run = await queue();
      await removeSource();
      const native = runtime.getService({ fieldReviews });
      inference = jest.spyOn(native.worker.inference, 'evaluate');
      expect(await native.processRun(run.id)).toMatchObject({ status: 'COMPLETED', counts: { SKIPPED: 1 } });
      expect(inference).not.toHaveBeenCalled();
    } finally {
      await runtime.stop();
      inference?.mockRestore();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  test('dry-run makes no changes; apply preserves evidence and records one cleanup audit per WHID; repeat is a no-op', async () => {
    const { run, manual } = await bothReviews();
    await removeSource();
    const before = await repository.item(run.id, whid);
    const flagBefore = await db.warehouseFieldFlag.findUnique({ where: { id: manual.flags[0].id } });
    expect((await cleanup(db, options)).changed[0]).toMatchObject({ warehouse_id: whid, cancelled_flags: 1 });
    expect(await repository.item(run.id, whid)).toEqual(before);
    expect(await db.warehouseFieldFlag.findUnique({ where: { id: flagBefore.id } })).toEqual(flagBefore);
    const applied = await cleanup(db, { ...options, apply: true });
    expect(applied.changed).toHaveLength(1);
    const after = await repository.item(run.id, whid);
    expect(after.snapshot).toEqual(before.snapshot);
    expect(after.result.candidates).toEqual(before.result.candidates);
    expect(after.result.checks).toEqual(before.result.checks);
    expect(after.result).toMatchObject({ stage: 'STALE', staleness: { reason: 'SOURCE_DELETED' } });
    const flag = await db.warehouseFieldFlag.findUnique({ where: { id: flagBefore.id } });
    expect(flag).toMatchObject({ status: 'CANCELLED', decision: 'CANCELLED',
      comment: flagBefore.comment, originalValue: flagBefore.originalValue, version: flagBefore.version + 1 });
    expect((await db.warehouseFieldReview.findUnique({ where: { id: manual.id } })).closedAt).not.toBeNull();
    expect((await fieldReviews.detail(manual.id, admin)).deleted).toBe(true);
    const audits = await db.auditLog.findMany({ where: { action: 'REVIEW_CLEANUP' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entityId: String(whid), userEmail: admin.email,
      metadata: { scope: 'PER_WHID', runBy: 'Raghav', warehouse_writes: 0 } });
    expect((await repository.events(run.id, whid)).filter(event => event.action === 'WAREHOUSE_DELETED')).toHaveLength(1);
    expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'WAREHOUSE_DELETED' } })).toBe(1);
    expect((await cleanup(db, { ...options, apply: true })).changed).toEqual([]);
    expect(await db.auditLog.count({ where: { action: 'REVIEW_CLEANUP' } })).toBe(1);
    expect(await db.warehouse.count()).toBe(0);
  });

  test.each(['live source', 'no deletion audit', 'inactive admin', 'queued QA'])(
    '%s prevents cleanup', async condition => {
      const { run, manual } = await bothReviews();
      if (condition !== 'live source') await removeSource();
      if (condition === 'no deletion audit') await db.auditLog.deleteMany();
      if (condition === 'inactive admin') await db.verifiedNumber.update({ where: { id: 1 }, data: { is_active: false } });
      if (condition === 'queued QA') await db.warehouseQaItem.update({ where: {
        runId_warehouseId: { runId: run.id, warehouseId: whid }
      }, data: { status: 'QUEUED' } });
      const before = await repository.item(run.id, whid);
      await expect(cleanup(db, { ...options, apply: true })).rejects.toThrow();
      expect(await repository.item(run.id, whid)).toEqual(before);
      expect((await db.warehouseFieldReview.findUnique({ where: { id: manual.id } })).closedAt).toBeNull();
      expect(await db.auditLog.count({ where: { action: 'REVIEW_CLEANUP' } })).toBe(0);
    }
  );

  test('a failure on another requested WHID rolls back the whole cleanup and its audit trail', async () => {
    const { run, manual } = await bothReviews();
    await removeSource();
    const before = await repository.item(run.id, whid);
    await expect(cleanup(db, { ...options, warehouseIds: [whid, whid + 1], apply: true }))
      .rejects.toThrow('DELETION_AUDIT_REQUIRED');
    expect(await repository.item(run.id, whid)).toEqual(before);
    expect((await db.warehouseFieldReview.findUnique({ where: { id: manual.id } })).closedAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: 'REVIEW_CLEANUP' } })).toBe(0);
    expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'WAREHOUSE_DELETED' } })).toBe(0);
  });
});

describe('admin media flags from AI review', () => {
  const gallery = {
    images: [1, 2, 3, 4].map(n => 'https://media.example.test/warehouse-' + n + '.jpg'),
    videos: ['https://media.example.test/walkthrough.mp4'],
    docs: ['https://media.example.test/plan.pdf']
  };
  const seed = (media) => db.warehouse.update({ where: { id: whid }, data: { media } });
  const context = (review) => review.manual_fields.find((field) => field.key === 'media');
  const flag = (review, changes = {}) => ({
    field_key: 'media',
    note: 'Check whether the photos and plan show this warehouse.',
    context_hash: context(review).context_hash,
    ...changes
  });

  test('existing evaluations expose current media for manual review without adding it to inference', async () => {
    const { run, review } = await evaluated();
    await seed(gallery);
    const refreshed = await service.detail(run.id, whid, admin);
    expect(context(refreshed)).toMatchObject({ key: 'media', type: 'media', value: gallery });
    expect(context(refreshed).context_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(context(refreshed).context_hash).not.toBe(context(review).context_hash);
    expect(refreshed.snapshot_id).toBe(review.snapshot_id);
    expect(refreshed.fields.media).toEqual({ imageCount: 0, verified: false });
    expect((await repository.item(run.id, whid)).snapshot.fields.media).toEqual(refreshed.fields.media);
    expect(refreshed.candidates.filter(c => c.field_key === 'media')).toHaveLength(1);
  });

  test('media hands off with human origin, a saved gallery and one warehouse audit, then follows normal verification', async () => {
    await seed(gallery);
    const { run, review } = await evaluated();
    const before = await db.warehouse.findUnique({ where: { id: whid } });
    const body = approval(review, { human: [flag(review)] });
    const saved = await confirm(run, body);
    const candidate = saved.candidates.find((item) => item.field_key === 'media');
    expect(candidate).toMatchObject({
      source: 'ADMIN', decision: 'APPROVED', value: gallery, evaluation_label: 'COVERAGE_GAP',
      context_hash: context(review).context_hash, context_version: context(review).version
    });
    const assigned = await fieldReviews.detail(saved.handoff.review_id, employee);
    const media = assigned.flags.find((item) => item.fieldKey === 'media');
    expect(media).toMatchObject({ origin: 'HUMAN', originalValue: gallery, currentValue: gallery });
    expect(media.qa).toMatchObject({ runBy: 'Raghav', snapshot_id: review.snapshot_id });
    expect(assigned.flags.find((item) => item.fieldKey === power).origin).toBe('AI');
    expect(await db.warehouse.findUnique({ where: { id: whid } })).toEqual(before);
    expect((await confirm(run, body)).handoff.review_id).toBe(assigned.id);
    expect(await db.warehouseFieldReview.count()).toBe(1);
    expect((await repository.events(run.id, whid)).filter((event) => event.action === 'CONFIRM')).toHaveLength(1);
    expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'CREATED' } })).toBe(1);

    const response = await fieldReviews.respond(assigned.id, media.id, {
      requestId: randomUUID(), version: media.version, baselineVersion: media.currentVersion,
      resolution: 'NO_CHANGE', explanation: 'Confirmed that these files belong to the warehouse.'
    }, employee);
    const awaiting = response.flags.find((item) => item.id === media.id);
    expect(awaiting.status).toBe('AWAITING_ADMIN');
    const verified = await fieldReviews.decide(assigned.id, media.id, {
      requestId: randomUUID(), version: awaiting.version, currentVersion: awaiting.currentVersion,
      choice: 'PROPOSED'
    }, admin);
    expect(verified.flags.find((item) => item.id === media.id)).toMatchObject({
      status: 'VERIFIED', origin: 'HUMAN', finalValue: gallery
    });
    expect((await db.warehouse.findUnique({ where: { id: whid } })).media).toEqual(gallery);

    await seed({ ...gallery, images: [] });
    const history = await service.detail(run.id, whid, admin);
    expect(context(history)).toMatchObject({ value: gallery, context_hash: context(review).context_hash });
    const page = await service.list('inbox', { stage: 'ASSIGNED', reviewerEmail: admin.email });
    expect(context(page.warehouses[0]).value).toEqual(gallery);
  });

  test.each(['gallery changed', 'gallery restored', 'revision changed'])(
    '%s rejects an outdated draft atomically; reloading permits assignment without another AI run', async (change) => {
      await seed(gallery);
      const { run, review } = await evaluated();
      const oldBody = approval(review, { human: [flag(review)] });
      if (change !== 'revision changed') await seed({ ...gallery, images: [] });
      if (change === 'gallery restored') await seed(gallery);
      if (change === 'revision changed') await db.warehouseFieldVersion.update({
        where: { warehouseId_fieldKey: { warehouseId: whid, fieldKey: 'media' } },
        data: { version: { increment: 1 } }
      });
      const before = await repository.item(run.id, whid);
      const events = await repository.events(run.id, whid);
      const warehouse = await db.warehouse.findUnique({ where: { id: whid } });
      await expect(confirm(run, oldBody)).rejects.toMatchObject({ status: 409, code: 'QA_CONTEXT_CHANGED' });
      expect(await repository.item(run.id, whid)).toEqual(before);
      expect(await repository.events(run.id, whid)).toEqual(events);
      expect(await db.warehouseFieldReview.count()).toBe(0);
      expect(await db.warehouseQaRun.count()).toBe(1);
      expect(await db.warehouse.findUnique({ where: { id: whid } })).toEqual(warehouse);
      const fresh = await service.detail(run.id, whid, admin);
      expect(context(fresh).context_hash).not.toBe(context(review).context_hash);
      expect(context(fresh).value).toEqual(warehouse.media);
      const saved = await confirm(run, approval(fresh, { human: [flag(fresh)] }));
      expect(saved.stage).toBe('ASSIGNED');
      expect(await db.warehouseQaRun.count()).toBe(1);
    }
  );

  test.each([
    ['missing context', { context_hash: undefined }, 'QA_INVALID_REVIEW'],
    ['forged context', { context_hash: '0'.repeat(64) }, 'QA_CONTEXT_CHANGED'],
    ['AI miss attribution', { missed_rule_id: 'F.CLEAR_HEIGHT' }, 'QA_INVALID_REVIEW']
  ])('%s cannot create a media flag or partial decisions', async (_label, changes, code) => {
    await seed(gallery);
    const { run, review } = await evaluated();
    const before = await repository.item(run.id, whid);
    await expect(confirm(run, approval(review, { human: [flag(review, changes)] }))).rejects.toMatchObject({ code });
    expect(await repository.item(run.id, whid)).toEqual(before);
    expect(await db.warehouseFieldReview.count()).toBe(0);
    expect((await repository.events(run.id, whid)).filter((event) => event.action === 'CONFIRM')).toHaveLength(0);
  });
});

test('approved AI/human flags enter the ordinary employee workflow atomically and retain origin after response/verification', async () => {
  const { run, review } = await evaluated();
  expect(review.assignment.assignees.some((person) => person.id === 2)).toBe(true);
  expect(review.assignment.defaultAssigneeId).toBe(2);
  const body = approval(review, {
    human: [{ field_key: 'clearHeightFt', note: 'Confirm the clear height with the owner.' }]
  });
  const saved = await confirm(run, body);
  expect(saved.stage).toBe('ASSIGNED');
  expect((await service.list('inbox', { stage: 'ASSIGNED', reviewerEmail: admin.email })).total).toBe(1);
  expect((await service.list('inbox', { stage: 'ASSIGNED', reviewerEmail: employee.email })).total).toBe(0);
  expect(saved.handoff.review_id).toBeTruthy();
  const assigned = await fieldReviews.detail(saved.handoff.review_id, employee);
  expect(assigned.canRespond).toBe(true);
  expect(assigned.flags).toHaveLength(2);
  expect(assigned.flags.find((flag) => flag.fieldKey === power).origin).toBe('AI');
  expect(assigned.flags.find((flag) => flag.fieldKey === 'clearHeightFt').origin).toBe('HUMAN');
  expect(
    assigned.flags.every((flag) => flag.qa.runBy === 'Raghav' && flag.qa.snapshot_id === review.snapshot_id)
  ).toBe(true);
  expect((await confirm(run, body)).handoff.review_id).toBe(assigned.id);
  expect(await db.warehouseFieldReview.count()).toBe(1);
  expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'CREATED' } })).toBe(1);
  expect(await db.$queryRaw`SELECT state,"assigneeId" FROM "WarehouseFieldReviewNotification"`)
    .toEqual([{ state: 'PENDING', assigneeId: 2 }]);
  expect((await repository.events(run.id, whid)).filter((event) => event.action === 'CONFIRM')).toHaveLength(
    1
  );
  expect((await db.warehouseData.findUnique({ where: { warehouseId: whid } })).powerKva).toBe('5 watts');
  const flag = assigned.flags.find((item) => item.fieldKey === power);
  const submitted = await fieldReviews.respond(
    assigned.id,
    flag.id,
    {
      requestId: randomUUID(),
      version: flag.version,
      baselineVersion: flag.currentVersion,
      resolution: 'CORRECTION',
      proposedValue: '250 kVA',
      explanation: 'Owner supplied the sanctioned power.'
    },
    employee
  );
  const awaiting = submitted.flags.find((item) => item.id === flag.id);
  expect(awaiting.status).toBe('AWAITING_ADMIN');
  const verified = await fieldReviews.decide(
    assigned.id,
    flag.id,
    {
      requestId: randomUUID(),
      version: awaiting.version,
      currentVersion: awaiting.currentVersion,
      choice: 'PROPOSED'
    },
    admin
  );
  expect(verified.flags.find((item) => item.id === flag.id)).toMatchObject({
    status: 'VERIFIED',
    origin: 'AI'
  });
  expect((await db.warehouseData.findUnique({ where: { warehouseId: whid } })).powerKva).toBe('250 kVA');
});

test('a dock ratio can be flagged, corrected and verified without altering the raw snapshot', async () => {
  const where = { id: whid };
  await db.warehouse.update({ where, data: { numberOfDocks: '2:1' } });
  const { run, review } = await evaluated();
  const dock = review.candidates.find(c => c.field_key === 'numberOfDocks');
  expect(dock.findings).toContainEqual(expect.objectContaining({ case_code: 'DOCK_FORMAT', verdict: 'BAD' }));
  const saved = await confirm(run, approval(review, { approve: ['numberOfDocks'] }));
  const assigned = await fieldReviews.detail(saved.handoff.review_id, employee);
  const [flag] = assigned.flags;
  expect(flag).toMatchObject({ fieldKey: 'numberOfDocks', origin: 'AI' });
  const propose = proposedValue => fieldReviews.respond(assigned.id, flag.id, {
    requestId: randomUUID(), version: flag.version, baselineVersion: flag.currentVersion,
    resolution: 'CORRECTION', proposedValue, explanation: 'Confirmed the dock count with the owner.'
  }, employee);
  await expect(propose('3:2')).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
  const { flags: [pending] } = await propose('02');
  expect(pending.status).toBe('AWAITING_ADMIN');
  expect((await db.warehouse.findUnique({ where })).numberOfDocks).toBe('2:1');
  await fieldReviews.decide(assigned.id, flag.id, {
    requestId: randomUUID(), version: pending.version, currentVersion: pending.currentVersion, choice: 'PROPOSED'
  }, admin);
  expect((await db.warehouse.findUnique({ where })).numberOfDocks).toBe('02');
  expect((await repository.item(run.id, whid)).snapshot.fields.numberOfDocks).toBe('2:1');
});

test('changing Fire NOC before confirming an absent equipment finding prevents assignment', async () => {
  const where = { warehouseId: whid };
  const key = 'warehouseData.fireSafetyMeasures';
  await db.warehouseData.update({ where, data: { fireNocAvailable: true, fireSafetyMeasures: 'NA' } });
  const { run, review } = await evaluated();
  expect(review.candidates.find(c => c.field_key === key).findings)
    .toContainEqual(expect.objectContaining({ case_code: 'NOC_DETAILS_ABSENT', verdict: 'BAD' }));
  await db.warehouseData.update({ where, data: { fireNocAvailable: false } });
  await expect(confirm(run, approval(review, { approve: [key] }))).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
  expect((await repository.item(run.id, whid)).result.staleness.changed_fields).toEqual(['warehouseData.fireNocAvailable']);
  expect(await db.warehouseFieldReview.count()).toBe(0);
});

test.each(['power value', 'power revision', 'cross-field dependency', 'RCC', 'BTS', 'broker', 'deleted'])(
  'changed %s blocks assignment and preserves the decision audit',
  async (change) => {
    const { run, review } = await evaluated();
    let options = {};
    if (change === 'power value')
      await db.warehouseData.update({ where: { warehouseId: whid }, data: { powerKva: '250 kVA' } });
    if (change === 'power revision')
      await db.warehouseFieldVersion.upsert({
        where: { warehouseId_fieldKey: { warehouseId: whid, fieldKey: power } },
        create: { warehouseId: whid, fieldKey: power, version: 8 },
        update: { version: { increment: 1 } }
      });
    if (change === 'cross-field dependency') {
      // Human additions may refer to surrounding evidence; they guard the snapshot.
      options = {
        human: [{ field_key: 'clearHeightFt', note: 'Compare the height with the centre height.' }]
      };
      await db.warehouse.update({ where: { id: whid }, data: { centreHeight: '20 feet' } });
    }
    if (['RCC', 'BTS'].includes(change))
      await db.warehouse.update({ where: { id: whid }, data: { warehouseType: change } });
    if (change === 'broker')
      await db.warehouse.update({ where: { id: whid }, data: { warehouseOwnerType: 'Broker' } });
    if (change === 'deleted') await db.warehouse.delete({ where: { id: whid } });
    const body = approval(review, options);
    await expect(confirm(run, body)).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
    await expect(confirm(run, body)).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
    expect(await db.warehouseFieldReview.count()).toBe(0);
    const saved = await repository.item(run.id, whid);
    expect(saved.result.stage).toBe('STALE');
    expect((await service.list('inbox', { stage: 'STALE', reviewerEmail: admin.email })).total).toBe(change === 'deleted' ? 0 : 1);
    expect((await service.list('inbox', { stage: 'STALE', reviewerEmail: employee.email })).total).toBe(0);
    expect(saved.result.handoff).toBeNull();
    expect(saved.snapshot).toEqual(expect.objectContaining({ snapshot_id: review.snapshot_id }));
    const events = (await repository.events(run.id, whid)).filter((event) => event.action === 'CONFIRM');
    expect(events).toHaveLength(1);
    expect(events[0].payload.operation.review).toEqual(body.review);
    if (change !== 'deleted') {
      const next = await repository.items(saved.result.recheck_run_id);
      expect(next).toHaveLength(1);
      expect(next[0].status).toBe(['RCC', 'BTS', 'broker'].includes(change) ? 'SKIPPED' : 'QUEUED');
    }
  }
);

test('unrelated warehouse edits do not invalidate an approved machine finding', async () => {
  const { run, review } = await evaluated();
  await db.warehouse.update({ where: { id: whid }, data: { city: 'Changed city' } });
  expect((await confirm(run, approval(review))).stage).toBe('ASSIGNED');
});

test('a machine cross-field finding becomes stale when only its supporting field changes', async () => {
  await db.warehouse.update({ where: { id: whid }, data: { centreHeight: '20 feet' } });
  const { run, review } = await evaluated();
  const candidate = review.candidates.find((item) => item.field_key === 'centreHeight');
  expect(candidate.findings.some((finding) => finding.rule_id === 'X.HEIGHT_ORDER')).toBe(true);
  await db.warehouse.update({ where: { id: whid }, data: { clearHeightFt: '15 feet' } });
  await expect(confirm(run, approval(review, { approve: ['centreHeight'] }))).rejects.toMatchObject({
    code: 'QA_SOURCE_CHANGED'
  });
  const saved = await repository.item(run.id, whid);
  expect(saved.result.staleness.changed_fields).toEqual(['clearHeightFt']);
  expect(await db.warehouseFieldReview.count()).toBe(0);
});

test.each([
  'inactive assignee',
  'assignee lost access',
  'admin revoked',
  'duplicate manual flag',
  'existing assignee changed'
])('%s cannot create or overwrite employee tasks', async (change) => {
  const { run, review } = await evaluated();
  if (change === 'inactive assignee')
    await db.verifiedNumber.update({ where: { id: 2 }, data: { is_active: false } });
  if (change === 'assignee lost access')
    await db.verifiedNumber.update({
      where: { id: 2 },
      data: { viewOwnWarehouseEntries: false, viewAllWarehouseEntries: false }
    });
  if (change === 'admin revoked')
    await db.verifiedNumber.update({ where: { id: 1 }, data: { adminAccess: false } });
  if (change === 'duplicate manual flag' || change === 'existing assignee changed') {
    await fieldReviews.create(
      {
        requestId: randomUUID(),
        warehouseId: whid,
        assigneeId: 3,
        fields: [
          {
            key: change === 'duplicate manual flag' ? power : 'clearHeightFt',
            comment: 'Preserve this manual comment.'
          }
        ]
      },
      admin
    );
  }
  const before = await db.warehouseFieldFlag.findMany();
  await expect(confirm(run, approval(review))).rejects.toHaveProperty('status');
  expect(await db.warehouseFieldFlag.findMany()).toEqual(before);
  expect((await repository.item(run.id, whid)).result.stage).toBe('AI_REVIEW');
  expect((await repository.events(run.id, whid)).filter((event) => event.action === 'CONFIRM')).toHaveLength(
    0
  );
});

test('a manual review created after evaluation keeps its assignee and comments during QA handoff', async () => {
  const { run, review } = await evaluated();
  const manual = await fieldReviews.create(
    {
      requestId: randomUUID(),
      warehouseId: whid,
      assigneeId: 2,
      fields: [{ key: 'clearHeightFt', comment: 'Existing manual note.' }]
    },
    admin
  );
  const saved = await confirm(run, approval(review));
  expect(saved.handoff.review_id).toBe(manual.id);
  const joined = await fieldReviews.detail(manual.id, admin);
  expect(joined.assigneeId).toBe(2);
  expect(joined.flags.find((flag) => flag.fieldKey === 'clearHeightFt').comment).toBe(
    'Existing manual note.'
  );
  expect(joined.flags.find((flag) => flag.fieldKey === power).origin).toBe('AI');
});

test('an open manual review is skipped without changing its notes or assignee', async () => {
  const manual = await fieldReviews.create(
    {
      requestId: randomUUID(),
      warehouseId: whid,
      assigneeId: 2,
      fields: [{ key: 'clearHeightFt', comment: 'Keep this manual review.' }]
    },
    admin
  );
  const before = await fieldReviews.detail(manual.id, admin);
  await expect(service.create({ request_id: randomUUID(), warehouse_ids: [whid], mode: 'BACKFILL', model: 'gpt-6.2-sol' }, admin)).resolves.toMatchObject({ queued: 0, skipped: 1 });
  expect(await fieldReviews.detail(manual.id, admin)).toEqual(before);
  expect(await db.$queryRaw`SELECT count(*)::int AS count FROM "WarehouseQaItem"`).toEqual([{ count: 0 }]);
});

test('an assigned review blocks resubmission until the employee review is closed', async () => {
  const { run, review } = await evaluated();
  const saved = await confirm(run, approval(review));
  const assigned = await fieldReviews.detail(saved.handoff.review_id, employee);
  await expect(service.create({ request_id: randomUUID(), warehouse_ids: [whid], mode: 'BACKFILL', model: 'gpt-6.2-sol' }, admin)).resolves.toMatchObject({ queued: 0, skipped: 1 });
  const flag = assigned.flags.find((item) => item.fieldKey === power);
  const submitted = await fieldReviews.respond(
    assigned.id,
    flag.id,
    {
      requestId: randomUUID(),
      version: flag.version,
      baselineVersion: flag.currentVersion,
      resolution: 'CORRECTION',
      proposedValue: '250 kVA',
      explanation: 'Confirmed with the owner.'
    },
    employee
  );
  await expect(service.create({ request_id: randomUUID(), warehouse_ids: [whid], mode: 'BACKFILL', model: 'gpt-6.2-sol' }, admin)).resolves.toMatchObject({ queued: 0, skipped: 1 });
  const awaiting = submitted.flags.find((item) => item.id === flag.id);
  await fieldReviews.decide(
    assigned.id,
    flag.id,
    {
      requestId: randomUUID(),
      version: awaiting.version,
      currentVersion: awaiting.currentVersion,
      choice: 'PROPOSED'
    },
    admin
  );
  expect((await db.warehouseFieldReview.findUnique({ where: { id: assigned.id } })).closedAt).not.toBeNull();
  await expect(evaluated()).resolves.toHaveProperty('run');
  expect((await repository.item(run.id, whid)).result).toEqual(saved);
});

test('failure to write the QA audit rolls back real task creation and all employee audit writes', async () => {
  const { run, review } = await evaluated();
  await db.$executeRawUnsafe(
    `ALTER TABLE "WarehouseQaEvent" ADD CONSTRAINT audit_failure CHECK (action <> 'CONFIRM')`
  );
  try {
    await expect(confirm(run, approval(review))).rejects.toHaveProperty('code');
    expect(await db.warehouseFieldReview.count()).toBe(0);
    expect(await db.warehouseFieldFlag.count()).toBe(0);
    expect(await db.warehouseFieldReviewEvent.count()).toBe(0);
    expect(await db.$queryRaw`SELECT id FROM "WarehouseFieldReviewNotification"`).toEqual([]);
    expect((await repository.item(run.id, whid)).result.version).toBe(0);
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseQaEvent" DROP CONSTRAINT audit_failure');
  }
});

test('concurrent confirmations create one employee task and reject the stale form', async () => {
  const { run, review } = await evaluated();
  const attempts = await Promise.allSettled([confirm(run, approval(review)), confirm(run, approval(review))]);
  expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find((attempt) => attempt.status === 'rejected').reason.code).toBe('QA_REVIEW_CONFLICT');
  expect(await db.warehouseFieldReview.count()).toBe(1);
  expect(await db.warehouseFieldFlag.count()).toBe(1);
});

test('confirmation waits for an in-flight source edit and checks the committed value under its row lock', async () => {
  const { run, review } = await evaluated();
  let unlock, locked;
  const acquired = new Promise((resolve) => {
    locked = resolve;
  });
  const gate = new Promise((resolve) => {
    unlock = resolve;
  });
  const edit = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Warehouse" WHERE id=${whid} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "WarehouseData" WHERE "warehouseId"=${whid} FOR UPDATE`;
    await tx.warehouseData.update({ where: { warehouseId: whid }, data: { powerKva: '250 kVA' } });
    locked();
    await gate;
  });
  await acquired;
  const confirmation = confirm(run, approval(review));
  // Attach the rejection observer before releasing the edit to avoid unhandled rejections.
  const rejected = expect(confirmation).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
  unlock();
  await edit;
  await rejected;
  expect(await db.warehouseFieldReview.count()).toBe(0);
});

test('one photo task covers both count failures and hands off the real gallery', async () => {
  const media = { images: ['https://media.example.test/one.jpg'], videos: [], docs: [] };
  await db.warehouse.update({ where: { id: whid }, data: { media, wogVerified: true } });
  const { run, review } = await evaluated();
  expect(review.fields.media).toEqual({ imageCount: 1, verified: true });
  const photos = review.candidates.filter(candidate => candidate.field_key === 'media');
  expect(photos).toHaveLength(1);
  expect(photos[0].findings.map(f => f.rule_id)).toEqual(['F.MEDIA_COUNT', 'X.VERIFIED_PHOTOS']);
  const saved = await confirm(run, approval(review, { approve: ['media'] }));
  const assigned = await fieldReviews.detail(saved.handoff.review_id, employee);
  expect(assigned.flags).toHaveLength(1);
  expect(assigned.flags[0]).toMatchObject({ origin: 'AI', fieldKey: 'media', originalValue: media });
});

test.each([
  ['media', { media: { images: [] } }, { media: { images: ['a','b','c','d'] } }],
  ['warehouseType', { warehouseType: 'Shed', totalSpaceSqft: [250000] }, { totalSpaceSqft: [249999] }],
  ['contactNumber', { contactNumber: '9999999999' }, { contactNumber: '9876543210' }],
  ['postalCode', { postalCode: '560001', state: 'Delhi' }, { state: 'Karnataka' }],
  ['ratePerSqft', { ratePerSqft: '900', listing_type: 'Rent' }, { listing_type: 'Sale' }]
])('approval checks the current evidence before creating a %s task', async (field, before, after) => {
  const where = { id: whid };
  await db.warehouse.update({ where, data: before });
  const { run, review } = await evaluated();
  expect(review.candidates.some(candidate => candidate.field_key === field)).toBe(true);
  await db.warehouse.update({ where, data: after });
  await expect(confirm(run, approval(review, { approve: [field] }))).rejects.toMatchObject({ code: 'QA_SOURCE_CHANGED' });
  expect(await db.warehouseFieldReview.count()).toBe(0);
});

describe('QA corrections survive employee response, verification and recheck', () => {
  const images = [1, 2, 3, 4].map(id => 'https://media.example.test/' + id + '.jpg');
  const gallery = { images, videos: [], docs: [] };
  const where = { id: whid };
  async function sendForCorrection(key, data) {
    await db.warehouse.update({ where, data });
    const { run, review } = await evaluated();
    expect(review.candidates.map(c => c.field_key)).toContain(key);
    const saved = await confirm(run, approval(review, { approve: [key] }));
    const task = await fieldReviews.detail(saved.handoff.review_id, employee);
    expect(task.flags).toHaveLength(1);
    expect(task.flags[0].fieldKey).toBe(key);
    return task;
  }
  async function verify({ id, flags: [flag] }, proposedValue) {
    const correction = proposedValue !== undefined;
    const response = await fieldReviews.respond(id, flag.id, {
      requestId: randomUUID(), version: flag.version, baselineVersion: flag.currentVersion,
      resolution: correction ? 'CORRECTION' : 'NO_CHANGE', proposedValue,
      explanation: 'Checked the recorded value with the owner.'
    }, employee);
    const [submitted] = response.flags;
    expect(submitted.status).toBe('AWAITING_ADMIN');
    expect(submitted.replacementRequired.PROPOSED).toBe(correction);
    const verified = await fieldReviews.decide(id, flag.id, {
      requestId: randomUUID(), version: submitted.version, currentVersion: submitted.currentVersion,
      choice: 'PROPOSED'
    }, admin);
    expect(verified.flags[0].status).toBe('VERIFIED');
    return db.warehouse.findUnique({ where });
  }

  test.each([
    ['dockDimension', { dockDimension: '8x10' }, '8 x 10 feet'],
    ['floorStrengthPerSqm', { floorStrengthPerSqm: '4' }, '4 tonnes/sq m'],
    ['contactNumber', { contactNumber: '98765\u00a043210' }, '+919876543210'],
    ['contactNumber', { contactNumber: '+44 7400123456' }, '+447400123456'],
    ['contactNumber', { contactNumber: '98765-43210' }, '+919876543210'],
    ['alt_phone_number', { alt_phone_number: '\ufeff9876543210' }, '+919876543210'],
    ['media', { photos: images.join(', ') }, gallery]
  ])('a confirmed %s correction is saved and no longer flagged', async (key, before, after) => {
    const task = await sendForCorrection(key, before);
    if (key === 'media') expect(task.flags[0]).toMatchObject({ legacyImages: true, currentValue: gallery });
    const saved = await verify(task, after);
    expect(saved[key]).toEqual(after);
    const [fresh] = await source.load([whid], 'RECHECK');
    expect(result(fresh).candidates.map(c => c.field_key)).not.toContain(key);
  });

  test('a no-change response never adopts legacy photos implicitly', async () => {
    const task = await sendForCorrection('media', { photos: images.join(', ') });
    const saved = await verify(task);
    expect(saved.media).toBeNull();
    expect(saved.photos).toBe(images.join(', '));
  });

  test('repeating one photo cannot meet either verified gallery check', async () => {
    const media = { ...gallery, images: Array(4).fill(images[0]) };
    await db.warehouse.update({ where, data: { media, wogVerified: true } });
    const { review } = await evaluated();
    expect(review.fields.media.imageCount).toEqual(1);
    expect(review.manual_fields.find(f => f.key === 'media').value.images).toEqual([images[0]]);
    const candidate = review.candidates.find(c => c.field_key === 'media');
    expect(candidate.findings.map(f => f.rule_id)).toEqual(['F.MEDIA_COUNT', 'X.VERIFIED_PHOTOS']);
  });
});
