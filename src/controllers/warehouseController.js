// src/controllers/warehouseController.js
const BaseController = require('./baseController');
const { changeMetadata } = require('../utils/auditDiff');
const { toSubmissionResult } = require('../utils/submissionResult');
const { warehouseScope, assertWarehouseAccess } = require('../utils/warehouseAccess');

/**
 * WarehouseController class for handling warehouse HTTP requests
 * Handles all warehouse-related endpoints and coordinates with services
 */
class WarehouseController extends BaseController {
    /**
     * Constructor for WarehouseController
     * @param {WarehouseService} warehouseService - Warehouse service instance
     * @param {FileUploadService} fileUploadService - File upload service instance
     * @param {StagingService} stagingService - Staging/validation layer service instance
     * @param {ImageLabelService} [imageLabelService] - Optional; enables ?includeImageLabels=true
     * @param {FieldReviewService} [fieldReviewService] - Optional; enables ?includeFieldReviews=true
     */
    constructor(warehouseService, fileUploadService, stagingService, imageLabelService = null, fieldReviewService = null) {
        super();
        this.warehouseService = warehouseService;
        this.fileUploadService = fileUploadService;
        this.stagingService = stagingService;
        this.imageLabelService = imageLabelService;
        this.fieldReviewService = fieldReviewService;
    }

    /**
     * Attach `imageLabels` (keyed by image URL) to each row, in one bulk query.
     *
     * Best-effort by design: labels are decoration over media, so a failure here
     * must never turn a working warehouse list into an error. Rows simply go out
     * without labels and the client falls back to its own lookup.
     *
     * @param {Array<Object>} rows - Mutated in place
     * @private
     */
    async attachImageLabels(rows) {
        if (!this.imageLabelService) return;
        try {
            const ids = rows.map((r) => r.id).filter((id) => Number.isInteger(id));
            if (!ids.length) return;
            const warehouses = {};
            for (let offset = 0; offset < ids.length; offset += 120) {
                Object.assign(warehouses, (await this.imageLabelService.getForWarehouses(ids.slice(offset, offset + 120))).warehouses);
            }
            for (const row of rows) {
                row.imageLabels = warehouses[String(row.id)]?.labels ?? {};
                if (warehouses[String(row.id)]?.images) row.images = warehouses[String(row.id)].images;
            }
        } catch (error) {
            console.error('attachImageLabels failed; returning rows without labels:', error.message);
        }
    }

    // Use the same scoped projection as the summaries endpoint: active fields
    // and reviewer notes are visible to viewers; opening a review stays gated.
    async attachFieldReviews(rows, user) {
        if (!this.fieldReviewService || !rows.length) return;
        const ids = [...new Set(rows.map(row => row.id).filter(Number.isInteger))];
        const summaries = new Map();
        for (let offset = 0; offset < ids.length; offset += 100) {
            for (const summary of await this.fieldReviewService.summaries(ids.slice(offset, offset + 100), user)) {
                summaries.set(summary.warehouseId, summary);
            }
        }
        for (const row of rows) {
            row.fieldReviewSummary = summaries.get(row.id) ?? {
                warehouseId: row.id, activeCount: 0, activeFieldKeys: [], activeFields: [],
                reviewId: null, canOpen: false,
            };
        }
    }

