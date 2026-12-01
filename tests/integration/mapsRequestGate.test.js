const { randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { createRequestGate } = require('../../src/utils/googleMaps/requestGate');
const { createMapsFetch } = require('../../src/utils/googleMaps/http');
const testDatabaseUrl = require('../helpers/testDatabaseUrl');
const base = testDatabaseUrl(process.env.TEST_DATABASE_URL);
const schema = 'behavior_qa_' + randomBytes(8).toString('hex');
const scoped = new URL(base); scoped.searchParams.set('schema', schema);
const root = new PrismaClient({ datasources: { db: { url: base } } });
const a = new PrismaClient({ datasources: { db: { url: scoped.toString() } } });
const b = new PrismaClient({ datasources: { db: { url: scoped.toString() } } });
let created = false;
beforeAll(async () => {
    await root.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`); created = true;
    await a.$executeRawUnsafe('CREATE TABLE app_setting (application text NOT NULL,key text NOT NULL,value jsonb NOT NULL,"updatedAt" timestamp NOT NULL,PRIMARY KEY(application,key))');
});
afterAll(async () => {
    await Promise.all([a.$disconnect(), b.$disconnect()]);
    if (created) await root.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await root.$disconnect();
});
beforeEach(() => a.$executeRawUnsafe('TRUNCATE app_setting'));

test('two replicas cannot both admit a request; later claims observe the shared interval', async () => {
    const first = createRequestGate(() => a), second = createRequestGate(() => b);
    const admitted = await Promise.all([first.claim(), second.claim()]);
    expect(admitted.filter(wait => wait === 0)).toHaveLength(1);
    expect(admitted.find(wait => wait > 0)).toBeGreaterThan(1000);
    expect(await second.claim()).toBeGreaterThan(0);
    await a.$executeRawUnsafe(`UPDATE app_setting SET value='0'::jsonb`);
    expect(await second.claim()).toBe(0);
});
test('cooldowns propagate between replicas and cannot be shortened by another response', async () => {
    const first = createRequestGate(() => a), second = createRequestGate(() => b);
    await first.defer(90000);
    await second.defer(30000);
    expect(await first.claim()).toBeGreaterThan(80000);
    expect(await second.claim()).toBeGreaterThan(80000);
});

test.each(['claim', 'defer'])('a locked gate row bounds %s and releases its database connection', async operation => {
    const gate = createRequestGate(() => b);
    await gate.defer(1);
    let unlock, locked;
    const release = new Promise(resolve => { unlock = resolve; });
    const acquired = new Promise(resolve => { locked = resolve; });
    const holder = a.$transaction(async tx => {
        await tx.$queryRawUnsafe('SELECT key FROM app_setting FOR UPDATE');
        locked();
        await release;
    }, { timeout: 10000 });
    await acquired;
    const fetchImpl = jest.fn();
    const started = Date.now();
    try {
        if (operation === 'claim') {
            const request = createMapsFetch({ gate, fetchImpl });
            await expect(request('fixture')).rejects.toHaveProperty('statusCode', 503);
            expect(fetchImpl).not.toHaveBeenCalled();
        } else await expect(gate.defer(30000)).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(4500);
    } finally { unlock(); await holder; }
    expect(await gate.claim()).toBe(0);
    const [setting] = await b.$queryRawUnsafe('SHOW statement_timeout');
    expect(setting.statement_timeout).toBe('0');
});
