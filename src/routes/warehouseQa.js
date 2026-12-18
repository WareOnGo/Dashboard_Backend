const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { z } = require('zod');
const { authMiddleware } = require('../middleware/authMiddleware');
const { CAPS } = require('../utils/access');
const { warehouseScope } = require('../utils/warehouseAccess');
const { QaError } = require('../warehouseQa/common');
const contracts = require('../warehouseQa/contracts');
const { QaOperations } = require('../warehouseQa/operations');
const { ReviewError } = require('../fieldReview/service');

const runId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const warehouseId = z.coerce.number().int().positive().max(2147483647);
const warehouseFilters = require('../validators/warehouseValidator').warehouseQuerySchema.omit({ page: true, limit: true, all: true, ids: true, sortBy: true, sortOrder: true });
const bulkFilters = warehouseFilters.extend(Object.fromEntries(['minArea', 'maxArea', 'minRate', 'maxRate'].map(key => [key, z.preprocess(value => typeof value === 'number' ? String(value) : value, warehouseFilters.shape[key])])));
const listQuery = warehouseFilters.extend({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    stage: z
      .enum(['AI_REVIEW', 'APPROVED', 'ASSIGNED_LOCAL', 'ASSIGNED', 'STALE', 'DISMISSED', 'SUPERSEDED', 'all'])
      .default('AI_REVIEW'),
    search: require('../validators/warehouseValidator').searchSchema.default(''),
    sort: z.enum(['oldest', 'newest', 'most_flags', 'least_flags']).optional(),
    reviewerEmail: z.string().trim().email().max(254).optional()
  })
  .strict();

function cronAuth(secretProvider) {
  return (req, res, next) => {
    const expected = secretProvider();
    const supplied = req.get('X-AI-QA-Token');
    const configured = typeof expected === 'string' && expected.length >= 32;
    const valid =
      configured &&
      typeof supplied === 'string' &&
      Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
      timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    if (!valid)
      return res.status(401).json({
        success: false,
        error: { code: 'QA_CRON_UNAUTHORIZED', message: 'Invalid cron credentials.' }
      });
    next();
  };
}

