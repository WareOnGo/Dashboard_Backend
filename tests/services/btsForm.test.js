const WarehouseService = require('../../src/services/warehouseService');
const StagingService = require('../../src/services/stagingService');
const { completePptForm } = require('../fixtures/pptForm');
const { btsForm, btsOptionalPaths } = require('../fixtures/btsForm');
const { flatFormValues, pptFormSnapshot } = require('../../src/utils/pptFormPolicy');

function setup(staged, original) {
    const saved = staged ? { ...flatFormValues(original), reviewStatus: 'PENDING' }
        : { ...original, id: 123, WarehouseData: original.warehouseData };
    delete saved.warehouseData;
    const write = jest.fn(async (_id, update) => ({ ...saved, ...update }));
    const service = staged ? new StagingService({ findByStagedId: jest.fn().mockResolvedValue(saved), updateStaged: write }, {})
        : new WarehouseService({ findById: jest.fn().mockResolvedValue(saved), update: write });
    service.applyMicroMarketTags = jest.fn();
    return { write, update: edits => {
        const payload = { expectedFormValues: pptFormSnapshot(saved), ...edits };
        return staged ? service.editSubmission('staged-id', payload) : service.updateWarehouse(123, payload);
    } };
}

describe.each([false, true])('BTS saves with staged=%s', staged => {
    test('a saved BTS can clear building and commercial answers without replacing them with zero/No', async () => {
        const { write, update } = setup(staged, { ...completePptForm(), warehouseType: 'BTS', land_parcel_size: '2 acres' });
        await update({ clearHeightFt: null, ratePerSqft: null, compliances: null,
            warehouseData: { powerKva: null, fireNocAvailable: null } });
        const stored = flatFormValues(write.mock.calls[0][1]);
        expect(stored).toMatchObject({ clearHeightFt: null, ratePerSqft: '', compliances: '', powerKva: null, fireNocAvailable: null });
        expect(write.mock.calls[0].at(-1)).toMatchObject({ warehouseType: 'BTS' });
    });
    test('a type-only edit cannot turn a sparse BTS into a non-BTS warehouse', async () => {
        const { write, update } = setup(staged, btsForm());
        await expect(update({ warehouseType: 'PEB' })).rejects.toMatchObject({
            issues: expect.arrayContaining(btsOptionalPaths.map(path => expect.objectContaining({ path: path.split('.') }))),
        });
        expect(write).not.toHaveBeenCalled();
        await update({ ...completePptForm(), handoverLeadValue: 9, handoverLeadUnit: 'MONTHS' });
        expect(write).toHaveBeenCalledTimes(1);
        expect(write.mock.calls[0][1]).toMatchObject({ warehouseType: 'PEB', clearHeightFt: '30 feet' });
    });
    test('a non-BTS warehouse can switch to BTS and intentionally clear the now-optional answers', async () => {
        const { write, update } = setup(staged, completePptForm());
        await update({ warehouseType: 'BTS', land_parcel_size: '2 acres', ratePerSqft: null, clearHeightFt: null });
        expect(write.mock.calls[0][1]).toMatchObject({ warehouseType: 'BTS', land_parcel_size: '2 acres', ratePerSqft: '', clearHeightFt: null });
    });
    test('non-BTS still rejects clearing rate or compliances', async () => {
        const { write, update } = setup(staged, completePptForm());
        for (const key of ['ratePerSqft', 'compliances']) await expect(update({ [key]: null })).rejects.toHaveProperty('issues');
        expect(write).not.toHaveBeenCalled();
    });
});

test('review approval promotes a sparse BTS with empty commercial text and no invented building answers', async () => {
    const row = { ...flatFormValues(btsForm()), id: 'staged-id', reviewStatus: 'PENDING', __editVersion: '1' };
    const model = { findByStagedId: jest.fn().mockResolvedValue(row), promote: jest.fn().mockResolvedValue({ id: 123 }) };
    const warehouseService = new WarehouseService({});
    warehouseService.applyMicroMarketTags = jest.fn();
    const service = new StagingService(model, warehouseService);
    await service.approveSubmission(row.id, { email: 'reviewer@example.test' });
    expect(model.promote).toHaveBeenCalledTimes(1);
    expect(model.promote.mock.calls[0][1]).toMatchObject({ warehouseType: 'BTS', ratePerSqft: '', compliances: '', land_parcel_size: '2 acres' });
    expect(model.promote.mock.calls[0][1].clearHeightFt == null).toBe(true);
    model.promote.mockClear();
    model.findByStagedId.mockResolvedValue({ ...row, land_parcel_size: null });
    await expect(service.approveSubmission(row.id, {})).rejects.toHaveProperty('issues');
    expect(model.promote).not.toHaveBeenCalled();
});
