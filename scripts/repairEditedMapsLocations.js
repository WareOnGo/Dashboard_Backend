// Explicit, guarded repair for the audit-log subset. Default mode only writes a
// local plan/CSV. --apply consumes that plan; it never changes Google Maps URLs.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { classify, csvCell } = require('./auditMapsLocations');
const { resolveTags } = require('../src/utils/microMarketGeometry');
const { changeMetadata, computeChanges } = require('../src/utils/auditDiff');

const SOURCE = 'Maps-link edit coordinate repair';
const ACTOR = 'system:maps-link-coordinate-repair';
function proposals(snapshot, resolutions) {
    const resolved = new Map(resolutions.map(row => [row.url, row]));
    return snapshot.records.flatMap(row => {
        const pin = resolved.get(row.googleLocation?.trim());
        if (row.recordType !== 'WAREHOUSE' || !row.mapsEditEvents?.some(event => !event.valuesUnavailable && event.from !== event.to) || !pin || pin.error
            || pin.utility !== 'warehouse-enricher/src/lib/googleMaps'
            || !['explicit_pin', 'cid_lookup'].includes(pin.method)
            || !Number.isFinite(pin.latitude) || !Number.isFinite(pin.longitude)
            || Math.abs(pin.latitude) > 90 || Math.abs(pin.longitude) > 180) return [];
        const verdict = classify(row, pin, 1);
        if (!['MISMATCH', 'MISSING_COORDINATES', 'INVALID_COORDINATES'].includes(verdict.status)) return [];
        return [{ id: Number(row.id), auditId: randomUUID(), googleLocation: row.googleLocation,
            before: { latitude: row.latitude, longitude: row.longitude, micromarket: row.micromarket },
            after: { latitude: pin.latitude, longitude: pin.longitude },
            city: row.city, state: row.state, status: verdict.status, distanceMetres: verdict.distance_metres,
            lastMapsEditAt: row.mapsEditEvents.map(event => event.createdAt).sort().at(-1),
            evidence: { mapsEditEvents: row.mapsEditEvents, finalUrl: pin.finalUrl, checkedAt: pin.checkedAt, method: pin.method } }];
    });
}
function unchanged(row, item) {
    return row && row.googleLocation === item.googleLocation
        && (row.latitude ?? null) === (item.before.latitude ?? null)
        && (row.longitude ?? null) === (item.before.longitude ?? null)
        && JSON.stringify(row.micromarket || []) === JSON.stringify(item.before.micromarket || []);
}
function matchesCorrection(row, item) {
    // PostgreSQL's float serialization can round the final binary digit. This
    // tolerance is about 0.01 mm, far below the audit's one-metre threshold.
    return row && row.googleLocation === item.googleLocation
        && Number.isFinite(row.latitude) && Number.isFinite(row.longitude)
        && Math.abs(row.latitude - item.after.latitude) <= 1e-10
        && Math.abs(row.longitude - item.after.longitude) <= 1e-10
        && JSON.stringify(row.micromarket || []) === JSON.stringify(item.after.micromarket || []);
}
function csv(file, rows) {
    const keys = ['warehouse_id', 'city', 'state', 'google_location', 'old_latitude', 'old_longitude', 'new_latitude', 'new_longitude',
        'distance_metres', 'old_alternative_link', 'new_alternative_link', 'status', 'audit_id'];
    const link = (lat, lng) => lat == null || lng == null ? '' : `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    fs.writeFileSync(file, keys.join(',') + '\r\n' + rows.map(item => [item.id, item.city, item.state, item.googleLocation,
        item.before.latitude, item.before.longitude, item.after.latitude, item.after.longitude,
        item.distanceMetres == null ? null : Number(item.distanceMetres.toFixed(3)),
        link(item.before.latitude, item.before.longitude), link(item.after.latitude, item.after.longitude), item.result || item.status,
        item.auditId].map(csvCell).join(',')).join('\r\n') + '\r\n');
}
async function applyRepair(db, item) {
    if (!item.evidence?.mapsEditEvents?.some(event => !event.valuesUnavailable && event.from !== event.to)
        || !Number.isSafeInteger(item.id) || !Number.isFinite(item.after.latitude) || !Number.isFinite(item.after.longitude)
        || Math.abs(item.after.latitude) > 90 || Math.abs(item.after.longitude) > 180) throw new Error('Invalid planned correction');
    return db.$transaction(async tx => {
        await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'");
        await tx.$queryRawUnsafe('SELECT id FROM "Warehouse" WHERE id=$1 FOR UPDATE', item.id);
        await tx.$queryRawUnsafe('SELECT id FROM "WarehouseData" WHERE "warehouseId"=$1 FOR UPDATE', item.id);
        if (await tx.auditLog.findUnique({ where: { id: item.auditId } })) return 'ALREADY_APPLIED';
        const [row] = await tx.$queryRawUnsafe(`SELECT w.id,w."googleLocation",w.micromarket,
            d.latitude,d.longitude FROM "Warehouse" w LEFT JOIN "WarehouseData" d ON d."warehouseId"=w.id WHERE w.id=$1`, item.id);
        if (!unchanged(row, item)) return 'SKIPPED_CONCURRENT_CHANGE';
        await tx.$queryRawUnsafe("SELECT set_config('wareongo.actor_email',$1,true),set_config('wareongo.edit_source',$2,true)", ACTOR, SOURCE);
        const point = { latitude: item.after.latitude, longitude: item.after.longitude };
        await tx.warehouseData.upsert({ where: { warehouseId: item.id }, create: { warehouseId: item.id, ...point }, update: point });
        await tx.warehouse.update({ where: { id: item.id }, data: { micromarket: item.after.micromarket, lastEditedBy: ACTOR } });
        await tx.auditLog.create({ data: { id: item.auditId, action: 'UPDATE', entity: 'warehouse', entityId: String(item.id),
            userEmail: ACTOR, context: SOURCE,
            metadata: changeMetadata(computeChanges({ warehouseData: item.before, micromarket: item.before.micromarket },
                { warehouseData: point, micromarket: item.after.micromarket }, { nested: ['warehouseData'] }),
            { reason: 'User-requested correction restricted to logged Maps-link updates', googleLocation: item.googleLocation,
                resolvedUrl: item.evidence.finalUrl, resolutionMethod: item.evidence.method, checkedAt: item.evidence.checkedAt,
                mapsEditEventIds: item.evidence.mapsEditEvents.map(event => event.id) }) } });
        return 'APPLIED';
    }, { timeout: 15000 });
}
async function main() {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const verifyOnly = args.includes('--verify');
    const out = path.resolve(args.find(arg => arg.startsWith('--out='))?.slice(6)
        || path.join(__dirname, '../../reports/edited-maps-location-audit-2026-12-01'));
    if (apply && verifyOnly || args.some(arg => !['--apply', '--verify'].includes(arg) && !arg.startsWith('--out='))) {
        throw new Error('Use --out=DIR and either --apply or --verify');
    }
    require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    const planFile = path.join(out, 'repair-plan.json');
    try {
        if (!apply && !verifyOnly) {
            const snapshot = JSON.parse(fs.readFileSync(path.join(out, 'snapshot.json'), 'utf8'));
            const resolutions = fs.readFileSync(path.join(out, 'internal-resolutions.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
            const expected = new Set(snapshot.records.map(row => row.googleLocation?.trim()).filter(Boolean));
            for (const record of resolutions) expected.delete(record.url);
            if (expected.size) throw new Error(`Audit incomplete: ${expected.size} URLs still unchecked`);
            const items = proposals(snapshot, resolutions);
            const prepared = await db.$transaction(async tx => {
                await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
                const polygons = await tx.microMarket.findMany({ select: { id: true, name: true, geometry: true } });
                const rows = await tx.$queryRawUnsafe(`SELECT w.id,w."googleLocation",w.micromarket,w."lastEditedBy",w.status_updated_at,
                    d.latitude,d.longitude FROM "Warehouse" w LEFT JOIN "WarehouseData" d ON d."warehouseId"=w.id WHERE w.id=ANY($1::int[])`, items.map(item => item.id));
                const current = new Map(rows.map(row => [row.id, row]));
                return items.map(item => {
                    const row = current.get(item.id);
                    return { ...item, before: { ...item.before, lastEditedBy: row?.lastEditedBy, statusUpdatedAt: row?.status_updated_at },
                        after: { ...item.after, micromarket: resolveTags(polygons, item.after.latitude, item.after.longitude) },
                        result: unchanged(row, item) ? 'READY' : 'SKIPPED_CHANGED_SINCE_SNAPSHOT' };
                });
            }, { timeout: 30000 });
            const plan = { preparedAt: new Date().toISOString(), snapshotAt: snapshot.snapshotAt, source: SOURCE,
                scope: snapshot.scope, items: prepared };
            fs.writeFileSync(planFile, JSON.stringify(plan, null, 2), { flag: 'wx' });
            csv(path.join(out, 'proposed-corrections.csv'), prepared);
            console.log(JSON.stringify({ mode: 'read-only-plan', proposed: prepared.length,
                ready: prepared.filter(item => item.result === 'READY').length, planFile }));
            return;
        }
        const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
        if (plan.source !== SOURCE || !Array.isArray(plan.items)) throw new Error('Invalid repair plan');
        const results = verifyOnly ? [...new Map(fs.readFileSync(path.join(out, 'repair-results.jsonl'), 'utf8').trim().split('\n')
            .filter(Boolean).map(line => { const item = JSON.parse(line); return [item.auditId, item]; })).values()] : [];
        for (const item of verifyOnly ? [] : plan.items) {
            if (item.result !== 'READY') { results.push(item); continue; }
            const result = await applyRepair(db, item);
            const saved = { ...item, result, appliedAt: new Date().toISOString() };
            results.push(saved);
            fs.appendFileSync(path.join(out, 'repair-results.jsonl'), `${JSON.stringify(saved)}\n`);
        }
        const applied = results.filter(item => ['APPLIED', 'ALREADY_APPLIED'].includes(item.result));
        const verified = await db.$transaction(async tx => {
            await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
            const rows = await tx.$queryRawUnsafe(`SELECT w.id,w."googleLocation",w.micromarket,d.latitude,d.longitude
                FROM "Warehouse" w JOIN "WarehouseData" d ON d."warehouseId"=w.id WHERE w.id=ANY($1::int[])`, applied.map(item => item.id));
            const byId = new Map(rows.map(row => [row.id, row]));
            return applied.map(item => ({ id: item.id, verified: matchesCorrection(byId.get(item.id), item), actual: byId.get(item.id) }));
        });
        const readBack = new Map(verified.filter(item => item.verified).map(item => [item.id, item.actual]));
        csv(path.join(out, 'corrections.csv'), results.map(item => readBack.has(item.id)
            ? { ...item, after: { ...item.after, latitude: readBack.get(item.id).latitude, longitude: readBack.get(item.id).longitude } } : item));
        const summary = { completedAt: new Date().toISOString(), applied: applied.length,
            skipped: results.length - applied.length, verified: verified.filter(item => item.verified).length,
            verification: verified.map(({ id, verified }) => ({ id, verified })) };
        fs.writeFileSync(path.join(out, 'repair-summary.json'), JSON.stringify(summary, null, 2));
        console.log(JSON.stringify(summary));
        if (summary.verified !== summary.applied) process.exitCode = 1;
    } finally { await db.$disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { proposals, unchanged, matchesCorrection, applyRepair };
