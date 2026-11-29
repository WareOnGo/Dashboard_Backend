// Close explicitly selected orphaned review tasks without deleting evidence.
// Dry-run by default; never scans into an unbounded production update.
const { randomUUID } = require('node:crypto');
const { Prisma, PrismaClient } = require('@prisma/client');
const { isAdmin } = require('../src/utils/admin');
const { deletedSourceResult } = require('../src/warehouseQa/sourceDeletion');

const activeStatuses = ['NEEDS_RESPONSE', 'AWAITING_ADMIN', 'CHANGES_REQUESTED'];
const reason = 'Warehouse was deleted; removed from the review queue.';

async function cleanup(db, { warehouseIds, actorEmail, runBy, apply = false }) {
  if (!Array.isArray(warehouseIds) || !warehouseIds.length || warehouseIds.length > 100 ||
      warehouseIds.some(id => !Number.isInteger(id) || id <= 0 || id > 2147483647) ||
      new Set(warehouseIds).size !== warehouseIds.length || !actorEmail?.trim() || !runBy?.trim()) {
    throw new Error('INVALID_CLEANUP_SCOPE');
  }
  return db.$transaction(async tx => {
    if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL lock_timeout='5s'`;
    const people = await tx.verifiedNumber.findMany({
      where: { email: { equals: actorEmail.trim(), mode: 'insensitive' }, is_active: true },
      select: { id: true, name: true, email: true, adminAccess: true }
    });
    if (people.length !== 1 || !(people[0].adminAccess || isAdmin(people[0].email)))
      throw new Error('ACTIVE_ADMIN_REQUIRED');
    const actor = people[0];
    const batchId = randomUUID();
    const changed = [];
    for (const warehouseId of [...warehouseIds].sort((a, b) => a - b)) {
      if (apply) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'qa-admission:' + warehouseId},0))::text`;
      if (await tx.warehouse.findUnique({ where: { id: warehouseId }, select: { id: true } }))
        throw new Error('WAREHOUSE_STILL_EXISTS');
      const deletion = await tx.auditLog.findFirst({
        where: { entity: 'warehouse', action: 'DELETE', entityId: String(warehouseId) },
        orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true }
      });
      if (!deletion) throw new Error('DELETION_AUDIT_REQUIRED');
      if (apply) await tx.$queryRaw`SELECT id FROM "WarehouseFieldReview"
        WHERE "warehouseId"=${warehouseId} FOR UPDATE`;
      const reviews = await tx.warehouseFieldReview.findMany({
        where: { warehouseId, closedAt: null }, include: { flags: true }, orderBy: { id: 'asc' }
      });
      const items = await tx.$queryRaw(Prisma.sql`SELECT * FROM "WarehouseQaItem"
        WHERE "warehouseId"=${warehouseId} ORDER BY "runId" ${apply ? Prisma.sql`FOR UPDATE` : Prisma.empty}`);
      // Do not compete with an active inference lease in this maintenance command.
      if (items.some(item => ['QUEUED', 'RUNNING'].includes(item.status))) throw new Error('QA_WORK_STILL_PENDING');
      const pendingQa = items.filter(item => ['AI_REVIEW', 'ASSIGNED_LOCAL'].includes(item.result?.stage) ||
        // Repair failed items retired by an older cleanup without rewriting other history.
        (item.status === 'FAILED' && item.result?.stage === 'STALE' &&
          item.result.staleness?.reason === 'SOURCE_DELETED'));
      if (!reviews.length && !pendingQa.length) continue;
      const at = new Date();
      const metadata = {
        scope: 'PER_WHID', batch_id: batchId, runBy: runBy.trim(),
        reason: 'SOURCE_DELETED', deletion_audit_id: deletion.id,
        manual_review_ids: reviews.map(review => review.id),
        ai_run_ids: pendingQa.map(item => item.runId),
        cancelled_flags: reviews.reduce((count, review) => count + review.flags.filter(flag => activeStatuses.includes(flag.status)).length, 0),
        warehouse_writes: 0
      };
      if (apply) {
        for (const review of reviews) {
          const flags = review.flags.filter(flag => activeStatuses.includes(flag.status));
          await tx.warehouseFieldFlag.updateMany({
            where: { reviewId: review.id, status: { in: activeStatuses } },
            data: { status: 'CANCELLED', decision: 'CANCELLED', decisionReason: reason,
              decidedBy: actor.email, decidedAt: at, finalValue: Prisma.DbNull, version: { increment: 1 } }
          });
          await tx.warehouseFieldReview.update({
            where: { id: review.id }, data: { closedAt: at, version: { increment: 1 } }
          });
          await tx.warehouseFieldReviewEvent.create({ data: {
            reviewId: review.id, action: 'WAREHOUSE_DELETED', actorEmail: actor.email, actorName: actor.name,
            payload: { ...metadata, flags: flags.map(flag => ({ id: flag.id, fieldKey: flag.fieldKey,
              previousStatus: flag.status, versionBefore: flag.version, versionAfter: flag.version + 1 })) }
          } });
        }
        for (const item of pendingQa) {
          const result = deletedSourceResult(item.result, actor.email, at);
          await tx.warehouseQaItem.update({
            where: { runId_warehouseId: { runId: item.runId, warehouseId } },
            data: { result, status: 'SKIPPED', error: null, leaseToken: null, leaseUntil: null, updatedAt: at }
          });
          await tx.warehouseQaEvent.create({ data: {
            id: randomUUID(), runId: item.runId, warehouseId,
            actor: { id: String(actor.id), name: actor.name, email: actor.email }, action: 'WAREHOUSE_DELETED',
            payload: { ...metadata, previous_stage: item.result.stage, previous_status: item.status,
              previous_error: item.error,
              version_before: item.result.version, version_after: result.version }
          } });
        }
        await tx.auditLog.create({ data: {
          action: 'REVIEW_CLEANUP', entity: 'warehouse', entityId: String(warehouseId),
          context: reason, userEmail: actor.email, userName: actor.name, metadata
        } });
      }
      changed.push({ warehouse_id: warehouseId, ...metadata });
    }
    return { mode: apply ? 'apply' : 'dry-run', changed, warehouse_writes: 0 };
  }, { isolationLevel: 'Serializable', timeout: 20000 });
}

module.exports = { cleanup };
if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const args = process.argv.slice(2);
  const values = {};
  for (const arg of args) {
    const match = /^--(warehouse-ids|actor-email|run-by)=(.+)$/.exec(arg);
    if (arg === '--apply' && !values.apply) values.apply = true;
    else if (match && !values[match[1]]) values[match[1]] = match[2];
    else throw new Error('Use --warehouse-ids=ID,ID --actor-email=EMAIL --run-by=NAME [--apply]');
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL_REQUIRED');
  const db = new PrismaClient({ log: [] });
  cleanup(db, { warehouseIds: values['warehouse-ids']?.split(',').map(Number),
    actorEmail: values['actor-email'], runBy: values['run-by'], apply: !!values.apply })
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error({ code: /^[A-Z_]+$/.test(error.message) ? error.message : 'CLEANUP_FAILED' }); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
