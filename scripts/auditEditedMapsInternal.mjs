// Read-only audit using the existing warehouse-enricher geocoding utility.
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import dns from 'node:dns';
import { Readable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { mapsUrl, directPin, placeData } = require('../src/utils/googleMaps/resolvePin');
const here = path.dirname(fileURLToPath(import.meta.url));
const utility = path.resolve(here, '../../../warehouse-enricher/src/lib/googleMaps');
const { warmUpSession } = await import(pathToFileURL(path.join(utility, 'session.mjs')));
const { resolveShortUrl, SHORT_HOSTS } = await import(pathToFileURL(path.join(utility, 'http.mjs')));
const { extractCoordinatesFromUrl, resolveViaCid } = await import(pathToFileURL(path.join(utility, 'extractor.mjs')));
const out = path.resolve(process.argv[2] || path.join(here, '../../reports/edited-maps-location-audit-2026-12-01'));
const data = JSON.parse(fs.readFileSync(path.join(out, 'snapshot.json'), 'utf8'));
const logFile = path.join(out, 'internal-resolutions.jsonl');
const nativeFetch = globalThis.fetch;
const publicDns = new Map();

// The workstation DNS currently returns 49.44.79.236 for both goo.gl hosts,
// whereas Google's DNS returns Google addresses. Resolve only those hosts via
// Google's public DNS; HTTPS still verifies the original hostname normally.
async function lookup(hostname, options, callback) {
  if (!['maps.app.goo.gl', 'goo.gl'].includes(hostname)) return dns.lookup(hostname, options, callback);
  try {
    let saved = publicDns.get(hostname);
    if (!saved || saved.expires <= Date.now()) {
      const response = await nativeFetch(`https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`, { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Google DNS lookup failed');
      const answer = await response.json();
      const records = answer.Answer?.filter(record => record.type === 1);
      if (!records?.length) throw new Error('Google DNS returned no IPv4 address');
      saved = { address: records[0].data, expires: Date.now() + Math.min(records[0].TTL, 300) * 1000 };
      publicDns.set(hostname, saved);
    }
    if (options?.all) callback(null, [{ address: saved.address, family: 4 }]);
    else callback(null, saved.address, 4);
  } catch (error) { callback(error); }
}
function transport(value, options = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(value, { method: 'GET', headers: options.headers, signal: options.signal, lookup }, response => {
      const headers = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers }));
    });
    request.on('error', reject);
    request.end();
  });
}
let nextRequestAt = 0, rateLimitedUntil = 0, requests = 0;
globalThis.fetch = async (url, options) => {
  const wait = Math.max(nextRequestAt, rateLimitedUntil) - Date.now();
  if (wait > 0) await pause(wait);
  options?.signal?.throwIfAborted();
  nextRequestAt = Date.now() + 2000;
  requests++;
  const response = await transport(url, options);
  if ([429, 503].includes(response.status)) {
    const hint = response.headers.get('retry-after');
    const hintedMs = /^\d+(\.\d+)?$/.test(hint || '') ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
    rateLimitedUntil = Date.now() + Math.max(30000, Number.isFinite(hintedMs) ? hintedMs : 0);
    await response.body?.cancel();
    throw new Error(`Google returned ${response.status}; retry-after honored`);
  }
  return response;
};

const valid = point => Number.isFinite(point?.lat) && Number.isFinite(point?.lng)
  && Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180;
async function resolve(url) {
  const signal = AbortSignal.timeout(60000);
  let final = mapsUrl(url);
  if (SHORT_HOSTS.has(final.hostname)) final = mapsUrl(await resolveShortUrl(final.href, { signal }));
  // The legacy utility accepts viewport centres. Only publish its result when
  // it agrees with a pin, or when it resolved a place ID rather than a viewport.
  let pin;
  try { pin = directPin(final); }
  catch (error) { error.finalUrl = final.href; throw error; }
  let point = pin;
  let method = 'explicit_pin';
  if (!pin) {
    const data = placeData(final);
    const ids = [...new Set([...data.matchAll(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)(?=!|$)/ig)].map(match => match[1]))];
    const ftid = final.searchParams.get('ftid');
    if (ftid && /^0x[0-9a-f]+:0x[0-9a-f]+$/i.test(ftid) && !ids.includes(ftid)) ids.push(ftid);
    if (ids.length === 1) { point = await resolveViaCid(ids[0], { signal }); method = 'cid_lookup'; }
    else if (!ids.length) {
      const candidate = await extractCoordinatesFromUrl(final.href, { signal });
      if (candidate.via === 'cid_lookup') { point = candidate; method = candidate.via; }
    }
  }
  if (!valid(point)) throw Object.assign(new Error('No unambiguous warehouse pin; viewport-only/unsupported link'), { finalUrl: final.href });
  return { latitude: point.lat, longitude: point.lng, finalUrl: final.href, method,
    utility: 'warehouse-enricher/src/lib/googleMaps', mapsUrl: `https://www.google.com/maps/search/?api=1&query=${point.lat},${point.lng}` };
}
try {
  const cache = new Map(fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
    .map(line => { const record = JSON.parse(line); return [record.url, record]; }) : []);
  const urls = [...new Set(data.records.map(row => row.googleLocation?.trim()).filter(Boolean))];
  const pending = urls.filter(url => !cache.has(url));
  console.log(JSON.stringify({ records: data.records.length, uniqueUrls: urls.length, pending: pending.length,
    concurrency: 1, minimumRequestSpacingMs: 2000, batchSize: 15, batchPauseMs: 10000 }));
  await warmUpSession();
  for (let index = 0; index < pending.length; index++) {
    if (index && index % 15 === 0) { await pause(10000); await warmUpSession(); }
    const url = pending[index];
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { result = await resolve(url); break; }
      catch (error) {
        result = { error: error.message, errorStatus: error.statusCode || null, finalUrl: error.finalUrl };
        if (rateLimitedUntil <= Date.now() || attempt) break;
        const wait = rateLimitedUntil - Date.now();
        console.log(JSON.stringify({ status: 'rate_limit_backoff', waitMs: wait }));
        if (wait > 300000) throw new Error('Google requested a long pause; audit checkpoint saved for a later resume.');
        await pause(wait);
      }
    }
    const record = { url, ...result, checkedAt: new Date().toISOString() };
    cache.set(url, record);
    fs.appendFileSync(logFile, `${JSON.stringify(record)}\n`);
    if ((index + 1) % 10 === 0 || index === pending.length - 1) {
      console.log(JSON.stringify({ checked: cache.size, total: urls.length, requests, unresolved: [...cache.values()].filter(row => row.error).length }));
    }
  }
  // The report generator consumes these results without making network calls.
  fs.writeFileSync(path.join(out, 'resolutions.jsonl'), [...cache.values()].map(row => JSON.stringify(row)).join('\n') + '\n');
  console.log(JSON.stringify({ complete: true, resolutions: cache.size }));
} finally { globalThis.fetch = nativeFetch; }
