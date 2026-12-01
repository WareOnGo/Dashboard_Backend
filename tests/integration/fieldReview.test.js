const {
  randomBytes,
  randomUUID
} = require('node:crypto');
const {
  PrismaClient, Prisma
} = require('@prisma/client');
const {
  createSchema
} = require('../helpers/fieldReviewDatabase');
const {
  FieldReviewService
} = require('../../src/fieldReview/service');
const {
  schemas,
  fields,
  getValue
} = require('../../src/fieldReview/fields');
const {
  migrate
} = require('../../scripts/migrateFieldReview');
const testDatabaseUrl = require('../helpers/testDatabaseUrl');
const schema = 'behavior_qa_' + randomBytes(8).toString('hex');
const base = testDatabaseUrl(process.env.TEST_DATABASE_URL),
  url = new URL(base);
url.searchParams.set('schema', schema);
const root = new PrismaClient({
  datasources: {
    db: {
      url: base
    }
  }
});
const db = new PrismaClient({
  datasources: {
    db: {
      url: url.toString()
    }
  }
});
const service = new FieldReviewService(db, null, { getFileInfo: async () => ({ size: 1234, contentType: 'image/jpeg' }) });
const admin = {
    email: 'admin@wareongo.com'
  },
  employee = {
    email: 'employee@wareongo.com'
  },
  other = {
    email: 'other@wareongo.com'
  };
