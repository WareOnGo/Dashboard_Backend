// Read-only candidate selection: only records with a logged Google Maps URL edit.
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { PrismaClient } = require('@prisma/client');

async function main() {
    const out = path.resolve(process.argv[2] || '../reports/edited-maps-location-audit-2026-12-01');
    fs.mkdirSync(out, { recursive: true });
    const db = new PrismaClient();
    let data;
    try {
        data = await db.$transaction(async tx => {
            await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
            const [metadata] = await tx.$queryRawUnsafe('SELECT now() AS "snapshotAt", current_setting(\'transaction_read_only\') AS "readOnly"');
            const fieldEdits = await tx.$queryRawUnsafe(`SELECT id, "warehouseId"::text AS "recordId", 'WAREHOUSE' AS "recordType",
                "oldValue" AS "from", "newValue" AS "to", "createdAt", 'WarehouseFieldEdit' AS source
                FROM "WarehouseFieldEdit" WHERE "fieldKey" = 'googleLocation' AND "oldValue" IS DISTINCT FROM "newValue"`);
            const logs = await tx.$queryRawUnsafe(`SELECT id, "entityId" AS "recordId",
                CASE WHEN entity = 'warehouse' THEN 'WAREHOUSE' ELSE 'STAGED' END AS "recordType",
                "createdAt", metadata->'changes' AS changes, 'audit_logs' AS source
                FROM audit_logs WHERE action = 'UPDATE' AND entity IN ('warehouse','staged_warehouse')
                AND (metadata->'updatedFields' ? 'googleLocation'
                    OR metadata->'changes' @> '[{"field":"googleLocation"}]'::jsonb)`);
            const events = [...fieldEdits, ...logs.map(log => {
                const change = Array.isArray(log.changes) ? log.changes.find(change => change.field === 'googleLocation') : null;
                const { changes, ...event } = log;
                return { ...event, ...(change ? { from: change.from, to: change.to } : { valuesUnavailable: true }) };
            })].filter(event => event.valuesUnavailable || (event.from ?? '').trim() !== (event.to ?? '').trim());
            const all = await tx.$queryRawUnsafe(`SELECT 'WAREHOUSE' AS "recordType", w.id::text AS id, w.id AS "warehouseId",
                NULL::text AS "reviewStatus", w.visibility, w.city, w.state, w.address, w."googleLocation", d.latitude, d.longitude,
                w.status_updated_at AS "updatedAt", w.micromarket
                FROM "Warehouse" w LEFT JOIN "WarehouseData" d ON d."warehouseId" = w.id
                UNION ALL
                SELECT 'STAGED', s.id::text, s."warehouseId", s."reviewStatus"::text, s.visibility, s.city, s.state, s.address,
                s."googleLocation", s.latitude, s.longitude, s."submittedAt", NULL::text[] FROM "StagedWarehouse" s`);
            const byKey = new Map(all.map(row => [`${row.recordType}:${row.id}`, row]));
            const candidates = new Map();
            const missing = [];
            for (const event of events) {
                if (event.valuesUnavailable) {
                    // Old logs listed every submitted field, including unchanged
                    // values. That is not evidence that the Maps URL changed.
                    missing.push({ ...event, reason: 'field_list_only_not_confirmed_edit' });
                    continue;
                }
                let row = byKey.get(`${event.recordType}:${event.recordId}`);
                if (row?.recordType === 'STAGED' && row.reviewStatus === 'APPROVED' && row.warehouseId) {
                    row = byKey.get(`WAREHOUSE:${row.warehouseId}`);
                }
                if (!row || row.recordType === 'STAGED' && row.reviewStatus !== 'PENDING') {
                    missing.push({ ...event, reason: row ? 'not_pending' : 'record_no_longer_exists' });
                    continue;
                }
                const key = `${row.recordType}:${row.id}`;
                if (!candidates.has(key)) candidates.set(key, { ...row, mapsEditEvents: [] });
                candidates.get(key).mapsEditEvents.push(event);
            }
            const records = [...candidates.values()].sort((a, b) => a.recordType.localeCompare(b.recordType) || Number(a.id) - Number(b.id));
            return { ...metadata, scope: 'Only records with confirmed before/after Google Maps URL changes in WarehouseFieldEdit or audit_logs; field-list-only logs excluded; approved staged edits follow their promoted warehouse.',
                auditEventCount: events.length, records, skippedEvents: missing };
        }, { timeout: 30000, isolationLevel: 'RepeatableRead' });
    } finally { await db.$disconnect(); }
    fs.writeFileSync(path.join(out, 'snapshot.json'), JSON.stringify(data, null, 2), { flag: 'wx' });
    console.log(JSON.stringify({ snapshotAt: data.snapshotAt, readOnly: data.readOnly, auditEvents: data.auditEventCount,
        records: data.records.length, warehouseRecords: data.records.filter(row => row.recordType === 'WAREHOUSE').length,
        stagedRecords: data.records.filter(row => row.recordType === 'STAGED').length, skippedEvents: data.skippedEvents.length }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