function createRouter({
  getService,
  auth = authMiddleware,
  cronSecret = () => process.env.AI_QA_CRON_SECRET
}) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const route =
    (fn, status = 200) =>
    async (req, res, next) => {
      try {
        res.status(status).json({ success: true, data: await fn(getService(), req) });
      } catch (error) {
        if (error instanceof z.ZodError)
          return res.status(400).json({
            success: false,
            error: {
              code: 'QA_INVALID_REQUEST',
              message: error.issues[0]?.message || 'Invalid QA request.'
            }
          });
        if (error instanceof QaError || error instanceof ReviewError)
          return res
            .status(error.status)
            .json({ success: false, error: { code: error.code, message: error.message } });
        // Do not send Prisma errors containing connection details or query values.
        if (error.code?.startsWith('P'))
          return res.status(503).json({
            success: false,
            error: {
              code: 'QA_STORAGE_UNAVAILABLE',
              message:
                'AI review storage is unavailable. Check the backend QA database configuration and migration.'
            }
          });
        next(error);
      }
    };
  // The service token can enqueue/process only. It never authorizes admin reads
  // or decisions, and dashboard JWTs alone cannot invoke this route.
  router.post(
    '/cron',
    cronAuth(cronSecret),
    route((service, req) => service.cron(contracts.cron.parse(req.body)))
  );
  router.post(
    '/cron/drain',
    cronAuth(cronSecret),
    route((service, req) => {
      z.object({}).strict().parse(req.body);
      return service.drain();
    })
  );
  router.get(
    '/cron/health',
    cronAuth(cronSecret),
    route((service) => service.health())
  );
  const reviewRead = [
    auth.authenticateJWT,
    auth.requireAccess(CAPS.WAREHOUSE_VIEW_OWN, { fresh: true }),
    auth.requireAccess(CAPS.REVIEW, { fresh: true })
  ];
  router.get('/warehouse-summaries', reviewRead, route((service, req) => {
    const ids = z.string().regex(/^\d+(,\d+)*$/).parse(req.query.ids).split(',').map(Number);
    z.array(contracts.warehouseId).min(1).max(100).parse(ids);
    return new QaOperations(service).summaries(ids, req.user);
  }));
  router.get('/options', reviewRead, route((service, req) =>
    new QaOperations(service).options(warehouseScope(req.user))));
  router.get('/stage-counts', reviewRead, route((service, req) =>
    new QaOperations(service).counts(warehouseFilters.strict().parse(req.query), warehouseScope(req.user))));
  router.use(auth.authenticateJWT, auth.requireAccess(CAPS.ADMIN, { fresh: true }));
  router.post('/bulk/preview', route((service, req) => new QaOperations(service).preview(bulkFilters.strict().parse(req.body), req.user)));
  router.post('/bulk/send', route((service, req) => new QaOperations(service).send(z.object({
    request_id: z.uuid(), preview_id: z.uuid(), confirmed_count: z.number().int().min(0).max(10000)
  }).strict().parse(req.body), req.user), 202));
  router.post('/import-ids', route((_service, req) => require('../warehouseQa/importIds').importIds(z.object({
    filename: z.string().max(255), content: z.string().max(2800000).regex(/^[A-Za-z0-9+/]*={0,2}$/)
  }).strict().parse(req.body)).then(warehouse_ids => ({ warehouse_ids, count: warehouse_ids.length }))));
  router.post('/warehouses/:whid/reviewed', route((service, req) => new QaOperations(service).stamp(warehouseId.parse(req.params.whid),
    z.object({ expected_revision: z.string().regex(/^[a-f0-9]{32}$/) }).strict().parse(req.body), req.user)));
  router.post('/warehouses/:whid/reviewed/clear', route((service, req) => new QaOperations(service).clearStamp(warehouseId.parse(req.params.whid),
    z.object({ expected_version: z.string().regex(/^[a-f0-9]{32}$/) }).strict().parse(req.body), req.user)));
  router.post('/bulk/resolve', route((service, req) => new QaOperations(service).resolve(z.object({
    request_id: z.uuid(), action: z.enum(['approve', 'dismiss']), note: z.string().trim().min(1).max(500),
    reason: z.enum(contracts.reasons).optional(),
    items: z.array(z.object({ run_id: runId, warehouse_id: contracts.warehouseId, expected_version: z.number().int().nonnegative() }).strict()).min(1).max(100)
      .refine(items => new Set(items.map(i => i.run_id + ':' + i.warehouse_id)).size === items.length, 'Choose each review once.')
  }).strict().refine(body => body.action !== 'dismiss' || body.reason, 'A dismissal reason is required.').parse(req.body), req.user)));
  router.get(
    '/health',
    route((service) => service.health())
  );
  router.get(
    '/config',
    route((service) => service.config())
  );
  router.get(
    '/summary',
    route((service, req) => service.summary(warehouseFilters.extend({ reviewerEmail: listQuery.shape.reviewerEmail }).strict().parse(req.query)))
  );
  router.get(
    '/runs',
    route((service) => service.runs())
  );
  router.post(
    '/runs',
    route((service, req) => service.create(contracts.run.parse(req.body), req.user), 202)
  );
  router.get(
    '/runs/:id/status',
    route((service, req) => service.status(runId.parse(req.params.id)))
  );
  router.post(
    '/runs/:id/process',
    route((service, req) => {
      z.object({}).strict().parse(req.body);
      return service.processRun(runId.parse(req.params.id));
    })
  );
  router.get(
    '/runs/:id/reviewers',
    route((service, req) => service.reviewers(runId.parse(req.params.id)))
  );
  router.get(
    '/runs/:id/warehouses',
    route((service, req) => service.list(runId.parse(req.params.id), listQuery.parse(req.query)))
  );
  router.get(
    '/runs/:id/export',
    route((service, req) => service.export(runId.parse(req.params.id)))
  );
  router.get(
    '/runs/:id/warehouses/:whid',
    route((service, req) =>
      service.detail(runId.parse(req.params.id), warehouseId.parse(req.params.whid), req.user)
    )
  );
  for (const [operation, contract] of Object.entries(contracts.mutations)) {
    router.post(
      '/runs/:id/warehouses/:whid/' + operation,
      route((service, req) =>
        service.mutate(
          runId.parse(req.params.id),
          warehouseId.parse(req.params.whid),
          operation,
          contract.parse(req.body),
          req.user
        )
      )
    );
  }
  return router;
}
module.exports = { createRouter, cronAuth };
