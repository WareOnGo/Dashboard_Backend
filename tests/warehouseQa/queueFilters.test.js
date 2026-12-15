const { queryFields, extraWhere, stageSql } = require('../../src/warehouseQa/queueFilters');
const { z } = require('zod');
const { QaRepository } = require('../../src/warehouseQa/repository');
const { QaService } = require('../../src/warehouseQa/service');
test('validates real dates, bounded employee lists and the shared stage vocabulary', () => {
  const schema = z.object(queryFields);
  expect(schema.parse({ enteredBy: 'prem@example.com,ravi@example.com', enteredFrom: '2026-12-01', reviewStage: 'verify' })).toBeTruthy();
  for (const value of [{ enteredFrom: '2026-02-30' }, { enteredBy: 'a,,b' }, { reviewStage: 'forged' }])
    expect(() => schema.parse(value)).toThrow();
});
test('employee filters resolve exact email/name aliases and date limits use inclusive IST days', async () => {
  const db = { verifiedNumber: { findMany: jest.fn().mockResolvedValue([{ email: 'prem@example.com', name: 'Prem' }]) } };
  expect(await extraWhere(db, { enteredBy: 'prem@example.com', enteredFrom: '2026-12-01', enteredTo: '2026-12-09', micromarket: 'Bhiwandi' })).toEqual({ AND: [
    { OR: [{ uploadedBy: { equals: 'prem@example.com', mode: 'insensitive' } }, { uploadedBy: { equals: 'Prem', mode: 'insensitive' } }] },
    { createdAt: { gte: new Date('2026-11-30T18:30:00Z'), lt: new Date('2026-12-09T18:30:00Z') } },
    { micromarket: { hasSome: ['Bhiwandi'] } }
  ] });
  await expect(extraWhere(db, { enteredFrom: '2026-12-09', enteredTo: '2026-12-01' })).rejects.toMatchObject({ status: 400 });
});
test('queue sender filters use the saved batch actor; sort and ID filters precede pagination', async () => {
  const db = { $queryRaw: jest.fn().mockResolvedValue([]) };
  const repo = new QaRepository(db);
  await repo.reviewPage({ sentBy: 'auto,admin@example.com', warehouseIds: [7, 9], sort: 'most_flags', stage: 'APPROVED' });
  const sql = db.$queryRaw.mock.calls[0][0];
  expect(sql.text).toContain('WarehouseQaRun');
  expect(sql.values).toEqual(expect.arrayContaining(['warehouse-qa-cron', 'admin@example.com', '[7,9]']));
  expect(sql.text).toMatch(/ORDER BY jsonb_array_length.*DESC/s);
  expect(stageSql().text).toContain('APPROVED');
});
test('warehouse-backed AI search delegates to the dashboard search and disables snapshot substring fallback', async () => {
  const repository = { run: jest.fn(), reviewPage: jest.fn().mockResolvedValue([]), reviewStats: jest.fn().mockResolvedValue({ metrics: {}, total: 0 }) };
  const source = { mode: 'warehouse', matchingIds: jest.fn().mockResolvedValue([8]) };
  await new QaService({ repository, source, worker: {} }).list('inbox', { search: 'owner phone', city: 'Mumbai' });
  expect(source.matchingIds).toHaveBeenCalledWith(expect.objectContaining({ search: 'owner phone', city: 'Mumbai' }));
  expect(repository.reviewPage).toHaveBeenCalledWith(expect.objectContaining({ warehouseIds: [8], search: '' }));
});
