const { randomUUID } = require('node:crypto');
const { QaOperations } = require('../../src/warehouseQa/operations');
const { row } = require('../fixtures/warehouseQa');
const user = { id: 1, email: 'admin@example.com' };
function summaryFixture(status, review) {
  const db = { warehouse: { findMany: jest.fn().mockResolvedValue([{ id: 1, warehouseType: 'PEB' }]) },
    $queryRaw: jest.fn().mockResolvedValueOnce([{ warehouseId: 1, runId: 'run', status, result: review }]).mockResolvedValueOnce([]) };
  return new QaOperations({ handoffMode: 'field-review', source: { read: fn => fn(db) } });
}
test.each(['QUEUED', 'RUNNING', 'FAILED', 'COMPLETED'])('a %s evaluation with a retry version but no decisions remains hidden from its uploader', async status => {
  const review = { ...require('../fixtures/warehouseQa').result(row()), version: 2, candidates: [] };
  expect(await summaryFixture(status, review).summaries([1], { email: 'owner@example.com', isAdmin: false }))
    .toEqual([{ warehouse_id: 1, reviewed: null }]);
});
test('an admin can resume a queued retry even though it retains the failed result', async () => {
  const review = { ...require('../fixtures/warehouseQa').result(row()), version: 1 };
  review.coverage.ai_status = 'RETRYING';
  expect(await summaryFixture('QUEUED', review).summaries([1], { ...user, isAdmin: true }))
    .toEqual([expect.objectContaining({ pending: true, run_id: 'run' })]);
});
test('the status endpoint cannot supply a separate revision for stamping unseen details', async () => {
  const rows = await summaryFixture('COMPLETED', require('../fixtures/warehouseQa').result(row()))
    .summaries([1], { ...user, isAdmin: true });
  expect(rows[0]).not.toHaveProperty('revision');
});
function fixture() {
  const cache = new Map();
  const repo = {
    db: { $queryRaw: jest.fn().mockResolvedValue([]) },
    activeItems: jest.fn().mockResolvedValue([]), lock: jest.fn(),
    cache: jest.fn(async key => cache.get(key)),
    putCache: jest.fn(async (key, value) => { if (!cache.has(key)) cache.set(key, structuredClone(value)); }),
    setCache: jest.fn(async (key, value) => cache.set(key, structuredClone(value)))
  };
  repo.transaction = fn => fn(repo);
  const findMany = jest.fn().mockResolvedValue([1, 2, 3, 4, 5].map(id => ({
    id, warehouseType: id === 3 ? 'RCC' : 'PEB', isBroker: id === 4 ? 'Yes' : 'No',
  })));
  const service = { handoffMode: 'field-review', repository: repo,
    source: { matchingIds: jest.fn().mockResolvedValue([1, 2, 3, 4, 5, 6]), read: fn => fn({ warehouse: { findMany } }) },
    create: jest.fn(async body => ({ id: body.request_id, summary: { sent: body.warehouse_ids, already_in_review: [], not_peb: [], broker: [], not_found: [] } })) };
  return { cache, repo, service, findMany, ops: new QaOperations(service) };
}
test('bulk preview classifies all skipped reasons and binds a fixed selection to the requester', async () => {
  const { ops, repo, cache } = fixture();
  repo.activeItems.mockResolvedValue([{ warehouseId: 2 }]);
  repo.db.$queryRaw.mockResolvedValue([{ warehouseId: 5 }]);
  const preview = await ops.preview({ enteredBy: 'prem@example.com' }, user);
  expect(preview).toMatchObject({ count: 1, matched: 6, summary: { sent: [1], already_in_review: [2], not_peb: [3], broker: [4], already_reviewed: [5], not_found: [6] } });
  expect(cache.get('bulk-preview:' + preview.preview_id).actor).toBe('1');
  await expect(ops.send({ preview_id: preview.preview_id, request_id: randomUUID(), confirmed_count: 1 }, { id: 2 })).rejects.toMatchObject({ code: 'QA_PREVIEW_NOT_FOUND' });
});
test('large sends use bounded durable child runs and replay the same summary after a lost response', async () => {
  const { ops, service, findMany } = fixture();
  const ids = Array.from({ length: 205 }, (_, i) => i + 1);
  service.source.matchingIds.mockResolvedValue(ids);
  findMany.mockResolvedValue(ids.map(id => ({ id, warehouseType: 'PEB' })));
  const preview = await ops.preview({}, user);
  expect(findMany).toHaveBeenCalledWith({ where: { id: { in: ids } },
    select: { id: true, warehouseType: true, isBroker: true, warehouseOwnerType: true } });
  const body = { request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: 205 };
  const first = await ops.send(body, user);
  expect(first).toMatchObject({ queued: 205, skipped: 0 });
  expect(service.create.mock.calls.map(([body]) => body.warehouse_ids.length)).toEqual([100, 100, 5]);
  expect(await ops.send(body, user)).toEqual({ ...first, replayed: true });
  expect(service.create).toHaveBeenCalledTimes(3);
  await expect(ops.send({ ...body, confirmed_count: 1 }, user)).rejects.toMatchObject({ code: 'QA_IDEMPOTENCY_CONFLICT' });
});
test('expired or unconfirmed previews cannot enqueue; interrupted sends resume their fixed child request IDs', async () => {
  const { ops, service, cache } = fixture();
  const preview = await ops.preview({}, user);
  const body = { request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: preview.count };
  await expect(ops.send({ ...body, confirmed_count: 0 }, user)).rejects.toMatchObject({ code: 'QA_COUNT_CHANGED' });
  const cached = cache.get('bulk-preview:' + preview.preview_id);
  cached.expires = 0;
  await expect(ops.send(body, user)).rejects.toMatchObject({ code: 'QA_PREVIEW_EXPIRED' });
  cached.expires = Date.now() + 10000;
  service.create.mockRejectedValueOnce(new Error('Lost connection'));
  await expect(ops.send(body, user)).rejects.toThrow('Lost connection');
  const id = service.create.mock.calls[0][0].request_id;
  cached.expires = 0; // admitted requests may resume after preview expiry
  await ops.send(body, user);
  expect(service.create.mock.calls[1][0].request_id).toBe(id);
});
test('bulk selection caps fail visibly instead of silently truncating and pilot mode cannot read live data', async () => {
  const { ops, service } = fixture();
  service.source.matchingIds.mockResolvedValue(Array.from({ length: 10001 }, (_, i) => i + 1));
  await expect(ops.preview({}, user)).rejects.toMatchObject({ code: 'QA_BULK_TOO_LARGE' });
  service.handoffMode = 'staged';
  await expect(ops.preview({}, user)).rejects.toMatchObject({ code: 'QA_NATIVE_REQUIRED' });
});
test('building the send receipt does not mutate its cached preview', async () => {
  const { ops, service, cache } = fixture();
  const preview = await ops.preview({}, user);
  const cached = structuredClone(cache.get('bulk-preview:' + preview.preview_id));
  service.create.mockResolvedValue({ id: 'run', summary: { sent: [2, 5], already_in_review: [1] } });
  const sent = await ops.send({ request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: preview.count }, user);
  expect(sent.summary.already_in_review).toEqual([1]);
  expect(cache.get('bulk-preview:' + preview.preview_id)).toEqual(cached);
});
test('a send accepted before expiry continues if the preview expires immediately after admission', async () => {
  const { ops, cache } = fixture();
  const preview = await ops.preview({}, user);
  const expires = cache.get('bulk-preview:' + preview.preview_id).expires;
  const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(expires - 1).mockReturnValue(expires + 1);
  try {
    await expect(ops.send({ request_id: randomUUID(), preview_id: preview.preview_id, confirmed_count: preview.count }, user))
      .resolves.toMatchObject({ queued: preview.count });
  } finally { clock.mockRestore(); }
});
