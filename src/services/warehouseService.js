// src/services/warehouseService.js
const BaseService = require('./baseService');
const WarehouseValidator = require('../validators/warehouseValidator');
const { computeChanges } = require('../utils/auditDiff');
const { editorIdentity } = require('../utils/editorIdentity');
const { prepareAvailabilityUpdate, validateReviewAvailability } = require('../utils/availabilityReview');
const { rankWarehouses, parseIdList } = require('../utils/warehouseSearchRanking');
const { refreshCoordinates } = require('../utils/googleMaps/refreshCoordinates');
const warehouseReviewRevision = require('../utils/warehouseReviewRevision');

/** Server-side pagination defaults for the warehouse list. */
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

const withAccessScope = (where, accessWhere) => Object.keys(accessWhere).length
    ? { AND: [accessWhere, where] }
    : where;

/**
 * WarehouseService class for handling warehouse business logic
 * Contains all business operations for warehouse management
 */
class WarehouseService extends BaseService {
    /**
     * @param {WarehouseModel} warehouseModel
     * @param {MicroMarketService} [microMarketService] - optional; when absent,
     *   writes simply go untagged rather than failing.
     */
    constructor(warehouseModel, microMarketService = null) {
        super();
        this.warehouseModel = warehouseModel;
        this.microMarketService = microMarketService;
    }

    /** Lightweight suggestions from all listings, independent of pagination. */
    async getFilterOptions(accessWhere = {}) {
        return this.warehouseModel.findFilterOptions(accessWhere);
    }

    /**
     * Stamp `micromarket` onto a warehouse payload from its coordinates, so the
     * tag is derived server-side the moment coordinates are known (i.e. right
     * after geocoding) rather than by a later sweep.
     *
     * Mutates and returns the payload. A no-op when the payload carries no
     * coordinates, so a partial update that doesn't touch location leaves the
     * existing tag alone.
     *
     * @param {Object} payload - Warehouse payload with nested `warehouseData`
     * @returns {Promise<Object>} the same payload
     */
    async applyMicroMarketTags(payload) {
        if (!this.microMarketService) return payload;

        const { latitude, longitude } = payload?.warehouseData || {};
        if (latitude == null || longitude == null) {
            if (['latitude', 'longitude'].every(key => Object.hasOwn(payload?.warehouseData || {}, key))) payload.micromarket = [];
            return payload;
        }

        payload.micromarket = await this.microMarketService.tagsForPoint(latitude, longitude);
        return payload;
    }

    /**
     * Get all warehouses with optional filtering and pagination
     * @param {Object} options - Query options
     * @param {number} options.page - Page number for pagination
     * @param {number} options.limit - Number of items per page
     * @param {string} options.city - Filter by city
     * @param {string} options.state - Filter by state
     * @param {string} options.zone - Filter by zone
     * @param {string} options.warehouseType - Filter by warehouse type
     * @param {string} options.sortBy - Field to sort by
     * @param {string} options.sortOrder - Sort order (asc/desc)
     * @returns {Array} Array of warehouses
     */
    async getAllWarehouses(options = {}, accessWhere = {}) {
        return this.executeOperation(async () => {
            // Validate + coerce query params (page/limit → numbers, unknown keys stripped).
            const filters = (options && Object.keys(options).length > 0)
                ? this.validateData(options, (data) => WarehouseValidator.validateQuery(data))
                : {};

            const fetchAll = filters.all === 'true';
            const page = filters.page && filters.page > 0 ? filters.page : 1;
            const limit = filters.limit && filters.limit > 0
                ? Math.min(filters.limit, MAX_PAGE_SIZE)
                : DEFAULT_PAGE_SIZE;

            // With a search, `where` is narrowed to the matched ids and
            // `search.ids` carries their relevance (or pasted) order.
            const { where, search } = await this.resolveSearch(filters, accessWhere);
            if (search && !filters.sortBy) return this.pageInOrder(search, { page, limit, fetchAll }, accessWhere);

            // An explicit sortBy orders even a search by that column (21 Oct 2026
            // decision). Page rows + total count fetched together; count uses the
            // same where clause so the pager total always matches the filtered set.
            // With all=true we skip paging and return the whole filtered set
            // (full-data consumers).
            const orderBy = filters.sortBy
                ? { [filters.sortBy]: filters.sortOrder || 'desc' }
                : { createdAt: 'desc' };
            const findArgs = { where, orderBy };
            if (!fetchAll) {
                findArgs.skip = (page - 1) * limit;
                findArgs.take = limit;
            }
            const [rows, total] = await Promise.all([
                this.warehouseModel.findAll(findArgs),
                search ? search.ids.length : this.warehouseModel.count(where),
            ]);
            return this.listEnvelope(rows, { page, limit, total, fetchAll, search });
        });
    }

