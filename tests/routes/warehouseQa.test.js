const express = require('express');
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { prisma, reset, tokenFor, active } = require('../helpers/app');
const { createRouter } = require('../../src/routes/warehouseQa');
const { QaError } = require('../../src/warehouseQa/common');
const methods = [
  'config',
  'summary',
  'runs',
  'create',
  'cron',
  'status',
  'processRun',
  'list',
  'reviewers',
  'detail',
  'export',
  'mutate'
];
const service = Object.fromEntries(methods.map((method) => [method, jest.fn()]));
const app = express();
app.use(express.json());
app.use(
  '/api/ai-qa',
  createRouter({
    getService: () => service,
    cronSecret: () => 'fixture-cron-secret-with-at-least-32-characters'
  })
);
const root = '/api/ai-qa';
const auth = (call) => call.set('Authorization', 'Bearer ' + tokenFor());
beforeEach(() => {
  reset();
  Object.values(service).forEach((fn) => fn.mockReset().mockResolvedValue({}));
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: true }));
});
test('all review data requires a freshly authorized admin', async () => {
  await request(app)
    .get(root + '/runs')
    .expect(401);
  await auth(request(app).get(root + '/runs')).expect(200);
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
  await auth(request(app).get(root + '/runs')).expect(403);
  expect(service.runs).toHaveBeenCalledTimes(1);
});

test('historical exports remain admin-only and queue callers cannot override deletion filtering', async () => {
  const path = root + '/runs/inbox/export';
  await request(app).get(path).expect(401);
  await request(app).get(path).set('X-AI-QA-Token', 'fixture-cron-secret-with-at-least-32-characters').expect(401);
  await auth(request(app).get(path)).expect(200);
  expect(service.export).toHaveBeenCalledTimes(1);
  for (const query of [{ existingWarehousesOnly: false }, { scopeOnly: false }])
    await auth(request(app).get(root + '/runs/inbox/warehouses')).query(query).expect(400);
  expect(service.list).not.toHaveBeenCalled();
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
  await auth(request(app).get(path)).expect(403);
  expect(service.export).toHaveBeenCalledTimes(1);
});

test('previous evaluations use the same authenticated paginated queue contract', async () => {
  await auth(request(app).get(root + '/runs/inbox/warehouses'))
    .query({ stage: 'SUPERSEDED' })
    .expect(200);
  expect(service.list).toHaveBeenCalledWith('inbox', { page: 1, limit: 20, stage: 'SUPERSEDED', search: '' });
});
test('AI queue and summary validate the admin identity and suggestions require fresh admin access', async () => {
  const reviewerEmail = 'other@wareongo.com';
  await auth(request(app).get(root + '/runs/inbox/warehouses')).query({ stage: 'DISMISSED', reviewerEmail: ` ${reviewerEmail} ` }).expect(200);
  expect(service.list).toHaveBeenCalledWith('inbox', { page: 1, limit: 20, stage: 'DISMISSED', search: '', reviewerEmail });
  await auth(request(app).get(root + '/summary')).query({ reviewerEmail }).expect(200);
  expect(service.summary).toHaveBeenCalledWith({ reviewerEmail });
  for (const path of ['/runs/inbox/warehouses', '/summary']) {
    await auth(request(app).get(root + path)).query({ reviewerEmail: 'invalid' }).expect(400);
    await auth(request(app).get(root + path)).query({ reviewerEmail: [reviewerEmail, 'b@wareongo.com'] }).expect(400);
  }
  await request(app).get(root + '/runs/inbox/reviewers').expect(401);
  await auth(request(app).get(root + '/runs/inbox/reviewers')).expect(200);
  expect(service.reviewers).toHaveBeenCalledWith('inbox');
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
  await auth(request(app).get(root + '/runs/inbox/reviewers')).expect(403);
  expect(service.reviewers).toHaveBeenCalledTimes(1);
});
test('cron token only authorizes the cron endpoint', async () => {
  const body = { request_id: randomUUID(), warehouse_ids: [1] };
  await auth(request(app).post(root + '/cron'))
    .send(body)
    .expect(401);
  await request(app)
    .post(root + '/cron')
    .set('X-AI-QA-Token', 'wrong')
    .send(body)
    .expect(401);
  await request(app)
    .post(root + '/cron')
    .set('X-AI-QA-Token', 'fixture-cron-secret-with-at-least-32-characters')
    .send(body)
    .expect(200);
  await request(app)
    .get(root + '/runs')
    .set('X-AI-QA-Token', 'fixture-cron-secret-with-at-least-32-characters')
    .expect(401);
  expect(service.cron).toHaveBeenCalledTimes(1);
});
test.each([
  { warehouse_ids: [1, 1] },
  { warehouse_ids: [] },
  { model: 'other' },
  { actor: 'forged' },
  { warehouse_ids: [0] }
])('rejects invalid batch input %j', (overrides) => {
  return auth(request(app).post(root + '/runs'))
    .send({ request_id: randomUUID(), warehouse_ids: [1], ...overrides })
    .expect(400);
});
test('a valid batch passes only the authenticated actor and validated data', async () => {
  const id = randomUUID();
  await auth(request(app).post(root + '/runs'))
    .send({ request_id: id, warehouse_ids: [1, 2] })
    .expect(202);
  expect(service.create).toHaveBeenCalledWith(
    expect.objectContaining({ request_id: id, mode: 'BACKFILL', model: 'gpt-6.2-sol' }),
    expect.objectContaining({ email: 'user@wareongo.com', isAdmin: true })
  );
});

