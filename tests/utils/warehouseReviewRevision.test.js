const revision = require('../../src/utils/warehouseReviewRevision');
const WarehouseService = require('../../src/services/warehouseService');
const original = () => ({ id: 1, city: 'Mumbai', contactNumber: '1234567890', createdAt: new Date('2026-12-01T00:00:00Z'),
  WarehouseData: { warehouseId: 1, powerKva: '100' } });

test('the response revision belongs to its original snapshot before contact redaction', () => {
  const warehouse = original();
  const displayed = new WarehouseService({}).transformWarehouse(warehouse);
  expect(displayed.review_revision).toBe(revision(warehouse));
  expect(displayed).not.toHaveProperty('contactNumber');
  expect(warehouse).not.toHaveProperty('review_revision');
});
test.each([
  warehouse => { warehouse.city = 'Pune'; },
  warehouse => { warehouse.WarehouseData.powerKva = '250'; },
  warehouse => { warehouse.createdAt = new Date('2026-12-02T00:00:00Z'); },
  warehouse => { warehouse.WarehouseData = null; }
])('every root, nested or date change produces a new revision', change => {
  const before = original(), after = original();
  change(after);
  expect(revision(after)).not.toBe(revision(before));
});
test('key order and a previously supplied revision do not affect the snapshot', () => {
  const warehouse = original();
  expect(revision({ review_revision: 'forged', ...Object.fromEntries(Object.entries(warehouse).reverse()) }))
    .toBe(revision(warehouse));
});
test('a revision is keyed by the server secret so hidden contact values cannot be guessed from a public hash', () => {
  const warehouse = original();
  const before = revision(warehouse), secret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret + '-rotated-test-key';
  try { expect(revision(warehouse)).not.toBe(before); }
  finally { process.env.JWT_SECRET = secret; }
});
