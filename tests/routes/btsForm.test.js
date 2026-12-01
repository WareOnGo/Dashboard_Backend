jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());
const request = require('supertest');
const { app, prisma, reset, active, tokenFor } = require('../helpers/app');
const { btsForm, btsRequiredPaths, btsOptionalPaths } = require('../fixtures/btsForm');
const { patchForPath } = require('../fixtures/pptForm');

beforeEach(() => {
    reset();
    prisma.verifiedNumber.findFirst.mockResolvedValue(active());
    prisma.verifiedNumber.findUnique.mockResolvedValue(active());
    prisma.appSetting.findUnique.mockResolvedValue({ value: false });
    prisma.stagedWarehouse.create.mockImplementation(async ({ data }) => ({ ...data, id: '00000000-0000-4000-8000-000000000123' }));
});

describe.each(['/api/warehouses', '/api/warehouses/scout'])('%s BTS matrix', route => {
    const post = data => request(app).post(route).set('Authorization', `Bearer ${tokenFor()}`).send(data);
    test('stores a BTS without fabricated building, rate or compliance answers', async () => {
        const input = btsForm();
        if (route === '/api/warehouses') delete input.uploadedBy;
        await post(input).expect(201);
        const saved = prisma.stagedWarehouse.create.mock.calls[0][0].data;
        expect(saved).toMatchObject({ warehouseType: 'BTS', land_parcel_size: '2 acres', ratePerSqft: '', compliances: '',
            handoverType: 'VARIABLE', handoverLeadValue: 9, handoverLeadUnit: 'MONTHS' });
        for (const path of btsOptionalPaths.filter(path => !['ratePerSqft', 'compliances'].includes(path))) {
            expect(saved[path.split('.').at(-1)] == null).toBe(true);
        }
        if (route === '/api/warehouses') expect(saved.uploadedBy).toBe('user@wareongo.com');
    });
    test.each(btsRequiredPaths.filter(path => path !== 'uploadedBy'))('still rejects missing %s', async path => {
        for (const value of [undefined, null, ' ']) {
            const patch = patchForPath(path, value);
            await post({ ...btsForm(), ...patch, warehouseData: { ...btsForm().warehouseData, ...patch.warehouseData } }).expect(400);
        }
        expect(prisma.stagedWarehouse.create).not.toHaveBeenCalled();
    });
    test('requires complete timing and rejects invalid supplied building specifications', async () => {
        await post({ ...btsForm(), handoverLeadValue: null }).expect(400);
        await post({ ...btsForm(), handoverLeadUnit: null }).expect(400);
        await post({ ...btsForm(), numberOfDocks: '-1' }).expect(400);
        await post({ ...btsForm(), warehouseData: { ...btsForm().warehouseData, fireNocAvailable: 'false' } }).expect(400);
        expect(prisma.stagedWarehouse.create).not.toHaveBeenCalled();
    });
});

test('Scout BTS submission still requires Employee ID authentication', async () => {
    const payload = btsForm(); delete payload.uploadedBy;
    await request(app).post('/api/warehouses/scout').send(payload).expect(401);
    expect(prisma.stagedWarehouse.create).not.toHaveBeenCalled();
});
