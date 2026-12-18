const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');
const { hash, fail } = require('./common');
const { exclusion } = require('./eligibility');
const insensitiveExact = require('../utils/insensitiveExact');
const warehouseReviewRevision = require('../utils/warehouseReviewRevision');
const { stages, eligibleSnapshot, effectiveStage, stageSql, senderSql, manualSenderSql, idSetSql } = require('./queueFilters');
const { MODEL } = require('./modelConfig');
const eligibilityFields = { id: true, warehouseType: true, isBroker: true, warehouseOwnerType: true };
const operationId = value => { const h = hash(value); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const blankSummary = () => ({ sent: [], already_in_review: [], already_reviewed: [], not_peb: [], broker: [], not_found: [] });
// Preserve PostgreSQL's full timestamp precision. JavaScript dates alone cannot
// distinguish two review stamps recorded within the same millisecond.
const stampVersion = Prisma.sql`md5(jsonb_build_array(extract(epoch FROM "reviewedAt"),actor)::text)`;
class QaOperations {
  constructor(service) { this.service = service; }
  native() {
    if (this.service.handoffMode !== 'field-review') fail(503, 'QA_NATIVE_REQUIRED', 'This action requires the warehouse review database.');
  }
  async options(accessWhere = {}) {
    this.native();
    return this.service.source.read(async db => {
      // A batch may contain several uploaders. Only suggest its sender when at
      // least one warehouse in the batch is visible to this reviewer.
      const owner = accessWhere.uploadedBy;
      const ownedIds = owner
        ? Prisma.sql`SELECT id FROM "Warehouse" WHERE "uploadedBy" ILIKE ${owner.equals}`
        : null;
      const [people, sources, senders] = await Promise.all([
        db.verifiedNumber.findMany({ where: { is_active: true, ...(owner ? { email: owner } : {}) }, select: { name: true, email: true } }),
        db.warehouse.findMany({ where: accessWhere, select: { uploadedBy: true, city: true, micromarket: true }, distinct: ['uploadedBy', 'city', 'micromarket'] }),
        db.$queryRaw`SELECT DISTINCT ON (email) email,name FROM (
          SELECT lower(btrim(actor->>'email')) AS email,actor->>'name' AS name,"createdAt",id FROM "WarehouseQaRun"
          ${ownedIds ? Prisma.sql`WHERE id IN (SELECT "runId" FROM "WarehouseQaItem" WHERE "warehouseId" IN (${ownedIds}))` : Prisma.empty}
          UNION ALL SELECT lower(btrim("createdBy")),NULL::text,"createdAt",id FROM "WarehouseFieldReview"
          ${ownedIds ? Prisma.sql`WHERE "warehouseId" IN (${ownedIds})` : Prisma.empty}
        ) senders WHERE coalesce(email,'')<>'' ORDER BY email,"createdAt" DESC,id DESC`
      ]);
      const peopleByEmail = new Map(people.filter(p => p.email).map(p => [p.email.toLowerCase(), p]));
      const knownNames = new Set(people.map(p => p.name));
      const employees = new Map([...peopleByEmail].map(([email, person]) => [email, { value: person.email, label: `${person.name} (${person.email})` }]));
      for (const row of sources) if (row.uploadedBy && !employees.has(row.uploadedBy.toLowerCase()) && !knownNames.has(row.uploadedBy))
        employees.set(row.uploadedBy.toLowerCase(), { value: row.uploadedBy, label: row.uploadedBy });
      return { employees: [...employees.values()].sort((a, b) => a.label.localeCompare(b.label)),
        cities: [...new Set(sources.map(r => r.city).filter(Boolean))].sort(),
        micromarkets: [...new Set(sources.flatMap(r => r.micromarket || []))].sort(),
        senders: [{ value: 'auto', label: 'Auto' }, ...senders.map(p => ({
          value: p.email, label: p.name || peopleByEmail.get(p.email)?.name || p.email
        }))] };
    });
  }
  async counts(filters, accessWhere = {}) {
    this.native();
    const base = { ...filters, reviewStage: undefined };
    const ids = await this.service.source.matchingIds(base, { accessWhere });
    if (!ids.length) return Object.fromEntries(stages.map(stage => [stage, 0]));
    const db = this.service.repository.db;
    // Bind the inventory as one value and aggregate in PostgreSQL. This avoids
    // the 32,767-parameter ceiling and transporting every evaluation's JSON.
    const selectedIds = idSetSql(ids);
    const [ai, manual] = await Promise.all([
      db.$queryRaw(Prisma.sql`SELECT stage,count(DISTINCT "warehouseId")::int AS count FROM (
        SELECT i."warehouseId",${stageSql(Prisma.sql`i.result`)} AS stage FROM "WarehouseQaItem" i JOIN "WarehouseQaRun" r ON r.id=i."runId"
        WHERE i."warehouseId" IN (${selectedIds}) AND i.result IS NOT NULL AND ${eligibleSnapshot(Prisma.sql`i.snapshot`)}
        ${filters.sentBy ? Prisma.sql`AND (${senderSql(filters.sentBy, Prisma.sql`r.actor`)})` : Prisma.empty}
        ) matched GROUP BY stage`),
      db.$queryRaw(Prisma.sql`SELECT stage,count(DISTINCT "warehouseId")::int AS count FROM (
        SELECT r."warehouseId",CASE WHEN r."closedAt" IS NOT NULL THEN 'previous'
        WHEN EXISTS (SELECT 1 FROM "WarehouseFieldFlag" f WHERE f."reviewId"=r.id AND f.status='AWAITING_ADMIN') THEN 'verify'
        ELSE 'employee' END AS stage FROM "WarehouseFieldReview" r WHERE r."warehouseId" IN (${selectedIds})
        ${filters.sentBy ? Prisma.sql`AND (${manualSenderSql(filters.sentBy, Prisma.sql`r."createdBy"`)})` : Prisma.empty}
        ) matched GROUP BY stage`)
    ]);
    const counts = Object.fromEntries(stages.map(stage => [stage, 0]));
    for (const item of [...ai, ...manual]) if (Object.hasOwn(counts, item.stage)) counts[item.stage] = item.count;
    return counts;
  }
  async preview(filters, user) {
    this.native();
    const ids = await this.service.source.matchingIds(filters, { limit: 10001 });
    if (ids.length > 10000) fail(413, 'QA_BULK_TOO_LARGE', 'More than 10,000 warehouses match. Narrow the filters or dates.');
    const summary = blankSummary();
    if (ids.length) {
      const [rows, seen] = await Promise.all([
        // Avoid constructing and hashing thousands of complete QA snapshots
        // for a count. Admission reloads current evidence in batches of 100.
        this.service.source.read(db => db.warehouse.findMany({ where: { id: { in: ids } }, select: eligibilityFields })),
        this.service.repository.db.$queryRaw(Prisma.sql`SELECT DISTINCT "warehouseId" FROM "WarehouseQaItem" WHERE "warehouseId" IN (${Prisma.join(ids)}) AND status<>'SKIPPED'`)
      ]);
      const active = await this.service.repository.activeItems(ids, require('./execution').executionHash, { nativeHandoff: true });
      const pending = new Set(active.map(r => r.warehouseId)), reviewed = new Set(seen.map(r => r.warehouseId));
      const found = new Map(rows.map(fields => [fields.id, exclusion({ fields })]));
      for (const id of ids) {
        const reason = found.get(id);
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
    if (saved?.response) return { ...saved.response, replayed: true };
    const summary = Object.fromEntries(Object.entries(preview.summary).map(([reason, ids]) => [reason, reason === 'sent' ? [] : [...ids]]));
    const runs = [];
    for (let offset = 0; offset < preview.summary.sent.length; offset += 100) {
      const result = await this.service.create({ request_id: operationId([body.request_id, body.preview_id, offset]),
        warehouse_ids: preview.summary.sent.slice(offset, offset + 100), mode: 'BACKFILL', model: MODEL }, user, { unreviewedOnly: true });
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
      const warehouses = await db.warehouse.findMany({ where, select: eligibilityFields });
      if (!warehouses.length) return [];
      const permitted = warehouses.map(w => w.id);
      const [items, stamps] = await Promise.all([
        db.$queryRaw(Prisma.sql`SELECT DISTINCT ON ("warehouseId") "warehouseId","runId",status,result FROM "WarehouseQaItem"
          WHERE "warehouseId" IN (${Prisma.join(permitted)}) AND ${eligibleSnapshot()}
          ORDER BY "warehouseId","createdAt" DESC,"runId" DESC`),
        db.$queryRaw(Prisma.sql`SELECT "warehouseId" AS id,actor,"reviewedAt",${stampVersion} AS version FROM "WarehouseReviewStamp"
          WHERE "warehouseId" IN (${Prisma.join(permitted)}) AND "invalidatedAt" IS NULL`)
      ]);
      const itemsById = new Map(items.map(item => [item.warehouseId, item]));
      const stampsById = new Map(stamps.map(stamp => [stamp.id, stamp]));
      return warehouses.map(w => {
        const item = itemsById.get(w.id), stamp = stampsById.get(w.id);
        const row = item?.result;
        // Versions also advance on failed-run retries. Only an actual admin
        // decision on a completed evaluation makes an outcome uploader-visible.
        const adjudicated = row && item.status === 'COMPLETED' && row.coverage.ai_status === 'COMPLETED' &&
          (row.candidates.length ? row.candidates.every(c => ['APPROVED', 'REJECTED'].includes(c.decision))
            : row.bulk_approval?.at || ['ASSIGNED', 'ASSIGNED_LOCAL', 'DISMISSED'].includes(row.stage));
        const visible = row && (user.isAdmin || adjudicated);
        return { warehouse_id: w.id, ...(user.isAdmin ? { exclusion: exclusion({ fields: w }) } : {}),
          reviewed: stamp?.reviewedAt ? { by: stamp.actor.name || stamp.actor.email, at: stamp.reviewedAt,
            ...(user.isAdmin ? { version: stamp.version } : {}) } : null,
          ...(visible ? { review: { run_id: item.runId, stage: effectiveStage(row), flag_count: row.candidates.length,
            approved: row.candidates.filter(c => c.decision === 'APPROVED').length, rejected: row.candidates.filter(c => c.decision === 'REJECTED').length } } : {}),
          ...(user.isAdmin && item ? { pending: ['QUEUED', 'RUNNING'].includes(item.status), run_id: item.runId } : {}) };
      });
    });
  }
  async stamp(id, body, user) {
    this.native();
    return this.service.repository.transaction(async repo => {
      const [warehouse] = await repo.db.$queryRaw`SELECT id FROM "Warehouse" WHERE id=${id} FOR UPDATE`;
      if (!warehouse) fail(404, 'QA_WAREHOUSE_NOT_FOUND', 'Warehouse not found.');
      // A nested edit already owns this row and its trigger needs our parent
      // lock. Fail fast on contention instead of creating a circular wait.
      try {
        await repo.db.$queryRaw`SELECT id FROM "WarehouseData" WHERE "warehouseId"=${id} FOR SHARE NOWAIT`;
      } catch (error) {
        if (error.meta?.code !== '55P03') throw error;
        fail(409, 'QA_SOURCE_CHANGED', 'This warehouse is being edited. Refresh before marking Reviewed.');
      }
      const current = await repo.db.warehouse.findUnique({ where: { id }, include: { WarehouseData: true } });
      const revision = warehouseReviewRevision(current);
      if (revision !== body.expected_revision) fail(409, 'QA_SOURCE_CHANGED', 'The warehouse changed. Refresh and check its details before marking Reviewed.');
      const actor = require('./service').actorFor(user);
      const [stamp] = await repo.db.$queryRaw`INSERT INTO "WarehouseReviewStamp" ("warehouseId",actor,"reviewedAt","invalidatedAt")
        VALUES (${id},${JSON.stringify(actor)}::jsonb,now(),NULL) ON CONFLICT ("warehouseId") DO UPDATE
        SET actor=excluded.actor,"reviewedAt"=excluded."reviewedAt","invalidatedAt"=NULL RETURNING *,${stampVersion} AS version`;
      await repo.db.$executeRaw`INSERT INTO "WarehouseReviewStampEvent" (id,"warehouseId",actor,revision,"reviewedAt")
        VALUES (${randomUUID()},${id},${JSON.stringify(actor)}::jsonb,${revision},${stamp.reviewedAt})`;
      return { by: actor.name, at: stamp.reviewedAt, version: stamp.version };
    });
  }
  async clearStamp(id, body, user) {
    this.native();
    return this.service.repository.transaction(async repo => {
      // Use the same parent lock as stamping and edit invalidation. A stale tab
      // must never clear a review recorded by someone else in the meantime.
      const [warehouse] = await repo.db.$queryRaw`SELECT id FROM "Warehouse" WHERE id=${id} FOR UPDATE`;
      if (!warehouse) fail(404, 'QA_WAREHOUSE_NOT_FOUND', 'Warehouse not found.');
      const [stamp] = await repo.db.$queryRaw`SELECT actor,"reviewedAt",${stampVersion} AS version
        FROM "WarehouseReviewStamp" WHERE "warehouseId"=${id} AND "invalidatedAt" IS NULL FOR UPDATE`;
      if (!stamp) return { reviewed: null };
      if (stamp.version !== body.expected_version)
        fail(409, 'QA_REVIEW_CHANGED', 'Review status changed. Refresh before marking Not reviewed.');
      await repo.db.$executeRaw`UPDATE "WarehouseReviewStamp" SET "invalidatedAt"=now() WHERE "warehouseId"=${id}`;
      const actor = require('./service').actorFor(user);
      await repo.db.auditLog.create({ data: {
        action: 'REVIEW_STAMP_CLEARED', entity: 'WarehouseReviewStamp', entityId: String(id),
        userEmail: actor.email, userName: actor.name,
        metadata: { previousReviewer: stamp.actor, reviewedAt: stamp.reviewedAt.toISOString(), version: stamp.version },
      } });
      return { reviewed: null };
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
