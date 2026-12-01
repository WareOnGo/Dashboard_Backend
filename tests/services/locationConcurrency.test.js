const WarehouseService = require('../../src/services/warehouseService');
const StagingService = require('../../src/services/stagingService');
const { pptFormSnapshot } = require('../../src/utils/pptFormPolicy');
const { resolvePin } = require('../../src/utils/googleMaps/resolvePin');
const before = { id: 123, address: 'Old address', googleLocation: 'https://www.google.com/maps?q=12,77',
    WarehouseData: { latitude: 12, longitude: 77 } };
const baseline = row => ({ ...pptFormSnapshot(row), ...(row.WarehouseData || row) });

function setup(staged, current = before) {
    let stored = structuredClone(staged ? { ...current, ...current.WarehouseData, reviewStatus: 'PENDING' } : current);
    const write = jest.fn(async (_id, patch) => {
        stored = { ...stored, ...patch, ...(!staged && patch.warehouseData
            ? { WarehouseData: { ...stored.WarehouseData, ...patch.warehouseData } } : {}) };
        return stored;
    });
    const service = staged ? new StagingService({ findByStagedId: async () => stored, updateStaged: write }, {})
        : new WarehouseService({ findById: async () => stored, update: write });
    if (!staged) service.applyMicroMarketTags = jest.fn();
    return { write, row: () => stored, update: patch => staged ? service.editSubmission('pending', patch) : service.updateWarehouse(123, patch) };
}

describe.each([false, true])('location concurrency staged=%s', staged => {
    test.each([false, true])('stale unrelated save preserves a new pin (old client=%s)', legacy => {
        const current = { ...before, googleLocation: 'https://www.google.com/maps?q=13,78', WarehouseData: { latitude: 13, longitude: 78 } };
        const { update, row } = setup(staged, current);
        return update({ expectedFormValues: legacy ? pptFormSnapshot(before) : baseline(before),
            address: 'Unrelated correction', googleLocation: before.googleLocation, warehouseData: { latitude: 12, longitude: 77 } })
            .then(() => {
                expect(row().googleLocation).toBe(current.googleLocation);
                expect(staged ? row() : row().WarehouseData).toMatchObject({ latitude: 13, longitude: 78 });
            });
    });
    test('stale unchanged coordinates survive a coordinate-only correction by another editor', async () => {
        const { update, row } = setup(staged, { ...before, WarehouseData: { latitude: 13, longitude: 78 } });
        await update({ expectedFormValues: baseline(before), address: 'Unrelated correction', warehouseData: { latitude: 12, longitude: 77 } });
        expect(staged ? row() : row().WarehouseData).toMatchObject({ latitude: 13, longitude: 78 });
    });
    test('intentional coordinate edits require originals and guard the full location', async () => {
        const { update, write } = setup(staged);
        await expect(update({ expectedFormValues: pptFormSnapshot(before), warehouseData: { latitude: 14 } })).rejects.toHaveProperty('statusCode', 409);
        await update({ expectedFormValues: baseline(before), warehouseData: { latitude: 14 } });
        expect(staged ? write.mock.calls[0][1] : write.mock.calls[0][1].warehouseData).toMatchObject({ latitude: 14, longitude: 77 });
        const guard = write.mock.calls[0].at(-1);
        expect(guard).toMatchObject(staged ? { googleLocation: before.googleLocation, latitude: 12, longitude: 77 }
            : { googleLocation: before.googleLocation, WarehouseData: { is: { latitude: 12, longitude: 77 } } });
    });
    test('a new URL cannot overwrite coordinates changed since the form opened', async () => {
        const { update, write } = setup(staged, { ...before, WarehouseData: { latitude: 12, longitude: 78 } });
        await expect(update({ expectedFormValues: baseline(before), googleLocation: 'https://www.google.com/maps?q=14,79' }))
            .rejects.toHaveProperty('statusCode', 409);
        expect(write).not.toHaveBeenCalled();
    });
    test('an intentional stale coordinate edit conflicts when either coordinate or URL changed', async () => {
        for (const current of [{ ...before, WarehouseData: { latitude: 12, longitude: 78 } },
            { ...before, googleLocation: 'https://www.google.com/maps?q=14,79' }]) {
            const { update, write } = setup(staged, current);
            await expect(update({ expectedFormValues: baseline(before), warehouseData: { latitude: 14 } })).rejects.toHaveProperty('statusCode', 409);
            expect(write).not.toHaveBeenCalled();
        }
    });
});

test('preview and save reuse the same server-verified result', async () => {
    const url = 'https://maps.app.goo.gl/preview-save-fixture';
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 302,
        headers: { location: 'https://www.google.com/maps?q=13,78' } }));
    try {
        await resolvePin(url);
        const { update, row } = setup(false);
        await update({ expectedFormValues: baseline(before), googleLocation: url, warehouseData: { latitude: 0, longitude: 0 } });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(row().WarehouseData).toMatchObject({ latitude: 13, longitude: 78 });
    } finally { fetch.mockRestore(); }
});
