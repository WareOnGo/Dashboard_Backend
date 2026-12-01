const WarehouseService = require('../../src/services/warehouseService');
const StagingService = require('../../src/services/stagingService');
const { pptFormSnapshot } = require('../../src/utils/pptFormPolicy');
const original = { id: 123, googleLocation: 'legacy map description', uploadedBy: 'original@example.test',
    WarehouseData: { landType: 'Legacy CLU', latitude: 12, longitude: 77 } };

function setup(staged, overrides = {}) {
    const saved = { ...original, ...overrides };
    const write = jest.fn().mockImplementation(async (_id, updates) => ({ ...saved, ...updates }));
    if (staged) {
        const row = { ...saved, ...saved.WarehouseData, reviewStatus: 'PENDING' };
        const service = new StagingService({ findByStagedId: jest.fn().mockResolvedValue(row), updateStaged: write }, {});
        return { write, update: edits => service.editSubmission('staged-id', { expectedFormValues: pptFormSnapshot(row), ...edits }) };
    }
    const service = new WarehouseService({ findById: jest.fn().mockResolvedValue(saved), update: write });
    service.applyMicroMarketTags = jest.fn();
    return { write, update: edits => service.updateWarehouse(123, { expectedFormValues: pptFormSnapshot(saved), ...edits }) };
}

describe.each([false, true])('changed-field validation (staged=%s)', staged => {
    test('saved land and location cannot be cleared without rollout configuration', async () => {
        const { update, write } = setup(staged);
        await expect(update({ googleLocation: '', warehouseData: { landType: '' } })).rejects.toHaveProperty('issues');
        expect(write).not.toHaveBeenCalled();
    });
    test('unrelated edits preserve legacy URLs, land types and uploader', async () => {
        const { update, write } = setup(staged);
        await update({ address: 'New locality', googleLocation: original.googleLocation,
            uploadedBy: 'reviewer@example.test', warehouseData: { landType: 'Legacy CLU' } });
        expect(write).toHaveBeenCalled();
        expect(write.mock.calls[0][1]).not.toHaveProperty('uploadedBy');
    });
    test('unchanged missing fields remain saveable without historical flags', async () => {
        const { update, write } = setup(staged, { googleLocation: null, WarehouseData: { landType: null } });
        await update({ address: 'New locality', googleLocation: null, warehouseData: { landType: null } });
        expect(write).toHaveBeenCalled();
    });
    test.each([
        { googleLocation: '' },
        { warehouseData: { landType: '' } },
    ])('changed invalid fields block the write: %j', async edits => {
        const { update, write } = setup(staged);
        await expect(update(edits)).rejects.toHaveProperty('issues');
        expect(write).not.toHaveBeenCalled();
    });
    test('changed short links replace old/supplied coordinates with the resolved pin', async () => {
        const { update, write } = setup(staged);
        const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 302,
            headers: { location: 'https://www.google.com/maps?q=0,78' } }));
        try {
            const url = `https://maps.app.goo.gl/ttMpsPTNwLcrdHas5-${staged}`;
            await update({ googleLocation: url, warehouseData: { latitude: 0, longitude: 77 } });
            const data = write.mock.calls[0][1];
            expect(data.googleLocation).toBe(url);
            expect(staged ? data : data.warehouseData).toMatchObject({ latitude: 0, longitude: 78 });
            expect(fetch).toHaveBeenCalledTimes(1);
            const guard = write.mock.calls[0].at(-1);
            expect(guard).toMatchObject(staged ? { googleLocation: original.googleLocation, latitude: 12, longitude: 77 }
                : { googleLocation: original.googleLocation, WarehouseData: { is: { latitude: 12, longitude: 77 } } });
        } finally { fetch.mockRestore(); }
    });
    test('a changed full link updates both coordinates even when no coordinates were submitted', async () => {
        const { update, write } = setup(staged);
        await update({ googleLocation: 'https://www.google.com/maps?q=13,78' });
        const data = write.mock.calls[0][1];
        expect(staged ? data : data.warehouseData).toMatchObject({ latitude: 13, longitude: 78 });
    });
    test('a failed lookup does not save a new URL with stale coordinates', async () => {
        const { update, write } = setup(staged);
        const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Maps unavailable'));
        try {
            await expect(update({ googleLocation: 'https://maps.app.goo.gl/unavailable' })).rejects.toHaveProperty('statusCode', 503);
            expect(write).not.toHaveBeenCalled();
        } finally { fetch.mockRestore(); }
    });
    test('unchanged legacy links do not trigger geocoding', async () => {
        const { update, write } = setup(staged);
        const fetch = jest.spyOn(global, 'fetch');
        try {
            await update({ address: 'A new address', googleLocation: original.googleLocation });
            expect(fetch).not.toHaveBeenCalled();
            expect(write.mock.calls[0][1]).not.toHaveProperty('latitude');
            expect(write.mock.calls[0][1].warehouseData).toBeUndefined();
        } finally { fetch.mockRestore(); }
    });
});
