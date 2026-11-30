const { randomUUID } = require('node:crypto');
const AppSettingModel = require('../models/appSettingModel');
const SettingsService = require('../services/settingsService');
const { CAPS } = require('../utils/access');
const { isAdmin } = require('../utils/admin');
const { effectiveWarehousePermissions } = require('../utils/warehousePermissions');
const { canAccessWarehouse } = require('../utils/warehouseAccess');
const insensitiveExact = require('../utils/insensitiveExact');

const ASSIGNMENT_ACTIONS = new Set(['CREATED', 'REASSIGNED', 'REOPENED']);
const TTL_SECONDS = 86400;

function phoneE164(value) {
  if (typeof value !== 'string' || !/^\+?[\d\s().-]+$/.test(value.trim())) return null;
  let phone = value.trim().replace(/[\s().-]/g, '');
  if (phone.startsWith('00')) phone = '+' + phone.slice(2);
  if (!phone.startsWith('+')) {
    if (/^0[6-9]\d{9}$/.test(phone)) phone = phone.slice(1);
    if (/^[6-9]\d{9}$/.test(phone)) phone = '91' + phone;
    phone = '+' + phone;
  }
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

function configuration(env = process.env) {
  if (env.QA_WHATSAPP_ENABLED !== 'true') return null;
  try {
    const api = new URL(env.RAMESH_API_URL);
    const dashboard = new URL(env.FRONTEND_URL);
    const allowed = url => url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
    if (![api, dashboard].every(url => allowed(url) && !url.username && !url.password && !url.search && !url.hash)
      || !env.RAMESH_AUTOMATION_API_KEY?.trim()) throw new Error();
    return {
      endpoint: new URL('/v1/outbound-messages', api).href,
      dashboardUrl: dashboard.href,
      key: env.RAMESH_AUTOMATION_API_KEY.trim()
    };
  } catch {
    throw new Error('QA WhatsApp alerts require RAMESH_API_URL, RAMESH_AUTOMATION_API_KEY and FRONTEND_URL.');
  }
}

class FieldReviewNotifications {
  constructor(db, { config = configuration(), fetch = global.fetch, logger = console } = {}) {
    this.db = db;
    this.config = config;
    this.fetch = fetch;
    this.logger = logger;
    this.stopped = false;
    this.running = null;
    this.timer = null;
  }

  settings(db = this.db) {
    return new SettingsService(new AppSettingModel(db));
  }

  async getSettings(db = this.db) {
    return { enabled: await this.settings(db).getQaWhatsAppAlerts(), available: !!this.config && await this.storageReady(db) };
  }

  async storageReady(db = this.db) {
    // Catalog inspection also works before migration, without aborting the caller's transaction.
    const [row] = await db.$queryRaw`SELECT EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_roles r ON r.rolname=current_user
      WHERE n.nspname=current_schema() AND c.relname='WarehouseFieldReviewNotification'
        AND c.relkind='r' AND c.relrowsecurity
        AND (r.rolsuper OR r.rolbypassrls OR (c.relowner=r.oid AND NOT c.relforcerowsecurity))
        AND has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
        AND has_table_privilege(c.oid,'UPDATE')
    ) AS ready`;
    return row?.ready === true;
  }

  // Called inside the assignment's transaction, including the outer AI QA transaction.
  // The immutable request survives a crash or a lost HTTP response from Ramesh.
  async enqueue(tx, event, review) {
    if (!this.config || !ASSIGNMENT_ACTIONS.has(event.action) || review.closedAt
      || (event.action === 'REASSIGNED' && event.payload.previousAssigneeId === review.assigneeId)) return;
    if (!await this.settings(tx).getQaWhatsAppAlerts()) return;
    const person = await tx.verifiedNumber.findUnique({
      where: { id: review.assigneeId }, select: { phone_number: true, is_active: true }
    });
    const to = phoneE164(person?.phone_number);
    const reason = !person?.is_active ? 'EMPLOYEE_INACTIVE' : !to ? 'PHONE_INVALID' : null;
    const link = new URL('/field-reviews', this.config.dashboardUrl);
    link.searchParams.set('review', review.id);
    const payload = reason ? null : {
      to,
      text: `Warehouse WH${review.warehouseId} has been flagged for QA and assigned to you.\n\nPlease review the flagged fields on the dashboard:\n${link.href}`,
      expiresInSeconds: TTL_SECONDS
    };
    await tx.$executeRaw`INSERT INTO "WarehouseFieldReviewNotification"
      (id,"reviewId","warehouseId","assigneeId",state,payload,"lastErrorCode","expiresAt")
      VALUES (${event.id},${review.id},${review.warehouseId},${review.assigneeId},
        ${reason ? 'SKIPPED' : 'PENDING'},${JSON.stringify(payload)}::jsonb,${reason},
        CURRENT_TIMESTAMP + interval '1 day') ON CONFLICT (id) DO NOTHING`;
  }

  start({ keepAlive = false } = {}) {
    if (!this.config || this.timer || this.stopped) return;
    this.timer = setInterval(() => this.wake(), 15000);
    if (!keepAlive) this.timer.unref();
    this.wake();
  }

  // Transport failures never turn a committed assignment into an HTTP failure.
  wake() {
    if (!this.config || this.stopped) return Promise.resolve();
    if (!this.running) this.running = this.drain()
      .catch(() => this.logger.warn('[qa-whatsapp]', { code: 'DISPATCH_FAILED' }))
      .finally(() => { this.running = null; });
    return this.running;
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  async expire() {
    await this.db.$executeRaw`UPDATE "WarehouseFieldReviewNotification"
      SET state='EXPIRED',payload=NULL,"lastErrorCode"='EXPIRED',
        "leaseToken"=NULL,"leaseUntil"=NULL,"updatedAt"=CURRENT_TIMESTAMP
      WHERE state='PENDING' AND "expiresAt"<=CURRENT_TIMESTAMP
        AND ("leaseUntil" IS NULL OR "leaseUntil"<=CURRENT_TIMESTAMP)`;
  }

  async claim() {
    const token = randomUUID();
    const [job] = await this.db.$queryRaw`WITH candidate AS (
      SELECT id FROM "WarehouseFieldReviewNotification" WHERE state='PENDING'
        AND "availableAt"<=CURRENT_TIMESTAMP AND "expiresAt">CURRENT_TIMESTAMP
        AND ("leaseUntil" IS NULL OR "leaseUntil"<=CURRENT_TIMESTAMP)
      ORDER BY "availableAt","createdAt",id FOR UPDATE SKIP LOCKED LIMIT 1
    ) UPDATE "WarehouseFieldReviewNotification" n SET "leaseToken"=${token},
      "leaseUntil"=CURRENT_TIMESTAMP + interval '1 minute',attempts=attempts+1,"updatedAt"=CURRENT_TIMESTAMP
      FROM candidate WHERE n.id=candidate.id RETURNING n.*`;
    return job;
  }

  async release(job) {
    await this.db.$executeRaw`UPDATE "WarehouseFieldReviewNotification"
      SET "leaseToken"=NULL,"leaseUntil"=NULL,attempts=greatest(0,attempts-1),"updatedAt"=CURRENT_TIMESTAMP
      WHERE id=${job.id} AND "leaseToken"=${job.leaseToken} AND state='PENDING'`;
    return false;
  }

  async finish(job, state, code = null, messageId = null) {
    const delay = Math.min(3600, 15 * 2 ** Math.min(job.attempts - 1, 8));
    await this.db.$executeRaw`UPDATE "WarehouseFieldReviewNotification"
      SET state=${state},"lastErrorCode"=${code},"messageId"=${messageId},
        payload=CASE WHEN ${state}='PENDING' THEN payload ELSE NULL END,
        "availableAt"=CURRENT_TIMESTAMP + ${delay} * interval '1 second',
        "leaseToken"=NULL,"leaseUntil"=NULL,"updatedAt"=CURRENT_TIMESTAMP
      WHERE id=${job.id} AND "leaseToken"=${job.leaseToken} AND state='PENDING'`;
    if (code) this.logger.warn('[qa-whatsapp]', { eventId: job.id, warehouseId: job.warehouseId, code });
  }

  async dispatch(job) {
    const review = await this.db.warehouseFieldReview.findUnique({ where: { id: job.reviewId } });
    if (!review || review.closedAt || review.assigneeId !== job.assigneeId)
      return this.finish(job, 'SKIPPED', 'ASSIGNMENT_CHANGED');
    const person = await this.db.verifiedNumber.findUnique({
      where: { id: job.assigneeId }, select: { phone_number: true, is_active: true,
        email: true, adminAccess: true, dashboardAccess: true, viewOwnWarehouseEntries: true, viewAllWarehouseEntries: true }
    });
    if (!person?.is_active || phoneE164(person.phone_number) !== job.payload.to)
      return this.finish(job, 'SKIPPED', 'RECIPIENT_CHANGED');
    const warehouse = await this.db.warehouse.findUnique({ where: { id: job.warehouseId }, select: { id: true, uploadedBy: true } });
    if (!warehouse)
      return this.finish(job, 'SKIPPED', 'WAREHOUSE_DELETED');
    const permissions = effectiveWarehousePermissions(person);
    const admin = person.adminAccess || isAdmin(person.email);
    if (!person.email || !canAccessWarehouse({ email: person.email, capabilities: {
      [CAPS.DASHBOARD]: admin || permissions.dashboardAccess,
      [CAPS.WAREHOUSE_VIEW_OWN]: admin || permissions.viewOwnWarehouseEntries,
      [CAPS.WAREHOUSE_VIEW_ALL]: admin || permissions.viewAllWarehouseEntries
    } }, warehouse) || await this.db.verifiedNumber.count({
      where: { email: insensitiveExact(person.email) }
    }) !== 1) return this.finish(job, 'SKIPPED', 'ACCESS_REVOKED');
    if (!await this.db.warehouseFieldFlag.count({ where: { reviewId: job.reviewId,
      status: { in: ['NEEDS_RESPONSE', 'CHANGES_REQUESTED'] } } }))
      return this.finish(job, 'SKIPPED', 'NO_RESPONSE_NEEDED');

    // Re-read immediately before submission: another admin/replica can pause a claimed job.
    if (!this.config || !await this.settings().getQaWhatsAppAlerts()) {
      return this.release(job);
    }

    // Fence the external side effect, not just its acknowledgement. A slow/paused
    // worker must not send after expiry, reclamation, or a change during its reads.
    const owned = await this.db.$executeRaw`UPDATE "WarehouseFieldReviewNotification" n
      SET "leaseUntil"=CURRENT_TIMESTAMP + interval '1 minute',"updatedAt"=CURRENT_TIMESTAMP
      WHERE n.id=${job.id} AND n."leaseToken"=${job.leaseToken} AND n.state='PENDING'
        AND n."leaseUntil">CURRENT_TIMESTAMP AND n."expiresAt">CURRENT_TIMESTAMP
        AND EXISTS (SELECT 1 FROM app_setting WHERE application='dashboard'
          AND key=${SettingsService.QA_WHATSAPP_KEY} AND value='true'::jsonb)
        AND EXISTS (SELECT 1 FROM "WarehouseFieldReview" r WHERE r.id=n."reviewId"
          AND r."assigneeId"=n."assigneeId" AND r."closedAt" IS NULL)
        AND EXISTS (SELECT 1 FROM "WarehouseFieldFlag" f WHERE f."reviewId"=n."reviewId"
          AND f.status IN ('NEEDS_RESPONSE','CHANGES_REQUESTED'))
        AND EXISTS (SELECT 1 FROM "Warehouse" w WHERE w.id=n."warehouseId"
          AND w."uploadedBy" IS NOT DISTINCT FROM ${warehouse.uploadedBy})
        AND EXISTS (SELECT 1 FROM "VerifiedNumber" p WHERE p.id=n."assigneeId" AND p.is_active
          AND p.phone_number=${person.phone_number} AND p.email=${person.email}
          AND p."adminAccess"=${person.adminAccess} AND p."dashboardAccess"=${person.dashboardAccess}
          AND p."viewOwnWarehouseEntries"=${person.viewOwnWarehouseEntries}
          AND p."viewAllWarehouseEntries"=${person.viewAllWarehouseEntries}
          AND NOT EXISTS (SELECT 1 FROM "VerifiedNumber" other
            WHERE other.id<>p.id AND lower(other.email)=lower(p.email)))`;
    if (!owned) return this.release(job);

    let response;
    try {
      response = await this.fetch(this.config.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Ramesh-Api-Key': this.config.key,
          'Idempotency-Key': 'qa-assignment:' + job.id
        },
        body: JSON.stringify(job.payload),
        signal: AbortSignal.timeout(10000),
        redirect: 'error'
      });
      if (response.status === 202) {
        const result = await response.json();
        if (['queued', 'duplicate'].includes(result?.status) && typeof result.messageId === 'string')
          return this.finish(job, 'ACCEPTED', null, result.messageId);
        return this.finish(job, 'PENDING', 'INVALID_RESPONSE');
      }
      await response.body?.cancel();
    } catch {
      return this.finish(job, 'PENDING', 'TRANSPORT_ERROR');
    }
    // Do not log provider bodies, phone numbers or credentials.
    const retry = response.status === 408 || response.status === 429 || response.status >= 500;
    return this.finish(job, retry ? 'PENDING' : 'FAILED', 'HTTP_' + response.status);
  }

  async drain() {
    if (!this.config || !await this.storageReady()) return;
    // Retention does not depend on the admin preference being switched back on.
    await this.expire();
    for (let count = 0; count < 20 && !this.stopped; count++) {
      if (!this.config || !await this.settings().getQaWhatsAppAlerts()) break;
      const job = await this.claim();
      if (!job) break;
      if (await this.dispatch(job) === false) break;
    }
  }
}

module.exports = { FieldReviewNotifications, configuration, phoneE164 };
