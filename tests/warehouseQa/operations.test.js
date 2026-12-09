const { randomUUID } = require('node:crypto');
const { QaOperations } = require('../../src/warehouseQa/operations');
const { row } = require('../fixtures/warehouseQa');
const user = { id: 1, email: 'admin@example.com' };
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
  const service = { handoffMode: 'field-review', repository: repo,
    source: { matchingIds: jest.fn().mockResolvedValue([1, 2, 3, 4, 5, 6]), load: jest.fn().mockResolvedValue([row(1), row(2), row(3, { warehouseType: 'RCC' }), row(4, { isBroker: 'Yes' }), row(5)]) },
    create: jest.fn(async body => ({ id: body.request_id, summary: { sent: body.warehouse_ids, already_in_review: [], not_peb: [], broker: [], not_found: [] } })) };
  return { cache, repo, service, ops: new QaOperations(service) };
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
  const { ops, service } = fixture();
  const ids = Array.from({ length: 205 }, (_, i) => i + 1);
  service.source.matchingIds.mockResolvedValue(ids); service.source.load.mockResolvedValue(ids.map(id => row(id)));
  const preview = await ops.preview({}, user);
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
