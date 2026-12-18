const { QaOperations } = require('../../src/warehouseQa/operations');

const admin = { id: 1, name: 'Admin', email: 'admin@example.com', isAdmin: true };
const version = 'a'.repeat(32);
const reviewedAt = new Date('2026-12-16T10:00:00Z');
function fixture(stamp = { actor: admin, reviewedAt, version }) {
  const db = {
    $queryRaw: jest.fn().mockResolvedValueOnce([{ id: 1 }]).mockResolvedValueOnce(stamp ? [stamp] : []),
    $executeRaw: jest.fn().mockResolvedValue(1),
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const repository = { transaction: fn => fn({ db }) };
  return { db, ops: new QaOperations({ repository, handoffMode: 'field-review' }) };
}

test('a locked warehouse detail returns a retryable conflict without waiting on the edit trigger', async () => {
  const { db, ops } = fixture();
  // The parent lock succeeds, then a concurrent writer owns the nested row.
  db.$queryRaw.mockReset().mockResolvedValueOnce([{ id: 1 }])
    .mockRejectedValueOnce({ code: 'P2010', meta: { code: '55P03' } });
  await expect(ops.stamp(1, { expected_revision: version }, admin))
    .rejects.toMatchObject({ status: 409, code: 'QA_SOURCE_CHANGED' });
  expect(db.$queryRaw.mock.calls[1][0].join(' ')).toContain('FOR SHARE NOWAIT');
  expect(db.$executeRaw).not.toHaveBeenCalled();
});

test('clearing a stamp records who cleared it and preserves the earlier reviewer', async () => {
  const { db, ops } = fixture();
  const clearer = { id: 2, name: 'Other admin', email: 'other@example.com', isAdmin: true };
  await expect(ops.clearStamp(1, { expected_version: version }, clearer)).resolves.toEqual({ reviewed: null });
  expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  expect(db.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({
    action: 'REVIEW_STAMP_CLEARED', entity: 'WarehouseReviewStamp', entityId: '1',
    userEmail: clearer.email, userName: clearer.name,
    metadata: { previousReviewer: admin, reviewedAt: reviewedAt.toISOString(), version },
  }) });
});

test('an old chip cannot clear a newer review stamp', async () => {
  const { db, ops } = fixture();
  await expect(ops.clearStamp(1, { expected_version: 'b'.repeat(32) }, admin))
    .rejects.toMatchObject({ status: 409, code: 'QA_REVIEW_CHANGED' });
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
});

test('retrying an already cleared stamp is a no-op without a duplicate audit record', async () => {
  const { db, ops } = fixture(null);
  await expect(ops.clearStamp(1, { expected_version: version }, admin)).resolves.toEqual({ reviewed: null });
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
});

test('a missing warehouse cannot be marked not reviewed', async () => {
  const { db, ops } = fixture();
  db.$queryRaw.mockReset().mockResolvedValue([]);
  await expect(ops.clearStamp(1, { expected_version: version }, admin))
    .rejects.toMatchObject({ status: 404, code: 'QA_WAREHOUSE_NOT_FOUND' });
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(db.auditLog.create).not.toHaveBeenCalled();
});

test('audit errors fail the transaction instead of reporting an unaudited change as successful', async () => {
  const { db, ops } = fixture();
  db.auditLog.create.mockRejectedValue(new Error('Audit write failed'));
  await expect(ops.clearStamp(1, { expected_version: version }, admin)).rejects.toThrow('Audit write failed');
});
