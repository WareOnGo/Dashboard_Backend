const { randomUUID } = require('node:crypto');
const { QaService } = require('../../src/warehouseQa/service');
const { row } = require('../fixtures/warehouseQa');
const actor = { id: 1, name: 'Admin', email: 'admin@example.com' };

function fixture(rows, active = []) {
  const repo = {
    lock: jest.fn(), run: jest.fn(), activeItems: jest.fn().mockResolvedValue(active),
    insertRun: jest.fn(), insertItem: jest.fn().mockResolvedValue(1), event: jest.fn(),
  };
  repo.transaction = fn => fn(repo);
  const source = { mode: 'warehouse', load: jest.fn().mockResolvedValue(rows) };
  const worker = { drain: jest.fn().mockResolvedValue() };
  return { repo, source, worker, service: new QaService({ repository: repo, source, worker }) };
}
test('mixed sends queue eligible IDs and report each skipped reason without losing the sender', async () => {
  const { service, repo, source } = fixture([row(1), row(2), row(3, { warehouseType: 'RCC' }), row(4, { isBroker: 'Yes' })], [{ warehouseId: 2 }]);
  const body = { request_id: randomUUID(), warehouse_ids: [1, 2, 3, 4, 5], mode: 'BACKFILL' };
  const response = await service.create(body, actor);
  expect(response).toMatchObject({ queued: 1, skipped: 4, summary: {
    sent: [1], already_in_review: [2], not_peb: [3], broker: [4], not_found: [5]
  } });
  expect(source.load).toHaveBeenCalledWith(body.warehouse_ids, body.mode, { allowMissing: true });
  expect(repo.insertRun).toHaveBeenCalledWith(body.request_id, expect.any(String), expect.objectContaining({ email: actor.email }),
    expect.objectContaining({ submission_summary: response.summary, executedBy: expect.objectContaining({ email: actor.email }) }));
  expect(repo.insertItem.mock.calls.map(([id, snapshot]) => snapshot.warehouse_id)).toEqual([1, 3, 4]);
});
test('all-skipped submissions are successful and replay the original summary', async () => {
  const { service, repo } = fixture([row(1)], [{ warehouseId: 1 }]);
  const body = { request_id: randomUUID(), warehouse_ids: [1], mode: 'BACKFILL' };
  const first = await service.create(body, actor);
  const [id, requestHash, , metadata] = repo.insertRun.mock.calls[0];
  repo.run.mockResolvedValue({ id, requestHash, metadata });
  expect(first).toMatchObject({ status: 'COMPLETED', queued: 0, skipped: 1 });
  expect(await service.create(body, actor)).toMatchObject({ ...first, replayed: true });
  expect(repo.insertRun).toHaveBeenCalledTimes(1);
  await expect(service.create({ ...body, warehouse_ids: [2] }, actor)).rejects.toMatchObject({ code: 'QA_IDEMPOTENCY_CONFLICT' });
});
test('bulk admission rechecks previous evaluations under the admission lock', async () => {
  const { service, repo } = fixture([row(1), row(2), row(3)], [{ warehouseId: 1 }]);
  repo.previouslySubmittedIds = jest.fn().mockResolvedValue([1, 2]);
  const result = await service.create({ request_id: randomUUID(), warehouse_ids: [1, 2, 3] }, actor, { unreviewedOnly: true });
  expect(result).toMatchObject({ queued: 1, skipped: 2, summary: { sent: [3], already_in_review: [1], already_reviewed: [2] } });
  expect(repo.lock.mock.invocationCallOrder.at(-1)).toBeLessThan(repo.previouslySubmittedIds.mock.invocationCallOrder[0]);
  expect(repo.insertItem.mock.calls.map(([, snapshot]) => snapshot.warehouse_id)).toEqual([3]);
});
