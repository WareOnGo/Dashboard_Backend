#!/usr/bin/env node
// Read-only: exports a database snapshot and reports cached internal-utility results.
// There is deliberately no apply/backfill mode.
const fs = require('node:fs');
const path = require('node:path');

const pointValid = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
const mapsLink = (lat, lng) => pointValid(lat, lng)
    ? `https://www.google.com/maps/search/?api=1&query=${lat},${lng}` : '';
function distanceMetres(lat1, lng1, lat2, lng2) {
    const rad = value => value * Math.PI / 180;
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
        + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
    return 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
}
function classify(row, result, thresholdMetres) {
    if (!row.googleLocation?.trim()) return { status: 'NO_MAPS_URL', distance_metres: null };
    if (result.error || !pointValid(result.latitude, result.longitude)) return { status: 'UNRESOLVED', distance_metres: null };
    if (row.latitude == null || row.longitude == null) return { status: 'MISSING_COORDINATES', distance_metres: null };
    if (!pointValid(row.latitude, row.longitude)) return { status: 'INVALID_COORDINATES', distance_metres: null };
    const distance = distanceMetres(row.latitude, row.longitude, result.latitude, result.longitude);
    return { status: distance > thresholdMetres ? 'MISMATCH' : 'MATCH', distance_metres: distance };
}
function csvCell(value) {
    let text = value == null ? '' : String(value);
    // Preserve numeric coordinates, but keep free text inert in spreadsheets.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
}
const columns = ['record_type', 'record_id', 'warehouse_id', 'review_status', 'visibility', 'city', 'state', 'address',
    'google_location', 'stored_latitude', 'stored_longitude', 'resolved_latitude', 'resolved_longitude',
    'distance_metres', 'status', 'stored_alternative_link', 'resolved_alternative_link', 'resolution_error',
    'last_maps_edit_at', 'maps_edit_event_count', 'record_updated_at', 'snapshot_at', 'checked_at'];
