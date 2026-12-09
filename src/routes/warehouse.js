const { reviewFilterAccess } = require('../middleware/reviewFilterAccess');
// src/routes/warehouse.js
const express = require('express');
const router = express.Router();
const container = require('../container');
const validationMiddleware = require('../middleware/validation');
const { authMiddleware } = require('../middleware/authMiddleware');
const { CAPS } = require('../utils/access');
const { requireWarehouseEntry } = require('../middleware/warehouseAccess');
const rateLimit = require('express-rate-limit');
const { verifyScoutToken } = require('../middleware/scoutMiddleware');
const { resolveFormLocation, validateNewWarehouseForm, validateDashboardForm, locationCheckRateLimiter } = require('../middleware/warehouseFormValidation');

// Get controller instances from container
const warehouseController = container.resolve('warehouseController');
const visitNoteController = container.resolve('visitNoteController');

// --- Rate Limiters & Scout Middleware ---
const scoutRateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour window
    max: 15, // Limit each IP to 15 requests per window
    message: { error: "Too many scout requests from this IP, please try again after an hour" },
    standardHeaders: true,
    legacyHeaders: false,
});

// Higher cap for the presigned-URL endpoint: each media file = one request,
// so a single submission can easily need 30+ calls.
const scoutUploadRateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 200,
    message: { error: "Too many scout upload requests from this IP, please try again after an hour" },
    standardHeaders: true,
    legacyHeaders: false,
});

// --- CRUD Endpoints ---
router.use('/scout/voice-notes', require('./scoutVoiceNotes'));
router.post('/scout/resolve-location', locationCheckRateLimiter, verifyScoutToken, resolveFormLocation);
router.post('/resolve-location', authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN), locationCheckRateLimiter, resolveFormLocation);
router.get('/:id/voice-notes/:noteId/playback',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    requireWarehouseEntry('view'),
    require('../controllers/voiceNoteController').warehousePlayback,
);

/**
 * GET /api/warehouses
 */
router.get('/', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    reviewFilterAccess,
    warehouseController.getAllWarehouses
);

/** Authenticated, non-sensitive metadata for dashboard filter comboboxes. */
router.get('/filter-options',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    warehouseController.getFilterOptions
);

/**
 * GET /api/warehouses/search
 */
router.get('/search', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    reviewFilterAccess,
    warehouseController.searchWarehouses
);

/**
 * GET /api/warehouses/statistics
 */
router.get('/statistics',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    warehouseController.getWarehouseStatistics
);

/**
 * GET /api/warehouses/coordinates
 * All matching { id, lat, lng } for the map (no pagination). Registered before
 * /:id so it isn't captured as an id param.
 */
router.get('/coordinates',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    reviewFilterAccess,
    warehouseController.getWarehouseCoordinates
);

/**
 * GET /api/warehouses/:id/contact-number
 * Open to any authenticated user, but the caller must say which deal they need the
 * number for. The reason is validated here (not just in the UI) so it can't be skipped
 * by hitting the API directly, and it lands in the audit log with the reveal.
 */
router.get('/:id/contact-number',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    requireWarehouseEntry('view'),
    validationMiddleware.validateContactReveal,
    warehouseController.getContactNumber
);

// --- Visit Notes (site-visit log per warehouse) ---

/**
 * GET /api/warehouses/:id/visit-notes
 */
router.get('/:id/visit-notes',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    requireWarehouseEntry('view'),
    visitNoteController.list
);

/**
 * POST /api/warehouses/:id/visit-notes
 */
router.post('/:id/visit-notes',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    requireWarehouseEntry('edit'),
    validationMiddleware.validateVisitNoteCreate,
    visitNoteController.create
);

/**
 * PUT /api/warehouses/:id/visit-notes/:noteId
 */
router.put('/:id/visit-notes/:noteId',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    requireWarehouseEntry('edit'),
    validationMiddleware.validateVisitNoteUpdate,
    visitNoteController.update
);

/**
 * DELETE /api/warehouses/:id/visit-notes/:noteId
 * Admin-only, consistent with warehouse deletion.
 */
router.delete('/:id/visit-notes/:noteId',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.ADMIN),
    visitNoteController.remove
);

/**
 * GET /api/warehouses/:id
 */
router.get('/:id',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    requireWarehouseEntry('view'),
    warehouseController.getWarehouseById
);

/**
 * POST /api/warehouses
 */
router.post('/', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    validateDashboardForm,
    validationMiddleware.validateWarehouseCreate,
    warehouseController.createWarehouse
);

/**
 * POST /api/warehouses/scout
 * Unauthenticated endpoint for scout submissions
 */
router.post('/scout', 
    scoutRateLimiter,
    verifyScoutToken,
    validateNewWarehouseForm,
    validationMiddleware.validateWarehouseCreate,
    warehouseController.createScoutWarehouse
);

/**
 * PUT /api/warehouses/:id
 */
router.put('/:id', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    requireWarehouseEntry('update'),
    validationMiddleware.validateWarehouseUpdate,
    warehouseController.updateWarehouse
);

/**
 * DELETE /api/warehouses/:id
 */
router.delete('/:id',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.ADMIN),
    warehouseController.deleteWarehouse
);

// --- File Upload Endpoints ---

/**
 * POST /api/warehouses/presigned-url
 */
router.post('/presigned-url', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    validationMiddleware.validateFileUpload,
    warehouseController.generatePresignedUrl
);

/**
 * POST /api/warehouses/scout/presigned-url
 * Unauthenticated endpoint for scout file uploads
 */
router.post('/scout/presigned-url',
    scoutUploadRateLimiter,
    verifyScoutToken,
    validationMiddleware.validateFileUpload,
    warehouseController.generateScoutPresignedUrl
);

/**
 * POST /api/warehouses/presigned-urls/batch
 */
router.post('/presigned-urls/batch', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    validationMiddleware.validateBatchFileUpload,
    warehouseController.generateMultiplePresignedUrls
);

/**
 * POST /api/warehouses/files/:fileName/validate
 */
router.post('/files/:fileName/validate', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_EDIT_OWN),
    warehouseController.validateUploadedFile
);

/**
 * DELETE /api/warehouses/files/:fileName
 */
router.delete('/files/:fileName',
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.ADMIN),
    warehouseController.deleteUploadedFile
);

/**
 * GET /api/warehouses/files/:fileName
 */
router.get('/files/:fileName', 
    authMiddleware.authenticateJWT,
    authMiddleware.requireAccess(CAPS.WAREHOUSE_VIEW_OWN),
    warehouseController.getFileInfo
);

module.exports = router;
