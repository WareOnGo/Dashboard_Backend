const { setTimeout: pause } = require('node:timers/promises');
const { createRequestGate } = require('./requestGate');

const unavailable = (message = 'Google Maps could not be reached. Please retry.', retryAfterSeconds) => Object.assign(new Error(message), {
    name: 'LocationValidationError', statusCode: 503,
    issues: [{ path: ['googleLocation'], message }],
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
});

function retryDelay(value) {
    const ms = /^\d+(?:\.\d+)?$/.test(value || '') ? Number(value) * 1000 : Date.parse(value) - Date.now();
    return Math.max(30000, Number.isFinite(ms) ? ms : 0);
}

function createMapsFetch({ fetchImpl = (...args) => fetch(...args), gate, maxPending = 20, waitFor = pause } = {}) {
    let tail = Promise.resolve(), pending = 0, blockedUntil = 0;
    return (url, options = {}) => {
        if (pending >= maxPending) return Promise.reject(unavailable('Location checks are busy. Please retry shortly.', 2));
        pending++;
        const run = async () => {
            options.signal?.throwIfAborted();
            for (;;) {
                const localWait = blockedUntil - Date.now();
                const wait = localWait > 0 ? localWait : await gate.claim();
                if (!wait) break;
                // Do not tie up a form request for Google's long cooldown.
                if (wait > 5000) throw unavailable(`Google Maps is busy. Retry in ${Math.ceil(wait / 1000)} seconds.`, Math.ceil(wait / 1000));
                await waitFor(wait, undefined, { signal: options.signal });
                options.signal?.throwIfAborted();
            }
            options.signal?.throwIfAborted();
            const response = await fetchImpl(url, options);
            if (response.status === 429 || response.status >= 500) {
                const delay = retryDelay(response.headers.get('retry-after'));
                blockedUntil = Date.now() + delay;
                await response.body?.cancel().catch(() => {});
                await gate.defer(delay);
                throw unavailable(`Google Maps is busy. Retry in ${Math.ceil(delay / 1000)} seconds.`, Math.ceil(delay / 1000));
            }
            return response;
        };
        const task = tail.then(run).catch(error => {
            if (error.statusCode) throw error;
            throw unavailable();
        }).finally(() => { pending--; });
        tail = task.catch(() => {});
        const { signal } = options;
        if (!signal) return task;
        // A caller's deadline includes queue and database time. Keep the actual
        // work in the bounded queue until it finishes; its signal check prevents
        // a late gate result from starting HTTP after the caller has left.
        return new Promise((resolve, reject) => {
            const aborted = () => reject(unavailable());
            signal.addEventListener('abort', aborted, { once: true });
            task.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
            if (signal.aborted) aborted();
        });
    };
}

const mapsFetch = createMapsFetch({
    gate: createRequestGate(() => require('../database').getClient()),
});
module.exports = { mapsFetch, createMapsFetch, unavailable, retryDelay };
