// src/validators/warehouseValidator.js
const { z } = require('zod');
const BaseValidator = require('./baseValidator');
const { reviewDateSchema, expectedAvailabilitySchema } = require('../utils/availabilityReview');
const { parseHandoverDate, parseHandoverLeadValue } = require('../utils/handoverTiming');
const { expectedFormValuesSchema } = require('../utils/formChanges');
const { isBtsWarehouse, isBlankAnswer, pptFormIssues } = require('../utils/pptFormPolicy');
const { FILE_UPLOAD } = require('../utils/constants');
const { referencesSchema } = require('../utils/voiceNotes');
const { parseIdList, MAX_ID_LIST } = require('../utils/warehouseSearchRanking');

/** Room for a 500-ID paste ("12345, " each); far below Node's 16 KB header limit. */
const MAX_SEARCH_LENGTH = 4000;

/**
 * Use-cases a warehouse suits, stored in Warehouse.suitableFor.
 *
 * Stored as stable codes with the display label kept in the clients, matching
 * how waterSupply works: renaming "FnB" to "Food & Beverage" then costs a string
 * change in the UI rather than a data migration across every row.
 *
 * The column is a plain text array rather than a Postgres enum precisely so this
 * list can grow without a migration — adding an entry here and to the two client
 * label maps is the whole change.
 */
const SUITABLE_FOR = [
    'PHARMA',
    'FMCG',
    'FNB',
    'RETAIL',
    'ECOMMERCE',
    'LOGISTICS',
    'TRANSSHIPMENT_COURIER',
    'FACTORY_INDUSTRIAL',
    'KITCHEN',
    'DARK_STORE',
];

/**
 * Warehouse-specific validation schemas and utilities
 */
class WarehouseValidator extends BaseValidator {
    /**
     * Schema for nested WarehouseData
     */
    static warehouseDataSchema = z.object({
        latitude: z.coerce.number().optional().nullable(),
        longitude: z.coerce.number().optional().nullable(),
        fireNocAvailable: z.boolean().optional().nullable(),
        fireSafetyMeasures: z.string().optional().nullable(),
        landType: z.string().optional().nullable(),
        vaastuCompliance: z.string().optional().nullable(),
        approachRoadWidth: z.string().optional().nullable(),
        dimensions: z.string().optional().nullable(),
        parkingDockingSpace: z.string().optional().nullable(),
        pollutionZone: z.string().optional().nullable(),
        powerKva: z.string().optional().nullable(),
    });

