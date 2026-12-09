const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { hash, fail } = require('./common');
const { exclusion } = require('./eligibility');
const insensitiveExact = require('../utils/insensitiveExact');
const { stages, effectiveStage, senderSql } = require('./queueFilters');
const operationId = value => { const h = hash(value); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const blankSummary = () => ({ sent: [], already_in_review: [], already_reviewed: [], not_peb: [], broker: [], not_found: [] });
const fingerprint = Prisma.sql`md5(to_jsonb(w)::text || coalesce((SELECT to_jsonb(d)::text FROM "WarehouseData" d WHERE d."warehouseId"=w.id),''))`;
class QaOperations {
  constructor(service) { this.service = service; }
  native() {
    if (this.service.handoffMode !== 'field-review') fail(503, 'QA_NATIVE_REQUIRED', 'This action requires the warehouse review database.');
  }
  async options() {
    this.native();
    return this.service.source.read(async db => {
      const [people, sources, senders] = await Promise.all([
        db.verifiedNumber.findMany({ where: { is_active: true }, select: { id: true, name: true, email: true } }),
        db.warehouse.findMany({ select: { uploadedBy: true, city: true, micromarket: true }, distinct: ['uploadedBy', 'city', 'micromarket'] }),
        db.$queryRaw`SELECT DISTINCT ON (lower(btrim(actor->>'email'))) actor->>'email' AS email, actor->>'name' AS name FROM "WarehouseQaRun" WHERE coalesce(btrim(actor->>'email'),'')<>'' ORDER BY lower(btrim(actor->>'email')),"createdAt" DESC,id DESC`
      ]);
      const employees = new Map(people.filter(p => p.email).map(p => [p.email.toLowerCase(), { value: p.email, label: `${p.name} (${p.email})` }]));
      for (const row of sources) if (row.uploadedBy && !employees.has(row.uploadedBy.toLowerCase()) && !people.some(p => p.name === row.uploadedBy))
        employees.set(row.uploadedBy.toLowerCase(), { value: row.uploadedBy, label: row.uploadedBy });
      return { employees: [...employees.values()].sort((a, b) => a.label.localeCompare(b.label)),
        cities: [...new Set(sources.map(r => r.city).filter(Boolean))].sort(),
        micromarkets: [...new Set(sources.flatMap(r => r.micromarket || []))].sort(),
        senders: [{ value: 'auto', label: 'Auto' }, ...[...new Map(senders.map(p => [p.email.toLowerCase(), { value: p.email.toLowerCase(), label: p.name || p.email }])).values()]] };
    });
  }
  async counts(filters) {
    this.native();
    const base = { ...filters, reviewStage: undefined };
    const ids = await this.service.source.matchingIds(base);
    if (!ids.length) return Object.fromEntries(stages.map(stage => [stage, 0]));
    const db = this.service.repository.db;
    const [ai, manual] = await Promise.all([
      db.$queryRaw(Prisma.sql`SELECT i."warehouseId",i.result FROM "WarehouseQaItem" i JOIN "WarehouseQaRun" r ON r.id=i."runId"
        WHERE i."warehouseId" IN (${Prisma.join(ids)}) AND i.result IS NOT NULL AND i.result->>'stage'<>'SUPERSEDED'
        ${filters.sentBy ? Prisma.sql`AND (${senderSql(filters.sentBy, Prisma.sql`r.actor`)})` : Prisma.empty}`),
      db.$queryRaw(Prisma.sql`SELECT DISTINCT r."warehouseId",CASE WHEN r."closedAt" IS NOT NULL THEN 'previous'
        WHEN EXISTS (SELECT 1 FROM "WarehouseFieldFlag" f WHERE f."reviewId"=r.id AND f.status='AWAITING_ADMIN') THEN 'verify'
        ELSE 'employee' END AS stage FROM "WarehouseFieldReview" r WHERE r."warehouseId" IN (${Prisma.join(ids)})`)
    ]);
    const buckets = Object.fromEntries(stages.map(stage => [stage, new Set()]));
    for (const item of ai) if (!exclusion(item.result)) buckets[effectiveStage(item.result)]?.add(item.warehouseId);
    for (const item of manual) buckets[item.stage].add(item.warehouseId);
    return Object.fromEntries(stages.map(stage => [stage, buckets[stage].size]));
  }
  async preview(filters, user) {
    this.native();
    const ids = await this.service.source.matchingIds(filters, { limit: 10001 });
    if (ids.length > 10000) fail(413, 'QA_BULK_TOO_LARGE', 'More than 10,000 warehouses match. Narrow the filters or dates.');
    const summary = blankSummary();
    if (ids.length) {
      const [rows, seen] = await Promise.all([
        this.service.source.load(ids, 'BACKFILL', { allowMissing: true }),
        this.service.repository.db.$queryRaw(Prisma.sql`SELECT DISTINCT "warehouseId" FROM "WarehouseQaItem" WHERE "warehouseId" IN (${Prisma.join(ids)}) AND status<>'SKIPPED'`)
      ]);
      const active = await this.service.repository.activeItems(ids, require('./execution').executionHash, { nativeHandoff: true });
      const pending = new Set(active.map(r => r.warehouseId)), reviewed = new Set(seen.map(r => r.warehouseId));
      const found = new Map(rows.map(r => [r.warehouse_id, r]));
      for (const id of ids) {
        const reason = found.has(id) ? exclusion(found.get(id)) : null;
        const key = !found.has(id) ? 'not_found' : reason === 'SKIPPED_BROKER' ? 'broker' : reason ? 'not_peb' : pending.has(id) ? 'already_in_review' : reviewed.has(id) ? 'already_reviewed' : 'sent';
        summary[key].push(id);
      }
    }
    const preview_id = randomUUID();
    await this.service.repository.putCache('bulk-preview:' + preview_id, { actor: String(user.id || user.email), summary, filters, expires: Date.now() + 15 * 60000 });
    return { preview_id, count: summary.sent.length, matched: ids.length, summary };
  }
  async send(body, user) {
    this.native();
    const preview = await this.service.repository.cache('bulk-preview:' + body.preview_id);
    if (!preview || preview.actor !== String(user.id || user.email)) fail(404, 'QA_PREVIEW_NOT_FOUND', 'Preview this selection again.');
    // Existing child runs remain replayable after a lost response. A new send
    // always needs an unexpired preview and its confirmed count.
    const key = 'bulk-send:' + body.request_id;
    const requestHash = hash({ body, actor: String(user.id || user.email) });
    const saved = await this.service.repository.transaction(async repo => {
      await repo.lock(key);
      const prior = await repo.cache(key);
      if (prior && prior.requestHash !== requestHash) fail(409, 'QA_IDEMPOTENCY_CONFLICT', 'This request ID belongs to another selection.');
      if (!prior) {
        if (preview.expires < Date.now()) fail(409, 'QA_PREVIEW_EXPIRED', 'The preview expired. Preview the selection again.');
        if (body.confirmed_count !== preview.summary.sent.length) fail(409, 'QA_COUNT_CHANGED', 'Confirm the count from the current preview.');
        await repo.putCache(key, { requestHash });
      }
      return prior;
    });
    if (saved && saved.requestHash !== requestHash) fail(409, 'QA_IDEMPOTENCY_CONFLICT', 'This request ID belongs to another selection.');
    if (saved?.response) return { ...saved.response, replayed: true };
    if (!saved && preview.expires < Date.now()) fail(409, 'QA_PREVIEW_EXPIRED', 'The preview expired. Preview the selection again.');
    if (body.confirmed_count !== preview.summary.sent.length) fail(409, 'QA_COUNT_CHANGED', 'Confirm the count from the current preview.');
    const summary = { ...preview.summary, sent: [] }, runs = [];
    for (let offset = 0; offset < preview.summary.sent.length; offset += 100) {
      const result = await this.service.create({ request_id: operationId([body.request_id, body.preview_id, offset]),
        warehouse_ids: preview.summary.sent.slice(offset, offset + 100), mode: 'BACKFILL', model: 'gpt-6.2-sol' }, user, { unreviewedOnly: true });
      runs.push(result.id);
      for (const [reason, ids] of Object.entries(result.summary)) summary[reason].push(...ids);
    }
    const response = { runs, queued: summary.sent.length, skipped: Object.entries(summary).filter(([k]) => k !== 'sent').reduce((sum, [, ids]) => sum + ids.length, 0), summary };
    await this.service.repository.setCache(key, { requestHash, response });
    return response;
  }
  async summaries(ids, user) {
    this.native();
    // Non-admins can see only adjudicated results on their own entries, even
    // when they have permission to view every warehouse.
    return this.service.source.read(async db => {
      const where = { id: { in: ids }, ...(!user.isAdmin ? { uploadedBy: insensitiveExact(user.email || '') } : {}) };
      const warehouses = await db.warehouse.findMany({ where, select: { id: true, warehouseType: true, isBroker: true, warehouseOwnerType: true } });
      if (!warehouses.length) return [];
      const permitted = warehouses.map(w => w.id);
      const [items, stamps] = await Promise.all([
        db.$queryRaw(Prisma.sql`SELECT DISTINCT ON ("warehouseId") * FROM "WarehouseQaItem"
          WHERE "warehouseId" IN (${Prisma.join(permitted)}) ORDER BY "warehouseId","createdAt" DESC,"runId" DESC`),
        db.$queryRaw(Prisma.sql`SELECT w.id,${fingerprint} AS revision,s.actor,s."reviewedAt" FROM "Warehouse" w
          LEFT JOIN "WarehouseReviewStamp" s ON s."warehouseId"=w.id AND s."invalidatedAt" IS NULL WHERE w.id IN (${Prisma.join(permitted)})`)
      ]);
      return warehouses.map(w => {
        const item = items.find(i => i.warehouseId === w.id), stamp = stamps.find(s => s.id === w.id);
        const row = item?.result;
        const visible = row && (user.isAdmin || row.candidates.every(c => c.decision !== 'PENDING') && row.version > 0);
        return { warehouse_id: w.id, ...(user.isAdmin ? { revision: stamp?.revision, exclusion: exclusion({ fields: w }) } : {}),
          reviewed: stamp?.reviewedAt ? { by: stamp.actor.name || stamp.actor.email, at: stamp.reviewedAt } : null,
          ...(visible ? { review: { run_id: item.runId, stage: effectiveStage(row), flag_count: row.candidates.length,
            approved: row.candidates.filter(c => c.decision === 'APPROVED').length, rejected: row.candidates.filter(c => c.decision === 'REJECTED').length } } : {}),
          ...(user.isAdmin && item && !row ? { pending: ['QUEUED', 'RUNNING'].includes(item.status), run_id: item.runId } : {}) };
      });
    });
  }
  async stamp(id, body, user) {
    this.native();
    return this.service.repository.transaction(async repo => {
      const [warehouse] = await repo.db.$queryRaw`SELECT id FROM "Warehouse" WHERE id=${id} FOR UPDATE`;
      if (!warehouse) fail(404, 'QA_WAREHOUSE_NOT_FOUND', 'Warehouse not found.');
      await repo.db.$queryRaw`SELECT id FROM "WarehouseData" WHERE "warehouseId"=${id} FOR SHARE`;
      const [current] = await repo.db.$queryRaw(Prisma.sql`SELECT ${fingerprint} AS revision FROM "Warehouse" w WHERE w.id=${id}`);
      if (current.revision !== body.expected_revision) fail(409, 'QA_SOURCE_CHANGED', 'The warehouse changed. Refresh and check its details before marking Reviewed.');
      const actor = require('./service').actorFor(user);
      const [stamp] = await repo.db.$queryRaw`INSERT INTO "WarehouseReviewStamp" ("warehouseId",actor,"reviewedAt","invalidatedAt")
        VALUES (${id},${JSON.stringify(actor)}::jsonb,now(),NULL) ON CONFLICT ("warehouseId") DO UPDATE
        SET actor=excluded.actor,"reviewedAt"=excluded."reviewedAt","invalidatedAt"=NULL RETURNING *`;
      await repo.db.$executeRaw`INSERT INTO "WarehouseReviewStampEvent" (id,"warehouseId",actor,revision,"reviewedAt")
        VALUES (${randomUUID()},${id},${JSON.stringify(actor)}::jsonb,${current.revision},${stamp.reviewedAt})`;
      return { by: actor.name, at: stamp.reviewedAt };
    });
  }
  async resolve(body, user) {
    const succeeded = [], failed = [];
    for (const item of body.items) {
      try {
        await this.service.mutate(item.run_id, item.warehouse_id, body.action, {
          request_id: operationId([body.request_id, item.run_id, item.warehouse_id]), expected_version: item.expected_version,
          note: body.note, ...(body.action === 'dismiss' ? { reason: body.reason } : {})
        }, user);
        succeeded.push(item.warehouse_id);
      } catch (error) {
        if (!error.status) throw error;
        failed.push({ warehouse_id: item.warehouse_id, code: error.code, message: error.message });
      }
    }
    return { succeeded, failed };
  }
}
module.exports = { QaOperations, operationId };
