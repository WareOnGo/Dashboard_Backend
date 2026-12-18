const { randomUUID } = require('node:crypto');
const ExcelJS = require('exceljs');
const { parseIds, importIds } = require('../../src/warehouseQa/importIds');
test.each(['1e2', '0x10', '1.0', '+1'])('CSV rejects %s instead of converting it to a different warehouse ID', async value => {
  const content = Buffer.from('Warehouse ID\n' + value).toString('base64');
  await expect(importIds({ filename: 'ids.csv', content })).rejects.toMatchObject({ code: 'QA_INVALID_FILE' });
});
const { applyDecision } = require('../../src/warehouseQa/workflow');
const { result, row } = require('../fixtures/warehouseQa');
const { QaOperations } = require('../../src/warehouseQa/operations');

test('ID entry accepts commas, whitespace, newlines and removes duplicates without accepting damaged IDs', () => {
  expect(parseIds('603, 1065\n603\t42')).toEqual([603, 1065, 42]);
  for (const text of ['1, nope', '0', '1.2', '2147483648', '-1', '1e2']) expect(() => parseIds(text)).toThrow();
});
test('CSV and Excel imports read a named warehouse ID column and reject formulas and ambiguous headers', async () => {
  expect(await importIds({ filename: 'ids.csv', content: Buffer.from('Name,Warehouse ID\n"Acme, Inc",603\nOther,1065\n').toString('base64') })).toEqual([603, 1065]);
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('IDs'); sheet.addRows([['WH ID'], [603], [1065]]);
  const file = async () => ({ filename: 'ids.xlsx', content: Buffer.from(await book.xlsx.writeBuffer()).toString('base64') });
  expect(await importIds(await file())).toEqual([603, 1065]);
  sheet.getCell('A2').value = { formula: '600+3', result: 603 };
  await expect(importIds(await file())).rejects.toThrow();
  await expect(importIds({ filename: 'ids.csv', content: Buffer.from('id,WH ID\n1,2').toString('base64') })).rejects.toThrow();
});
test('bulk approval records a decision for every AI flag but leaves assignment for explicit confirmation', () => {
  const original = result(row());
  const approved = applyDecision(original, 'approve', { expected_version: 0, note: 'Checked all selected flags.' }, { name: 'Admin' });
  expect(approved.stage).toBe('AI_REVIEW');
  expect(approved.version).toBe(1);
  expect(approved.candidates.every(c => c.decision === 'APPROVED' && c.admin_note === 'Checked all selected flags.')).toBe(true);
  expect(approved.handoff).toBeFalsy();
});
test('approving a clean evaluation leaves Pending review and records who approved it', () => {
  const { effectiveStage } = require('../../src/warehouseQa/queueFilters');
  const original = { ...result(row()), candidates: [] };
  const approved = applyDecision(original, 'approve', { expected_version: 0, note: 'Checked the clean evaluation.' }, { name: 'Admin' });
  expect(effectiveStage(approved)).toBe('APPROVED');
  expect(approved.bulk_approval).toMatchObject({ by: 'Admin', note: 'Checked the clean evaluation.' });
});
test('bulk dismissal retains and rejects human findings alongside every AI finding', () => {
  const original = result(row());
  const key = Object.keys(original.fields).find(key => !original.candidates.some(candidate => candidate.field_key === key));
  const withHuman = applyDecision(original, 'admin-flags', { expected_version: 0, field_key: key, note: 'Human observation.' }, { name: 'Reviewer' });
  const count = withHuman.candidates.length;
  const dismissed = applyDecision(withHuman, 'dismiss', { expected_version: 1, note: 'Resolved with owner.', reason: 'NOT_ACTIONABLE' }, { name: 'Admin' });
  expect(dismissed.stage).toBe('DISMISSED');
  expect(dismissed.candidates).toHaveLength(count);
  expect(dismissed.candidates.find(candidate => candidate.source === 'ADMIN')).toMatchObject({ field_key: key, decision: 'REJECTED' });
  expect(dismissed.candidates.every(candidate => candidate.decision === 'REJECTED' && candidate.decision_reason === 'NOT_ACTIONABLE')).toBe(true);
  expect(dismissed.handoff).toBeFalsy();
});
test('bulk resolution reports stale items separately and uses stable operation IDs on retry', async () => {
  const service = { mutate: jest.fn().mockResolvedValueOnce({ stage: 'AI_REVIEW' }).mockRejectedValueOnce(Object.assign(new Error('Review changed.'), { code: 'QA_REVIEW_CONFLICT', status: 409 })) };
  const operations = new QaOperations(service);
  const body = { request_id: randomUUID(), action: 'approve', note: 'Checked.', items: [{ run_id: 'a', warehouse_id: 1, expected_version: 0 }, { run_id: 'b', warehouse_id: 2, expected_version: 1 }] };
  const outcome = await operations.resolve(body, { id: 1 });
  expect(outcome.succeeded).toEqual([1]);
  expect(outcome.failed).toEqual([{ warehouse_id: 2, code: 'QA_REVIEW_CONFLICT', message: 'Review changed.' }]);
  const requestId = service.mutate.mock.calls[0][3].request_id;
  await operations.resolve(body, { id: 1 });
  expect(service.mutate.mock.calls[2][3].request_id).toBe(requestId);
});