    /**
     * Schema for creating a warehouse
     */
    static warehouseFieldsSchema = z.object({
        // Required fields
        warehouseType: z.string().min(1, "warehouseType is required"),
        address: z.string().min(1, "address is required"),
        city: z.string().min(1, "city is required"),
        state: z.string().min(1, "state is required"),
        // Zone is autofilled server-side from `state` (see deriveZone). Accepted if
        // sent, but no longer required from clients (the Scout form dropped it).
        zone: z.string().optional().nullable(),
        contactPerson: z.string().min(1, "contactPerson is required"),
        contactNumber: z.string().min(1, "contactNumber is required"),
        totalSpaceSqft: z.array(z.number().int()).min(1, "totalSpaceSqft is required"),
        // These database columns are non-null text. BTS may leave them unanswered;
        // normalize blanks without inventing a rate or a compliance answer.
        compliances: z.string().nullish().transform(value => value ?? ''),
        ratePerSqft: z.string().nullish().transform(value => value ?? ''),
        uploadedBy: z.string().min(1, "uploadedBy is required"),
        
        // Optional/Nullable fields
        warehouseOwnerType: z.string().optional().nullable(),
        googleLocation: z.string().optional().nullable(),
        postalCode: z.string().optional().nullable(),
        numberOfDocks: z.string().optional().nullable(),
        clearHeightFt: z.string().optional().nullable(),
        otherSpecifications: z.string().optional().nullable(),
        ai_description: z.string().optional().nullable(),
        availability: z.string().optional().nullable(),
        availabilityLastReviewedOn: reviewDateSchema.optional().nullable(),
        visibility: z.boolean().optional().nullable(),
        isBroker: z.string().optional().nullable(),
        photos: z.string().optional().nullable(),
        media: z.object({
            images: z.array(z.string().url()).default([]),
            videos: z.array(z.string().url()).default([]),
            docs: z.array(z.string().url()).default([]),
        }).optional().nullable(),

        // Additional optional fields (schema-aligned, backwards-compatible)
        listing_type: z.string().optional().nullable(),
        alt_phone_number: z.string().optional().nullable(),
        land_parcel_size: z.string().optional().nullable(),
        builtup_area: z.string().optional().nullable(),
        owner_warmnth: z.string().optional().nullable(),
        distance_from_highway: z.string().optional().nullable(),
        is_builder: z.boolean().optional().nullable(),
        owner_of_multiple_sites: z.string().optional().nullable(),
        carpet_area: z.string().optional().nullable(),
        nearest_transport: z.string().optional().nullable(),
        fire_exits: z.string().optional().nullable(),

        fire_compliance_cert_type: z.string().optional().nullable(),
        negotiated_rent: z.string().optional().nullable(),
        washroom_count: z.string().optional().nullable(),
        ownerCompanyName: z.string().optional().nullable(),
        ownerAltPoc: z.string().optional().nullable(),
        gateSizeFt: z.string().optional().nullable(),
        dockApronLengthFt: z.string().optional().nullable(),
        setbackArea: z.string().optional().nullable(),
        ccRoads: z.string().optional().nullable(),
        wallAndSecurityRoom: z.string().optional().nullable(),

        plinthHeightFt: z.string().optional().nullable(),
        dockDimension: z.string().optional().nullable(),
        canopyType: z.string().optional().nullable(),
        dockPlatformType: z.string().optional().nullable(),
        otherDockingSpecs: z.string().optional().nullable(),
        flooringType: z.string().optional().nullable(),
        floorStrengthPerSqm: z.string().optional().nullable(),
        ventilationType: z.string().optional().nullable(),
        ventilationAirChangesPerDay: z.string().optional().nullable(),
        insulationPresent: z.string().optional().nullable(),
        insulationType: z.string().optional().nullable(),
        lightingDetails: z.string().optional().nullable(),
        waterSupply: z.enum(['NONE', 'BOREWELL', 'PIPELINE', 'TANKER', 'OTHERS']).optional().nullable(),
        // Validated against the known list even though the column is free text:
        // it is a fixed multi-select, so anything else is a client bug rather
        // than data. Duplicates are dropped so the array stays a set.
        suitableFor: z.array(z.enum(SUITABLE_FOR))
            .transform((v) => [...new Set(v)])
            .optional()
            .nullable(),
        wogVerified: z.boolean().optional().nullable(),
        centreHeight: z.string().optional().nullable(),

        // RCC-specific specs. Surfaced in the forms only when warehouseType is 'RCC',
        // but accepted unconditionally here — an existing row keeps its values if the
        // type is later changed, and the review/ingest paths reuse this schema.
        totalFloors: z.string().optional().nullable(),
        liftAccess: z.boolean().optional().nullable(),
        passengerLiftCount: z.string().optional().nullable(),
        serviceLiftCount: z.string().optional().nullable(),
        liftLoadCapacity: z.string().optional().nullable(),

        status: z.enum(['Under construction', 'Build to suit', 'Ready to move']).optional().nullable(),

        // Handover timing is either a precise date (FIXED) or a lead time after the
        // letter of intent (VARIABLE, e.g. 2 + MONTHS). handoverType picks which side is read;
        // both are accepted and stored unconditionally so that toggling the mode back
        // restores the previous value — same treatment as the RCC-only specs above.
        // Validated per-field only, which also keeps the lenient staging ingest path
        // (stagingValidator.ingestSchema uses a partial create schema) accepting
        // partial partner payloads.
        handoverDate: z.union([z.date(), z.string()])
            .refine(value => parseHandoverDate(value) !== null, 'Enter a valid handover date')
            .transform(parseHandoverDate).optional().nullable(),
        handoverType: z.enum(['FIXED', 'VARIABLE']).optional().nullable(),
        handoverLeadValue: z.union([z.number(), z.string()])
            .refine(value => {
                const n = parseHandoverLeadValue(value);
                return n !== null && n > 0;
            }, 'Lead time must be a whole number between 1 and 120')
            .transform(parseHandoverLeadValue).optional().nullable(),
        handoverLeadUnit: z.enum(['DAYS', 'WEEKS', 'MONTHS']).optional().nullable(),

        // Use the same strict calendar parsing as handover: coercion otherwise
        // turns February 30 into March, and false/0 into an epoch date.
        lockInDate: z.union([z.date(), z.string()])
            .refine(value => parseHandoverDate(value) !== null, 'Enter a valid lock-in date')
            .transform(parseHandoverDate).optional().nullable(),

        cam: z.string().optional().nullable(),
        chargeableArea: z.coerce.number().int().optional().nullable(),
        scoutNotes: z.string().optional().nullable(),
        scoutVoiceNotes: referencesSchema.optional().nullable(),

        // Nested object
        warehouseData: this.warehouseDataSchema,
    });

