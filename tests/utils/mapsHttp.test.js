const { createMapsFetch, retryDelay } = require('../../src/utils/googleMaps/http');
const { createPinResolver } = require('../../src/utils/googleMaps/resolvePin');
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
afterEach(() => jest.restoreAllMocks());

test('requests are admitted serially at the shared gate, including redirects and independent callers', async () => {
    let now = 100000, next = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const gate = { claim: jest.fn(async () => { if (next > now) return next - now; next = now + 2000; return 0; }), defer: jest.fn() };
    const times = [];
    const request = createMapsFetch({ gate, waitFor: async ms => { now += ms; }, fetchImpl: async () => { times.push(now); return new Response(null, { status: 200 }); } });
    await Promise.all([request('first'), request('second'), request('third')]);
    expect(times).toEqual([100000, 102000, 104000]);
});

test.each(['90', new Date(190000).toUTCString()])('Retry-After %s prevents subsequent HTTP and exposes a retryable error', async header => {
    let now = 100000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const gate = { claim: jest.fn(async () => 0), defer: jest.fn(async () => {}) };
    const fetchImpl = jest.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': header } }))
        .mockResolvedValue(new Response(null, { status: 200 }));
    const request = createMapsFetch({ gate, fetchImpl });
    await expect(request('first')).rejects.toMatchObject({ statusCode: 503, retryAfterSeconds: 90 });
    await expect(request('second')).rejects.toMatchObject({ statusCode: 503, retryAfterSeconds: 90 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(gate.defer).toHaveBeenCalledWith(90000);
    now += 90000;
    await expect(request('third')).resolves.toHaveProperty('status', 200);
});

test('a cooldown set by another replica blocks locally before any HTTP request', async () => {
    const fetchImpl = jest.fn();
    const request = createMapsFetch({ fetchImpl, gate: { claim: async () => 60000 } });
    await expect(request('place')).rejects.toMatchObject({ statusCode: 503, retryAfterSeconds: 60 });
    expect(fetchImpl).not.toHaveBeenCalled();
});

test('bounds the queue and never sends an aborted queued request', async () => {
    const first = deferred(), controller = new AbortController();
    const fetchImpl = jest.fn(() => first.promise);
    const request = createMapsFetch({ fetchImpl, gate: { claim: async () => 0 }, maxPending: 2 });
    const one = request('one'), two = request('two', { signal: controller.signal });
    const secondResult = expect(two).rejects.toHaveProperty('statusCode', 503);
    await expect(request('three')).rejects.toHaveProperty('statusCode', 503);
    controller.abort();
    first.resolve(new Response(null, { status: 200 }));
    await one;
    await secondResult;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
});

test('abort settles a caller waiting on the database gate and cannot send a late request', async () => {
    const claim = deferred(), controller = new AbortController();
    const fetchImpl = jest.fn(async () => new Response(null, { status: 200 }));
    const gate = { claim: jest.fn().mockReturnValueOnce(claim.promise).mockResolvedValue(0) };
    const request = createMapsFetch({ fetchImpl, gate });
    const first = request('cancelled', { signal: controller.signal });
    await Promise.resolve();
    expect(gate.claim).toHaveBeenCalledTimes(1);
    controller.abort();
    try {
        await expect(first).rejects.toHaveProperty('statusCode', 503);
        expect(fetchImpl).not.toHaveBeenCalled();
    } finally { claim.resolve(0); }
    await expect(request('next')).resolves.toHaveProperty('status', 200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toBe('next');
}, 1000);

test('a queued caller observes its own deadline without waiting for another request', async () => {
    const active = deferred(), controller = new AbortController();
    const fetchImpl = jest.fn(() => active.promise);
    const request = createMapsFetch({ fetchImpl, gate: { claim: async () => 0 } });
    const first = request('active');
    const queued = request('queued', { signal: controller.signal });
    controller.abort();
    try { await expect(queued).rejects.toHaveProperty('statusCode', 503); }
    finally { active.resolve(new Response(null, { status: 200 })); }
    await first;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
}, 1000);

test('failure to coordinate admission fails closed without contacting Google', async () => {
    const fetchImpl = jest.fn();
    const request = createMapsFetch({ fetchImpl, gate: { claim: async () => { throw new Error('database unavailable'); } } });
    await expect(request('place')).rejects.toHaveProperty('statusCode', 503);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(retryDelay('nonsense')).toBe(30000);
});

test('one in-flight lookup is shared, successful results expire and failed results are not cached', async () => {
    let now = 100000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const first = deferred();
    const fetchImpl = jest.fn().mockReturnValueOnce(first.promise)
        .mockRejectedValueOnce(new Error('outage'))
        .mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://www.google.com/maps?q=14,79' } }));
    const resolve = createPinResolver({ fetchImpl, ttlMs: 1000 });
    const url = 'https://maps.app.goo.gl/fixture';
    const a = resolve(url), b = resolve(url);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    first.resolve(new Response(null, { status: 302, headers: { location: 'https://www.google.com/maps?q=13,78' } }));
    const results = await Promise.all([a, b]);
    results[0].latitude = 0;
    expect(await resolve(url)).toMatchObject({ latitude: 13, longitude: 78 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 1000;
    await expect(resolve(url)).rejects.toHaveProperty('statusCode', 503);
    expect(await resolve(url)).toMatchObject({ latitude: 14, longitude: 79 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
});

test('the successful result cache has a fixed size', async () => {
    const fetchImpl = jest.fn(async () => new Response(null, { status: 302, headers: { location: 'https://www.google.com/maps?q=13,78' } }));
    const resolve = createPinResolver({ fetchImpl, maxEntries: 2 });
    for (const key of ['one', 'two', 'three', 'two', 'one']) await resolve(`https://maps.app.goo.gl/${key}`);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
});