const q = s => '"' + s.replaceAll('"', '""') + '"';
let created = false;
beforeAll(async () => {
  await root.$executeRawUnsafe('CREATE SCHEMA ' + q(schema));
  created = true;
  await createSchema(db);
  const before = await migrate(db);
  expect(before.mode).toBe('dry-run');
  expect(before.tables.every(t => !t.existed)).toBe(true);
  await migrate(db, true);
  await migrate(db, true);
  const notificationMigration = require('../../scripts/migrateFieldReviewNotifications').migrate;
  expect(await notificationMigration(db)).toMatchObject({ mode: 'dry-run', existed: false });
  await notificationMigration(db, true);
  expect(await notificationMigration(db, true)).toMatchObject({ mode: 'apply', existed: true });
});
afterAll(async () => {
  await db.$disconnect();
  if (created) await root.$executeRawUnsafe('DROP SCHEMA ' + q(schema) + ' CASCADE');
  await root.$disconnect();
});
beforeEach(async () => {
  await db.$executeRawUnsafe('TRUNCATE "WarehouseFieldReviewEvent","WarehouseFieldFlag","WarehouseFieldReview","WarehouseFieldVersion","WarehouseFieldEdit","WarehouseData","Warehouse","VerifiedNumber",audit_logs,app_setting CASCADE');
  await db.verifiedNumber.createMany({
    data: [{
      id: 1,
      name: 'Admin',
      email: admin.email,
      phone_number: 'test-admin',
      adminAccess: true,
      is_active: true
    }, {
      id: 2,
      name: 'Employee One',
      email: employee.email,
      phone_number: 'test-employee',
      dashboardAccess: true,
      viewOwnWarehouseEntries: true, editOwnWarehouseEntries: true,
      viewAllWarehouseEntries: true, editAllWarehouseEntries: true,
      is_active: true
    }, {
      id: 3,
      name: 'Other Employee',
      email: other.email,
      phone_number: 'test-other',
      dashboardAccess: true,
      viewOwnWarehouseEntries: true, editOwnWarehouseEntries: true,
      viewAllWarehouseEntries: true, editAllWarehouseEntries: true,
      is_active: true
    }]
  });
  await db.warehouse.create({
    data: {
      id: 4821,
      warehouseType: 'PEB',
      address: 'Fixture',
      city: 'Bhiwandi',
      state: 'Maharashtra',
      zone: 'West',
      contactPerson: 'Fixture Owner',
      contactNumber: '+919999999999',
      uploadedBy: 'Employee One',
      totalSpaceSqft: [50000],
      ratePerSqft: '22',
      numberOfDocks: '6',
      compliances: 'Fixture'
    }
  });
});
const create = async (keys = ['totalSpaceSqft']) => service.create({
  requestId: randomUUID(),
  warehouseId: 4821,
  fields: keys.map(key => ({
    key,
    comment: 'Confirm this value.'
  }))
}, admin);
async function submit(review, index = 0, extra = {}) {
  const flag = review.flags[index];
  return service.respond(review.id, flag.id, {
    requestId: randomUUID(),
    version: flag.version,
    baselineVersion: flag.currentVersion,
    resolution: 'CORRECTION',
    proposedValue: flag.fieldKey === 'totalSpaceSqft' ? [48000] : '24',
    explanation: 'Confirmed with the owner.',
    ...extra
  }, employee);
}
const decision = (flag, extra = {}) => ({
  requestId: randomUUID(),
  version: flag.version,
  currentVersion: flag.currentVersion,
  choice: 'PROPOSED',
  ...extra
});
const live = () => db.warehouse.findUnique({
  where: {
    id: 4821
  }
});
describe('PPT form requirements across field-review responses and verification', () => {
  const { completePptForm, requiredPaths } = require('../fixtures/pptForm');
  beforeEach(async () => {
    const { warehouseData, uploadedBy: _uploader, ...data } = require('../../src/validators/warehouseValidator').validateCreateOrThrow(completePptForm());
    await db.warehouse.update({ where: { id: 4821 }, data: { ...data, WarehouseData: { create: warehouseData } } });
  });
  test.each(requiredPaths)('a correction cannot clear %s', async key => {
    const review = await create([key]);
    await expect(submit(review, 0, { proposedValue: null })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    expect((await service.detail(review.id, admin)).flags[0].status).toBe('NEEDS_RESPONSE');
  });
  test('new handover corrections must provide complete selected timing', async () => {
    const review = await create(['handover']);
    await expect(submit(review, 0, { proposedValue: { handoverType: 'VARIABLE', handoverLeadValue: 2 } }))
      .rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    const response = await submit(review, 0, { proposedValue: { handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' } });
    await service.decide(response.id, response.flags[0].id, decision(response.flags[0]), admin);
    expect(await live()).toMatchObject({ handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' });
  });
  test.each([
    ['FIXED', { handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' }, { handoverDate: '2027-02-28' }],
    ['VARIABLE', { handoverType: 'FIXED', handoverDate: '2027-03-15' }, { handoverLeadValue: 4, handoverLeadUnit: 'MONTHS' }],
  ])('switching from %s preserves inactive timing in the proposal and verified value', async (handoverType, proposedValue, retained) => {
    await db.warehouse.update({ where: { id: 4821 }, data: { handoverType, handoverLeadValue: 4, handoverLeadUnit: 'MONTHS' } });
    const review = await create(['handover']);
    const response = await submit(review, 0, { proposedValue });
    expect(response.flags[0].proposedValue).toMatchObject({ ...proposedValue, ...retained });
    expect((await live()).handoverType).toBe(handoverType);
    const verified = await service.decide(response.id, response.flags[0].id, decision(response.flags[0]), admin);
    expect(verified.flags[0].finalValue).toMatchObject({ ...proposedValue, ...retained });
    expect(getValue(await live(), 'handover')).toMatchObject({ ...proposedValue, ...retained });
  });
  test('verification rechecks a clearing proposal submitted before enforcement', async () => {
    const review = await create(['clearHeightFt']);
    const response = await submit(review, 0, { proposedValue: '31 feet' });
    // Seed a historical clearing proposal directly; new responses must reject it.
    await db.warehouseFieldFlag.update({ where: { id: response.flags[0].id }, data: { proposedValue: Prisma.JsonNull } });
    await expect(service.decide(response.id, response.flags[0].id, decision(response.flags[0]), admin))
      .rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    expect((await live()).clearHeightFt).toBe('30 feet');
  });
  test('legacy blanks permit No change, but a stale blank baseline cannot replace a newly filled answer', async () => {
    await db.warehouse.update({ where: { id: 4821 }, data: { clearHeightFt: null, plinthHeightFt: null } });
    let review = await create(['clearHeightFt', 'plinthHeightFt']);
    review = await submit(review, 0, { resolution: 'NO_CHANGE' });
    review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin);
    expect((await live()).clearHeightFt).toBeNull();
    review = await submit(review, 1, { proposedValue: '1 feet' });
    await db.warehouse.update({ where: { id: 4821 }, data: { plinthHeightFt: '2 feet' } });
    review = await service.detail(review.id, admin);
    await expect(service.decide(review.id, review.flags[1].id, decision(review.flags[1], {
      choice: 'BASELINE', reason: 'Testing a stale blank baseline', confirmed: true,
    }), admin)).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    expect((await live()).plinthHeightFt).toBe('2 feet');
  });
});
const polygons = [{ id: 'fixture', name: 'Fixture market', geometry: {
  type: 'Polygon', coordinates: [[[72, 18], [74, 18], [74, 20], [72, 20], [72, 18]]],
} }];
describe('flag confirmation field editors', () => {
  const editors = async () => Object.fromEntries((await service.setup(4821, admin)).fields.map(f => [f.key, f.lastEditedBy]));
  const audit = (data = {}) => db.auditLog.create({ data: {
    entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: employee.email,
    metadata: { changes: [{ field: 'contactPerson', from: 'Before', to: 'After' }] }, ...data,
  } });

  test('untouched fields use the creator, including initially populated warehouse details', async () => {
    await db.warehouseData.create({ data: { warehouseId: 4821, powerKva: '100' } });
    expect(new Set(Object.values(await editors()))).toEqual(new Set(['Employee One']));
  });

  test('uses the latest editor of each field without a warehouse-wide audit limit', async () => {
    await audit({ createdAt: new Date('2026-01-01T00:00:00Z') });
    await audit({ userEmail: other.email, createdAt: new Date('2026-02-01T00:00:00Z') });
    await db.auditLog.createMany({ data: Array.from({ length: 105 }, () => ({
      entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: admin.email,
      metadata: { changes: [{ field: 'city', from: 'Old city', to: 'New city' }] },
    })) });
    await audit({ entityId: '4822', userEmail: 'unrelated@wareongo.com' });
    await audit({ entity: 'staged_warehouse', userEmail: 'unrelated@wareongo.com' });
    await audit({ action: 'READ', userEmail: 'reader@wareongo.com' });
    await audit({ metadata: { changes: [] }, userEmail: 'no-change@wareongo.com' });
    expect(await editors()).toMatchObject({ contactPerson: other.email, city: admin.email, ratePerSqft: 'Employee One' });
  });

  test('maps nested and compound audit fields and tolerates old or malformed metadata', async () => {
    await audit({ metadata: { changes: [
      { field: 'warehouseData.powerKva', from: '100', to: '200' },
      { field: 'handoverDate', from: null, to: '2026-12-01' },
      { field: 'availability', from: 'Yes', to: 'No' },
    ] }, createdAt: new Date('2026-01-01T00:00:00Z') });
    await audit({ userEmail: other.email, metadata: { changes: [
      { field: 'handoverLeadUnit', from: null, to: 'MONTHS' },
      { field: 'availabilityLastReviewedOn', from: null, to: '2026-11-19' },
    ] } });
    await audit({ metadata: { updatedFields: ['contactPerson'] } });
    for (const metadata of [Prisma.JsonNull, { changes: {} }, { changes: [null, 42, {}] }, { updatedFields: {} }]) {
      await audit({ metadata, userEmail: 'malformed@wareongo.com' });
    }
    expect(await editors()).toMatchObject({ 'warehouseData.powerKva': employee.email,
      handover: other.email, availabilityReview: other.email, contactPerson: employee.email });
  });

  test('tracked user edits use revision order, including before asynchronous audits arrive', async () => {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('wareongo.actor_email', ${employee.email}, true)`;
      await tx.warehouse.update({ where: { id: 4821 }, data: { contactPerson: 'First editor' } });
      await tx.$queryRaw`SELECT set_config('wareongo.actor_email', ${other.email}, true)`;
      await tx.warehouse.update({ where: { id: 4821 }, data: { contactPerson: 'Second editor' } });
      await tx.warehouseData.create({ data: { warehouseId: 4821, powerKva: '200' } });
    });
    await db.warehouseFieldEdit.updateMany({ data: { createdAt: new Date('2026-11-19T12:00:00Z') } });
    // A delayed audit of the earlier write must not replace the newer revision.
    await audit();
    expect(await editors()).toMatchObject({ contactPerson: other.email, 'warehouseData.powerKva': other.email,
      ratePerSqft: 'Employee One' });
  });

  test('review responses and no-change verification do not count as edits; applied corrections do', async () => {
    let review = await submit(await create(['ratePerSqft']), 0, { proposedValue: '24' });
    expect((await editors()).ratePerSqft).toBe('Employee One');
    await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin);
    expect((await editors()).ratePerSqft).toBe(admin.email);
    review = await submit(await create(['contactPerson']), 0, { resolution: 'NO_CHANGE' });
    await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin);
    expect((await editors()).contactPerson).toBe('Employee One');
  });

  test('keeps missing audit actors unknown and never returns raw audit values', async () => {
    await audit({ userEmail: ' ', userName: null });
    await audit({ metadata: { changes: [{ field: 'contactNumber', from: 'private-before', to: 'private-after' }] } });
    const setup = await service.setup(4821, admin);
    expect(setup.fields.find(f => f.key === 'contactPerson').lastEditedBy).toBeNull();
    expect(setup.fields.find(f => f.key === 'contactNumber').lastEditedBy).toBe(employee.email);
    expect(JSON.stringify(setup)).not.toMatch(/private-before|private-after|\+919999999999/);
  });

  test('an unattributed later edit does not restore the creator or an earlier known editor', async () => {
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('wareongo.actor_email', ${employee.email}, true)`;
      await tx.warehouse.update({ where: { id: 4821 }, data: { contactPerson: 'First editor' } });
      await tx.warehouseData.create({ data: { warehouseId: 4821, powerKva: '100' } });
    });
    await db.warehouse.update({ where: { id: 4821 }, data: { contactPerson: 'Unattributed edit' } });
    await db.warehouseData.update({ where: { warehouseId: 4821 }, data: { powerKva: '200' } });
    await audit();
    expect(await editors()).toMatchObject({ contactPerson: null, 'warehouseData.powerKva': null });
  });
});
describe('recorded review baseline editors', () => {
  const updateAs = (email, data) => db.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('wareongo.actor_email', ${email}, true)`;
    return tx.warehouse.update({ where: { id: 4821 }, data });
  });
  const event = requestId => db.warehouseFieldReviewEvent.findUnique({ where: { requestId } });

  test('freezes each flagged field at creation, independently of previews, retries and later history deletion', async () => {
    await db.warehouseData.create({ data: { warehouseId: 4821, powerKva: '100' } });
    await updateAs(employee.email, { contactPerson: 'First editor', handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'MONTHS' });
    const preview = await service.setup(4821, admin);
    expect(preview.fields.find(f => f.key === 'contactPerson').lastEditedBy).toBe(employee.email);
    await updateAs(other.email, { contactPerson: 'Second editor' });
    const body = { requestId: randomUUID(), warehouseId: 4821,
      fields: ['contactPerson', 'ratePerSqft', 'warehouseData.powerKva', 'handover'].map(key => ({ key, comment: 'Check this field.' })) };
    const review = await service.create(body, admin);
    const original = await event(body.requestId);
    const snapshots = original.payload.fieldSnapshots;
    const byField = Object.fromEntries(snapshots.map(snapshot => [snapshot.fieldKey, snapshot]));
    expect(snapshots).toHaveLength(4);
    expect(byField).toMatchObject({
      contactPerson: { originalValue: 'Second editor', originalVersion: 2, originalLastEditedBy: other.email },
      ratePerSqft: { originalValue: '22', originalVersion: 0, originalLastEditedBy: 'Employee One' },
      'warehouseData.powerKva': { originalValue: '100', originalVersion: 1, originalLastEditedBy: 'Employee One' },
      handover: { originalValue: { handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'MONTHS' }, originalLastEditedBy: employee.email },
    });
    for (const item of review.flags) expect(byField[item.fieldKey]).toMatchObject({ flagId: item.id, labelSnapshot: item.field.label });
    await updateAs(admin.email, { contactPerson: 'Later value', uploadedBy: 'Later uploader' });
    await service.create(body, admin);
    expect((await event(body.requestId)).payload).toEqual(original.payload);
    expect(await db.warehouseFieldReviewEvent.count({ where: { requestId: body.requestId } })).toBe(1);
    // Attribution must be readable from the saved review even if its sources go away.
    await db.warehouseFieldEdit.deleteMany();
    await db.auditLog.deleteMany();
    await db.verifiedNumber.update({ where: { id: 3 }, data: { name: 'Renamed account', email: 'renamed@wareongo.com' } });
    await db.warehouse.delete({ where: { id: 4821 } });
    const deleted = await service.detail(review.id, admin);
    expect(deleted.deleted).toBe(true);
    expect(deleted.events.find(item => item.id === original.id).payload.fieldSnapshots).toEqual(snapshots);
  });

  test('each submitted baseline keeps its own editor through return, resubmission and verification', async () => {
    let review = await create(['ratePerSqft']);
    await updateAs(employee.email, { ratePerSqft: '23' });
    review = await service.detail(review.id, admin);
    review = await submit(review, 0, { proposedValue: '24' });
    const first = review.events.find(item => item.action === 'SUBMITTED');
    expect(first.payload).toMatchObject({ baselineValue: '23', baselineVersion: 1, baselineLastEditedBy: employee.email });
    review = await service.returnForChanges(review.id, review.flags[0].id, {
      requestId: randomUUID(), version: review.flags[0].version, comment: 'Reconfirm the new quote.'
    }, admin);
    await updateAs(other.email, { ratePerSqft: '25' });
    review = await service.detail(review.id, admin);
    review = await submit(review, 0, { proposedValue: '26' });
    review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin);
    const responses = review.events.filter(item => item.action === 'SUBMITTED').sort((a, b) => a.payload.baselineVersion - b.payload.baselineVersion);
    expect(responses.map(item => item.payload)).toMatchObject([
      { baselineValue: '23', baselineVersion: 1, baselineLastEditedBy: employee.email },
      { baselineValue: '25', baselineVersion: 2, baselineLastEditedBy: other.email },
    ]);
    expect(review.events.find(item => item.action === 'CREATED').payload.fieldSnapshots[0].originalLastEditedBy).toBe('Employee One');
    expect((await service.setup(4821, admin)).fields.find(f => f.key === 'ratePerSqft').lastEditedBy).toBe(admin.email);
  });

  test.each([false, true])('reopening records a fresh baseline and preserves earlier snapshots (move to another review=%s)', async move => {
    let review = await submit(await create(), 0, { proposedValue: [48000] });
    review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin);
    const previous = review;
    const current = move ? await create(['ratePerSqft']) : review;
    await updateAs(other.email, { totalSpaceSqft: [49000] });
    const requestId = randomUUID();
    review = await service.reopen(previous.id, previous.flags[0].id, { requestId, version: previous.flags[0].version }, admin);
    expect(review.id).toBe(current.id);
    const reopened = await event(requestId);
    expect(reopened.payload).toMatchObject({ fieldKey: 'totalSpaceSqft', originalValue: [49000], originalVersion: 2, originalLastEditedBy: other.email });
    if (move) {
      expect(reopened.flagId).not.toBe(previous.flags[0].id);
      expect(reopened.payload).toMatchObject({ previousFlagId: previous.flags[0].id, previousReviewId: previous.id });
    }
    await updateAs(admin.email, { totalSpaceSqft: [53000] });
    expect((await event(requestId)).payload).toEqual(reopened.payload);
    expect((await service.events(previous.id, admin)).events.find(item => item.action === 'CREATED').payload.fieldSnapshots[0])
      .toMatchObject({ originalValue: [50000], originalVersion: 0, originalLastEditedBy: 'Employee One' });
  });

  test('unknown identities stay null and legacy events are never filled with a current editor', async () => {
    await db.warehouse.update({ where: { id: 4821 }, data: { contactPerson: 'Unattributed edit' } });
    let review = await create(['contactPerson', 'status']);
    const created = review.events.find(item => item.action === 'CREATED');
    expect(created.payload.fieldSnapshots.find(snapshot => snapshot.fieldKey === 'contactPerson').originalLastEditedBy).toBeNull();
    expect(created.payload.fieldSnapshots.find(snapshot => snapshot.fieldKey === 'status')).toMatchObject({ originalValue: null, originalLastEditedBy: 'Employee One' });
    review = await submit(review, review.flags.findIndex(f => f.fieldKey === 'contactPerson'), { resolution: 'NO_CHANGE' });
    expect(review.events.find(item => item.action === 'SUBMITTED').payload.baselineLastEditedBy).toBeNull();
    await db.warehouseFieldReviewEvent.update({ where: { id: created.id }, data: { payload: { fields: ['contactPerson', 'status'], assigneeId: 2 } } });
    await updateAs(admin.email, { contactPerson: 'Known current editor' });
    expect((await service.events(review.id, admin)).events.find(item => item.id === created.id).payload).not.toHaveProperty('fieldSnapshots');
  });

  test('saved snapshots survive event pagination and protected values remain masked on every read', async () => {
    const review = await create(['contactNumber', 'contactPerson']);
    const created = review.events.find(item => item.action === 'CREATED');
    const raw = await db.warehouseFieldReviewEvent.findUnique({ where: { id: created.id } });
    expect(raw.payload.fieldSnapshots.find(snapshot => snapshot.fieldKey === 'contactNumber').originalValue).toBe('+919999999999');
    await db.warehouseFieldReviewEvent.createMany({ data: Array.from({ length: 55 }, () => ({
      reviewId: review.id, action: 'REASSIGNED', actorEmail: admin.email, actorName: 'Admin',
      payload: { assigneeId: 2 }, createdAt: new Date(Date.now() + 1000),
    })) });
    for (const actor of [admin, employee]) {
      const first = await service.events(review.id, actor);
      expect(first.nextEventCursor).not.toBeNull();
      const later = await service.events(review.id, actor, first.nextEventCursor);
      const snapshot = later.events.find(item => item.id === created.id).payload.fieldSnapshots.find(item => item.fieldKey === 'contactNumber');
      expect(snapshot).toMatchObject({ originalLastEditedBy: 'Employee One', originalValue: expect.stringContaining('9999') });
      expect(JSON.stringify(later)).not.toContain('+919999999999');
    }
    await expect(service.events(review.id, other)).rejects.toMatchObject({ status: 403 });
  });

  test('a failed response rolls back its baseline attribution and a retry captures fresh history', async () => {
    const review = await create(['ratePerSqft']);
    const requestId = randomUUID();
    const original = service.detailTx.bind(service);
    const failure = jest.spyOn(service, 'detailTx').mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error('Response snapshot failed');
    });
    try { await expect(submit(review, 0, { requestId, proposedValue: '24' })).rejects.toThrow('Response snapshot failed'); }
    finally { failure.mockRestore(); }
    expect(await event(requestId)).toBeNull();
    expect(await db.warehouseFieldFlag.findUnique({ where: { id: review.flags[0].id } })).toMatchObject({ status: 'NEEDS_RESPONSE', baselineValue: null });
    await updateAs(other.email, { ratePerSqft: '23' });
    await submit(await service.detail(review.id, admin), 0, { requestId, proposedValue: '24' });
    expect((await event(requestId)).payload).toMatchObject({ baselineValue: '23', baselineLastEditedBy: other.email });
  });
});
describe('per-field cancellation', () => {
  const cancel = (review, key, user = admin, extra = {}) => {
    const flag = review.flags.find(f => f.fieldKey === key);
    return service.cancel(review.id, flag.id, { requestId: randomUUID(), version: flag.version, reason: 'Raised against an old photo.', ...extra }, user);
  };
  test.each(['NEEDS_RESPONSE', 'AWAITING_ADMIN', 'CHANGES_REQUESTED'])('reviewers can cancel one %s field without Edit access or changing warehouse data', async status => {
    await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true, editOwnWarehouseEntries: false, editAllWarehouseEntries: false } });
    let review = await create(['ratePerSqft', 'contactPerson']);
    const index = review.flags.findIndex(f => f.fieldKey === 'ratePerSqft');
    if (status !== 'NEEDS_RESPONSE') review = await submit(review, index, { proposedValue: '24' });
    if (status === 'CHANGES_REQUESTED') review = await service.returnForChanges(review.id, review.flags[index].id, { requestId: randomUUID(), version: review.flags[index].version, comment: 'Please reconfirm.' }, admin);
    const before = await live();
    const revisions = await db.warehouseFieldVersion.findMany();
    const edits = await db.warehouseFieldEdit.count();
    review = await cancel(review, 'ratePerSqft', other);
    const cancelled = review.flags[index];
    expect(cancelled).toMatchObject({ status: 'CANCELLED', decision: 'CANCELLED', decisionReason: 'Raised against an old photo.', decidedBy: other.email, finalValue: null });
    expect(cancelled.decidedAt).toBeInstanceOf(Date);
    expect(review.closedAt).toBeNull();
    expect(review.flags.find(f => f.fieldKey === 'contactPerson').status).toBe('NEEDS_RESPONSE');
    expect(await live()).toEqual(before);
    expect(await db.warehouseFieldVersion.findMany()).toEqual(revisions);
    expect(await db.warehouseFieldEdit.count()).toBe(edits);
    expect(review.events.find(e => e.action === 'CANCELLED')).toMatchObject({ actorEmail: other.email, flagId: cancelled.id, payload: { reason: 'Raised against an old photo.', previousStatus: status, currentValue: '22', currentVersion: 0 } });
    if (status !== 'NEEDS_RESPONSE') expect(cancelled.proposedValue).toBe('24');
    expect((await service.summaries([4821], employee))[0]).toMatchObject({ activeCount: 1, activeFieldKeys: ['contactPerson'] });
    expect((await service.setup(4821, admin)).activeFields.map(f => f.key)).toEqual(['contactPerson']);
    const queue = await service.list(admin, { view: 'current', page: 1, limit: 12 });
    expect(queue.data[0]).toMatchObject({ activeCount: 1, awaitingCount: 0 });
    expect(queue.counts.verify).toBe(0);
    await expect(service.respond(review.id, cancelled.id, { requestId: randomUUID(), version: cancelled.version, baselineVersion: cancelled.currentVersion, resolution: 'NO_CHANGE', explanation: 'A late response.' }, employee)).rejects.toMatchObject({ status: 409 });
  });
  test('cancelling the final field closes the review, ends response access and leaves reasons available after reopening', async () => {
    await db.verifiedNumber.update({ where: { id: 2 }, data: { editOwnWarehouseEntries: false, editAllWarehouseEntries: false } });
    let review = await cancel(await create(['ratePerSqft']), 'ratePerSqft');
    expect(review.closedAt).toBeInstanceOf(Date);
    expect((await service.detail(review.id, employee)).canRespond).toBe(false);
    expect(await service.summaries([4821], employee)).toEqual([]);
    expect((await service.list(admin, { view: 'previous', page: 1, limit: 12 })).counts).toMatchObject({ current: 0, previous: 1, verify: 0 });
    await expect(service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin)).rejects.toMatchObject({ status: 409 });
    await expect(cancel(review, 'ratePerSqft')).rejects.toMatchObject({ status: 409 });
    review = await service.reopen(review.id, review.flags[0].id, { requestId: randomUUID(), version: review.flags[0].version }, admin);
    expect(review.flags[0]).toMatchObject({ status: 'NEEDS_RESPONSE', decision: null, decisionReason: null, decidedBy: null });
    expect(review.closedAt).toBeNull();
    expect(review.events.find(e => e.action === 'CANCELLED').payload.reason).toBe('Raised against an old photo.');
    expect((await submit(review, 0, { resolution: 'NO_CHANGE' })).flags[0].status).toBe('AWAITING_ADMIN');
    expect(await db.verifiedNumber.findUnique({ where: { id: 2 } })).toMatchObject({ editOwnWarehouseEntries: false, editAllWarehouseEntries: false });
  });
  test('a cancelled field can be flagged again while another field stays active', async () => {
    let review = await cancel(await create(['ratePerSqft', 'contactPerson']), 'ratePerSqft');
    const old = review.flags.find(f => f.fieldKey === 'ratePerSqft');
    const fresh = await create(['ratePerSqft']);
    expect(fresh.id).toBe(review.id);
    expect(fresh.flags.filter(f => f.fieldKey === 'ratePerSqft').map(f => f.status).sort()).toEqual(['CANCELLED', 'NEEDS_RESPONSE']);
    expect(fresh.flags.find(f => f.fieldKey === 'ratePerSqft' && f.status === 'NEEDS_RESPONSE').id).not.toBe(old.id);
    await expect(service.reopen(review.id, old.id, { requestId: randomUUID(), version: old.version }, admin)).rejects.toMatchObject({ code: 'ALREADY_FLAGGED' });
  });
  test.each([{ reviewerAccess: false }, { is_active: false }, { dashboardAccess: false }, { viewAllWarehouseEntries: false }])('cancellation rechecks reviewer eligibility and warehouse visibility: %j', async revoked => {
    await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true } });
    const review = await create(['ratePerSqft']);
    await db.verifiedNumber.update({ where: { id: 3 }, data: revoked });
    const forbidden = revoked.viewAllWarehouseEntries === false
      ? { name: 'ForbiddenError', statusCode: 403 } : { status: 403 };
    await expect(cancel(review, 'ratePerSqft', { ...other, isReviewer: true, capabilities: { REVIEW: true } })).rejects.toMatchObject(forbidden);
    expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'CANCELLED' } })).toBe(0);
    expect((await service.detail(review.id, admin)).flags[0].status).toBe('NEEDS_RESPONSE');
  });
  test('an assignee cannot cancel, and a missing reason cannot close a field', async () => {
    const review = await create(['ratePerSqft']);
    await expect(cancel(review, 'ratePerSqft', employee)).rejects.toMatchObject({ status: 403 });
    await expect(cancel(review, 'ratePerSqft', admin, { reason: '  ' })).rejects.toMatchObject({ status: 400 });
    expect((await service.detail(review.id, admin)).flags[0].status).toBe('NEEDS_RESPONSE');
  });
  test('stale cancellation cannot discard a newer response, and an identical retry adds no duplicate history', async () => {
    const initial = await create(['ratePerSqft']);
    let review = await submit(initial);
    await expect(cancel(initial, 'ratePerSqft')).rejects.toMatchObject({ code: 'FLAG_CHANGED' });
    const body = { requestId: randomUUID(), version: review.flags[0].version, reason: 'An outdated photo was used.' };
    review = await service.cancel(review.id, review.flags[0].id, body, admin);
    const repeated = await service.cancel(review.id, review.flags[0].id, body, admin);
    expect(repeated.version).toBe(review.version);
    expect(await db.warehouseFieldReviewEvent.count({ where: { requestId: body.requestId } })).toBe(1);
    expect(repeated.flags[0]).toMatchObject({ status: 'CANCELLED', proposedValue: '24' });
  });
  test.each(['response', 'verification'])('concurrent cancellation and %s cannot both win', async competing => {
    let review = await create(['ratePerSqft']);
    if (competing === 'verification') review = await submit(review);
    const results = await Promise.allSettled([
      cancel(review, 'ratePerSqft'),
      competing === 'response' ? submit(review) : service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin)
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason).toMatchObject({ status: 409 });
    const fresh = await service.detail(review.id, admin);
    expect((await live()).ratePerSqft).toBe(fresh.flags[0].status === 'VERIFIED' ? '24' : '22');
  });
  test('audit failure rolls cancellation back and protected current values are masked in its event', async () => {
    const review = await create(['contactNumber']);
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" ADD CONSTRAINT test_fail_cancel CHECK (action <> \'CANCELLED\')');
    try { await expect(cancel(review, 'contactNumber')).rejects.toThrow(); }
    finally { await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" DROP CONSTRAINT test_fail_cancel'); }
    expect((await service.detail(review.id, admin)).flags[0]).toMatchObject({ status: 'NEEDS_RESPONSE', version: 0, decisionReason: null });
    const done = await cancel(review, 'contactNumber');
    expect(done.events.find(e => e.action === 'CANCELLED').payload.currentValue).not.toBe('+919999999999');
    expect(JSON.stringify(await service.events(review.id, employee))).not.toContain('+919999999999');
  });
  test('the cancellation migration upgrades existing data once and preserves active-field uniqueness', async () => {
    const migrateCancellation = require('../../scripts/migrateFieldReviewCancellation').migrate;
    const review = await create(['ratePerSqft', 'contactPerson']);
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldFlag" DROP CONSTRAINT "WarehouseFieldFlag_status_check"');
    await db.$executeRawUnsafe("ALTER TABLE \"WarehouseFieldFlag\" ADD CONSTRAINT \"WarehouseFieldFlag_status_check\" CHECK (status IN ('NEEDS_RESPONSE','AWAITING_ADMIN','CHANGES_REQUESTED','VERIFIED'))");
    await db.$executeRawUnsafe('DROP INDEX field_review_one_active_field');
    await db.$executeRawUnsafe("CREATE UNIQUE INDEX field_review_one_active_field ON \"WarehouseFieldFlag\" (\"warehouseId\",\"fieldKey\") WHERE status <> 'VERIFIED'");
    const before = await db.warehouseFieldFlag.findMany({ orderBy: { id: 'asc' } });
    expect(await migrateCancellation(db)).toMatchObject({ mode: 'dry-run', status_ready: false, index_ready: false });
    expect(await migrateCancellation(db, true)).toMatchObject({ changed: true, status_ready: true, index_ready: true });
    const [index] = await db.$queryRaw`SELECT to_regclass('field_review_one_active_field')::oid::text AS oid`;
    expect(await migrateCancellation(db, true)).toMatchObject({ changed: false });
    expect(await db.$queryRaw`SELECT to_regclass('field_review_one_active_field')::oid::text AS oid`).toEqual([index]);
    expect(await db.warehouseFieldFlag.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    await cancel(review, 'ratePerSqft');
    const fresh = await create(['ratePerSqft']);
    await expect(db.warehouseFieldFlag.create({ data: { reviewId: fresh.id, warehouseId: 4821, fieldKey: 'ratePerSqft', comment: 'Duplicate', originalValue: '22' } })).rejects.toMatchObject({ code: 'P2002' });
  });
});
test('uploader default, ambiguous identities, eligibility and explicit assignment', async () => {
  expect((await service.setup(4821, admin)).defaultAssigneeId).toBe(2);
  const review = await create();
  expect(review.assigneeId).toBe(2);
  expect(review.flags[0].status).toBe('NEEDS_RESPONSE');
  await db.verifiedNumber.update({
    where: {
      id: 3
    },
    data: {
      name: 'Employee One'
    }
  });
  // An existing review always retains its chosen owner.
  expect((await service.setup(4821, admin)).defaultAssigneeId).toBe(2);
  await db.warehouseFieldFlag.deleteMany();
  await db.warehouseFieldReviewEvent.deleteMany();
  await db.warehouseFieldReview.deleteMany();
  expect((await service.setup(4821, admin)).defaultAssigneeId).toBeNull();
  await expect(create()).rejects.toMatchObject({
    code: 'ASSIGNEE_REQUIRED'
  });
  const explicit = await service.create({
    requestId: randomUUID(),
    warehouseId: 4821,
    assigneeId: 3,
    fields: [{
      key: 'ratePerSqft',
      comment: 'Check asking rent.'
    }]
  }, admin);
  expect(explicit.assigneeId).toBe(3);
});
test('direct response stages typed data; verification applies exactly one field and moves queues', async () => {
  let r = await create(['totalSpaceSqft', 'numberOfDocks']);
  r = await submit(r);
  expect((await live()).totalSpaceSqft).toEqual([50000]);
  expect((await live()).lastEditedBy).toBeNull();
  expect((await service.list(employee)).counts.current).toBe(1);
  r = await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  expect((await live()).totalSpaceSqft).toEqual([48000]);
  expect((await live()).lastEditedBy).toBe(admin.email);
  expect(r.closedAt).toBeNull();
  r = await submit(r, 1, {
    resolution: 'NO_CHANGE',
    proposedValue: undefined,
    explanation: 'Inspected all six docks.'
  });
  r = await service.decide(r.id, r.flags[1].id, decision(r.flags[1]), admin);
  expect((await live()).numberOfDocks).toBe('6');
  expect(r.closedAt).not.toBeNull();
  expect(await service.summaries([4821], employee)).toEqual([]);
  expect((await service.list(employee, {
    view: 'previous'
  })).data).toHaveLength(1);
});
test('an unassigned viewer can read each active field’s note without gaining access to responses or management', async () => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: { editOwnWarehouseEntries: false, editAllWarehouseEntries: false } });
  const comments = { ratePerSqft: 'Confirm the rent.', contactNumber: 'Check the contact.', availabilityReview: 'Confirm availability and date.' };
  let review = await service.create({ requestId: randomUUID(), warehouseId: 4821,
    fields: Object.entries(comments).map(([key, comment]) => ({ key, comment })) }, admin);
  const visibleSummary = keys => [{ warehouseId: 4821, activeCount: keys.length, activeFieldKeys: keys.sort(),
    activeFields: keys.map(fieldKey => ({ fieldKey, comment: comments[fieldKey] })),
    reviewId: null, canOpen: false }];
  expect(await service.summaries([4821], other)).toEqual(visibleSummary(['contactNumber', 'ratePerSqft', 'availabilityReview']));
  await expect(service.detail(review.id, other)).rejects.toMatchObject({ status: 403 });
  await expect(service.setup(4821, other)).rejects.toMatchObject({ status: 403 });
  const rateIndex = review.flags.findIndex(flag => flag.fieldKey === 'ratePerSqft');
  review = await submit(review, rateIndex);
  expect(await service.summaries([4821], other)).toEqual(visibleSummary(['contactNumber', 'ratePerSqft', 'availabilityReview']));
  let rate = review.flags.find(flag => flag.fieldKey === 'ratePerSqft');
  review = await service.decide(review.id, rate.id, decision(rate), admin);
  expect(await service.summaries([4821], other)).toEqual(visibleSummary(['contactNumber', 'availabilityReview']));
  rate = review.flags.find(flag => flag.fieldKey === 'ratePerSqft');
  await service.reopen(review.id, rate.id, { requestId: randomUUID(), version: rate.version }, admin);
  expect(await service.summaries([4821], other)).toEqual(visibleSummary(['contactNumber', 'ratePerSqft', 'availabilityReview']));
  await db.verifiedNumber.update({ where: { id: 3 }, data: { viewAllWarehouseEntries: false } });
  expect(await service.summaries([4821], other)).toEqual([]);
});
test.each([['CURRENT', [52000]], ['PROPOSED', [48000]], ['BASELINE', [50000]]])('conflicting value: %s is explicit and audited', async (choice, expected) => {
  let r = await submit(await create());
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [52000]
    }
  });
  r = await service.detail(r.id, admin);
  const flag = r.flags[0];
  expect(flag).toMatchObject({
    baselineValue: [50000],
    proposedValue: [48000],
    currentValue: [52000],
    conflict: true,
    hasEditHistory: true
  });
  if (choice !== 'CURRENT') await expect(service.decide(r.id, flag.id, decision(flag, {
    choice
  }), admin)).rejects.toMatchObject({
    code: 'CONFIRMATION_REQUIRED'
  });
  r = await service.decide(r.id, flag.id, decision(flag, {
    choice,
    reason: 'Owner verified usable area.',
    confirmed: true
  }), admin);
  expect((await live()).totalSpaceSqft).toEqual(expected);
  expect(r.flags[0]).toMatchObject({
    status: 'VERIFIED',
    decision: choice,
    finalValue: expected
  });
  expect(r.events.find(e => e.action === 'VERIFIED').payload).toMatchObject({
    baselineValue: [50000],
    proposedValue: [48000],
    currentValue: [52000],
    finalValue: expected
  });
  const history = await service.history(r.id, flag.id, admin);
  expect(history.items.length).toBeGreaterThan(0);
});
test('another edit, including change-and-revert, invalidates the displayed current version', async () => {
  let r = await submit(await create());
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [52000]
    }
  });
  r = await service.detail(r.id, admin);
  const stale = decision(r.flags[0], {
    choice: 'BASELINE',
    reason: 'Reconfirmed.',
    confirmed: true
  });
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [53000]
    }
  });
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [52000]
    }
  });
  await expect(service.decide(r.id, r.flags[0].id, stale, admin)).rejects.toMatchObject({
    code: 'CURRENT_CHANGED'
  });
  expect((await live()).totalSpaceSqft).toEqual([52000]);
});
test('no-change also conflicts; unrelated-field changes do not', async () => {
  let r = await submit(await create(), 0, {
    resolution: 'NO_CHANGE',
    proposedValue: undefined
  });
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      ratePerSqft: '25'
    }
  });
  expect((await service.detail(r.id, admin)).flags[0].conflict).toBe(false);
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [52000]
    }
  });
  r = await service.detail(r.id, admin);
  expect(r.flags[0].conflict).toBe(true);
  await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin)).rejects.toMatchObject({
    code: 'CONFIRMATION_REQUIRED'
  });
});
test('two admins deciding concurrently cannot both win', async () => {
  const r = await submit(await create()),
    flag = r.flags[0];
  const results = await Promise.allSettled([service.decide(r.id, flag.id, decision(flag), admin), service.decide(r.id, flag.id, decision(flag), admin)]);
  expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
  expect(await db.warehouseFieldReviewEvent.count({
    where: {
      action: 'VERIFIED'
    }
  })).toBe(1);
});
test('audit failure rolls back warehouse update, version increment and closure', async () => {
  const r = await submit(await create()),
    flag = r.flags[0];
  await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" ADD CONSTRAINT test_fail_decision CHECK (action <> \'VERIFIED\')');
  try {
    await expect(service.decide(r.id, flag.id, decision(flag), admin)).rejects.toBeTruthy();
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" DROP CONSTRAINT test_fail_decision');
  }
  expect((await live()).totalSpaceSqft).toEqual([50000]);
  const fresh = await service.detail(r.id, admin);
  expect(fresh.flags[0]).toMatchObject({
    status: 'AWAITING_ADMIN',
    currentVersion: flag.currentVersion
  });
});
test('idempotent create/submit retries do not duplicate flags or response events', async () => {
  const body = {
    requestId: randomUUID(),
    warehouseId: 4821,
    fields: [{
      key: 'ratePerSqft',
      comment: 'Confirm rent.'
    }]
  };
  const r = await service.create(body, admin);
  expect((await service.create(body, admin)).id).toBe(r.id);
  const flag = r.flags[0],
    response = {
      requestId: randomUUID(),
      version: flag.version,
      baselineVersion: flag.currentVersion,
      resolution: 'CORRECTION',
      proposedValue: '24',
      explanation: 'Confirmed.'
    };
  await service.respond(r.id, flag.id, response, employee);
  await service.respond(r.id, flag.id, response, employee);
  expect(await db.warehouseFieldReviewEvent.count({
    where: {
      action: 'SUBMITTED'
    }
  })).toBe(1);
  await expect(service.create({
    ...body,
    fields: [{
      key: 'numberOfDocks',
      comment: 'Different.'
    }]
  }, admin)).rejects.toMatchObject({
    code: 'REQUEST_REUSED'
  });
});
test('return, reassignment, fresh authorization and reopen preserve original authors', async () => {
  let r = await submit(await create());
  r = await service.returnForChanges(r.id, r.flags[0].id, {
    requestId: randomUUID(),
    version: r.flags[0].version,
    comment: 'Reconfirm the usable area.'
  }, admin);
  expect(r.flags[0].status).toBe('CHANGES_REQUESTED');
  r = await service.reassign(r.id, {
    requestId: randomUUID(),
    version: r.version,
    assigneeId: 3
  }, admin);
  expect(r.flags[0].respondedBy).toBe(employee.email);
  await expect(service.detail(r.id, employee)).rejects.toMatchObject({
    status: 403
  });
  const f = r.flags[0];
  r = await service.respond(r.id, f.id, {
    requestId: randomUUID(),
    version: f.version,
    baselineVersion: f.currentVersion,
    resolution: 'NO_CHANGE',
    explanation: 'The existing value is confirmed.'
  }, other);
  r = await service.decide(r.id, f.id, decision(r.flags[0]), admin);
  await expect(service.reopen(r.id, f.id, {
    requestId: randomUUID(),
    version: r.flags[0].version
  }, other)).rejects.toMatchObject({
    status: 403
  });
  r = await service.reopen(r.id, f.id, {
    requestId: randomUUID(),
    version: r.flags[0].version
  }, admin);
  expect(r).toMatchObject({
    assigneeId: 3,
    closedAt: null
  });
  expect(r.flags[0].status).toBe('NEEDS_RESPONSE');
  await db.verifiedNumber.update({
    where: {
      id: 3
    },
    data: {
      is_active: false
    }
  });
  await expect(service.detail(r.id, other)).rejects.toMatchObject({
    status: 403
  });
});
test('protected phone snapshots/history require an audited reveal and cannot leak through events', async () => {
  let r = await create(['contactNumber']);
  expect(JSON.stringify(r)).not.toContain('+919999999999');
  r = await service.respond(r.id, r.flags[0].id, {
    requestId: randomUUID(),
    version: 0,
    baselineVersion: 0,
    resolution: 'CORRECTION',
    proposedValue: '+918888888888',
    explanation: 'Corrected owner contact.'
  }, employee);
  expect(JSON.stringify(r)).not.toContain('+918888888888');
  expect(JSON.stringify(r.events)).not.toContain('+919999999999');
  await expect(service.reveal(r.id, r.flags[0].id, {
    reason: 'Client enquiry'
  }, other)).rejects.toMatchObject({
    status: 403
  });
  const revealed = await service.reveal(r.id, r.flags[0].id, {
    reason: 'Verify owner contact for the review'
  }, admin);
  expect(revealed).toMatchObject({
    baselineValue: '+919999999999',
    proposedValue: '+918888888888'
  });
  expect(await db.warehouseFieldReviewEvent.count({
    where: {
      action: 'REVEALED'
    }
  })).toBe(1);
});
test('nested field revisions and dates use the same conflict contract', async () => {
  let r = await create(['warehouseData.powerKva']);
  r = await submit(r, 0, {
    proposedValue: '120'
  });
  r = await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  expect((await db.warehouseData.findUnique({
    where: {
      warehouseId: 4821
    }
  })).powerKva).toBe('120');
  expect((await service.detail(r.id, admin)).flags[0].currentVersion).toBeGreaterThan(0);
});
test('unknown/system fields and empty no-change reasons are rejected by request validation', () => {
  for (const key of ['id', 'uploadedBy', 'photos', 'visibility', 'scoutVoiceNotes', '__proto__']) expect(schemas.create.safeParse({
    requestId: randomUUID(),
    warehouseId: 4821,
    fields: [{
      key,
      comment: 'Check.'
    }]
  }).success).toBe(false);
  expect(schemas.response.safeParse({
    requestId: randomUUID(),
    version: 0,
    baselineVersion: 0,
    resolution: 'NO_CHANGE',
    explanation: ' '
  }).success).toBe(false);
  expect(fields.length).toBeGreaterThan(60);
});
test('employee cannot submit against a baseline changed while drafting', async () => {
  const r = await create();
  await db.warehouse.update({
    where: {
      id: 4821
    },
    data: {
      totalSpaceSqft: [52000]
    }
  });
  await expect(submit(r)).rejects.toMatchObject({
    code: 'BASELINE_CHANGED'
  });
  expect((await service.detail(r.id, employee)).flags[0].status).toBe('NEEDS_RESPONSE');
  expect((await live()).totalSpaceSqft).toEqual([52000]);
});
test('ordinary warehouse edits record the actor and invalidate pending comparisons', async () => {
  const WarehouseModel = require('../../src/models/warehouseModel');
  const r = await submit(await create());
  await new WarehouseModel(db).update(4821, {
    totalSpaceSqft: [52000]
  }, undefined, {
    actorEmail: 'editor@wareongo.com'
  });
  const detail = await service.detail(r.id, admin);
  expect(detail.flags[0].conflict).toBe(true);
  const history = await service.history(r.id, r.flags[0].id, admin);
  expect(history.items[0]).toMatchObject({
    actorEmail: 'editor@wareongo.com',
    oldValue: [50000],
    newValue: [52000],
    source: 'Warehouse edit'
  });
});
test('deleted warehouses retain direct history but disappear from every queue, search and summary', async () => {
  const r = await create();
  await db.warehouse.delete({
    where: {
      id: 4821
    }
  });
  expect(await service.detail(r.id, employee)).toMatchObject({
    deleted: true,
    warehouse: null
  });
  for (const user of [admin, employee]) {
    for (const view of user === admin ? ['current', 'employee', 'verify', 'previous', 'all'] : ['current', 'previous']) {
      const page = await service.list(user, { view });
      expect(page.data).toEqual([]);
      expect(Object.values(page.counts).every(count => count === 0)).toBe(true);
      expect(page.pagination.total).toBe(0);
    }
    expect(await service.summaries([4821], user)).toEqual([]);
  }
  expect(await service.reviewers(admin)).toEqual([]);
  expect((await service.list(employee, { search: '4821' })).data).toHaveLength(0);
  expect((await service.list(employee, { search: '4821, 9999' })).data).toHaveLength(0);
  expect((await service.list(employee, { search: '4821', city: 'Bhiwandi' })).data).toHaveLength(0);
  await expect(submit(r)).rejects.toMatchObject({
    code: 'WAREHOUSE_NOT_FOUND'
  });
  expect(await db.warehouse.count()).toBe(0);
});
test('same request ID cannot be replayed on another flag with identical response data', async () => {
  const r = await create(['ratePerSqft', 'numberOfDocks']);
  const body = {
    requestId: randomUUID(),
    version: 0,
    baselineVersion: 0,
    resolution: 'NO_CHANGE',
    explanation: 'Confirmed.'
  };
  await service.respond(r.id, r.flags[0].id, body, employee);
  await expect(service.respond(r.id, r.flags[1].id, body, employee)).rejects.toMatchObject({
    code: 'REQUEST_REUSED'
  });
  expect((await service.detail(r.id, employee)).flags[1].status).toBe('NEEDS_RESPONSE');
});
test('nested corrections record the admin while no-change verification preserves the previous editor', async () => {
  let r = await create(['warehouseData.powerKva']);
  r = await submit(r, 0, { proposedValue: '750' });
  await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  expect((await live()).lastEditedBy).toBe(admin.email);
  expect((await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).powerKva).toBe('750');

  await db.warehouse.update({ where: { id: 4821 }, data: { lastEditedBy: 'previous@example.test' } });
  r = await create(['warehouseData.powerKva']);
  r = await submit(r, 0, { resolution: 'NO_CHANGE', proposedValue: undefined, explanation: 'Verified the existing supply.' });
  await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  expect((await live()).lastEditedBy).toBe('previous@example.test');
});

test.each([admin, other])('coordinates and Maps URL corrections refresh the pin and derived micro-markets for $email', async verifier => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true } });
  await db.warehouseData.create({
    data: {
      warehouseId: 4821,
      latitude: 19,
      longitude: 73
    }
  });
  const tagging = {
      getPolygons: jest.fn().mockResolvedValue(polygons)
    },
    geo = new FieldReviewService(db, tagging);
  let r = await create(['warehouseData.latitude']);
  r = await submit(r, 0, {
    proposedValue: 19.5
  });
  await geo.decide(r.id, r.flags[0].id, decision(r.flags[0]), verifier);
  expect(tagging.getPolygons).toHaveBeenCalledTimes(1);
  expect((await live()).micromarket).toEqual(['Fixture market']);
  expect((await live()).lastEditedBy).toBe(verifier.email);
  r = await create(['googleLocation']);
  r = await submit(r, 0, {
    proposedValue: 'https://www.google.com/maps?q=20,74'
  });
  await geo.decide(r.id, r.flags[0].id, decision(r.flags[0]), verifier);
  expect((await db.warehouseData.findUnique({
    where: {
      warehouseId: 4821
    }
  }))).toMatchObject({ latitude: 20, longitude: 74 });
  expect(tagging.getPolygons).toHaveBeenCalledTimes(2);
  expect((await live()).googleLocation).toBe('https://www.google.com/maps?q=20,74');
  expect((await service.detail(r.id, admin)).flags[0].status).toBe('VERIFIED');
});

test('a failed Maps URL correction preserves the current URL, pin and awaiting-review status', async () => {
  await db.warehouseData.create({ data: { warehouseId: 4821, latitude: 19, longitude: 73 } });
  const before = (await live()).googleLocation;
  let r = await create(['googleLocation']);
  r = await submit(r, 0, { proposedValue: 'https://maps.app.goo.gl/unavailable' });
  const lookup = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network unavailable'));
  try {
    await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin))
      .rejects.toMatchObject({ code: 'LOCATION_RESOLUTION_FAILED', status: 503 });
    expect((await live()).googleLocation).toBe(before);
    expect(await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).toMatchObject({ latitude: 19, longitude: 73 });
    expect((await service.detail(r.id, admin)).flags[0].status).toBe('AWAITING_ADMIN');
  } finally { lookup.mockRestore(); }
});

test('Maps resolution takes no write lock and rejects a concurrent coordinate correction', async () => {
  await db.warehouseData.create({ data: { warehouseId: 4821, latitude: 19, longitude: 73 } });
  const before = (await live()).googleLocation;
  let r = await create(['googleLocation']);
  r = await submit(r, 0, { proposedValue: 'https://maps.app.goo.gl/changed' });
  const lookup = jest.spyOn(global, 'fetch').mockImplementation(async () => {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '500ms'");
      await tx.$queryRawUnsafe('SELECT id FROM "Warehouse" WHERE id=4821 FOR UPDATE');
      await tx.warehouseData.update({ where: { warehouseId: 4821 }, data: { latitude: 21 } });
    });
    return new Response(null, { status: 302, headers: { location: 'https://www.google.com/maps?q=20,74' } });
  });
  try {
    await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin)).rejects.toMatchObject({ code: 'CURRENT_CHANGED' });
    expect((await live()).googleLocation).toBe(before);
    expect(await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).toMatchObject({ latitude: 21, longitude: 73 });
  } finally { lookup.mockRestore(); }
});

test('targeted Maps repair writes the pin, derived tags and audit atomically and can resume safely', async () => {
  const { applyRepair } = require('../../scripts/repairEditedMapsLocations');
  const warehouse = await live();
  const item = { id: 4821, auditId: randomUUID(), googleLocation: warehouse.googleLocation,
    before: { latitude: null, longitude: null, micromarket: warehouse.micromarket },
    after: { latitude: 19, longitude: 73, micromarket: ['Fixture market'] },
    evidence: { mapsEditEvents: [{ id: 'fixture', from: 'old', to: warehouse.googleLocation }], method: 'explicit_pin' } };
  expect(await applyRepair(db, item)).toBe('APPLIED');
  expect(await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).toMatchObject({ latitude: 19, longitude: 73 });
  expect(await live()).toMatchObject({ googleLocation: warehouse.googleLocation, micromarket: ['Fixture market'] });
  expect(await db.auditLog.count({ where: { id: item.auditId } })).toBe(1);
  expect(await applyRepair(db, item)).toBe('ALREADY_APPLIED');
  expect(await applyRepair(db, { ...item, auditId: randomUUID() })).toBe('SKIPPED_CONCURRENT_CHANGE');
  const next = { ...item, auditId: randomUUID(), before: item.after, after: { latitude: 20, longitude: 74, micromarket: [] } };
  const failing = { $transaction: run => db.$transaction(tx => run(new Proxy(tx, { get(target, key) {
    if (key === 'auditLog') return { findUnique: () => null, create: () => { throw new Error('audit unavailable'); } };
    return target[key];
  } }))) };
  await expect(applyRepair(failing, next)).rejects.toThrow('audit unavailable');
  expect(await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).toMatchObject({ latitude: 19, longitude: 73 });
  expect((await live()).micromarket).toEqual(['Fixture market']);
});
test('an ambiguous inactive identity cannot be offered as a new assignee', async () => {
  await db.verifiedNumber.create({
    data: {
      id: 8,
      name: 'Old account',
      email: 'EMPLOYEE@wareongo.com',
      phone_number: 'test-old',
      is_active: false
    }
  });
  const setup = await service.setup(4821, admin);
  expect(setup.defaultAssigneeId).toBeNull();
  expect(setup.assignees.some(p => p.id === 2)).toBe(false);
  await expect(create()).rejects.toMatchObject({
    code: 'ASSIGNEE_REQUIRED'
  });
});

test('formatting alone requires no-change; equal current choices avoid a redundant edit', async()=>{
 let r=await create(['ratePerSqft']);
 await expect(submit(r,0,{proposedValue:'22.00'})).rejects.toMatchObject({code:'NO_CHANGE_REQUIRED'});
 r=await submit(r,0,{proposedValue:'24.0'});
 await db.warehouse.update({where:{id:4821},data:{ratePerSqft:'24'}});
 r=await service.detail(r.id,admin);
 const version=r.flags[0].currentVersion;
 r=await service.decide(r.id,r.flags[0].id,decision(r.flags[0]),admin);
 expect(r.flags[0]).toMatchObject({status:'VERIFIED',decision:'PROPOSED',currentVersion:version,finalValue:'24'});
 expect((await live()).ratePerSqft).toBe('24');
});

test('an inactive namesake never causes assignment to the wrong uploader', async()=>{
 await db.verifiedNumber.create({data:{id:9,name:'Employee One',email:'former@wareongo.com',phone_number:'test-former',is_active:false}});
 expect((await service.setup(4821,admin)).defaultAssigneeId).toBeNull();
 await expect(create()).rejects.toMatchObject({code:'ASSIGNEE_REQUIRED'});
 await db.warehouse.update({where:{id:4821},data:{uploadedBy:'former@wareongo.com'}});
 const r=await service.create({requestId:randomUUID(),warehouseId:4821,assigneeId:2,fields:[{key:'ratePerSqft',comment:'Confirm rent.'}]},admin);
 expect(r).toMatchObject({uploaderId:9,assigneeId:2});
});

test('new field edits do not hide older available audit history', async () => {
  const r = await create(['ratePerSqft']);
  await db.auditLog.create({ data: {
    entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: admin.email,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    metadata: { changes: [{ field: 'ratePerSqft', from: '20', to: '22' }] },
  } });
  await db.warehouse.update({ where: { id: 4821 }, data: { ratePerSqft: '25' } });
  const result = await service.history(r.id, r.flags[0].id, admin);
  expect(result.items.map(item => [item.oldValue, item.newValue])).toEqual([['22', '25'], ['20', '22']]);
});

test('server supplies meaningful replacement comparisons for formatted-equal values', async () => {
  let r = await submit(await create(['ratePerSqft']), 0, { proposedValue: '24.0' });
  await db.warehouse.update({ where: { id: 4821 }, data: { ratePerSqft: '24' } });
  r = await service.detail(r.id, admin);
  expect(r.flags[0]).toMatchObject({
    conflict: true, replacementRequired: { CURRENT: false, PROPOSED: false, BASELINE: true },
  });
});

test('review snapshots cannot be read directly by an unprivileged database role', async () => {
  await create(['contactNumber']);
  const role = 'field_review_reader_' + randomBytes(6).toString('hex');
  await root.$executeRawUnsafe('CREATE ROLE ' + q(role) + ' NOLOGIN');
  try {
    await db.$executeRawUnsafe('GRANT USAGE ON SCHEMA ' + q(schema) + ' TO ' + q(role));
    await db.$executeRawUnsafe('GRANT SELECT ON "WarehouseFieldFlag" TO ' + q(role));
    const rows = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE ' + q(role));
      return tx.$queryRawUnsafe('SELECT "originalValue" FROM "WarehouseFieldFlag"');
    });
    expect(rows).toEqual([]);
  } finally {
    await root.$executeRawUnsafe('DROP OWNED BY ' + q(role));
    await root.$executeRawUnsafe('DROP ROLE ' + q(role));
  }
});

test('comments added to an existing cycle retain the admin who actually flagged them', async () => {
  const first = await create(['ratePerSqft']);
  await db.verifiedNumber.update({ where: { id: 3 }, data: { adminAccess: true } });
  const r = await service.create({ requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'numberOfDocks', comment: 'Please check the dock count.' }],
  }, other);
  expect(r.id).toBe(first.id);
  expect(r.flags.find(flag => flag.fieldKey === 'ratePerSqft').createdBy).toBe(admin.email);
  expect(r.flags.find(flag => flag.fieldKey === 'numberOfDocks').createdBy).toBe(other.email);
});

test('slow location preparation holds no warehouse lock and uses the latest coordinate pair', async () => {
  await db.warehouseData.create({ data: { warehouseId: 4821, latitude: 19, longitude: 73 } });
  const r = await submit(await create(['warehouseData.latitude']), 0, { proposedValue: 19.5 });
  let ready, finish;
  const preparing = new Promise(resolve => { ready = resolve; });
  const geo = new FieldReviewService(db, { getPolygons: () => {
    ready();
    return new Promise(resolve => { finish = resolve; });
  } });
  const approval = geo.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  try {
    await preparing;
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout='300ms'");
      await tx.warehouseData.update({ where: { warehouseId: 4821 }, data: { longitude: 75 } });
    });
  } finally {
    finish(polygons);
    await approval;
  }
  expect((await live()).micromarket).toEqual([]); // 19.5,75 is outside the polygon.
  expect(await db.warehouseData.findUnique({ where: { warehouseId: 4821 } })).toMatchObject({ latitude: 19.5, longitude: 75 });
});

test('large numeric search terms are text searches, not overflowing warehouse IDs', async () => {
  await create();
  expect((await service.list(admin, { search: '999999999999' })).data).toEqual([]);
});

test('edit history retains write order even when timestamps tie', async () => {
  const r = await create(['ratePerSqft']);
  await db.$transaction(async tx => {
    await tx.warehouse.update({ where: { id: 4821 }, data: { ratePerSqft: '23' } });
    await tx.warehouse.update({ where: { id: 4821 }, data: { ratePerSqft: '24' } });
  });
  await db.warehouseFieldEdit.updateMany({ data: { createdAt: new Date('2026-11-16T12:00:00Z') } });
  const history = await service.history(r.id, r.flags[0].id, admin);
  expect(history.items.map(item => [item.version, item.oldValue, item.newValue])).toEqual([[2, '23', '24'], [1, '22', '23']]);
});

test('legacy handover history exposes the recorded parts without inventing a full snapshot', async () => {
  const r = await create(['handover']);
  await db.auditLog.create({ data: {
    entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: admin.email,
    metadata: { changes: [
      { field: 'handoverDate', from: '2026-12-01', to: '2026-12-02' },
      { field: 'handoverLeadValue', from: 2, to: 3 },
    ] },
  } });
  const history = await service.history(r.id, r.flags[0].id, admin);
  expect(history.items).toMatchObject([
    { partLabel: 'Handover date', oldValue: '2026-12-01', newValue: '2026-12-02' },
    { partLabel: 'Lead time', oldValue: 2, newValue: 3 },
  ]);
  expect(new Set(history.items.map(item => item.id)).size).toBe(2);
});

test('a handover correction cannot clear a previously confirmed date', async () => {
  await db.warehouse.update({ where: { id: 4821 }, data: {
    handoverType: 'FIXED', handoverDate: new Date('2026-12-01'), handoverLeadValue: 2, handoverLeadUnit: 'WEEKS',
  } });
  const review = await create(['handover']);
  await expect(submit(review, 0, { proposedValue: {
    handoverType: 'FIXED', handoverDate: null, handoverLeadValue: 2, handoverLeadUnit: 'WEEKS',
  } })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
  expect(await live()).toMatchObject({ handoverDate: new Date('2026-12-01'), handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' });
});

test.each(['FIXED', 'VARIABLE'].flatMap(mode => ['PROPOSED', 'BASELINE'].map(choice => [mode, choice])))
('handover %s %s preserves newer timing saved for the other mode', async (mode, choice) => {
  const baseline = { handoverType: mode, handoverDate: '2026-12-01', handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' };
  const proposed = mode === 'FIXED' ? { ...baseline, handoverDate: '2026-12-02' } : { ...baseline, handoverLeadValue: 3 };
  const current = { ...baseline, handoverDate: '2026-12-10', handoverLeadValue: 6, handoverLeadUnit: 'MONTHS' };
  await db.warehouse.update({ where: { id: 4821 }, data: { ...baseline, handoverDate: new Date(baseline.handoverDate) } });
  const r = await submit(await create(['handover']), 0, { proposedValue: proposed });
  // An ordinary edit changes both the visible timing and the saved other type.
  await db.warehouse.update({ where: { id: 4821 }, data: { ...current, handoverDate: new Date(current.handoverDate) } });
  const fresh = await service.detail(r.id, admin), flag = fresh.flags[0];
  expect(flag.conflict).toBe(true);
  const selected = choice === 'PROPOSED' ? proposed : baseline;
  const expected = mode === 'FIXED'
    ? { ...selected, handoverLeadValue: current.handoverLeadValue, handoverLeadUnit: current.handoverLeadUnit }
    : { ...selected, handoverDate: current.handoverDate };
  const done = await service.decide(r.id, flag.id, decision(flag, { choice, confirmed: true, reason: 'Verified the selected timing with the owner.' }), admin);
  expect(getValue(await live(), 'handover')).toEqual(expected);
  expect(done.flags[0].finalValue).toEqual(expected);
  expect(done.events.find(e => e.action === 'VERIFIED').payload.finalValue).toEqual(expected);
});

describe('linked availability review', () => {
  const baseline = { availability: 'Yes', availabilityLastReviewedOn: '2026-11-10' };
  const proposal = { availability: 'Yes', availabilityLastReviewedOn: '2026-11-16' };
  const pair = row => getValue(row, 'availabilityReview');
  const seedPair = async (value = baseline) => db.warehouse.update({ where: { id: 4821 }, data: {
    ...value, availabilityLastReviewedOn: value.availabilityLastReviewedOn ? new Date(value.availabilityLastReviewedOn) : null,
  } });
  const normalEdit = async data => {
    const { prepareAvailabilityUpdate } = require('../../src/utils/availabilityReview');
    const WarehouseModel = require('../../src/models/warehouseModel');
    const existing = await live();
    const guard = prepareAvailabilityUpdate(existing, data, pair(existing));
    return new WarehouseModel(db).update(4821, data, guard, { actorEmail: 'editor@wareongo.com' });
  };
  const changes = [
    ['availability', { availability: 'No' }, { availability: 'No', availabilityLastReviewedOn: null }],
    ['last reviewed', { availabilityLastReviewedOn: new Date('2026-11-12') }, { availability: 'Yes', availabilityLastReviewedOn: '2026-11-12' }],
  ];

  test('reproduced date-only response detects a later normal availability edit and records the complete pair', async () => {
    await seedPair({ availability: 'Yes', availabilityLastReviewedOn: null });
    const r = await submit(await create(['availabilityReview']), 0, { proposedValue: proposal });
    const submitted = r.flags[0];
    expect(pair(await live())).toEqual({ availability: 'Yes', availabilityLastReviewedOn: null });
    await normalEdit({ availability: 'No' });
    const fresh = await service.detail(r.id, admin), flag = fresh.flags[0];
    expect(flag).toMatchObject({ conflict: true, currentVersion: submitted.currentVersion + 1,
      baselineValue: { availability: 'Yes', availabilityLastReviewedOn: null }, proposedValue: proposal,
      currentValue: { availability: 'No', availabilityLastReviewedOn: null },
    });
    await expect(service.decide(r.id, flag.id, decision(submitted), admin)).rejects.toMatchObject({ code: 'CURRENT_CHANGED' });
    await expect(service.decide(r.id, flag.id, decision(flag), admin)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const history = await service.history(r.id, flag.id, admin);
    expect(history.items[0]).toMatchObject({ fieldKey: 'availabilityReview', actorEmail: 'editor@wareongo.com',
      oldValue: { availability: 'Yes', availabilityLastReviewedOn: null }, newValue: { availability: 'No', availabilityLastReviewedOn: null },
    });
    expect(pair(await live())).toEqual({ availability: 'No', availabilityLastReviewedOn: null });
    expect(flag.status).toBe('AWAITING_ADMIN');
  });

  test.each(changes.flatMap(([part, edit, current]) => ['CURRENT', 'PROPOSED', 'BASELINE'].map(choice => [part, choice, edit, current])))(
    '%s changed in transit: %s chooses and audits the complete pair', async (_part, choice, edit, current) => {
      await seedPair();
      let r = await submit(await create(['availabilityReview']), 0, { proposedValue: proposal });
      await normalEdit({ ...edit });
      r = await service.detail(r.id, admin);
      const flag = r.flags[0];
      expect(flag.conflict).toBe(true);
      const final = choice === 'CURRENT' ? current : choice === 'BASELINE' ? baseline : proposal;
      const done = await service.decide(r.id, flag.id, decision(flag, { choice,
        ...(choice !== 'CURRENT' ? { reason: 'Checked both the answer and its review date.', confirmed: true } : {}),
      }), admin);
      expect(pair(await live())).toEqual(final);
      expect((await live()).ratePerSqft).toBe('22');
      expect(done.flags[0]).toMatchObject({ status: 'VERIFIED', finalValue: final,
        currentVersion: flag.currentVersion + (choice === 'CURRENT' ? 0 : 1),
      });
      const event = await db.warehouseFieldReviewEvent.findFirst({ where: { flagId: flag.id, action: 'VERIFIED' } });
      expect(event.payload).toMatchObject({ baselineValue: baseline, proposedValue: proposal, currentValue: current, finalValue: final, choice });
    },
  );

  test.each(changes)('a draft becomes stale when %s changes, including no-change responses', async (_part, edit) => {
    await seedPair();
    const r = await create(['availabilityReview']);
    await normalEdit({ ...edit });
    for (const resolution of ['CORRECTION', 'NO_CHANGE']) {
      await expect(submit(r, 0, { proposedValue: proposal, resolution })).rejects.toMatchObject({ code: 'BASELINE_CHANGED' });
    }
    expect((await service.detail(r.id, employee)).flags[0].status).toBe('NEEDS_RESPONSE');
  });

  test.each(changes)('a pending no-change response conflicts when %s changes', async (_part, edit) => {
    await seedPair();
    const r = await submit(await create(['availabilityReview']), 0, { resolution: 'NO_CHANGE', proposedValue: undefined });
    await normalEdit({ ...edit });
    expect((await service.detail(r.id, admin)).flags[0]).toMatchObject({ conflict: true, baselineValue: baseline, proposedValue: baseline });
  });

  test.each(changes)('%s changed and reverted still invalidates an admin comparison', async (_part, edit) => {
    await seedPair();
    const r = await submit(await create(['availabilityReview']), 0, { proposedValue: proposal });
    await normalEdit({ ...edit });
    const comparison = await service.detail(r.id, admin);
    await normalEdit({ availability: baseline.availability, availabilityLastReviewedOn: new Date(baseline.availabilityLastReviewedOn) });
    await expect(service.decide(r.id, r.flags[0].id, decision(comparison.flags[0], {
      choice: 'PROPOSED', reason: 'Owner confirmed both values.', confirmed: true,
    }), admin)).rejects.toMatchObject({ code: 'CURRENT_CHANGED' });
    const fresh = await service.detail(r.id, admin);
    expect(fresh.flags[0]).toMatchObject({ conflict: true, currentValue: baseline, currentVersion: r.flags[0].currentVersion + 2 });
    expect(pair(await live())).toEqual(baseline);
  });

  test('availability with an existing review date can be corrected and closed together; unrelated edits do not conflict', async () => {
    await seedPair();
    const corrected = { availability: 'No', availabilityLastReviewedOn: null };
    const r = await submit(await create(['availabilityReview']), 0, { proposedValue: corrected });
    expect(pair(await live())).toEqual(baseline);
    await normalEdit({ ratePerSqft: '25' });
    const fresh = await service.detail(r.id, admin);
    expect(fresh.flags[0].conflict).toBe(false);
    const done = await service.decide(r.id, fresh.flags[0].id, decision(fresh.flags[0]), admin);
    expect(pair(await live())).toEqual(corrected);
    expect((await live()).ratePerSqft).toBe('25');
    expect(done.closedAt).not.toBeNull();
    const history = await service.history(r.id, fresh.flags[0].id, admin);
    expect(history.items[0]).toMatchObject({ oldValue: baseline, newValue: corrected, actorEmail: admin.email, source: 'Field review verification' });
    expect(history.items[0].version).toBe(fresh.flags[0].currentVersion + 1);
  });

  test('failure while closing a flag rolls back both values and their shared revision/history', async () => {
    await seedPair();
    const r = await submit(await create(['availabilityReview']), 0, { proposedValue: { availability: 'No', availabilityLastReviewedOn: '2026-11-16' } });
    const edits = await db.warehouseFieldEdit.count();
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" ADD CONSTRAINT test_fail_pair CHECK (action <> \'VERIFIED\')');
    try {
      await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin)).rejects.toBeTruthy();
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" DROP CONSTRAINT test_fail_pair');
    }
    expect(pair(await live())).toEqual(baseline);
    expect(await db.warehouseFieldEdit.count()).toBe(edits);
    expect((await service.detail(r.id, admin)).flags[0]).toMatchObject({ status: 'AWAITING_ADMIN', currentVersion: r.flags[0].currentVersion });
  });

  test('legacy history identifies the recorded availability part without inventing its missing partner', async () => {
    const r = await create(['availabilityReview']);
    await db.auditLog.create({ data: { entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: 'earlier@wareongo.com', metadata: { changes: [
      { field: 'availability', from: 'Yes', to: 'No' },
      { field: 'availabilityLastReviewedOn', from: null, to: '2026-11-10' },
    ] } } });
    expect((await service.detail(r.id, admin)).flags[0].hasEditHistory).toBe(true);
    const history = await service.history(r.id, r.flags[0].id, admin);
    expect(history.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ partLabel: 'Availability', oldValue: 'Yes', newValue: 'No' }),
      expect.objectContaining({ partLabel: 'Availability last reviewed', oldValue: null, newValue: '2026-11-10' }),
    ]));
  });
});


test('dashboard filters, counts and suggestions cover only the assigned queue across pages', async () => {
  await db.warehouse.update({ where: { id: 4821 }, data: {
    warehouseOwnerType: 'Individual', availability: 'Yes', isBroker: 'Yes',
    listing_type: 'Rent', status: 'Ready', visibility: true,
    WarehouseData: { create: { fireNocAvailable: true, landType: 'Warehouse CLU' } }
  } });
  const template = await live();
  for (const [id, city, state, warehouseType, assigneeId] of [
    [4822, 'Ahmedabad', 'Gujarat', 'RCC', 2],
    [4823, 'Private city', 'Private state', 'Private type', 3]
  ]) {
    await db.warehouse.create({ data: { ...template, id, city, state, warehouseType } });
    await service.create({ requestId: randomUUID(), warehouseId: id, assigneeId,
      fields: [{ key: 'ratePerSqft', comment: 'Confirm rate.' }]
    }, admin);
  }
  await create();
  const first = await service.list(employee, { limit: 1 });
  const second = await service.list(employee, { limit: 1, page: 2 });
  expect(first.pagination).toMatchObject({ total: 2, totalPages: 2 });
  expect(first.data).toHaveLength(1);
  expect(second.data).toHaveLength(1);
  expect(new Set([...first.data, ...second.data].map(r => r.warehouseId))).toEqual(new Set([4821, 4822]));
  expect(first.filterOptions).toHaveLength(2);
  expect(first.filterOptions).toEqual(expect.arrayContaining([
    { state: 'Maharashtra', city: 'Bhiwandi', warehouseType: 'PEB' },
    { state: 'Gujarat', city: 'Ahmedabad', warehouseType: 'RCC' }
  ]));
  const filtered = await service.list(employee, {
    state: 'maharashtra', city: 'bhiwandi', zone: 'west', warehouseType: 'PEB',
    warehouseOwnerType: 'Individual', contactPerson: 'Fixture Owner',
    availability: 'Yes', isBroker: 'y', listing_type: 'Rent', status: 'Ready',
    uploadedBy: 'Employee One', visibility: 'visible', fireNoc: 'available', landType: 'CLU',
    minArea: 40000, maxArea: 60000, minRate: 20, maxRate: 22.5
  });
  expect(filtered.data.map(r => r.warehouseId)).toEqual([4821]);
  expect(filtered.counts).toEqual({ current: 1, previous: 0 });
  expect(filtered.filterOptions).toEqual(first.filterOptions);
  expect((await service.list(employee, { minArea: 50001 })).data).toEqual([]);
  expect((await service.list(employee, { fireNoc: 'not_available' })).data.map(r => r.warehouseId)).toEqual([4822]);
  const inaccessible = await service.list(employee, { search: '4823', assigneeId: 3 });
  expect(inaccessible.data).toEqual([]);
  expect(inaccessible.counts.current).toBe(0);
  expect(inaccessible.filterOptions).toEqual(first.filterOptions);
  const pasted = await service.list(employee, { search: '4823, 4821, 4822' });
  expect(new Set(pasted.data.map(r => r.warehouseId))).toEqual(new Set([4821, 4822]));
  expect((await service.list(employee, { search: 'Fixture Owner' })).pagination.total).toBe(2);
  expect((await service.list(admin, { view: 'employee', assigneeId: 3 })).filterOptions).toEqual([
    { state: 'Private state', city: 'Private city', warehouseType: 'Private type' }
  ]);
});

describe('admin queue filter', () => {
  beforeEach(async () => {
    await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true } });
  });

  test('matches current flaggers, actual closers, and historical actors only in All', async () => {
    let review = await create(['ratePerSqft']);
    const list = (email, view = 'all') => service.list(admin, {
      view, reviewerEmail: email
    });
    expect((await list(other.email)).pagination.total).toBe(0);
    expect((await list(admin.email.toUpperCase(), 'employee')).data.map(r => r.id)).toEqual([review.id]);
    review = await submit(review);
    expect((await list(admin.email, 'verify')).data.map(r => r.id)).toEqual([review.id]);
    expect((await list(employee.email)).data).toEqual([]);

    review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), other);
    expect((await list(other.email, 'previous')).counts).toMatchObject({ previous: 1, current: 0 });
    expect((await list(admin.email, 'previous')).data).toEqual([]);
    expect((await list(admin.email)).data.map(r => r.id)).toEqual([review.id]);
    review = await service.reopen(review.id, review.flags[0].id, { requestId: randomUUID(), version: review.flags[0].version }, admin);
    expect(review.flags[0].decidedBy).toBeNull();
    expect((await list(other.email, 'employee')).data).toEqual([]);
    expect((await list(other.email)).data.map(r => r.id)).toEqual([review.id]);
    expect((await list(admin.email, 'employee')).data.map(r => r.id)).toEqual([review.id]);
    expect((await list(other.email, 'previous')).data).toEqual([]);

    // Adding fields to someone else's review also counts as reviewer activity.
    await db.verifiedNumber.update({ where: { id: 2 }, data: { reviewerAccess: true } });
    expect((await list(employee.email)).data).toEqual([]);
    review = await service.create({ requestId: randomUUID(), warehouseId: 4821,
      fields: [{ key: 'totalSpaceSqft', comment: 'Confirm the area too.' }] }, employee);
    expect(review.createdBy).toBe(admin.email);
    expect((await list(employee.email, 'employee')).data.map(r => r.id)).toEqual([review.id]);
  });

  test('correlates the creator with the field in the selected stage and supports legacy flags', async () => {
    let review = await create(['ratePerSqft']);
    review = await submit(review);
    review = await service.create({ requestId: randomUUID(), warehouseId: 4821,
      fields: [{ key: 'totalSpaceSqft', comment: 'Check the area.' }] }, other);
    const list = email => service.list(admin, { view: 'verify', reviewerEmail: email });
    expect((await list(admin.email)).pagination.total).toBe(1);
    expect((await list(other.email)).pagination.total).toBe(0);
    expect((await list(other.email)).counts).toMatchObject({ verify: 0, current: 1, all: 1 });
    // Fields created before per-field attribution use the original review creator.
    await db.warehouseFieldFlag.update({ where: { id: review.flags.find(f => f.fieldKey === 'ratePerSqft').id }, data: { createdBy: null } });
    expect((await list(admin.email)).pagination.total).toBe(1);
    expect((await list(other.email)).pagination.total).toBe(0);
  });

  test('closed reviews use the cancelling reviewer, not the original flagger', async () => {
    const review = await create(['ratePerSqft']);
    await service.cancel(review.id, review.flags[0].id, { requestId: randomUUID(), version: review.flags[0].version, reason: 'Raised in error.' }, other);
    expect((await service.list(admin, { view: 'previous', reviewerEmail: other.email })).pagination.total).toBe(1);
    expect((await service.list(admin, { view: 'previous', reviewerEmail: admin.email })).pagination.total).toBe(0);
  });

  test('filters before pagination and counts, combines warehouse and assignee filters, and retains historical people', async () => {
    await create(['ratePerSqft']);
    const template = await live();
    for (const [id, actor, city, assigneeId] of [
      [4822, other, 'Ahmedabad', 2], [4823, other, 'Bhiwandi', 2], [4824, admin, 'Ahmedabad', 3]
    ]) {
      await db.warehouse.create({ data: { ...template, id, city } });
      await service.create({ requestId: randomUUID(), warehouseId: id, assigneeId,
        fields: [{ key: 'ratePerSqft', comment: 'Confirm rent.' }] }, actor);
    }
    // The audit identity must remain available even if the reviewer leaves.
    await db.verifiedNumber.update({ where: { id: 3 }, data: { is_active: false } });
    const query = { view: 'employee', reviewerEmail: other.email, limit: 1 };
    const first = await service.list(admin, query);
    const second = await service.list(admin, { ...query, page: 2 });
    expect(first.pagination).toMatchObject({ total: 2, totalPages: 2 });
    expect(first.counts).toEqual({ current: 2, previous: 0, verify: 0, employee: 2, all: 2 });
    expect(new Set([...first.data, ...second.data].map(r => r.warehouseId))).toEqual(new Set([4822, 4823]));
    expect(first.reviewers).toBeUndefined();
    const people = await service.reviewers(admin);
    expect(people).toEqual([{ email: admin.email, name: 'Admin' }, { email: other.email, name: 'Other Employee' }]);
    const filtered = await service.list(admin, { ...query, city: 'Ahmedabad', assigneeId: 2 });
    expect(filtered.data.map(r => r.warehouseId)).toEqual([4822]);
    expect(filtered.counts.all).toBe(1);
    expect(await service.reviewers(admin, { assigneeId: 2 })).toEqual(people);
    const empty = await service.list(admin, { ...query, search: '4821' });
    expect(empty.pagination.total).toBe(0);
    expect((await service.list(admin, { ...query, assigneeId: 3 })).data).toEqual([]);
    expect(await service.reviewers(admin, { assigneeId: 3 })).toEqual([{ email: admin.email, name: 'Admin' }]);
  });

  test('scopes actor suggestions to accessible reviews and hides the filters from employees', async () => {
    await create(['ratePerSqft']);
    await db.warehouse.create({ data: { ...await live(), id: 4822, uploadedBy: other.email } });
    const own = await service.create({ requestId: randomUUID(), warehouseId: 4822, assigneeId: 3,
      fields: [{ key: 'ratePerSqft', comment: 'Check my listing.' }] }, other);
    await db.verifiedNumber.update({ where: { id: 3 }, data: { viewAllWarehouseEntries: false, editAllWarehouseEntries: false } });
    const scoped = await service.list(other, { view: 'all' });
    expect(await service.reviewers(other)).toEqual([{ email: other.email, name: 'Other Employee' }]);
    expect(scoped.data.map(r => r.id)).toEqual([own.id]);
    const excluded = await service.list(other, { view: 'all', reviewerEmail: admin.email });
    expect(excluded.data).toEqual([]);
    expect(excluded.counts.all).toBe(0);
    expect((await service.list(employee)).reviewers).toBeUndefined();
    await expect(service.list(employee, { reviewerEmail: admin.email })).rejects.toMatchObject({ status: 403 });
    await expect(service.reviewers(employee)).rejects.toMatchObject({ status: 403 });
    await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: false } });
    await expect(service.reviewers(other)).rejects.toMatchObject({ status: 403 });
  });

  test('deduplicates historical identities case-insensitively and uses their latest name', async () => {
    const review = await create(['ratePerSqft']);
    await db.warehouseFieldReviewEvent.create({ data: { reviewId: review.id, action: 'REASSIGNED',
      actorEmail: admin.email.toUpperCase(), actorName: 'Updated name', payload: {}, createdAt: new Date(Date.now() + 1000) } });
    expect(await service.reviewers(admin)).toEqual([{ email: admin.email, name: 'Updated name' }]);
  });
});

test('warehouse view permissions also constrain assigned review detail, history, summaries and queue counts', async () => {
  const review = await create();
  await db.verifiedNumber.update({ where: { id: 2 }, data: { viewAllWarehouseEntries: false, editAllWarehouseEntries: false } });
  await expect(service.detail(review.id, employee)).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.events(review.id, employee)).rejects.toMatchObject({ statusCode: 403 });
  expect(await service.summaries([4821], employee)).toEqual([]);
  const queue = await service.list(employee);
  expect(queue.data).toEqual([]);
  expect(queue.counts.current).toBe(0);
  expect(queue.filterOptions).toEqual([]);
  expect((await service.list(employee, { search: '4821' })).data).toEqual([]);
  // Legacy display names never confer ownership; a recorded email does.
  await db.warehouse.update({ where: { id: 4821 }, data: { uploadedBy: employee.email.toUpperCase() } });
  expect((await service.detail(review.id, employee)).canRespond).toBe(true);
  expect((await service.list(employee)).pagination.total).toBe(1);
  expect((await service.list(employee)).filterOptions).toEqual([
    { state: 'Maharashtra', city: 'Bhiwandi', warehouseType: 'PEB' }
  ]);
  expect(await service.summaries([4821], employee)).toHaveLength(1);
});

test('revoking ordinary Edit access does not remove an active assignment’s response permission', async () => {
  const review = await create();
  await db.verifiedNumber.update({ where: { id: 2 }, data: { editOwnWarehouseEntries: false, editAllWarehouseEntries: false } });
  expect((await service.detail(review.id, employee)).canRespond).toBe(true);
  expect((await submit(review)).flags[0].status).toBe('AWAITING_ADMIN');
  expect((await live()).totalSpaceSqft).toEqual([50000]);
});

test('assignment choices require permission to respond to this warehouse', async () => {
  await db.warehouse.update({ where: { id: 4821 }, data: { uploadedBy: employee.email } });
  await db.verifiedNumber.updateMany({ where: { id: { in: [2, 3] } }, data: { viewAllWarehouseEntries: false, editAllWarehouseEntries: false } });
  const setup = await service.setup(4821, admin);
  expect(setup.defaultAssigneeId).toBe(2);
  expect(setup.assignees.map(p => p.id)).toEqual([1, 2]);
  await expect(service.create({ requestId: randomUUID(), warehouseId: 4821, assigneeId: 3,
    fields: [{ key: 'ratePerSqft', comment: 'Check.' }],
  }, admin)).rejects.toMatchObject({ code: 'ASSIGNEE_REQUIRED' });
  expect(await db.warehouseFieldReview.count()).toBe(0);
  const r = await create(['ratePerSqft']);
  expect(r.assignees.map(p => p.id)).toEqual([1, 2]);
  await expect(service.reassign(r.id, { requestId: randomUUID(), version: r.version, assigneeId: 3 }, admin))
    .rejects.toMatchObject({ code: 'INVALID_ASSIGNEE' });
  expect((await service.detail(r.id, employee)).canRespond).toBe(true);
});

test('a read-only uploader is eligible by default and can receive additional flagged fields', async () => {
  await db.verifiedNumber.update({ where: { id: 2 }, data: { editOwnWarehouseEntries: false, editAllWarehouseEntries: false } });
  const setup = await service.setup(4821, admin);
  expect(setup.defaultAssigneeId).toBe(2);
  expect(setup.assignees.some(p => p.id === 2)).toBe(true);
  const r = await create(['ratePerSqft']);
  expect((await service.detail(r.id, employee)).canRespond).toBe(true);
  expect((await service.detail(r.id, admin)).assigneeCanRespond).toBe(true);
  const extended = await create(['numberOfDocks']);
  expect(extended).toMatchObject({ id: r.id, assigneeId: 2 });
  expect(extended.flags).toHaveLength(2);
});

test.each([
  [{ dashboardAccess: false }, { status: 403 }],
  [{ is_active: false }, { status: 403 }],
  [{ viewOwnWarehouseEntries: false }, { status: 403 }],
  [{ viewAllWarehouseEntries: false }, { statusCode: 403 }],
])('an assignment does not override revoked account or View access: %j', async (revoked, rejection) => {
  const r = await create(['ratePerSqft']);
  await db.verifiedNumber.update({ where: { id: 2 }, data: {
    editOwnWarehouseEntries: false, editAllWarehouseEntries: false, ...revoked,
  } });
  const detail = await service.detail(r.id, admin);
  expect(detail.assignee.id).toBe(2);
  expect(detail.assigneeCanRespond).toBe(false);
  expect(detail.assignees.some(p => p.id === 2)).toBe(false);
  await expect(submit(r)).rejects.toMatchObject(rejection);
  await expect(create(['numberOfDocks'])).rejects.toMatchObject({ code: 'ASSIGNEE_REQUIRED' });
  await db.warehouseFieldReviewEvent.deleteMany();
  await db.warehouseFieldFlag.deleteMany();
  await db.warehouseFieldReview.deleteMany();
  expect((await service.setup(4821, admin)).defaultAssigneeId).toBeNull();
});

test('assignment response permission ends for closed flags and returns only when a reviewer reopens them', async () => {
  const noEdit = { editOwnWarehouseEntries: false, editAllWarehouseEntries: false };
  await db.verifiedNumber.update({ where: { id: 2 }, data: noEdit });
  let review = await create(['ratePerSqft', 'numberOfDocks']);
  const response = (snapshot, key) => {
    const item = snapshot.flags.find(flag => flag.fieldKey === key);
    return service.respond(snapshot.id, item.id, { requestId: randomUUID(), version: item.version,
      baselineVersion: item.currentVersion, resolution: 'NO_CHANGE', explanation: 'Confirmed with the owner.' }, employee);
  };
  review = await response(review, 'ratePerSqft');
  let item = review.flags.find(flag => flag.fieldKey === 'ratePerSqft');
  review = await service.decide(review.id, item.id, decision(item), admin);
  expect(review.closedAt).toBeNull();
  expect((await service.detail(review.id, employee)).canRespond).toBe(true);
  await expect(response(review, 'ratePerSqft')).rejects.toMatchObject({ status: 409, code: 'FLAG_CHANGED' });
  review = await response(review, 'numberOfDocks');
  item = review.flags.find(flag => flag.fieldKey === 'numberOfDocks');
  review = await service.decide(review.id, item.id, decision(item), admin);
  expect(review.closedAt).not.toBeNull();
  expect((await service.detail(review.id, employee)).canRespond).toBe(false);
  const eventCount = await db.warehouseFieldReviewEvent.count();
  await expect(response(review, 'numberOfDocks')).rejects.toMatchObject({ status: 409, code: 'FLAG_CHANGED' });
  expect(await db.warehouseFieldReviewEvent.count()).toBe(eventCount);
  expect(await db.verifiedNumber.findUnique({ where: { id: 2 } })).toMatchObject(noEdit);
  item = review.flags.find(flag => flag.fieldKey === 'ratePerSqft');
  review = await service.reopen(review.id, item.id, { requestId: randomUUID(), version: item.version }, admin);
  expect((await service.detail(review.id, employee)).canRespond).toBe(true);
  expect((await response(review, 'ratePerSqft')).flags.find(flag => flag.fieldKey === 'ratePerSqft').status).toBe('AWAITING_ADMIN');
  expect(await db.verifiedNumber.findUnique({ where: { id: 2 } })).toMatchObject(noEdit);
});

test('reassignment transfers response permission between employees without Edit access', async () => {
  await db.verifiedNumber.updateMany({ where: { id: { in: [2, 3] } }, data: {
    editOwnWarehouseEntries: false, editAllWarehouseEntries: false,
  } });
  let review = await create(['ratePerSqft']);
  const pendingResponse = { requestId: randomUUID(), version: review.flags[0].version,
    baselineVersion: review.flags[0].currentVersion, resolution: 'CORRECTION', proposedValue: '24',
    explanation: 'Owner confirmed the rent.' };
  await expect(service.respond(review.id, review.flags[0].id, pendingResponse, other))
    .rejects.toMatchObject({ status: 403 });
  review = await service.reassign(review.id, { requestId: randomUUID(), version: review.version, assigneeId: 3 }, admin);
  await expect(service.respond(review.id, review.flags[0].id, pendingResponse, employee))
    .rejects.toMatchObject({ status: 403 });
  expect((await service.detail(review.id, other)).canRespond).toBe(true);
  const response = await service.respond(review.id, review.flags[0].id, pendingResponse, other);
  expect(response.flags[0]).toMatchObject({ status: 'AWAITING_ADMIN', respondedBy: other.email });
  expect((await live()).ratePerSqft).toBe('22');
  expect(await db.verifiedNumber.findUnique({ where: { id: 3 } })).toMatchObject({
    editOwnWarehouseEntries: false, editAllWarehouseEntries: false,
  });
});

test('flag creation rolls back if preparing its response fails, and the request can be retried', async () => {
  const body = { requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'ratePerSqft', comment: 'Confirm rent.' }] };
  const originalDetailTx = service.detailTx.bind(service);
  const snapshot = jest.spyOn(service, 'detailTx').mockImplementationOnce(async (...args) => {
    await originalDetailTx(...args);
    throw new Error('Snapshot read failed.');
  });
  try {
    await expect(service.create(body, admin)).rejects.toThrow('Snapshot read failed.');
    expect(await db.warehouseFieldReview.count()).toBe(0);
    expect(await db.warehouseFieldFlag.count()).toBe(0);
    expect(await db.warehouseFieldReviewEvent.count()).toBe(0);
    const review = await service.create(body, admin);
    expect(review.flags).toHaveLength(1);
    expect(await db.warehouseFieldReviewEvent.count({ where: { requestId: body.requestId } })).toBe(1);
  } finally { snapshot.mockRestore(); }
});

test('verification rolls back its live value, audit and flag closure if preparing the response fails', async () => {
  let review = await create(['ratePerSqft']);
  review = await submit(review);
  const before = await service.detail(review.id, admin);
  const snapshot = jest.spyOn(service, 'detailTx').mockRejectedValueOnce(new Error('Snapshot read failed.'));
  try {
    await expect(service.decide(review.id, review.flags[0].id, decision(review.flags[0]), admin))
      .rejects.toThrow('Snapshot read failed.');
  } finally { snapshot.mockRestore(); }
  expect((await live()).ratePerSqft).toBe('22');
  const after = await service.detail(review.id, admin);
  expect(after.flags[0]).toMatchObject({ status: 'AWAITING_ADMIN', version: before.flags[0].version,
    currentVersion: before.flags[0].currentVersion });
  expect(await db.warehouseFieldReviewEvent.count({ where: { action: 'VERIFIED' } })).toBe(0);
  expect(await db.auditLog.count({ where: { entity: 'warehouse', entityId: '4821' } })).toBe(0);
});

test('reviewer writes and retries return the transaction snapshot without a fallible post-commit read', async () => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true } });
  const body = { requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'ratePerSqft', comment: 'Confirm rent.' }] };
  const detail = jest.spyOn(service, 'detail').mockRejectedValue(new Error('Permission revoked after commit.'));
  try {
    const review = await service.create(body, other);
    expect(review).toMatchObject({ canVerify: true, createdBy: other.email });
    expect((await service.create(body, other)).id).toBe(review.id);
    expect(detail).not.toHaveBeenCalled();
    expect(await db.warehouseFieldFlag.count()).toBe(1);
    expect(await db.warehouseFieldReviewEvent.count({ where: { requestId: body.requestId } })).toBe(1);
  } finally { detail.mockRestore(); }
});

test('a reviewer can create, return, verify, reopen and reassign another employee’s review', async () => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true } });
  expect((await service.setup(4821, other)).defaultAssigneeId).toBe(2);
  const body = { requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'ratePerSqft', comment: 'Confirm the rent.' }] };
  let r = await service.create(body, other);
  expect(r).toMatchObject({ createdBy: other.email, canVerify: true, canRespond: false, assigneeId: 2 });
  expect((await service.create(body, other)).id).toBe(r.id);
  expect(await db.warehouseFieldFlag.count()).toBe(1);
  expect((await service.list(other, { view: 'employee' })).data.map(item => item.id)).toEqual([r.id]);
  expect(await service.summaries([4821], other)).toEqual([
    { warehouseId: 4821, activeCount: 1, activeFieldKeys: ['ratePerSqft'],
      activeFields: [{ fieldKey: 'ratePerSqft', comment: 'Confirm the rent.' }], reviewId: r.id, canOpen: true }
  ]);
  await expect(service.respond(r.id, r.flags[0].id, {
    requestId: randomUUID(), version: r.flags[0].version, baselineVersion: r.flags[0].currentVersion,
    resolution: 'NO_CHANGE', explanation: 'Not my assignment.'
  }, other)).rejects.toMatchObject({ status: 403 });
  r = await submit(r);
  expect((await live()).ratePerSqft).toBe('22');
  expect((await service.list(other, { view: 'verify' })).counts.verify).toBe(1);
  r = await service.returnForChanges(r.id, r.flags[0].id, {
    requestId: randomUUID(), version: r.flags[0].version, comment: 'Please reconfirm with the owner.'
  }, other);
  expect(r.flags[0].status).toBe('CHANGES_REQUESTED');
  r = await submit(r);
  r = await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), other);
  expect(r.closedAt).not.toBeNull();
  expect(await live()).toMatchObject({ ratePerSqft: '24', lastEditedBy: other.email });
  expect((await service.history(r.id, r.flags[0].id, other)).items[0].actorEmail).toBe(other.email);
  expect((await service.events(r.id, other)).events.some(event => event.action === 'VERIFIED' && event.actorEmail === other.email)).toBe(true);
  expect((await service.list(other, { view: 'previous' })).counts.previous).toBe(1);
  r = await service.reopen(r.id, r.flags[0].id, { requestId: randomUUID(), version: r.flags[0].version }, other);
  expect(r.flags[0].status).toBe('NEEDS_RESPONSE');
  r = await service.reassign(r.id, { requestId: randomUUID(), version: r.version, assigneeId: 1 }, other);
  expect(r.assigneeId).toBe(1);
  expect((await service.list(other, { view: 'all', assigneeId: 1 })).data).toHaveLength(1);
  expect((await service.list(other, { view: 'all', assigneeId: 2 })).data).toHaveLength(0);
});

test('a reviewer without Edit access can flag and verify but cannot respond to another employee’s assignment', async () => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: {
    reviewerAccess: true, editOwnWarehouseEntries: false, editAllWarehouseEntries: false,
  } });
  expect((await service.setup(4821, other)).assignees.map(person => person.id)).toEqual([1, 2, 3]);
  const body = { requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'ratePerSqft', comment: 'Confirm the rent.' }] };
  let review = await service.create(body, other);
  expect(review).toMatchObject({ assigneeId: 2, canVerify: true, canRespond: false });
  await expect(service.respond(review.id, review.flags[0].id, {
    requestId: randomUUID(), version: review.flags[0].version, baselineVersion: review.flags[0].currentVersion,
    resolution: 'NO_CHANGE', explanation: 'Reviewer is not the assigned employee.',
  }, other)).rejects.toMatchObject({ status: 403 });
  review = await submit(review);
  review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), other);
  expect(review.flags[0].status).toBe('VERIFIED');
  expect((await live()).ratePerSqft).toBe('24');
});

test.each([false, true])('an assigned reviewer can verify their own response with ordinary Edit access=%s', async canEdit => {
  await db.verifiedNumber.update({ where: { id: 2 }, data: {
    reviewerAccess: true, editOwnWarehouseEntries: canEdit, editAllWarehouseEntries: canEdit,
  } });
  let review = await service.create({ requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'ratePerSqft', comment: 'Confirm the rent.' }] }, employee);
  expect(review).toMatchObject({ assigneeId: 2, canVerify: true, canRespond: true });
  review = await submit(review);
  review = await service.decide(review.id, review.flags[0].id, decision(review.flags[0]), employee);
  expect(review.flags[0]).toMatchObject({ status: 'VERIFIED', respondedBy: employee.email, decidedBy: employee.email });
  expect((await live()).ratePerSqft).toBe('24');
});

test('reviewer management and queue access stay within warehouse view permissions', async () => {
  let r = await create(['ratePerSqft']);
  r = await submit(r);
  await db.verifiedNumber.update({ where: { id: 3 }, data: {
    reviewerAccess: true, viewAllWarehouseEntries: false, editAllWarehouseEntries: false
  } });
  const forbidden = { statusCode: 403 };
  await expect(service.setup(4821, other)).rejects.toMatchObject(forbidden);
  await expect(service.create({ requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'numberOfDocks', comment: 'Confirm docks.' }] }, other)).rejects.toMatchObject(forbidden);
  await expect(service.detail(r.id, other)).rejects.toMatchObject(forbidden);
  await expect(service.events(r.id, other)).rejects.toMatchObject(forbidden);
  await expect(service.history(r.id, r.flags[0].id, other)).rejects.toMatchObject(forbidden);
  await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), other)).rejects.toMatchObject(forbidden);
  await expect(service.returnForChanges(r.id, r.flags[0].id, {
    requestId: randomUUID(), version: r.flags[0].version, comment: 'Check again.'
  }, other)).rejects.toMatchObject(forbidden);
  await expect(service.reassign(r.id, { requestId: randomUUID(), version: r.version, assigneeId: 1 }, other))
    .rejects.toMatchObject(forbidden);
  const queue = await service.list(other, { view: 'verify' });
  expect(queue.data).toEqual([]);
  expect(queue.counts.verify).toBe(0);
  expect(queue.filterOptions).toEqual([]);
  expect(await service.summaries([4821], other)).toEqual([]);
  expect(await db.warehouseFieldFlag.count()).toBe(1);
  expect((await live()).ratePerSqft).toBe('22');
  await db.warehouse.update({ where: { id: 4821 }, data: { uploadedBy: other.email.toUpperCase() } });
  expect((await service.setup(4821, other)).existingReviewId).toBe(r.id);
  expect((await service.detail(r.id, other)).canVerify).toBe(true);
  expect((await service.list(other, { view: 'verify' })).counts.verify).toBe(1);
  r = await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), other);
  expect(r.flags[0].status).toBe('VERIFIED');
});

test('revoking reviewer access removes management rights even for the current assignee', async () => {
  await db.verifiedNumber.update({ where: { id: 2 }, data: { reviewerAccess: true } });
  let r = await create(['ratePerSqft']);
  r = await submit(r);
  expect((await service.detail(r.id, employee)).canVerify).toBe(true);
  await db.verifiedNumber.update({ where: { id: 2 }, data: { reviewerAccess: false } });
  const staleUser = { ...employee, isAdmin: true, isReviewer: true, capabilities: { REVIEW: true } };
  expect((await service.detail(r.id, staleUser)).canVerify).toBe(false);
  await expect(service.setup(4821, staleUser)).rejects.toMatchObject({ status: 403 });
  await expect(service.create({ requestId: randomUUID(), warehouseId: 4821,
    fields: [{ key: 'numberOfDocks', comment: 'Confirm docks.' }] }, staleUser)).rejects.toMatchObject({ status: 403 });
  await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), staleUser)).rejects.toMatchObject({ status: 403 });
  await expect(service.returnForChanges(r.id, r.flags[0].id, {
    requestId: randomUUID(), version: r.flags[0].version, comment: 'Check again.'
  }, staleUser)).rejects.toMatchObject({ status: 403 });
  await expect(service.reassign(r.id, { requestId: randomUUID(), version: r.version, assigneeId: 3 }, staleUser))
    .rejects.toMatchObject({ status: 403 });
  await expect(service.list(staleUser, { view: 'verify' })).rejects.toMatchObject({ status: 403 });
  r = await service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin);
  await expect(service.reopen(r.id, r.flags[0].id, { requestId: randomUUID(), version: r.flags[0].version }, staleUser))
    .rejects.toMatchObject({ status: 403 });
});

test.each([{ dashboardAccess: false }, { is_active: false }])('reviewer access cannot override revoked eligibility: %j', async revoked => {
  await db.verifiedNumber.update({ where: { id: 3 }, data: { reviewerAccess: true, ...revoked } });
  await expect(service.setup(4821, other)).rejects.toMatchObject({ status: 403 });
  await expect(service.list(other, { view: 'verify' })).rejects.toMatchObject({ status: 403 });
});

test('migration security failure rolls back its tables, triggers and grants', async () => {
  const isolated = 'behavior_qa_' + randomBytes(8).toString('hex');
  const isolatedUrl = new URL(base);
  isolatedUrl.searchParams.set('schema', isolated);
  const migrationDb = new PrismaClient({ datasources: { db: { url: isolatedUrl.toString() } } });
  let roleCreated = false;
  try {
    await root.$executeRawUnsafe('CREATE SCHEMA ' + q(isolated));
    await migrationDb.$executeRawUnsafe('CREATE TABLE "Warehouse" (id integer PRIMARY KEY)');
    await migrationDb.$executeRawUnsafe('CREATE TABLE "WarehouseData" (id integer PRIMARY KEY, "warehouseId" integer)');
    // An inherited owner grant survives direct table REVOKEs. The migration
    // must detect this unsafe API access and roll back before installing hooks.
    expect(await root.$queryRawUnsafe("SELECT rolname FROM pg_roles WHERE rolname='anon'")).toHaveLength(0);
    await root.$executeRawUnsafe('CREATE ROLE anon NOLOGIN');
    roleCreated = true;
    await root.$executeRawUnsafe('GRANT warehouse_test TO anon');
    await expect(migrate(migrationDb, true)).rejects.toThrow('database protections');
    expect(await migrationDb.$queryRawUnsafe("SELECT table_name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name LIKE 'WarehouseField%'")).toHaveLength(0);
    expect(await migrationDb.$queryRawUnsafe("SELECT trigger_name FROM information_schema.triggers WHERE trigger_schema=current_schema() AND trigger_name='field_review_track_edit'")).toHaveLength(0);
  } finally {
    await migrationDb.$disconnect();
    await root.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + q(isolated) + ' CASCADE');
    if (roleCreated) {
      await root.$executeRawUnsafe('REVOKE warehouse_test FROM anon');
      await root.$executeRawUnsafe('DROP ROLE anon');
    }
  }
});

describe('whole media section', () => {
  const { emptyMedia, warehouseMedia } = require('../../src/fieldReview/media');
  const a = 'https://media.example.test/a.jpg', b = 'https://media.example.test/b.jpg';
  const doc = 'https://media.example.test/layout.pdf', video = 'https://media.example.test/tour.mp4';
  const replacement = 'https://media.example.test/replacement.jpg';
  const gallery = { images: [a, b], videos: [video], docs: [doc] };
  const seed = async media => db.warehouse.update({ where: { id: 4821 }, data: {
    media, photos: [...media.images, ...media.videos, ...media.docs].join(',') || null,
  } });
  const uploader = new FieldReviewService(db, null, { generatePresignedUrl: jest.fn(async () => ({
    imageUrl: replacement, uploadUrl: 'https://uploads.example.test/signed', fileName: 'replacement.jpg',
  })) });

  test('only the complete section is flaggable, even when empty; individual file keys are rejected', async () => {
    expect((await service.setup(4821, admin)).fields.filter(f => f.type === 'media')).toEqual([
      expect.objectContaining({ key: 'media', value: emptyMedia() }),
    ]);
    await seed(gallery);
    expect((await service.setup(4821, admin)).fields.filter(f => f.type === 'media')).toEqual([
      expect.objectContaining({ key: 'media', value: gallery }),
    ]);
    for (const kind of ['images', 'videos', 'docs']) {
      const key = `media.${kind}:` + 'a'.repeat(64);
      expect(schemas.create.safeParse({ requestId: randomUUID(), warehouseId: 4821, fields: [{ key, comment: 'Check file.' }] }).success).toBe(false);
      await expect(create([key])).rejects.toMatchObject({ code: 'INVALID_FIELD' });
    }
    const r = await create(['media']);
    expect(r.flags).toHaveLength(1);
    expect((await service.summaries([4821], admin))[0].activeFields).toEqual([
      { fieldKey: 'media', comment: 'Confirm this value.' },
    ]);
    await expect(create(['media'])).rejects.toMatchObject({ code: 'ALREADY_FLAGGED' });
  });

  test('a section flag can request new files for an empty gallery; uploads stay staged until approval', async () => {
    const r = await create(['media']), flag = r.flags[0];
    await uploader.upload(r.id, flag.id, { contentType: 'image/jpeg' }, employee);
    const proposal = { ...emptyMedia(), images: [replacement] };
    const submitted = await submit(r, 0, { proposedValue: proposal });
    expect(warehouseMedia(await live())).toEqual(emptyMedia());
    const done = await service.decide(r.id, flag.id, decision(submitted.flags[0]), admin);
    expect(warehouseMedia(await live())).toEqual(proposal);
    expect((await live()).photos).toBe(replacement);
    expect(done.flags[0].finalValue).toEqual(proposal);
    expect(done.closedAt).not.toBeNull();
  });

  test.each([
    ['an addition', { ...gallery, docs: [doc, 'https://media.example.test/new.pdf'] }],
    ['an image deletion', { ...gallery, images: [b] }],
    ['reordering', { ...gallery, images: [b, a] }],
  ])('%s through normal editing invalidates an employee gallery draft without blocking the edit', async (_label, current) => {
    await seed(gallery);
    const r = await create(['media']);
    await seed(current);
    expect(warehouseMedia(await live())).toEqual(current);
    await expect(submit(r, 0, { proposedValue: emptyMedia() })).rejects.toMatchObject({ code: 'BASELINE_CHANGED' });
    const fresh = await service.detail(r.id, employee);
    expect(fresh.flags[0].currentVersion).toBe(r.flags[0].currentVersion + 1);
    expect(fresh.flags[0].currentValue).toEqual(current);
    expect((await service.history(r.id, r.flags[0].id, admin)).items[0]).toMatchObject({ oldValue: gallery, newValue: current });
  });

  test.each(['CURRENT', 'PROPOSED', 'BASELINE'])('an image deleted during verification offers %s and rejects stale comparisons', async choice => {
    await seed(gallery);
    const proposed = { ...gallery, docs: [] }, r = await submit(await create(['media']), 0, { proposedValue: proposed });
    const current = { ...gallery, images: [b] };
    await seed(current);
    const fresh = await service.detail(r.id, admin), flag = fresh.flags[0];
    expect(flag).toMatchObject({ conflict: true, baselineValue: gallery, proposedValue: proposed, currentValue: current });
    await expect(service.decide(r.id, flag.id, decision(r.flags[0], { choice, reason: 'Checked gallery.', confirmed: true }), admin)).rejects.toMatchObject({ code: 'CURRENT_CHANGED' });
    if (choice !== 'CURRENT') {
      await expect(service.decide(r.id, flag.id, decision(flag, { choice }), admin)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    }
    await service.decide(r.id, flag.id, decision(flag, { choice, reason: 'Checked gallery.', confirmed: true }), admin);
    expect(warehouseMedia(await live())).toEqual(choice === 'CURRENT' ? current : choice === 'BASELINE' ? gallery : proposed);
  });

  test('removing and restoring a photo invalidates old drafts; no-change requires a note and reviewer verification', async () => {
    await seed(gallery);
    const r = await create(['media']);
    await seed({ ...gallery, images: [b] });
    await seed(gallery);
    await expect(submit(r, 0, { resolution: 'NO_CHANGE' })).rejects.toMatchObject({ code: 'BASELINE_CHANGED' });
    const fresh = await service.detail(r.id, employee);
    expect(schemas.response.safeParse({ requestId: randomUUID(), version: fresh.flags[0].version,
      baselineVersion: fresh.flags[0].currentVersion, resolution: 'NO_CHANGE', explanation: '' }).success).toBe(false);
    const submitted = await submit(fresh, 0, { resolution: 'NO_CHANGE' });
    expect(submitted.flags[0].status).toBe('AWAITING_ADMIN');
    expect(submitted.closedAt).toBeNull();
    await service.decide(r.id, r.flags[0].id, decision(submitted.flags[0]), admin);
    expect(warehouseMedia(await live())).toEqual(gallery);
  });

  test('uploads and proposals reject unassigned users, unrelated fields, external URLs and changed file categories', async () => {
    await seed(gallery);
    const r = await create(['media']), flag = r.flags[0];
    await expect(uploader.upload(r.id, flag.id, { contentType: 'image/jpeg' }, other)).rejects.toBeTruthy();
    const numeric = await create(['totalSpaceSqft']), area = numeric.flags.find(f => f.fieldKey === 'totalSpaceSqft');
    await expect(uploader.upload(r.id, area.id, { contentType: 'image/jpeg' }, employee)).rejects.toMatchObject({ code: 'FIELD_REVIEW_FORBIDDEN' });
    await expect(submit(r, 0, { proposedValue: { ...gallery, images: [replacement] } })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    await expect(submit(r, 0, { proposedValue: { ...gallery, docs: [a] } })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    await expect(submit(r, 0, { proposedValue: { ...gallery, images: ['javascript:alert(1)'] } })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    await uploader.upload(r.id, flag.id, { contentType: 'image/jpeg' }, employee);
    await expect(submit(r, 0, { proposedValue: { ...gallery, videos: [replacement] } })).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE' });
    const submitted = await submit(r, 0, { proposedValue: emptyMedia() });
    await expect(uploader.upload(r.id, flag.id, { contentType: 'image/jpeg' }, employee)).rejects.toMatchObject({ code: 'FLAG_CHANGED' });
    expect(submitted.flags.find(f => f.id === flag.id).status).toBe('AWAITING_ADMIN');
  });

  test('legacy media normalization and gallery tracking agree, including commas inside URLs', async () => {
    const legacy = 'https://media.example.test/a,b.jpg,https://media.example.test/tour.mp4,https://media.example.test/layout.pdf';
    await db.warehouse.update({ where: { id: 4821 }, data: { media: Prisma.DbNull, photos: legacy } });
    const row = await live();
    const [stored] = await db.$queryRawUnsafe('SELECT field_review_media(to_jsonb(w)) AS media FROM "Warehouse" w WHERE id=4821');
    expect(stored.media).toEqual(warehouseMedia(row));
    expect(stored.media.images).toEqual(['https://media.example.test/a,b.jpg']);
    const r = await create(['media']);
    await db.warehouse.update({ where: { id: 4821 }, data: { photos: 'https://media.example.test/a,b.jpg' } });
    const fresh = await service.detail(r.id, admin);
    expect(fresh.flags[0].currentVersion).toBe(r.flags[0].currentVersion + 1);
    expect(fresh.flags[0].currentValue).toEqual({ ...emptyMedia(), images: ['https://media.example.test/a,b.jpg'] });
  });

  test('failed verification rolls back media, legacy photos, gallery revision and closure', async () => {
    await seed(gallery);
    const r = await submit(await create(['media']), 0, { proposedValue: emptyMedia() });
    const before = await live();
    await db.$executeRawUnsafe(`ALTER TABLE "WarehouseFieldReviewEvent" ADD CONSTRAINT test_media_rollback CHECK (action <> 'VERIFIED')`);
    try { await expect(service.decide(r.id, r.flags[0].id, decision(r.flags[0]), admin)).rejects.toBeTruthy(); }
    finally { await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewEvent" DROP CONSTRAINT test_media_rollback'); }
    const after = await live();
    expect(after.media).toEqual(before.media);
    expect(after.photos).toEqual(before.photos);
    expect((await service.detail(r.id, admin)).flags[0]).toMatchObject({ status: 'AWAITING_ADMIN', currentVersion: r.flags[0].currentVersion });
  });
});

test('reopening an emptied media section into another cycle uses the live gallery; cancellation changes no media', async () => {
  const { emptyMedia } = require('../../src/fieldReview/media');
  const url = 'https://media.example.test/retained-plan.pdf';
  await db.warehouse.update({ where: { id: 4821 }, data: { media: { ...emptyMedia(), docs: [url] }, photos: url } });
  const submitted = await submit(await create(['media']), 0, { proposedValue: emptyMedia() });
  const closed = await service.decide(submitted.id, submitted.flags[0].id, decision(submitted.flags[0]), admin);
  const activeReview = await create(['ratePerSqft']);
  const reopened = await service.reopen(closed.id, closed.flags[0].id, { requestId: randomUUID(), version: closed.flags[0].version }, admin);
  expect(reopened.id).toBe(activeReview.id);
  const flag = reopened.flags.find(f => f.fieldKey === 'media');
  expect(flag.originalValue).toEqual(emptyMedia());
  expect(flag.currentValue).toEqual(emptyMedia());
  expect((await service.summaries([4821], admin))[0].activeFields).toEqual(expect.arrayContaining([expect.objectContaining({ fieldKey: 'media' })]));
  const cancelled = await service.cancel(reopened.id, flag.id, { requestId: randomUUID(), version: flag.version, reason: 'The obsolete plan was already removed.' }, admin);
  expect(cancelled.flags.find(f => f.id === flag.id).status).toBe('CANCELLED');
  expect((await live()).media).toEqual(emptyMedia());
});

test('media snapshots match View-compatible nested JSON and legacy array encodings', async () => {
  const { warehouseMedia } = require('../../src/fieldReview/media');
  const gallery = { images: ['https://media.example.test/photo.jpg'], videos: [], docs: ['https://media.example.test/plan.pdf'] };
  for (const row of [
    { media: JSON.stringify(JSON.stringify(gallery)) },
    { photos: JSON.stringify(JSON.stringify([...gallery.images, ...gallery.docs])) },
    { media: { images: [] }, photos: [...gallery.images, ...gallery.docs].join(',') },
  ]) {
    const [stored] = await db.$queryRaw`SELECT field_review_media(${JSON.stringify(row)}::jsonb) AS media`;
    expect(stored.media).toEqual(warehouseMedia(row));
  }
});

test('a reassigned media response may retain a previously submitted file without uploading it again', async () => {
  const { emptyMedia } = require('../../src/fieldReview/media');
  const uploaded = 'https://media.example.test/previous-proposal.jpg';
  const uploader = new FieldReviewService(db, null, { generatePresignedUrl: async () => ({ imageUrl: uploaded, uploadUrl: 'https://upload.example.test/signed', fileName: 'previous-proposal.jpg' }) });
  let review = await create(['media']);
  await uploader.upload(review.id, review.flags[0].id, { contentType: 'image/jpeg' }, employee);
  review = await submit(review, 0, { proposedValue: { ...emptyMedia(), images: [uploaded] } });
  review = await service.returnForChanges(review.id, review.flags[0].id, { requestId: randomUUID(), version: review.flags[0].version, comment: 'Please verify the site location.' }, admin);
  review = await service.reassign(review.id, { requestId: randomUUID(), version: review.version, assigneeId: 3 }, admin);
  const flag = review.flags[0];
  const submitted = await service.respond(review.id, flag.id, { requestId: randomUUID(), version: flag.version, baselineVersion: flag.currentVersion,
    resolution: 'CORRECTION', proposedValue: flag.proposedValue, explanation: 'Confirmed the site location for this submitted photo.' }, other);
  expect(submitted.flags[0].status).toBe('AWAITING_ADMIN');
  expect(submitted.flags[0].proposedValue.images).toEqual([uploaded]);
  expect((await live()).media).toBeNull();
});

describe('adversarial media uploads', () => {
  const { emptyMedia } = require('../../src/fieldReview/media');
  const url = 'https://media.example.test/review-upload.jpg';
  const proposal = { ...emptyMedia(), images: [url] };
  const storage = {
    generatePresignedUrl: jest.fn(async () => ({ imageUrl: url, uploadUrl: 'https://upload.example.test/signed', fileName: 'review-upload.jpg' })),
    getFileInfo: jest.fn(),
  };
  const checked = new FieldReviewService(db, null, storage);
  const respond = (r, body = {}) => checked.respond(r.id, r.flags[0].id, { requestId: randomUUID(), version: r.flags[0].version,
    baselineVersion: r.flags[0].currentVersion, resolution: 'CORRECTION', proposedValue: proposal, explanation: 'Checked the new photo.', ...body }, employee);
  beforeEach(() => storage.getFileInfo.mockReset().mockResolvedValue({ size: 1234, contentType: 'image/jpeg' }));

  test.each([
    ['missing', null], ['empty', { size: 0, contentType: 'image/jpeg' }],
    ['oversized', { size: 50 * 1024 * 1024, contentType: 'image/jpeg' }],
    ['wrong type', { size: 1234, contentType: 'text/html' }],
  ])('an issued URL for a %s upload cannot be submitted', async (_label, info) => {
    const r = await create(['media']);
    await checked.upload(r.id, r.flags[0].id, { contentType: 'image/jpeg' }, employee);
    if (info) storage.getFileInfo.mockResolvedValue(info);
    else storage.getFileInfo.mockRejectedValue(Object.assign(new Error('Missing upload'), { statusCode: 404 }));
    await expect(respond(r)).rejects.toMatchObject({ code: 'MEDIA_UPLOAD_INVALID' });
    expect((await service.detail(r.id, admin)).flags[0].status).toBe('NEEDS_RESPONSE');
    expect((await live()).media).toBeNull();
  });

  test('a file deleted from storage after submission cannot be approved, and storage failure closes nothing', async () => {
    const r = await create(['media']);
    await checked.upload(r.id, r.flags[0].id, { contentType: 'image/jpeg' }, employee);
    const submitted = await respond(r);
    storage.getFileInfo.mockRejectedValue(Object.assign(new Error('Missing upload'), { statusCode: 404 }));
    await expect(checked.decide(r.id, r.flags[0].id, decision(submitted.flags[0]), admin)).rejects.toMatchObject({ code: 'MEDIA_UPLOAD_INVALID' });
    storage.getFileInfo.mockRejectedValue(new Error('Storage unavailable'));
    await expect(checked.decide(r.id, r.flags[0].id, decision(submitted.flags[0]), admin)).rejects.toMatchObject({ code: 'MEDIA_STORAGE_UNAVAILABLE' });
    expect((await service.detail(r.id, admin)).flags[0].status).toBe('AWAITING_ADMIN');
    expect((await live()).media).toBeNull();
  });

  test.each(['edit', 'reassign'])('storage checks hold no warehouse lock and a concurrent %s invalidates the response', async change => {
    const r = await create(['media']);
    await checked.upload(r.id, r.flags[0].id, { contentType: 'image/jpeg' }, employee);
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    storage.getFileInfo.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
    const pending = respond(r).then(() => null, error => error);
    await started;
    try {
      if (change === 'edit') await db.warehouse.update({ where: { id: 4821 }, data: { media: { ...emptyMedia(), docs: ['https://media.example.test/new-plan.pdf'] } } });
      else await service.reassign(r.id, { requestId: randomUUID(), version: r.version, assigneeId: 3 }, admin);
    } finally { release({ size: 1234, contentType: 'image/jpeg' }); }
    expect(await pending).toMatchObject({ code: change === 'edit' ? 'BASELINE_CHANGED' : 'FIELD_REVIEW_FORBIDDEN' });
    expect((await service.detail(r.id, admin)).flags[0].status).toBe('NEEDS_RESPONSE');
  });

  test('unassigned callers cannot trigger storage reads and approval retries remain idempotent', async () => {
    const r = await create(['media']);
    await checked.upload(r.id, r.flags[0].id, { contentType: 'image/jpeg' }, employee);
    await expect(checked.respond(r.id, r.flags[0].id, { requestId: randomUUID(), version: 0, baselineVersion: 0,
      resolution: 'CORRECTION', proposedValue: proposal, explanation: 'Unassigned attempt.' }, other)).rejects.toMatchObject({ code: 'FIELD_REVIEW_FORBIDDEN' });
    expect(storage.getFileInfo).not.toHaveBeenCalled();
    const submitted = await respond(r), body = decision(submitted.flags[0]);
    await checked.decide(r.id, r.flags[0].id, body, admin);
    storage.getFileInfo.mockReset().mockRejectedValue(new Error('Storage unavailable after committed decision'));
    expect((await checked.decide(r.id, r.flags[0].id, body, admin)).flags[0].status).toBe('VERIFIED');
    expect(storage.getFileInfo).not.toHaveBeenCalled();
  });

  test('an unchanged legacy gallery over the new-upload limit can still be verified without storage checks', async () => {
    const gallery = { ...emptyMedia(), images: Array.from({ length: 201 }, (_, i) => `https://media.example.test/existing-${i}.jpg`) };
    await db.warehouse.update({ where: { id: 4821 }, data: { media: gallery } });
    const r = await create(['media']), submitted = await respond(r, { resolution: 'NO_CHANGE' });
    const done = await checked.decide(r.id, r.flags[0].id, decision(submitted.flags[0]), admin);
    expect(done.flags[0].status).toBe('VERIFIED');
    expect((await live()).media).toEqual(gallery);
    expect(storage.getFileInfo).not.toHaveBeenCalled();
  });

});

test('legacy photos audit records remain available for the media section', async () => {
  const r = await create(['media']);
  await db.auditLog.create({ data: { entity: 'warehouse', entityId: '4821', action: 'UPDATE', userEmail: 'earlier@wareongo.com',
    createdAt: new Date('2026-01-01T00:00:00Z'), metadata: { changes: [
      { field: 'photos', from: 'https://media.example.test/before.jpg', to: 'https://media.example.test/after.jpg' },
    ] } } });
  expect((await service.detail(r.id, admin)).flags[0].hasEditHistory).toBe(true);
  expect((await service.history(r.id, r.flags[0].id, admin)).items).toEqual([
    expect.objectContaining({ partLabel: 'Legacy photos', oldValue: 'https://media.example.test/before.jpg', newValue: 'https://media.example.test/after.jpg' }),
  ]);
});

test('reapplying the media migration preserves active reviews, gallery data and earlier history', async () => {
  const r = await submit(await create(['ratePerSqft']));
  const before = await live();
  const events = await db.warehouseFieldReviewEvent.findMany({ orderBy: { id: 'asc' } });
  const edits = await db.warehouseFieldEdit.findMany({ orderBy: { id: 'asc' } });
  const flag = await db.warehouseFieldFlag.findUnique({ where: { id: r.flags[0].id } });
  await migrate(db, true);
  expect(await live()).toEqual(before);
  expect(await db.warehouseFieldFlag.findUnique({ where: { id: flag.id } })).toEqual(flag);
  expect(await db.warehouseFieldReviewEvent.findMany({ orderBy: { id: 'asc' } })).toEqual(events);
  expect(await db.warehouseFieldEdit.findMany({ orderBy: { id: 'asc' } })).toEqual(edits);
  await db.warehouse.update({ where: { id: 4821 }, data: { media: { images: ['https://media.example.test/new.jpg'], videos: [], docs: [] } } });
  expect(await db.warehouseFieldVersion.findUnique({ where: { warehouseId_fieldKey: { warehouseId: 4821, fieldKey: 'media' } } })).toMatchObject({ version: 1 });
});

describe('Ramesh QA assignment alerts', () => {
  const { FieldReviewNotifications } = require('../../src/fieldReview/notifications');
  const config = { endpoint: 'https://ramesh.invalid/v1/outbound-messages', key: 'fixture-secret', dashboardUrl: 'https://dashboard.invalid' };
  let notifications, fetch;
  const jobs = () => db.$queryRaw`SELECT * FROM "WarehouseFieldReviewNotification" ORDER BY "createdAt",id`;
  const readyAgain = () => db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" SET "availableAt"=CURRENT_TIMESTAMP`;
  beforeEach(async () => {
    await db.verifiedNumber.update({ where: { id: 2 }, data: { phone_number: '9876543210' } });
    await db.verifiedNumber.update({ where: { id: 3 }, data: { phone_number: '8765432109' } });
    fetch = jest.fn().mockResolvedValue({ status: 202, json: async () => ({ status: 'queued', messageId: 'ramesh-message' }) });
    notifications = new FieldReviewNotifications(db, { config, fetch, logger: { warn: jest.fn() } });
    notifications.wake = jest.fn(); // Explicit drains keep these tests deterministic; HTTP stays mocked.
    service.notifications = notifications;
    await notifications.settings().setQaWhatsAppAlerts(true, admin.email);
  });
  afterEach(() => { service.notifications = null; });

  test('commits one immutable alert for a replayed assignment and clears its phone after acceptance', async () => {
    const body = { requestId: randomUUID(), warehouseId: 4821, assigneeId: 2, fields: [{ key: 'ratePerSqft', comment: 'Check rent' }] };
    const review = await service.create(body, admin);
    await service.create(body, admin);
    const [job] = await jobs();
    expect(await jobs()).toHaveLength(1);
    expect(job).toMatchObject({ state: 'PENDING', assigneeId: 2, warehouseId: 4821 });
    expect(job.payload).toEqual({
      to: '+919876543210', expiresInSeconds: 86400,
      text: `Warehouse WH4821 has been flagged for QA and assigned to you.\n\nPlease review the flagged fields on the dashboard:\nhttps://dashboard.invalid/field-reviews?review=${review.id}`
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(review)).not.toContain('9876543210');
    await notifications.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await jobs())[0]).toMatchObject({ state: 'ACCEPTED', messageId: 'ramesh-message', payload: null, attempts: 1 });
    await notifications.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a failed assignment response rolls back its alert and never wakes the sender', async () => {
    const snapshot = jest.spyOn(service, 'detailTx').mockRejectedValueOnce(new Error('snapshot failure'));
    try {
      await expect(create()).rejects.toThrow('snapshot failure');
      expect(await jobs()).toEqual([]);
      expect(await db.warehouseFieldReview.count()).toBe(0);
      expect(notifications.wake).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { snapshot.mockRestore(); }
  });

  test('only the new assignee is notified after reassignment; choosing the same person adds no alert', async () => {
    let review = await create();
    review = await service.reassign(review.id, { requestId: randomUUID(), version: review.version, assigneeId: 3 }, admin);
    await service.reassign(review.id, { requestId: randomUUID(), version: review.version, assigneeId: 3 }, admin);
    expect(await jobs()).toHaveLength(2);
    await notifications.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body).to).toBe('+918765432109');
    expect(await jobs()).toEqual(expect.arrayContaining([
      expect.objectContaining({ assigneeId: 2, state: 'SKIPPED', lastErrorCode: 'ASSIGNMENT_CHANGED' }),
      expect.objectContaining({ assigneeId: 3, state: 'ACCEPTED' })
    ]));
  });

  test('new fields and reopened flags notify, while cancellation creates no alert', async () => {
    const first = await create();
    await notifications.drain();
    await create(['ratePerSqft']);
    await notifications.drain();
    const cancelled = await service.cancel(first.id, first.flags[0].id, {
      requestId: randomUUID(), version: first.flags[0].version, reason: 'Flag closed'
    }, admin);
    expect(await jobs()).toHaveLength(2);
    const flag = cancelled.flags.find(item => item.id === first.flags[0].id);
    await service.reopen(first.id, flag.id, { requestId: randomUUID(), version: flag.version }, admin);
    await notifications.drain();
    expect(await jobs()).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('an invalid roster phone is recorded as skipped without preventing assignment', async () => {
    await db.verifiedNumber.update({ where: { id: 2 }, data: { phone_number: 'not-a-phone' } });
    expect(await create()).toHaveProperty('id');
    expect((await jobs())[0]).toMatchObject({ state: 'SKIPPED', lastErrorCode: 'PHONE_INVALID', payload: null });
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a restart retries an ambiguous acceptance using identical content and idempotency key', async () => {
    fetch.mockRejectedValueOnce(new Error('response lost'));
    await create();
    await notifications.drain();
    expect((await jobs())[0]).toMatchObject({ state: 'PENDING', lastErrorCode: 'TRANSPORT_ERROR' });
    await readyAgain();
    const restarted = new FieldReviewNotifications(db, { config, fetch });
    fetch.mockResolvedValue({ status: 202, json: async () => ({ status: 'duplicate', messageId: 'ramesh-message' }) });
    await restarted.drain();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
    expect(fetch.mock.calls[0][1].headers).toEqual(fetch.mock.calls[1][1].headers);
    expect((await jobs())[0]).toMatchObject({ state: 'ACCEPTED', attempts: 2 });
  });

  test('overlapping workers claim an alert once and a crashed lease is recoverable', async () => {
    await create();
    const claimed = await notifications.claim();
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    await db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" SET "leaseUntil"=CURRENT_TIMESTAMP - interval '1 second' WHERE id=${claimed.id}`;
    const otherWorker = new FieldReviewNotifications(db, { config, fetch });
    await Promise.all([notifications.drain(), otherWorker.drain()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await jobs())[0]).toMatchObject({ state: 'ACCEPTED', attempts: 2 });
    await notifications.finish(claimed, 'FAILED', 'STALE_WORKER');
    expect((await jobs())[0]).toMatchObject({ state: 'ACCEPTED' });
  });

  test.each(['closed', 'expired', 'deleted'])('%s assignments are not sent', async state => {
    const review = await create();
    if (state === 'closed') await service.cancel(review.id, review.flags[0].id, {
      requestId: randomUUID(), version: review.flags[0].version, reason: 'Already resolved'
    }, admin);
    if (state === 'expired') await db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" SET "expiresAt"=CURRENT_TIMESTAMP - interval '1 second'`;
    if (state === 'deleted') await db.warehouse.delete({ where: { id: 4821 } });
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: state === 'expired' ? 'EXPIRED' : 'SKIPPED', payload: null });
  });

  test('the admin switch persists in app_setting, pauses pending work across workers and does not backfill assignments made while off', async () => {
    await create();
    expect(await service.whatsappAlerts(admin, false)).toEqual({ enabled: false, available: true });
    expect(await service.whatsappAlerts(admin)).toEqual({ enabled: false, available: true });
    expect(await db.appSetting.findUnique({ where: { application_key: {
      application: 'dashboard', key: 'qa_assignment_whatsapp_alerts'
    } } })).toMatchObject({ value: false, updatedBy: admin.email });
    const otherWorker = new FieldReviewNotifications(db, { config, fetch });
    await otherWorker.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'PENDING', attempts: 0 });
    await create(['ratePerSqft']);
    expect(await jobs()).toHaveLength(1);
    await service.whatsappAlerts(admin, true);
    await otherWorker.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await jobs())[0].state).toBe('ACCEPTED');
  });

  test('an admin can pause an already claimed job without consuming a retry', async () => {
    await create();
    const job = await notifications.claim();
    await service.whatsappAlerts(admin, false);
    expect(await notifications.dispatch(job)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'PENDING', attempts: 0, leaseToken: null, leaseUntil: null });
    await service.whatsappAlerts(admin, true);
    await notifications.drain();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('unset settings default off and a non-admin cannot change them even without the HTTP gate', async () => {
    await db.appSetting.deleteMany();
    expect(await service.whatsappAlerts(admin)).toEqual({ enabled: false, available: true });
    await create();
    expect(await jobs()).toEqual([]);
    await db.verifiedNumber.update({ where: { id: 2 }, data: { reviewerAccess: true } });
    await expect(service.whatsappAlerts(employee, true)).rejects.toMatchObject({ status: 403 });
    expect(await db.appSetting.count()).toBe(0);
  });

  test.each(['reclaimed', 'expired'])('adversarial: a %s lease cannot submit its old in-memory payload', async state => {
    await create();
    const old = await notifications.claim();
    if (state === 'reclaimed') await db.$executeRaw`UPDATE "WarehouseFieldReviewNotification"
      SET "leaseToken"=${randomUUID()},"leaseUntil"=CURRENT_TIMESTAMP + interval '1 minute' WHERE id=${old.id}`;
    else {
      await db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" SET "expiresAt"=CURRENT_TIMESTAMP - interval '1 second',"leaseUntil"=NULL WHERE id=${old.id}`;
      await notifications.drain();
    }
    await notifications.dispatch(old);
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each(['dashboard', 'warehouse scope'])('adversarial: revoked %s access suppresses a queued alert', async grant => {
    await create();
    await db.verifiedNumber.update({ where: { id: 2 }, data: grant === 'dashboard'
      ? { dashboardAccess: false } : { viewAllWarehouseEntries: false } });
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'SKIPPED', lastErrorCode: 'ACCESS_REVOKED' });
  });

  test('adversarial: a response awaiting verification no longer needs an assignment alert', async () => {
    await submit(await create());
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'SKIPPED', lastErrorCode: 'NO_RESPONSE_NEEDED' });
  });

  test('adversarial: an ambiguous login identity cannot receive an assignment alert', async () => {
    await create();
    await db.verifiedNumber.update({ where: { id: 3 }, data: { email: employee.email.toUpperCase() } });
    await expect(service.detail((await jobs())[0].reviewId, employee)).rejects.toMatchObject({ status: 403 });
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'SKIPPED', lastErrorCode: 'ACCESS_REVOKED' });
  });

  test('adversarial: missing outbox storage cannot be enabled through the panel', async () => {
    await service.whatsappAlerts(admin, false);
    await db.$executeRawUnsafe('ALTER TABLE "WarehouseFieldReviewNotification" RENAME TO "NotificationMigrationPending"');
    try {
      expect(await service.whatsappAlerts(admin)).toEqual({ enabled: false, available: false });
      await expect(service.whatsappAlerts(admin, true)).rejects.toMatchObject({ code: 'QA_WHATSAPP_UNAVAILABLE' });
      expect(await notifications.settings().getQaWhatsAppAlerts()).toBe(false);
      await expect(create()).resolves.toHaveProperty('id');
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "NotificationMigrationPending" RENAME TO "WarehouseFieldReviewNotification"');
    }
  });

  test('adversarial: pausing alerts does not retain expired recipient payloads indefinitely', async () => {
    await create();
    await db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" SET "expiresAt"=CURRENT_TIMESTAMP - interval '1 second'`;
    await service.whatsappAlerts(admin, false);
    await notifications.drain();
    expect(fetch).not.toHaveBeenCalled();
    expect((await jobs())[0]).toMatchObject({ state: 'EXPIRED', payload: null });
  });

  test.each(['pause', 'access', 'response', 'assignee', 'ownership', 'identity'])('a concurrent %s change after recipient checks prevents submission', async change => {
    const review = await create();
    const job = await notifications.claim();
    const settings = notifications.settings();
    const delayedRead = jest.spyOn(notifications, 'settings').mockReturnValue({ getQaWhatsAppAlerts: async () => {
      // Simulate a committed change after the dispatcher read its snapshots.
      if (change === 'pause') await settings.setQaWhatsAppAlerts(false, admin.email);
      if (change === 'access') await db.verifiedNumber.update({ where: { id: 2 }, data: { dashboardAccess: false } });
      if (change === 'response') await submit(review);
      if (change === 'assignee') await db.warehouseFieldReview.update({ where: { id: review.id }, data: { assigneeId: 3 } });
      if (change === 'ownership') await db.warehouse.update({ where: { id: 4821 }, data: { uploadedBy: 'changed@example.test' } });
      if (change === 'identity') await db.verifiedNumber.update({ where: { id: 3 }, data: { email: employee.email.toUpperCase() } });
      return true;
    } });
    try {
      expect(await notifications.dispatch(job)).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect((await jobs())[0]).toMatchObject({ state: 'PENDING', leaseToken: null, attempts: 0 });
    } finally { delayedRead.mockRestore(); }
  });
});
