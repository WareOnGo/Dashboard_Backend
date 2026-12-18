// src/controllers/stagingController.js
const BaseController = require('./baseController');
const gupshupService = require('../services/gupshupService');
const { changeMetadata } = require('../utils/auditDiff');
const { toSubmissionResult } = require('../utils/submissionResult');

// Reviewers can inspect the original form and review history. The content
// fingerprint and ownership of an in-flight save are internal to the API.
function reviewResponse(row) {
    if (!row?.reviewMeta?.submission) return row;
    const { submission, ...reviewMeta } = row.reviewMeta;
    return { ...row, reviewMeta };
}

/**
 * StagingController — admin-facing review API for the validation layer.
 * List / view / edit / approve / reject staged warehouse submissions.
 * See docs/STAGING_VALIDATION_LAYER.md.
 */
class StagingController extends BaseController {
    /**
     * @param {StagingService} stagingService
     * @param {SettingsService} settingsService
     */
    constructor(stagingService, settingsService) {
        super();
        this.stagingService = stagingService;
        this.settingsService = settingsService;
    }

    /** GET /api/staging/settings/auto-approve — current autopilot state (reviewer-visible). */
    getAutoApprove = this.asyncHandler(async (req, res, next) => {
        try {
            const enabled = await this.settingsService.getAutoApprove();
            this.sendSuccess(res, { enabled });
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** PATCH /api/staging/settings/auto-approve — flip autopilot (admin-only). Body: { enabled: boolean }. */
    setAutoApprove = this.asyncHandler(async (req, res, next) => {
        try {
            if (typeof req.body?.enabled !== 'boolean') {
                return this.sendError(res, 'Body must include a boolean "enabled".', 400);
            }
            // Read the prior value first so the audit entry carries a real before/after.
            const previous = await this.settingsService.getAutoApprove();
            const enabled = await this.settingsService.setAutoApprove(req.body.enabled, req.user.email);
            const changes = previous === enabled
                ? []
                : [{ field: 'enabled', from: previous, to: enabled }];
            req.audit('UPDATE', 'app_setting', 'auto_approve_submissions',
                `Auto-approve ${enabled ? 'ENABLED' : 'DISABLED'}`,
                changeMetadata(changes, { enabled }));
            this.sendSuccess(res, { enabled });
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /**
     * Keep the existing staging error shape; named form conflicts use the global
     * handler so their status and code match the warehouse update endpoint.
     * @private
     */
    handleServiceError(res, error, next) {
        if (error?.name === 'FormConflictError') return next(error);
        if (error && error.statusCode && error.statusCode < 500) {
            const details = error.issues ? { issues: error.issues } : null;
            return this.sendError(res, error.message, error.statusCode, details);
        }
        return next(error);
    }

    /**
     * POST /api/staging/ingest — generic external webhook ingest (NOT admin-gated;
     * authenticated by the shared webhook secret middleware). Accept-and-store:
     * the body passed only the relaxed ingestSchema, so it may be partial.
     */
    ingestSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const source = req.webhookSource?.source || 'PARTNER_API';
            const submittedBy = `webhook:${source.toLowerCase()}`;
            const staged = await this.stagingService.createIngestSubmission({
                submission: req.body,
                source,
                submittedBy,
            });

            // No JWT user on a webhook; label the audit actor explicitly.
            req.user = { email: submittedBy };
            req.audit('CREATE', 'staged_warehouse', staged.id, `Ingested ${source} warehouse`, {
                source, // matches the staged row's `source` value
                reviewStatus: staged.reviewStatus,
                warehouseId: staged.warehouseId ?? null,
                autoApproved: staged.warehouseId != null,
                city: req.body?.city,
                state: req.body?.state,
            });

            // Unlike the Scout/dashboard creates, this response is a contract with external
            // partners we can't grep for — they may be reading any mirror column off the
            // 201 body. So keep the whole row (minus the heavy reserved JSON and the
            // read-time annotation) and layer the receipt on top: strictly additive, and it
            // now tells them whether autopilot already published the warehouse.
            const { rawPayload, flags, reviewMeta, warehouseDeleted, ...row } = staged;
            this.sendCreated(res, { ...row, ...toSubmissionResult(staged) });
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** GET /api/staging?reviewStatus=&page=&limit=&search= */
    listSubmissions = this.asyncHandler(async (req, res, next) => {
        try {
            const { reviewStatus, page, limit, search } = req.validatedQuery || {};
            const submissions = await this.stagingService.listSubmissions({ reviewStatus, page, limit, search });

            req.audit('READ', 'staged_warehouse', null, 'Listed staged submissions', {
                reviewStatus: reviewStatus || 'ALL',
                search,
                resultCount: submissions.length,
            });

            this.sendSuccess(res, submissions);
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** GET /api/staging/:id */
    getSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const submission = await this.stagingService.getSubmission(req.params.id);
            req.audit('READ', 'staged_warehouse', req.params.id, `Viewed staged warehouse ${req.params.id}`);
            this.sendSuccess(res, reviewResponse(submission));
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** PATCH /api/staging/:id */
    updateSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const { submission, changes } = await this.stagingService.editSubmission(req.params.id, req.body, req.user);

            req.audit(
                'UPDATE',
                'staged_warehouse',
                req.params.id,
                changes.length
                    ? `Edited staged warehouse ${req.params.id} — ${changes.map((c) => c.field).join(', ')}`
                    : `Edited staged warehouse ${req.params.id} — no field changed`,
                changeMetadata(changes)
            );

            this.sendSuccess(res, reviewResponse(submission));
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** POST /api/staging/:id/approve */
    approveSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const reviewer = { email: req.user.email, name: req.user.name, ip: req.ip };
            // The APPROVE audit entry is written by the model, right after the atomic status claim.
            const warehouse = await this.stagingService.approveSubmission(req.params.id, reviewer);

            // Best-effort WhatsApp notification to the submitter (no-op unless the feature flag is on).
            // Source the message from the promoted warehouse itself so any reviewer edits made
            // before approval are reflected. uploadedBy carries through as the original submitter.
            const notification = await gupshupService.notifyReviewDecision({
                outcome: 'APPROVED',
                row: { ...warehouse, submittedBy: warehouse.uploadedBy },
                warehouseId: warehouse.id,
            });

            this.sendCreated(res, { ...warehouse, notification });
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** POST /api/staging/:id/reject */
    rejectSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const reviewer = { email: req.user.email, name: req.user.name, ip: req.ip };
            // The REJECT audit entry is written by the model, right after the atomic status claim.
            const submission = await this.stagingService.rejectSubmission(
                req.params.id,
                reviewer,
                req.body.rejectionReason,
            );

            // Best-effort WhatsApp notification to the submitter (no-op unless the feature flag is on).
            const notification = await gupshupService.notifyReviewDecision({
                outcome: 'REJECTED',
                row: submission,
            });

            this.sendSuccess(res, { ...reviewResponse(submission), notification });
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** POST /api/staging/:id/reopen — move an approved/rejected row back to PENDING */
    reopenSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const reviewer = { email: req.user.email, name: req.user.name, ip: req.ip };
            const submission = await this.stagingService.reopenSubmission(req.params.id, reviewer);
            this.sendSuccess(res, reviewResponse(submission));
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });

    /** DELETE /api/staging/:id — delete a staged submission (leaves any promoted warehouse) */
    deleteSubmission = this.asyncHandler(async (req, res, next) => {
        try {
            const result = await this.stagingService.deleteSubmission(req.params.id);
            req.audit('DELETE', 'staged_warehouse', req.params.id, `Deleted staged warehouse ${req.params.id}`, {
                previousStatus: result.previousStatus,
                warehouseId: result.warehouseId,
            });
            this.sendNoContent(res);
        } catch (error) {
            this.handleServiceError(res, error, next);
        }
    });
}

module.exports = StagingController;