test('duplicate warehouse admission returns a readable conflict through the existing error contract', async () => {
  const message = 'WH603 is already in the QA/review pipeline. No new batch was created.';
  service.create.mockRejectedValue(new QaError(409, 'QA_WAREHOUSE_IN_PIPELINE', message));
  const response = await auth(request(app).post(root + '/runs'))
    .send({ request_id: randomUUID(), warehouse_ids: [603, 1065] })
    .expect(409);
  expect(response.body).toEqual({ success: false, error: { code: 'QA_WAREHOUSE_IN_PIPELINE', message } });
});

test('manual processing requires fresh admin access, accepts no extra input and cannot enqueue work', async () => {
  const path = root + '/runs/manual-run/process';
  await request(app).post(path).send({}).expect(401);
  await request(app)
    .post(path)
    .set('X-AI-QA-Token', 'fixture-cron-secret-with-at-least-32-characters')
    .send({})
    .expect(401);
  await auth(request(app).post(path))
    .send({ warehouse_ids: [1] })
    .expect(400);
  await auth(request(app).post(path)).send({}).expect(200);
  expect(service.processRun).toHaveBeenCalledWith('manual-run');
  expect(service.create).not.toHaveBeenCalled();
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
  await auth(request(app).post(path)).send({}).expect(403);
  expect(service.processRun).toHaveBeenCalledTimes(1);
});

test('cron monitoring and bounded draining need the service token and never grant review access', async () => {
  service.health = jest.fn().mockResolvedValue({ ready: true });
  service.drain = jest.fn().mockResolvedValue({ ready: true });
  const token = 'fixture-cron-secret-with-at-least-32-characters';
  await request(app)
    .get(root + '/cron/health')
    .expect(401);
  await auth(request(app).post(root + '/cron/drain'))
    .send({})
    .expect(401);
  await request(app)
    .get(root + '/cron/health')
    .set('X-AI-QA-Token', token)
    .expect(200);
  await request(app)
    .post(root + '/cron/drain')
    .set('X-AI-QA-Token', token)
    .send({})
    .expect(200);
  await request(app)
    .post(root + '/cron/drain')
    .set('X-AI-QA-Token', token)
    .send({ assignee_id: 2 })
    .expect(400);
  await auth(request(app).get(root + '/health')).expect(200);
  expect(service.drain).toHaveBeenCalledTimes(1);
});