    /**
     * Get all warehouses
     * GET /api/warehouses
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    getAllWarehouses = this.asyncHandler(async (req, res, next) => {
        try {
            // The service validates/coerces the query params and returns a paginated
            // envelope: { data, pagination: { page, limit, total, totalPages } }.
            const result = await this.warehouseService.getAllWarehouses(req.query, warehouseScope(req.user));

            // Opt-in: attach scene-type labels for each row's images, so a client
            // that will open a details view already has them and never needs a
            // second round trip. Off by default because the full-table consumers
            // (PPT builder, itinerary, micro-market mapping) call this with
            // all=true and would pay ~3MB for data they never render.
            if (Array.isArray(result?.data) && result.data.length) {
                await Promise.all([
                    (req.query.includeImageLabels === 'true' || req.query.includeImages === 'true')
                        ? this.attachImageLabels(result.data) : undefined,
                    req.query.includeFieldReviews === 'true'
                        ? this.attachFieldReviews(result.data, req.user) : undefined,
                ]);
            }

            req.audit('READ', 'warehouse', null, 'Listed warehouses', {
                filters: {
                    search: req.query.search,
                    city: req.query.city,
                    state: req.query.state,
                    zone: req.query.zone,
                    warehouseType: req.query.warehouseType,
                },
                page: result.pagination?.page,
                limit: result.pagination?.limit,
                resultCount: result.data?.length ?? 0,
            });

            // Send successful response
            this.sendSuccess(res, result);
        } catch (error) {
            next(error);
        }
    });

    getFilterOptions = this.asyncHandler(async (req, res) => {
        const options = await this.warehouseService.getFilterOptions(warehouseScope(req.user));
        req.audit('READ', 'warehouse', null, 'Listed warehouse filter options', {
            locationCount: options.locations.length,
        });
        this.sendSuccess(res, options);
    });

    /**
     * GET /api/warehouses/coordinates
     * Lightweight { id, lat, lng } for ALL warehouses matching the current filters
     * (no pagination) so the map can stay complete while the list view pages.
     * Accepts the same filter query params as GET /api/warehouses.
     */
    getWarehouseCoordinates = this.asyncHandler(async (req, res, next) => {
        try {
            const data = await this.warehouseService.getWarehouseCoordinates(req.query, warehouseScope(req.user));

            req.audit('READ', 'warehouse', null, 'Listed warehouse coordinates', {
                resultCount: data.length,
            });

            this.sendSuccess(res, data);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Get warehouse by ID
     * GET /api/warehouses/:id
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    getWarehouseById = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract and validate ID
            const id = this.extractId(req);
            
            // Get warehouse from service
            const warehouse = await this.warehouseService.getWarehouseById(id);
            await Promise.all([
                this.attachImageLabels([warehouse]),
                req.query.includeFieldReviews === 'true' ? this.attachFieldReviews([warehouse], req.user) : undefined,
            ]);

            req.audit('READ', 'warehouse', id, `Viewed warehouse ${id}`);

            // Send successful response
            this.sendSuccess(res, warehouse);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Create a new warehouse
     * POST /api/warehouses
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    createWarehouse = this.asyncHandler(async (req, res, next) => {
        try {
            // Dashboard submissions get the same review scrutiny as Scout ones: they are
            // staged (PENDING) for admin review/approval instead of going straight to
            // master. Strict createWarehouseSchema validation still runs upstream.
            const staged = await this.stagingService.createDashboardSubmission({
                idempotencyKey: req.headers?.['idempotency-key'],
                submission: req.body,
                user: req.user,
            });

            if (!staged.replayed) req.audit('CREATE', 'staged_warehouse', staged.id, `Staged dashboard warehouse in ${req.body.city}, ${req.body.state}`, {
                source: 'DASHBOARD',
                reviewStatus: staged.reviewStatus,
                // Recorded here because it is otherwise unrecoverable: nothing writes a
                // CREATE row for the master warehouse itself, so without this "who created
                // warehouse #N" needs a join through the staging uuid.
                warehouseId: staged.warehouseId ?? null,
                autoApproved: staged.warehouseId != null,
                warehouseType: req.body.warehouseType,
                city: req.body.city,
                state: req.body.state,
                zone: staged.zone // derived server-side from state
            });

            // The receipt names both ids explicitly (see toSubmissionResult): `warehouseId`
            // is the published master Warehouse when autopilot promoted the submission,
            // `null` when it was left PENDING. The dashboard branches its success copy on
            // `autoApproved` rather than assuming one or the other.
            this.sendCreated(res, toSubmissionResult(staged));
        } catch (error) {
            next(error);
        }
    });

    /**
     * Create a new warehouse from Scout form
     * POST /api/warehouses/scout
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    createScoutWarehouse = this.asyncHandler(async (req, res, next) => {
        try {
            const scout = req.scout;

            // Scout submissions no longer go straight into the master Warehouse table.
            // They are staged (PENDING) for admin review before promotion.
            // The strict createWarehouseSchema validation still runs upstream (route
            // middleware), so the Scout frontend keeps its field-level error UX.
            const staged = await this.stagingService.createScoutSubmission({
                idempotencyKey: req.headers?.['idempotency-key'],
                submission: req.body,
                scout,
            });

            // Audit log captures scout details
            req.user = { id: scout.id, email: scout.email, name: scout.name };
            if (!staged.replayed) req.audit('CREATE', 'staged_warehouse', staged.id, `Staged scout warehouse in ${req.body.city}, ${req.body.state}`, {
                source: 'SCOUT', // matches the staged row's `source` value (not 'SCOUT_FORM')
                scoutId: scout.id,
                scoutEmpid: scout.empid,
                reviewStatus: staged.reviewStatus,
                // See the dashboard create above: the only record of the promoted
                // warehouse's id on the create side.
                warehouseId: staged.warehouseId ?? null,
                autoApproved: staged.warehouseId != null,
                warehouseType: req.body.warehouseType,
                city: req.body.city,
                state: req.body.state,
                zone: staged.zone // derived server-side from state
            });

            // Send created response. The receipt carries `warehouseId` (the published
            // master Warehouse) when autopilot promoted the submission, and `null` with
            // reviewStatus=PENDING when it is queued for review — the Scout success page
            // shows "Warehouse ID" or "Reference ID" accordingly.
            this.sendCreated(res, toSubmissionResult(staged));
        } catch (error) {
            next(error);
        }
    });

    /**
     * Update an existing warehouse
     * PUT /api/warehouses/:id
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    updateWarehouse = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract and validate ID
            const id = this.extractId(req);
            
            // Validate that request body is not empty
            if (!req.body || Object.keys(req.body).length === 0) {
                return this.sendError(res, 'Request body cannot be empty for an update', 400);
            }
            
            // Update warehouse through service. `changes` is the field-level diff
            // the service computed against the pre-update row. Keep trusted user
            // identity separate from editable request fields.
            const { warehouse: updatedWarehouse, changes } = await this.warehouseService.updateWarehouse(id, req.body, req.user);

            req.audit(
                'UPDATE',
                'warehouse',
                id,
                changes.length
                    ? `Updated warehouse ${id} — ${changes.map((c) => c.field).join(', ')}`
                    : `Updated warehouse ${id} — no field changed`,
                changeMetadata(changes, { requestedFields: Object.keys(req.body) })
            );

            // Send successful response
            this.sendSuccess(res, updatedWarehouse);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Delete a warehouse
     * DELETE /api/warehouses/:id
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    deleteWarehouse = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract and validate ID
            const id = this.extractId(req);
            
            // Add user context for audit logging
            const deleteContext = {
                deletedBy: req.user.id,
                deletedByEmail: req.user.email,
                deletedAt: new Date()
            };
            
            // Delete warehouse through service
            await this.warehouseService.deleteWarehouse(id, deleteContext);

            req.audit('DELETE', 'warehouse', id, `Deleted warehouse ${id}`);

            // Send no content response
            this.sendNoContent(res);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Get contact number for a specific warehouse
     * GET /api/warehouses/:id/contact-number?reason=<deal>
     *
     * `reason` (the deal the number is needed for) is required by
     * validationMiddleware.validateContactReveal and recorded with the audit entry.
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    getContactNumber = this.asyncHandler(async (req, res, next) => {
        try {
            const id = this.extractId(req);
            const { reason } = req.validatedQuery;
            const contactInfo = await this.warehouseService.getContactNumber(id);

            req.audit('READ', 'contact', id.toString(), `Revealed contact number for warehouse ${id} — reason: ${reason}`, {
                warehouseId: id,
                reason
            });

            this.sendSuccess(res, contactInfo);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Search warehouses
     * GET /api/warehouses/search
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    searchWarehouses = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract search criteria from query parameters
            const searchCriteria = {
                city: req.query.city,
                state: req.query.state,
                zone: req.query.zone,
                warehouseType: req.query.warehouseType,
                minSpace: req.query.minSpace,
                maxRate: req.query.maxRate
            };

            // Remove undefined values
            Object.keys(searchCriteria).forEach(key => {
                if (searchCriteria[key] === undefined) {
                    delete searchCriteria[key];
                }
            });

            // Search warehouses through service
            const warehouses = await this.warehouseService.searchWarehouses(searchCriteria, warehouseScope(req.user));

            req.audit('SEARCH', 'warehouse', null, 'Searched warehouses', {
                criteria: searchCriteria,
                resultCount: warehouses.length
            });

            // Send successful response
            this.sendSuccess(res, warehouses);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Get warehouse statistics
     * GET /api/warehouses/statistics
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    getWarehouseStatistics = this.asyncHandler(async (req, res, next) => {
        try {
            // Get statistics from service
            const statistics = await this.warehouseService.getWarehouseStatistics(warehouseScope(req.user));

            req.audit('READ', 'warehouse', null, 'Viewed warehouse statistics');

            // Send successful response
            this.sendSuccess(res, statistics);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Generate presigned URL for file upload
     * POST /api/warehouses/presigned-url
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    generatePresignedUrl = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract upload request data
            const uploadRequest = {
                contentType: req.body.contentType
            };

            // Extract additional options with authenticated user context
            const options = {
                expiresIn: req.body.expiresIn || 360,
                keyPrefix: req.body.keyPrefix || '',
                uploadedBy: req.user.email,  // Use authenticated user's email
                uploadedById: req.user.id,   // Track user ID
                purpose: 'warehouse-image'
            };

            // Generate presigned URL through service
            const uploadData = await this.fileUploadService.generatePresignedUrl(uploadRequest, options);

            req.audit('CREATE', 'file', uploadData.fileName || null, 'Generated presigned upload URL', {
                contentType: req.body.contentType,
                keyPrefix: req.body.keyPrefix
            });

            // Send successful response
            this.sendSuccess(res, uploadData);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Generate presigned URL for scout file upload
     * POST /api/warehouses/scout/presigned-url
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    generateScoutPresignedUrl = this.asyncHandler(async (req, res, next) => {
        try {
            const scout = req.scout;

            // Extract upload request data
            const uploadRequest = {
                contentType: req.body.contentType
            };

            // Options for scout uploads
            const options = {
                expiresIn: req.body.expiresIn || 360,
                keyPrefix: req.body.keyPrefix || 'scout',
                uploadedBy: scout.email || scout.name,
                uploadedById: `SCOUT_${scout.id}`,
                purpose: 'warehouse-image-scout'
            };

            // Generate presigned URL through service
            const uploadData = await this.fileUploadService.generatePresignedUrl(uploadRequest, options);

            req.user = { email: scout.email || scout.name }; // Mock req.user for audit logging
            req.audit('CREATE', 'file', uploadData.fileName || null, 'Generated scout presigned upload URL', {
                contentType: req.body.contentType,
                source: 'SCOUT_FORM',
                scoutId: scout.id,
                scoutEmpid: scout.empid,
                keyPrefix: req.body.keyPrefix
            });

            // Send successful response
            this.sendSuccess(res, uploadData);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Generate multiple presigned URLs for batch upload
     * POST /api/warehouses/presigned-urls/batch
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    generateMultiplePresignedUrls = this.asyncHandler(async (req, res, next) => {
        try {
            // Extract upload requests array
            const uploadRequests = req.body.uploadRequests;
            
            if (!Array.isArray(uploadRequests)) {
                return this.sendError(res, 'uploadRequests must be an array', 400);
            }

            // Extract additional options with authenticated user context
            const options = {
                expiresIn: req.body.expiresIn || 360,
                keyPrefix: req.body.keyPrefix || 'batch',
                uploadedBy: req.user.email,  // Use authenticated user's email
                uploadedById: req.user.id,   // Track user ID
                maxBatchSize: 10
            };

            // Generate multiple presigned URLs through service
            const batchUploadData = await this.fileUploadService.generateMultiplePresignedUrls(uploadRequests, options);

            req.audit('CREATE', 'file', null, `Generated ${uploadRequests.length} presigned upload URLs (batch)`, {
                fileCount: uploadRequests.length,
                keyPrefix: req.body.keyPrefix
            });

            // Send successful response
            this.sendSuccess(res, batchUploadData);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Validate uploaded file
     * POST /api/warehouses/files/:fileName/validate
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    validateUploadedFile = this.asyncHandler(async (req, res, next) => {
        try {
            const fileName = req.params.fileName;
            
            if (!fileName) {
                return this.sendError(res, 'fileName parameter is required', 400);
            }

            // Extract validation options
            const validationOptions = req.body || {};

            // Validate file through service
            const validationResult = await this.fileUploadService.validateUploadedFile(fileName, validationOptions, req.user);

            req.audit('READ', 'file', fileName, `Validated uploaded file ${fileName}`);

            // Send successful response
            this.sendSuccess(res, validationResult);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Delete uploaded file
     * DELETE /api/warehouses/files/:fileName
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    deleteUploadedFile = this.asyncHandler(async (req, res, next) => {
        try {
            const fileName = req.params.fileName;
            
            if (!fileName) {
                return this.sendError(res, 'fileName parameter is required', 400);
            }

            // Delete file through service
            await this.fileUploadService.deleteUploadedFile(fileName);

            req.audit('DELETE', 'file', fileName, `Deleted file ${fileName}`);

            // Send no content response
            this.sendNoContent(res);
        } catch (error) {
            next(error);
        }
    });

    /**
     * Get file information
     * GET /api/warehouses/files/:fileName
     * @param {Object} req - Express request object
     * @param {Object} res - Express response object
     * @param {Function} next - Express next function
     */
    getFileInfo = this.asyncHandler(async (req, res, next) => {
        try {
            const fileName = req.params.fileName;
            
            if (!fileName) {
                return this.sendError(res, 'fileName parameter is required', 400);
            }

            // Get file info through service
            const fileInfo = await this.fileUploadService.getFileInfo(fileName);
            assertWarehouseAccess(req.user, { uploadedBy: fileInfo.metadata?.uploader });

            req.audit('READ', 'file', fileName, `Viewed file info for ${fileName}`);

            // Send successful response
            this.sendSuccess(res, fileInfo);
        } catch (error) {
            next(error);
        }
    });
}

module.exports = WarehouseController;
