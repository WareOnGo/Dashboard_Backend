const { z } = require('zod');
const { Prisma } = require('@prisma/client');
const { fail } = require('./common');
const { scope, allowedTypes, trimCharacters } = require('./eligibility');
const insensitiveExact = require('../utils/insensitiveExact');
const stages = ['AI_REVIEW', 'APPROVED', 'ASSIGNED', 'STALE', 'DISMISSED', 'employee', 'verify', 'previous'];
const values = text => (text || '').split(',').map(s => s.trim()).filter(Boolean);
function eligibleSnapshot(snapshot = Prisma.sql`snapshot`) {
  const text = (field) =>
    Prisma.sql`coalesce(lower(btrim(${snapshot}->'fields'->>${field}, ${trimCharacters})), '')`;
  return Prisma.sql`(${text(scope.type_field)} IN (${Prisma.join(allowedTypes)})
    AND ${text('isBroker')} <> 'yes' AND ${text('warehouseOwnerType')} <> 'broker')`;
}
// Inventory filters are unbounded by the page size. Bind one JSON array rather
// than one SQL parameter per warehouse, including in queue pages and metrics.
const idSetSql = ids => Prisma.sql`SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)`;
const csv = z.string().trim().min(1).max(5000).refine(s => s.split(',').length <= 100 && s.split(',').every(v => v.trim()), 'Choose at most 100 non-empty values.');
const day = z.iso.date();
const queryFields = {
  enteredBy: csv.optional(), sentBy: csv.optional(), micromarket: csv.optional(),
  enteredFrom: day.optional(), enteredTo: day.optional(),
  reviewStage: z.enum(stages).optional(), reviewedStatus: z.enum(['reviewed', 'not_reviewed']).optional(),
};
// Approval is distinct from handoff. Retain the stored state used by the
// concurrency protocol; derive this presentation stage from saved decisions.
const stageSql = (result = Prisma.sql`result`) => Prisma.sql`CASE
  WHEN ${result}->>'stage'='ASSIGNED_LOCAL' THEN 'APPROVED'
  WHEN ${result}->>'stage'='AI_REVIEW'
    AND (EXISTS (SELECT 1 FROM jsonb_array_elements(${result}->'candidates') c WHERE c->>'decision'='APPROVED')
      OR (jsonb_array_length(${result}->'candidates')=0 AND ${result}->'bulk_approval'->>'at' IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${result}->'candidates') c WHERE c->>'decision'='PENDING')
    THEN 'APPROVED' ELSE ${result}->>'stage' END`;
const senderSql = (sentBy, actor) => {
  const selected = values(sentBy);
  const email = selected.filter(s => s !== 'auto').map(s => s.toLowerCase());
  return Prisma.join([
    ...(selected.includes('auto') ? [Prisma.sql`${actor}->>'id'=${'warehouse-qa-cron'}`] : []),
    ...(email.length ? [Prisma.sql`lower(btrim(${actor}->>'email')) IN (${Prisma.join(email)})`] : [])
  ], ' OR ');
};
const manualSenderSql = (sentBy, createdBy) => {
  const emails = values(sentBy).filter(value => value !== 'auto').map(value => value.toLowerCase());
  return emails.length ? Prisma.sql`lower(btrim(${createdBy})) IN (${Prisma.join(emails)})` : Prisma.sql`FALSE`;
};