    /**
     * One page of a search result in its ranked (or pasted) order. The id list
     * is the whole result set, so it also gives the total.
     * @param {{ids: number[]}} search - from resolveSearch
     * @param {Object} paging - { page, limit, fetchAll }
     * @returns {Promise<Object>} the list envelope
     * @private
     */
    async pageInOrder(search, { page, limit, fetchAll }, accessWhere = {}) {
        const pageIds = fetchAll ? search.ids : search.ids.slice((page - 1) * limit, page * limit);
        const found = pageIds.length
            ? await this.warehouseModel.findAll({ where: withAccessScope({ id: { in: pageIds } }, accessWhere) })
            : [];
        const byId = new Map(found.map((row) => [row.id, row]));
        const rows = pageIds.map((id) => byId.get(id)).filter(Boolean);
        return this.listEnvelope(rows, { page, limit, total: search.ids.length, fetchAll, search });
    }

    /**
     * The list response: rows, pager and, for a pasted ID list, which IDs it
     * could not show.
     * @private
     */
    listEnvelope(rows, { page, limit, total, fetchAll, search }) {
        const envelope = {
            data: this.transformWarehouseList(rows),
            pagination: fetchAll
                ? { page: 1, limit: total, total, totalPages: 1 }
                : { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
        if (search?.summary) envelope.search = search.summary;
        return envelope;
    }

    /**
     * Get coordinates ({ id, lat, lng }) for ALL warehouses matching the given
     * filters — no pagination. Lets the map plot the full filtered set while the
     * list view pages. Uses the same filter resolution as the list, so the map and
     * the list always agree. Rows without coordinates are dropped (can't be plotted).
     * @param {Object} options - Same query params as getAllWarehouses (paging/sort ignored)
     * @returns {Array<{id:number, lat:number, lng:number}>}
     */
    async getWarehouseCoordinates(options = {}, accessWhere = {}) {
        return this.executeOperation(async () => {
            const filters = (options && Object.keys(options).length > 0)
                ? this.validateData(options, (data) => WarehouseValidator.validateQuery(data))
                : {};

            const { where } = await this.resolveSearch(filters, accessWhere);
            const rows = await this.warehouseModel.findCoordinates(where);

            return rows
                .map((w) => ({
                    id: w.id,
                    lat: w.WarehouseData?.latitude ?? null,
                    lng: w.WarehouseData?.longitude ?? null,
                    availability: w.availability ?? null,
                }))
                .filter((p) => p.lat != null && p.lng != null);
        });
    }

    /**
     * Resolve validated query filters into a Prisma `where`, including the numeric
     * ranges that need a raw id pre-query (area on Int[] totalSpaceSqft, budget on
     * String ratePerSqft). Shared by the list and coordinates endpoints so they
     * filter identically.
     * @param {Object} filters - Validated query params
     * @returns {Promise<Object>} Prisma where clause
     * @private
     */
    async resolveWhere(filters) {
        const where = this.buildWhere(filters);

        const ranges = {
            areaMin: filters.minArea,
            areaMax: filters.maxArea,
            budgetMin: filters.minRate,
            budgetMax: filters.maxRate,
        };
        if (Object.values(ranges).some((v) => v != null)) {
            const ids = await this.warehouseModel.findIdsByNumericRange(ranges);
            where.id = { in: ids || [] };
        }

        const extras = await require('../warehouseQa/queueFilters').extraWhere(this.warehouseModel.prisma, filters);
        return Object.keys(extras).length ? { AND: [where, extras] } : where;
    }

    /**
     * Resolve filters plus the search box into the rows to show. Shared by the
     * list, the coordinates endpoint and GeoService's viewport reads, so every
     * view of a search shows the same warehouses.
     *
     * Search is matched and ranked in memory over the rows the other filters
     * allow (utils/warehouseSearchRanking). A pasted list of IDs ("412, 87,
     * 1503") keeps pasted order instead, and reports the IDs that do not exist
     * apart from those the active filters exclude.
     *
     * @param {Object} filters - Validated query params
     * @returns {Promise<{where: Object, search: ({ids: number[], summary?: Object}|null)}>}
     *   `where` selects exactly the rows to show; with a search it is narrowed to
     *   `search.ids`, which also holds their order. `search` is null without a term.
     */
    async resolveSearch(filters, accessWhere = {}) {
        const where = withAccessScope(await this.resolveWhere(filters), accessWhere);
        const term = filters.search?.trim();
        if (!term) return { where, search: null };

        const idList = parseIdList(term);
        const search = idList
            ? await this.resolveIdList(idList, where, accessWhere)
            : { ids: rankWarehouses(term, await this.warehouseModel.findSearchCandidates(where)).map((match) => match.row.id) };
        return { where: withAccessScope({ id: { in: search.ids } }, accessWhere), search };
    }

    /**
     * Resolve a pasted ID list against the active filters, keeping pasted order.
     * @param {{ids: number[], entries: Array<{text: string, id: (number|null)}>}} idList - from parseIdList
     * @param {Object} where - every filter except search
     * @returns {Promise<{ids: number[], summary: Object}>}
     * @private
     */
    async resolveIdList({ ids, entries }, where, accessWhere = {}) {
        const found = ids.length
            ? new Set(await this.warehouseModel.findIds({ AND: [where, { id: { in: ids } }] }))
            : new Set();

        // Distinguish filtered-out rows only within the caller's access scope.
        // An inaccessible warehouse must be indistinguishable from a missing ID.
        const unmatched = ids.filter((id) => !found.has(id));
        const existing = unmatched.length
            ? new Set(await this.warehouseModel.findIds(withAccessScope({ id: { in: unmatched } }, accessWhere)))
            : new Set();

        return {
            ids: ids.filter((id) => found.has(id)),
            summary: {
                mode: 'ids',
                requested: entries.length,
                missingIds: entries
                    .filter(({ id }) => id === null || (!found.has(id) && !existing.has(id)))
                    .map(({ text }) => text),
                excludedIds: unmatched.filter((id) => existing.has(id)).map(String),
            },
        };
    }

    /**
     * Get a warehouse by ID
     * @param {number} id - Warehouse ID
     * @returns {Object|null} Warehouse data or null if not found
     */
    async getWarehouseById(id) {
        return this.executeOperation(async () => {
            // Validate ID parameter
            this.validateData({ id: id.toString() }, (data) => WarehouseValidator.validateId(data));
            
            // Load computed proximity only for a single warehouse's view/edit screen.
            const warehouse = await this.warehouseModel.findById(id, {
                include: {
                    WarehouseData: true,
                    WarehouseProximity: {
                        select: {
                            category: true, status: true, landmarkName: true,
                            roadKm: true, driveMinutes: true, warnings: true,
                            computedFromLat: true, computedFromLng: true,
                        },
                    },
                },
            });
            
            if (!warehouse) {
                const error = new Error(`Warehouse with ID ${id} not found`);
                error.name = 'NotFoundError';
                error.statusCode = 404;
                throw error;
            }
            
            // Apply business transformations
            return this.transformWarehouse(warehouse);
        });
    }

    /**
     * Create a new warehouse
     * @param {Object} warehouseData - Warehouse data to create
     * @returns {Object} Created warehouse
     */
    async createWarehouse(warehouseData) {
        return this.executeOperation(async () => {
            // Validate input data
            const validatedData = this.validateData(warehouseData, (data) => WarehouseValidator.validateCreate(data));
            require('../utils/voiceNotes').retainVoiceNotes(validatedData);
            
            // Apply business rules and transformations
            const processedData = this.applyCreateBusinessRules(validatedData);
            await this.applyMicroMarketTags(processedData);

            // Create warehouse through model
            const newWarehouse = await this.warehouseModel.create(processedData);
            
            // Apply post-creation business logic
            return this.transformWarehouse(newWarehouse);
        });
    }

    /**
     * Update an existing warehouse
     * @param {number} id - Warehouse ID
     * @param {Object} updateData - Data to update
     * @param {Object} [user] - Authenticated editor, supplied by the controller
     * @returns {{warehouse: Object, changes: Array<{field: string, from: *, to: *}>}}
     *   The updated warehouse plus the field-level diff that was applied, for audit logging
     */
    async updateWarehouse(id, updateData, user) {
        return this.executeOperation(async () => {
            // Validate ID parameter
            this.validateData({ id: id.toString() }, (data) => WarehouseValidator.validateId(data));
            
            // Validate update data
            const { expectedAvailability, expectedFormValues, ...validatedData } = this.validateData(updateData, (data) => WarehouseValidator.validateUpdate(data));
            
            // Fetch the pre-update row rather than just checking existence: it is
            // the "before" side of the audit diff, and it costs the same round trip.
            const existing = await this.warehouseModel.findById(id);
            if (!existing) {
                const error = new Error(`Warehouse with ID ${id} not found`);
                error.name = 'NotFoundError';
                error.statusCode = 404;
                throw error;
            }
            
            // Preserve attribution and independently validate only changed form fields.
            if (user) require('../utils/warehouseAccess').assertWarehouseUpdateAccess(user, existing, updateData);
            delete validatedData.uploadedBy;
            const { validateFormChanges, formUpdateGuard, prepareFormUpdate } = require('../utils/formChanges');
            prepareFormUpdate(existing, validatedData, expectedFormValues);
            await validateFormChanges(existing, validatedData);
            await refreshCoordinates(existing, validatedData);

            // Apply business rules for updates
            const processedData = this.applyUpdateBusinessRules(validatedData);
            const formGuard = formUpdateGuard(existing, processedData);
            const availabilityGuard = prepareAvailabilityUpdate(existing, processedData, expectedAvailability);
            require('../utils/voiceNotes').retainVoiceNotes(processedData, existing);
            // Re-tag only when this edit carries coordinates; a partial update that
            // doesn't touch location keeps whatever tag the row already has.
            await this.applyMicroMarketTags(processedData);

            // Diff before the write, against the processed payload — so the audit
            // trail records the values actually being persisted (normalized contact
            // number, derived micro-market tags), not the raw request body.
            const changes = computeChanges(
                // Prisma exposes the relation as `WarehouseData`; the update payload
                // uses `warehouseData`. Align them so nested edits diff correctly.
                { ...existing, warehouseData: existing.WarehouseData || {} },
                processedData,
                { nested: ['warehouseData'] },
            );

            // An unchanged save must not issue a write: a later concurrent edit
            // could otherwise be overwritten without updating its attribution.
            if (!changes.length) return { warehouse: this.transformWarehouse(existing), changes };

            // Set server-owned attribution after validation; client-supplied
            // lastEditedBy/updatedBy fields are not part of the writable schema.
            const lastEditedBy = editorIdentity(user);
            if (lastEditedBy) processedData.lastEditedBy = lastEditedBy;

            // Update warehouse through model
            const updatedWarehouse = formGuard
                ? await this.warehouseModel.update(id, processedData, availabilityGuard, lastEditedBy ? { actorEmail: lastEditedBy } : undefined, formGuard)
                : lastEditedBy
                ? await this.warehouseModel.update(id, processedData, availabilityGuard, { actorEmail: lastEditedBy })
                : await this.warehouseModel.update(id, processedData, availabilityGuard);
            
            // Apply post-update business logic
            return { warehouse: this.transformWarehouse(updatedWarehouse), changes };
        });
    }

    /**
     * Delete a warehouse
     * @param {number} id - Warehouse ID
     * @returns {boolean} True if deleted successfully
     */
    async deleteWarehouse(id) {
        return this.executeOperation(async () => {
            // Validate ID parameter
            this.validateData({ id: id.toString() }, (data) => WarehouseValidator.validateId(data));
            
            // Check if warehouse exists
            const exists = await this.warehouseModel.exists(id);
            if (!exists) {
                const error = new Error(`Warehouse with ID ${id} not found`);
                error.name = 'NotFoundError';
                error.statusCode = 404;
                throw error;
            }
            
            // Apply business rules for deletion
            await this.applyDeleteBusinessRules(id);
            
            // Delete warehouse through model
            await this.warehouseModel.delete(id);
            
            return true;
        });
    }

    /**
     * Search warehouses by criteria
     * @param {Object} searchCriteria - Search parameters
     * @returns {Array} Array of matching warehouses
     */
    async searchWarehouses(searchCriteria, accessWhere = {}) {
        return this.executeOperation(async () => {
            // Validate search criteria
            const validatedCriteria = this.validateSearchCriteria(searchCriteria);
            
            // Apply business rules for search
            const processedCriteria = this.applySearchBusinessRules(validatedCriteria);
            
            // Search warehouses through model
            const warehouses = await this.warehouseModel.search(processedCriteria, accessWhere);
            
            // Apply business transformations
            return this.transformWarehouseList(warehouses);
        });
    }

    /**
     * Get warehouse statistics
     * @returns {Object} Warehouse statistics
     */
    async getWarehouseStatistics(accessWhere = {}) {
        return this.executeOperation(async () => {
            // Get statistics from model
            const stats = await this.warehouseModel.getStatistics(accessWhere);
            
            // Apply business transformations to statistics
            return this.transformStatistics(stats);
        });
    }

    /**
     * Get contact number for a specific warehouse (bypasses redaction)
     * @param {number} warehouseId - Warehouse ID
     * @returns {Object} Contact info { contactNumber, contactPerson }
     */
    async getContactNumber(warehouseId) {
        return this.executeOperation(async () => {
            this.validateData({ id: warehouseId.toString() }, (data) => WarehouseValidator.validateId(data));

            const warehouse = await this.warehouseModel.findById(warehouseId);
            if (!warehouse) {
                const error = new Error(`Warehouse with ID ${warehouseId} not found`);
                error.name = 'NotFoundError';
                error.statusCode = 404;
                throw error;
            }

            return { contactNumber: warehouse.contactNumber, contactPerson: warehouse.contactPerson };
        });
    }

    /**
     * Build query options from request parameters
     * @param {Object} options - Request options
     * @returns {Object} Processed query options
     * @private
     */
    /**
     * Build a Prisma `where` clause from validated query filters.
     *
     * Combines string/boolean and nested WarehouseData filters. Free-text search
     * is not part of this clause: resolveSearch matches and ranks it over the
     * rows this clause selects. Numeric area and budget ranges are intersected
     * afterwards by resolveWhere.
     *
     * @param {Object} filters - Validated query params
     * @returns {Object} Prisma where clause ({} = match all)
     * @private
     */
    buildWhere(filters) {
        const where = {};
        // Relation filters and multi-clause conditions go in an AND array so they
        // compose cleanly with the top-level keys.
        const and = [];

        // Explicit id list ("3,17,42"). Goes in the AND array so it intersects
        // cleanly with the numeric-range id pre-query instead of clobbering it.
        if (filters.ids) {
            const idList = [...new Set(
                filters.ids.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
            )];
            and.push({ id: { in: idList } });
        }

        // Simple case-insensitive "contains" filters on top-level string columns.
        const containsFields = [
            'city', 'state', 'zone', 'warehouseType',
            'warehouseOwnerType', 'availability', 'isBroker', 'uploadedBy',
            'contactPerson', 'listing_type', 'status',
        ];
        for (const field of containsFields) {
            if (filters[field]) {
                where[field] = { contains: filters[field], mode: 'insensitive' };
            }
        }

        // Visibility ('visible' | 'hidden'). 'hidden' includes both false and null,
        // matching the old client-side semantics (anything not explicitly visible).
        if (filters.visibility === 'visible') {
            where.visibility = true;
        } else if (filters.visibility === 'hidden') {
            and.push({ OR: [{ visibility: false }, { visibility: null }] });
        }

        // Fire NOC lives on the WarehouseData relation. 'available' => true;
        // 'not_available' => everything else (false, null, or no WarehouseData row).
        if (filters.fireNoc === 'available') {
            and.push({ WarehouseData: { is: { fireNocAvailable: true } } });
        } else if (filters.fireNoc === 'not_available') {
            and.push({ NOT: { WarehouseData: { is: { fireNocAvailable: true } } } });
        }

        // Land type also lives on WarehouseData.
        if (filters.landType) {
            and.push({ WarehouseData: { is: { landType: { contains: filters.landType, mode: 'insensitive' } } } });
        }

        if (and.length > 0) where.AND = and;
        return where;
    }

    /**
     * Apply business rules for warehouse creation
     * @param {Object} data - Validated warehouse data
     * @returns {Object} Processed data
     * @private
     */
    applyCreateBusinessRules(data) {
        validateReviewAvailability(data);
        // Apply business transformations
        const processedData = { ...data };
        
        // Ensure required nested data structure
        if (!processedData.warehouseData) {
            processedData.warehouseData = {};
        }
        
        // Apply default values or business logic
        if (!processedData.availability) {
            processedData.availability = 'Yes';
        }
        
        // Normalize contact number format
        if (processedData.contactNumber) {
            processedData.contactNumber = this.normalizeContactNumber(processedData.contactNumber);
        }
        
        // Validate space requirements
        if (processedData.totalSpaceSqft && Array.isArray(processedData.totalSpaceSqft)) {
            processedData.totalSpaceSqft = processedData.totalSpaceSqft.filter(space => space > 0);
        }

        return processedData;
    }

    /**
     * Apply business rules for warehouse updates
     * @param {Object} data - Validated update data
     * @returns {Object} Processed data
     * @private
     */
    applyUpdateBusinessRules(data) {
        const processedData = { ...data };
        
        // Normalize contact number if provided
        if (processedData.contactNumber) {
            processedData.contactNumber = this.normalizeContactNumber(processedData.contactNumber);
        }
        
        // Validate space requirements if provided
        if (processedData.totalSpaceSqft && Array.isArray(processedData.totalSpaceSqft)) {
            processedData.totalSpaceSqft = processedData.totalSpaceSqft.filter(space => space > 0);
        }

        return processedData;
    }

    /**
     * Apply business rules for warehouse deletion
     * @param {number} id - Warehouse ID
     * @private
     */
    async applyDeleteBusinessRules(id) {
        // Add any business logic for deletion
        // For example: check if warehouse has active bookings, etc.
        // This is a placeholder for future business rules
    }

    /**
     * Validate search criteria
     * @param {Object} criteria - Search criteria
     * @returns {Object} Validated criteria
     * @private
     */
    validateSearchCriteria(criteria) {
        // Basic validation for search criteria
        const validatedCriteria = {};
        
        if (criteria.city && typeof criteria.city === 'string') {
            validatedCriteria.city = criteria.city.trim();
        }
        
        if (criteria.state && typeof criteria.state === 'string') {
            validatedCriteria.state = criteria.state.trim();
        }
        
        if (criteria.zone && typeof criteria.zone === 'string') {
            validatedCriteria.zone = criteria.zone.trim();
        }
        
        if (criteria.warehouseType && typeof criteria.warehouseType === 'string') {
            validatedCriteria.warehouseType = criteria.warehouseType.trim();
        }
        
        if (criteria.minSpace && !isNaN(criteria.minSpace)) {
            validatedCriteria.minSpace = [parseInt(criteria.minSpace)];
        }
        
        if (criteria.maxRate && typeof criteria.maxRate === 'string') {
            validatedCriteria.maxRate = criteria.maxRate;
        }
        
        return validatedCriteria;
    }

    /**
     * Apply business rules for search
     * @param {Object} criteria - Validated search criteria
     * @returns {Object} Processed criteria
     * @private
     */
    applySearchBusinessRules(criteria) {
        // Apply any business logic for search
        return criteria;
    }

    /**
     * Determines if contact info should be redacted.
     * Currently always true. When roles are added:
     *   return !options?.userRole || options.userRole !== 'admin';
     * @param {Object} options - Options that may contain role info
     * @returns {boolean} Whether to redact contact information
     */
    shouldRedactContact(options = {}) {
        return true;
    }

    /**
     * Transform warehouse data for response
     * @param {Object} warehouse - Raw warehouse data
     * @param {Object} options - Options for transformation (e.g. role context)
     * @returns {Object} Transformed warehouse data
     * @private
     */
    transformWarehouse(warehouse, options = {}) {
        if (!warehouse) return null;

        // Apply any business transformations
        const transformed = { ...warehouse, review_revision: warehouseReviewRevision(warehouse) };

        // Ensure consistent data structure
        if (!transformed.WarehouseData) {
            transformed.WarehouseData = {};
        }

        if (this.shouldRedactContact(options)) {
            delete transformed.contactNumber;
        }

        return transformed;
    }

    /**
     * Transform warehouse list for response
     * @param {Array} warehouses - Array of raw warehouse data
     * @param {Object} options - Options for transformation (e.g. role context)
     * @returns {Array} Array of transformed warehouse data
     * @private
     */
    transformWarehouseList(warehouses, options = {}) {
        return warehouses.map(warehouse => this.transformWarehouse(warehouse, options));
    }

    /**
     * Transform statistics for response
     * @param {Object} stats - Raw statistics
     * @returns {Object} Transformed statistics
     * @private
     */
    transformStatistics(stats) {
        return {
            ...stats,
            // Add any business logic for statistics transformation
            timestamp: new Date().toISOString()
        };
    }

    /**
     * Normalize contact number format
     * @param {string} contactNumber - Raw contact number
     * @returns {string} Normalized contact number
     * @private
     */
    normalizeContactNumber(contactNumber) {
        // Remove all non-digit characters
        const digits = contactNumber.replace(/\D/g, '');
        // An explicit international prefix already identifies the country.
        // Some international numbers have ten digits including that prefix.
        if (/^\+\d[\d\s().-]*$/.test(contactNumber.trim())) return `+${digits}`;

        // Apply basic formatting (this is a simple example)
        if (digits.length === 10) {
            return `+91${digits}`;
        } else if (digits.length === 12 && digits.startsWith('91')) {
            return `+${digits}`;
        }
        
        return contactNumber; // Return original if can't normalize
    }
}

module.exports = WarehouseService;