    static createWarehouseSchema = this.warehouseFieldsSchema.superRefine((data, ctx) => {
        if (isBtsWarehouse(data)) {
            for (const issue of pptFormIssues(null, data)) ctx.addIssue({ code: 'custom', ...issue });
            for (const key of ['contactPerson', 'contactNumber', 'uploadedBy', 'city', 'state']) {
                if (isBlankAnswer(data[key])) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required` });
            }
        } else {
            for (const key of ['ratePerSqft', 'compliances']) {
                if (isBlankAnswer(data[key])) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required` });
            }
        }
    });

    /**
     * Schema for updating a warehouse (all fields are optional)
     */
    // Type-dependent update requirements run against the stored row in formChanges.
    static updateWarehouseSchema = this.warehouseFieldsSchema.partial().extend({
        // A partial update must never synthesize a blank for an omitted column.
        compliances: z.string().nullable().optional(),
        ratePerSqft: z.string().nullable().optional(),
        // Request-only snapshot; never persisted or copied into staging columns.
        expectedAvailability: expectedAvailabilitySchema.optional(),
        expectedFormValues: expectedFormValuesSchema.optional(),
    });

    /**
     * Schema for warehouse ID parameter
     */
    static warehouseIdSchema = z.object({
        id: z.string().regex(/^\d+$/, "ID must be a valid number").transform(Number)
    });

    /**
     * The search box. Matched and ranked by utils/warehouseSearchRanking:
     * warehouse ID, phone numbers, owner and company names, micromarket, address
     * and pincode, city and state. A comma- or line-separated list of IDs is
     * resolved as a list, in pasted order, of at most MAX_ID_LIST distinct IDs.
     * Shared with the review queue's list query.
     */
    static searchSchema = z.string()
        .max(MAX_SEARCH_LENGTH, `Search is limited to ${MAX_SEARCH_LENGTH} characters`)
        .refine(
            (term) => (parseIdList(term)?.entries.length ?? 0) <= MAX_ID_LIST,
            { message: `Paste at most ${MAX_ID_LIST} warehouse IDs at a time` },
        )
        .optional();

    /**
     * Schema for warehouse query parameters
     */
    static warehouseQuerySchema = z.object({
        ...require('../warehouseQa/queueFilters').queryFields,
        page: z.string().regex(/^\d+$/).transform(Number).optional(),
        limit: z.string().regex(/^\d+$/).transform(Number).optional(),
        // Escape hatch: 'true' returns ALL matching rows (no paging) for full-data
        // consumers (itinerary/PPT builder, micro-market mapping). The Dashboard list
        // never sets this.
        all: z.enum(['true']).optional(),
        // Explicit id list: comma-separated integers ("3,17,42"). Composes with the
        // other filters via AND. Used by the PPT/itinerary tools to resolve a handful
        // of warehouses without pulling the full table (pair with all=true).
        ids: z.string().regex(/^\s*\d+\s*(,\s*\d+\s*)*$/, "ids must be comma-separated integers").optional(),
        search: this.searchSchema,
        city: z.string().optional(),
        state: z.string().optional(),
        zone: z.string().optional(),
        warehouseType: z.string().optional(),
        warehouseOwnerType: z.string().optional(),
        contactPerson: z.string().optional(),
        listing_type: z.string().optional(),
        status: z.string().optional(),
        availability: z.string().optional(),
        isBroker: z.string().optional(),
        uploadedBy: z.string().optional(),
        landType: z.string().optional(),
        // Matches the dashboard filter vocabulary.
        visibility: z.enum(['visible', 'hidden']).optional(),
        fireNoc: z.enum(['available', 'not_available']).optional(),
        // Numeric range filters (resolved server-side via a raw id pre-query because
        // ratePerSqft is a String column and totalSpaceSqft is an Int[]).
        minArea: z.string().regex(/^\d+$/).transform(Number).optional(),
        maxArea: z.string().regex(/^\d+$/).transform(Number).optional(),
        minRate: z.string().regex(/^\d+(\.\d+)?$/).transform(Number).optional(),
        maxRate: z.string().regex(/^\d+(\.\d+)?$/).transform(Number).optional(),
        sortBy: z.enum(['createdAt', 'totalSpaceSqft', 'ratePerSqft']).optional(),
        sortOrder: z.enum(['asc', 'desc']).optional()
    });

    /**
     * Schema for file upload request
     *
     * Checks the exact allowlist rather than an `image/*` prefix so that this
     * layer and the upload service agree; a prefix match here accepted types
     * the service then refused, turning an unsupported file into a confusing
     * error one layer deeper.
     */
    static fileUploadSchema = z.object({
        contentType: z.string().min(1, "contentType is required")
            .refine(
                (type) => FILE_UPLOAD.ALLOWED_MIME_TYPES.includes(type),
                "contentType must be a supported image, video, or document type"
            )
    });

    // The caller may request a tighter size limit, but cannot switch off the
    // server's checks or increase its upload limit.
    static fileValidationSchema = z.object({
        checkSize: z.literal(true).optional(),
        checkType: z.literal(true).optional(),
        maxSize: z.number().int().positive().max(FILE_UPLOAD.MAX_FILE_SIZE).optional(),
    }).strict();

    /**
     * Validate warehouse creation data
     * @param {Object} data - Data to validate
     * @returns {Object} Validation result
     */
    static validateCreate(data) {
        return this.validate(this.createWarehouseSchema, data);
    }

    /**
     * Validate warehouse update data
     * @param {Object} data - Data to validate
     * @returns {Object} Validation result
     */
    static validateUpdate(data) {
        return this.validate(this.updateWarehouseSchema, data);
    }

    /**
     * Validate warehouse ID parameter
     * @param {Object} params - Parameters to validate
     * @returns {Object} Validation result
     */
    static validateId(params) {
        return this.validate(this.warehouseIdSchema, params);
    }

    /**
     * Validate warehouse query parameters
     * @param {Object} query - Query parameters to validate
     * @returns {Object} Validation result
     */
    static validateQuery(query) {
        return this.validate(this.warehouseQuerySchema, query);
    }

    /**
     * Validate file upload request
     * @param {Object} data - Data to validate
     * @returns {Object} Validation result
     */
    static validateFileUpload(data) {
        return this.validate(this.fileUploadSchema, data);
    }

    /**
     * Validate and throw error if validation fails for warehouse creation
     * @param {Object} data - Data to validate
     * @returns {Object} Validated data
     * @throws {Error} If validation fails
     */
    static validateCreateOrThrow(data) {
        return this.validateOrThrow(this.createWarehouseSchema, data);
    }

    /**
     * Validate and throw error if validation fails for warehouse update
     * @param {Object} data - Data to validate
     * @returns {Object} Validated data
     * @throws {Error} If validation fails
     */
    static validateUpdateOrThrow(data) {
        return this.validateOrThrow(this.updateWarehouseSchema, data);
    }

    /**
     * Validate and throw error if validation fails for warehouse ID
     * @param {Object} params - Parameters to validate
     * @returns {Object} Validated parameters
     * @throws {Error} If validation fails
     */
    static validateIdOrThrow(params) {
        return this.validateOrThrow(this.warehouseIdSchema, params);
    }

    /**
     * Validate and throw error if validation fails for file upload
     * @param {Object} data - Data to validate
     * @returns {Object} Validated data
     * @throws {Error} If validation fails
     */
    static validateFileUploadOrThrow(data) {
        return this.validateOrThrow(this.fileUploadSchema, data);
    }
}

module.exports = WarehouseValidator;
// Exported so a route or script can serve the canonical list rather than
// hard-coding a second copy of it server-side.
module.exports.SUITABLE_FOR = SUITABLE_FOR;