async function extraWhere(db, filters) {
  const clauses = [];
  if (filters.enteredBy) {
    const selected = values(filters.enteredBy);
    const people = await db.verifiedNumber.findMany({ where: { OR: selected.map(email => ({ email: insensitiveExact(email) })) }, select: { email: true, name: true } });
    const names = [...new Set([...selected, ...people.flatMap(p => [p.email, p.name]).filter(Boolean)])];
    clauses.push({ OR: names.map(equals => ({ uploadedBy: insensitiveExact(equals) })) });
  }
  if (filters.enteredFrom || filters.enteredTo) {
    if (filters.enteredFrom && filters.enteredTo && filters.enteredFrom > filters.enteredTo)
      fail(400, 'QA_INVALID_DATES', 'Entered from must be on or before entered to.');
    clauses.push({ createdAt: {
      ...(filters.enteredFrom ? { gte: new Date(filters.enteredFrom + 'T00:00:00+05:30') } : {}),
      ...(filters.enteredTo ? { lt: new Date(new Date(filters.enteredTo + 'T00:00:00+05:30').getTime() + 86400000) } : {})
    } });
  }
  if (filters.micromarket) clauses.push({ micromarket: { hasSome: values(filters.micromarket) } });
  const predicates = [];
  if (filters.reviewedStatus) {
    const exists = Prisma.sql`EXISTS (SELECT 1 FROM "WarehouseReviewStamp" s WHERE s."warehouseId"=w.id AND s."invalidatedAt" IS NULL)`;
    predicates.push(filters.reviewedStatus === 'reviewed' ? exists : Prisma.sql`NOT ${exists}`);
  }
  if (filters.reviewStage) {
    const stage = filters.reviewStage;
    if (['employee', 'verify', 'previous'].includes(stage)) {
      predicates.push(Prisma.sql`EXISTS (SELECT 1 FROM "WarehouseFieldReview" r WHERE r."warehouseId"=w.id
        ${filters.sentBy ? Prisma.sql`AND (${manualSenderSql(filters.sentBy, Prisma.sql`r."createdBy"`)})` : Prisma.empty} AND
        ${stage === 'previous' ? Prisma.sql`r."closedAt" IS NOT NULL` : Prisma.sql`r."closedAt" IS NULL AND
          ${stage === 'employee' ? Prisma.sql`NOT` : Prisma.empty} EXISTS
          (SELECT 1 FROM "WarehouseFieldFlag" f WHERE f."reviewId"=r.id AND f.status='AWAITING_ADMIN')`})`);
    } else {
      // Match stage and sender on the same saved review. A later run by another
      // admin must not move this sender's historical result into a new stage.
      predicates.push(Prisma.sql`EXISTS (SELECT 1 FROM "WarehouseQaItem" i JOIN "WarehouseQaRun" r ON r.id=i."runId"
        WHERE i."warehouseId"=w.id AND i.result IS NOT NULL AND ${eligibleSnapshot(Prisma.sql`i.snapshot`)}
        AND ${stageSql(Prisma.sql`i.result`)}=${stage}
        ${filters.sentBy ? Prisma.sql`AND (${senderSql(filters.sentBy, Prisma.sql`r.actor`)})` : Prisma.empty})`);
    }
  }
  if (filters.sentBy) {
    const humanSenders = values(filters.sentBy).filter(value => value !== 'auto').map(value => value.toLowerCase());
    predicates.push(Prisma.sql`(EXISTS (SELECT 1 FROM "WarehouseQaItem" i JOIN "WarehouseQaRun" r ON r.id=i."runId"
      WHERE i."warehouseId"=w.id AND (${senderSql(filters.sentBy, Prisma.sql`r.actor`)}))
      ${humanSenders.length ? Prisma.sql`OR EXISTS (SELECT 1 FROM "WarehouseFieldReview" r
        WHERE r."warehouseId"=w.id AND lower(btrim(r."createdBy")) IN (${Prisma.join(humanSenders)}))` : Prisma.empty})`);
  }
  if (predicates.length) {
    const ids = await db.$queryRaw(Prisma.sql`SELECT w.id FROM "Warehouse" w WHERE ${Prisma.join(predicates, ' AND ')}`);
    clauses.push({ id: { in: ids.map(r => r.id) } });
  }
  return clauses.length ? { AND: clauses } : {};
}
const effectiveStage = row => row.stage === 'ASSIGNED_LOCAL' || (row.stage === 'AI_REVIEW' &&
  (row.candidates.some(c => c.decision === 'APPROVED') || !row.candidates.length && row.bulk_approval?.at) &&
  row.candidates.every(c => c.decision !== 'PENDING')) ? 'APPROVED' : row.stage;
module.exports = { eligibleSnapshot, effectiveStage, stages, values, queryFields, stageSql, senderSql, manualSenderSql, idSetSql, extraWhere };