const { QaOperations } = require('../../src/warehouseQa/operations');
test.each([
  ['/options', 'options', {}], ['/stage-counts', 'counts', {}], ['/warehouse-summaries?ids=1', 'summaries', []],
])('review read %s permits reviewers and admins, and immediately rejects employee or revoked access', async (path, method, result) => {
  const operation = jest.spyOn(QaOperations.prototype, method).mockResolvedValue(result);
  try {
    await request(app).get(root + path).expect(401);
    await auth(request(app).get(root + path)).expect(200);
    prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
    await auth(request(app).get(root + path)).expect(200);
    prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true, dashboardAccess: false }));
    await auth(request(app).get(root + path)).expect(403);
    prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: false }));
    await auth(request(app).get(root + path)).expect(403);
    expect(operation).toHaveBeenCalledTimes(2);
  } finally { operation.mockRestore(); }
});
test('reviewer filter metadata uses the authenticated warehouse scope even when the query names another uploader', async () => {
  const options = jest.spyOn(QaOperations.prototype, 'options').mockResolvedValue({});
  const counts = jest.spyOn(QaOperations.prototype, 'counts').mockResolvedValue({});
  try {
    prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true, viewAllWarehouseEntries: false }));
    const scope = { uploadedBy: { equals: 'user@wareongo.com', mode: 'insensitive' } };
    await auth(request(app).get(root + '/options')).expect(200);
    await auth(request(app).get(root + '/stage-counts')).query({ enteredBy: 'other@example.com' }).expect(200);
    expect(options).toHaveBeenCalledWith(scope);
    expect(counts).toHaveBeenCalledWith({ enteredBy: 'other@example.com' }, scope);
  } finally {
    options.mockRestore();
    counts.mockRestore();
  }
});
test.each([
  ['/bulk/preview', {}], ['/bulk/send', { request_id: randomUUID(), preview_id: randomUUID(), confirmed_count: 1 }],
  ['/bulk/resolve', { request_id: randomUUID(), action: 'approve', note: 'Checked.', items: [{ run_id: 'run', warehouse_id: 1, expected_version: 0 }] }],
  ['/warehouses/1/reviewed', { expected_revision: 'a'.repeat(32) }],
  ['/warehouses/1/reviewed/clear', { expected_version: 'a'.repeat(32) }],
  ['/import-ids', { filename: 'ids.csv', content: Buffer.from('WH ID\n1').toString('base64') }]
])('new action %s rejects unauthenticated and non-admin callers', async (path, body) => {
  await request(app).post(root + path).send(body).expect(401);
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: false, reviewerAccess: true }));
  await auth(request(app).post(root + path)).send(body).expect(403);
});
test('clearing Reviewed requires a current stamp version and rejects forged actor details', async () => {
  const clear = jest.spyOn(QaOperations.prototype, 'clearStamp').mockResolvedValue({ reviewed: null });
  const path = root + '/warehouses/1/reviewed/clear';
  try {
    const response = await auth(request(app).post(path)).send({ expected_version: 'a'.repeat(32) }).expect(200);
    expect(response.body.data).toEqual({ reviewed: null });
    expect(clear).toHaveBeenCalledWith(1, { expected_version: 'a'.repeat(32) }, expect.objectContaining({ isAdmin: true }));
    for (const body of [{}, { expected_version: 'invalid' }, { expected_version: 'a'.repeat(32), actor: 'forged' }])
      await auth(request(app).post(path)).send(body).expect(400);
    await request(app).post(path).set('X-AI-QA-Token', 'fixture-cron-secret-with-at-least-32-characters')
      .send({ expected_version: 'a'.repeat(32) }).expect(401);
    expect(clear).toHaveBeenCalledTimes(1);
  } finally { clear.mockRestore(); }
});
test('preview accepts dashboard numeric filters but rejects forged identity and unsafe date ranges', async () => {
  const preview = jest.spyOn(QaOperations.prototype, 'preview').mockResolvedValue({ count: 1 });
  try {
    await auth(request(app).post(root + '/bulk/preview')).send({ enteredBy: 'prem@example.com', minArea: 10000, maxRate: 30 }).expect(200);
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ minArea: 10000, maxRate: 30 }), expect.objectContaining({ isAdmin: true }));
    await auth(request(app).post(root + '/bulk/preview')).send({ actor: 'forged' }).expect(400);
    await auth(request(app).post(root + '/bulk/preview')).send({ enteredFrom: '2026-02-30' }).expect(400);
    expect(preview).toHaveBeenCalledTimes(1);
  } finally { preview.mockRestore(); }
});
test('bulk dismissal requires a reason, expected versions, a bounded unique selection and a note', async () => {
  const resolve = jest.spyOn(QaOperations.prototype, 'resolve').mockResolvedValue({ succeeded: [1], failed: [] });
  const body = { request_id: randomUUID(), action: 'dismiss', reason: 'INCORRECT', note: 'Checked.', items: [{ run_id: 'run', warehouse_id: 1, expected_version: 0 }] };
  try {
    await auth(request(app).post(root + '/bulk/resolve')).send(body).expect(200);
    for (const patch of [{ reason: undefined }, { note: ' ' }, { items: [...body.items, ...body.items] }, { items: [{ run_id: 'run', warehouse_id: 1 }] }])
      await auth(request(app).post(root + '/bulk/resolve')).send({ ...body, ...patch }).expect(400);
    expect(resolve).toHaveBeenCalledTimes(1);
  } finally { resolve.mockRestore(); }
});