function writeCsv(file, rows) {
    fs.writeFileSync(file, `${columns.join(',')}\r\n${rows.map(row => columns.map(key => csvCell(row[key])).join(',')).join('\r\n')}${rows.length ? '\r\n' : ''}`);
}
async function snapshot() {
    require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
    const { PrismaClient } = require('@prisma/client');
    const db = new PrismaClient();
    try {
        return await db.$transaction(async tx => {
            await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
            const [metadata] = await tx.$queryRawUnsafe('SELECT now() AS "snapshotAt", current_setting(\'transaction_read_only\') AS "readOnly"');
            const records = await tx.$queryRawUnsafe(`
                SELECT 'WAREHOUSE' AS "recordType", w.id::text AS id, w.id AS "warehouseId",
                    NULL::text AS "reviewStatus", w.visibility, w.city, w.state, w.address,
                    w."googleLocation", d.latitude, d.longitude, w.status_updated_at AS "updatedAt"
                FROM "Warehouse" w LEFT JOIN "WarehouseData" d ON d."warehouseId" = w.id
                UNION ALL
                SELECT 'STAGED', s.id::text, s."warehouseId", s."reviewStatus"::text, s.visibility,
                    s.city, s.state, s.address, s."googleLocation", s.latitude, s.longitude, s."submittedAt"
                FROM "StagedWarehouse" s WHERE s."reviewStatus" = 'PENDING'
                ORDER BY "recordType", id`);
            return { ...metadata, records };
        }, { timeout: 30000, isolationLevel: 'RepeatableRead' });
    } finally { await db.$disconnect(); }
}
async function main() {
    const args = process.argv.slice(2);
    const arg = key => args.find(value => value.startsWith(`--${key}=`))?.slice(key.length + 3);
    if (args.some(value => !/^--(out|input|threshold-metres)=/.test(value) && !['--snapshot-only', '--report-only'].includes(value))) {
        throw new Error('Supported options: --out=DIR --input=SNAPSHOT --threshold-metres=1 --snapshot-only --report-only');
    }
    const out = path.resolve(arg('out') || path.join(__dirname, '../../reports/maps-location-audit-2026-12-01'));
    const thresholdMetres = Number(arg('threshold-metres') || 1);
    if (!Number.isFinite(thresholdMetres) || thresholdMetres < 0) {
        throw new Error('Invalid threshold.');
    }
    fs.mkdirSync(out, { recursive: true });
    const data = arg('input') ? JSON.parse(fs.readFileSync(arg('input'), 'utf8')) : await snapshot();
    if (!arg('input')) fs.writeFileSync(path.join(out, 'snapshot.json'), JSON.stringify(data, null, 2), { flag: 'wx' });
    console.log(JSON.stringify({ snapshotAt: data.snapshotAt, readOnly: data.readOnly, records: data.records.length }));
    if (args.includes('--snapshot-only')) return;
    const urls = [...new Set(data.records.map(row => row.googleLocation?.trim()).filter(Boolean))];
    const cacheFile = path.join(out, 'resolutions.jsonl');
    const cache = new Map(fs.existsSync(cacheFile)
        ? fs.readFileSync(cacheFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { const item = JSON.parse(line); return [item.url, item]; }) : []);
    const pending = urls.filter(url => !cache.has(url));
    if (pending.length) throw new Error(`Audit incomplete: run auditEditedMapsInternal.mjs for ${pending.length} unchecked URLs first.`);
    const rows = data.records.map(row => {
        const result = cache.get(row.googleLocation?.trim()) || {};
        const verdict = classify(row, result, thresholdMetres);
        return { record_type: row.recordType, record_id: row.id, warehouse_id: row.warehouseId,
            review_status: row.reviewStatus, visibility: row.visibility, city: row.city, state: row.state, address: row.address,
            google_location: row.googleLocation, stored_latitude: row.latitude, stored_longitude: row.longitude,
            resolved_latitude: result.latitude, resolved_longitude: result.longitude,
            distance_metres: verdict.distance_metres == null ? null : Number(verdict.distance_metres.toFixed(3)),
            status: verdict.status, stored_alternative_link: mapsLink(row.latitude, row.longitude),
            resolved_alternative_link: mapsLink(result.latitude, result.longitude), resolution_error: result.error,
            last_maps_edit_at: row.mapsEditEvents?.map(event => event.createdAt).sort().at(-1),
            maps_edit_event_count: row.mapsEditEvents?.length,
            record_updated_at: row.updatedAt, snapshot_at: data.snapshotAt, checked_at: result.checkedAt };
    });
    rows.sort((a, b) => (b.distance_metres ?? -1) - (a.distance_metres ?? -1));
    writeCsv(path.join(out, 'mismatches.csv'), rows.filter(row => row.status === 'MISMATCH'));
    writeCsv(path.join(out, 'missing-or-invalid-coordinates.csv'), rows.filter(row => ['MISSING_COORDINATES', 'INVALID_COORDINATES'].includes(row.status)));
    writeCsv(path.join(out, 'unresolved.csv'), rows.filter(row => ['UNRESOLVED', 'NO_MAPS_URL'].includes(row.status)));
    writeCsv(path.join(out, 'all-records.csv'), rows);
    const counts = {};
    for (const row of rows) { const bucket = counts[row.record_type] ||= {}; bucket[row.status] = (bucket[row.status] || 0) + 1; }
    const summary = { snapshotAt: data.snapshotAt, completedAt: new Date().toISOString(), readOnly: data.readOnly,
        scope: data.scope || 'All master warehouses and PENDING staged submissions; approved staging snapshots excluded.',
        thresholdMetres, records: rows.length, uniqueUrls: urls.length, counts,
        note: 'Mismatch means distance greater than threshold from an unambiguous URL pin. Viewport-only, unsupported and failed links are unresolved, not asserted mismatches. No database updates were made.' };
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { classify, distanceMetres, csvCell };
