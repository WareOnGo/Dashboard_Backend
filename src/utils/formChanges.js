const { z } = require('zod');
const { PPT_FORM_FIELDS, HANDOVER_FIELDS, BTS_OPTIONAL_FIELDS, isBtsWarehouse, isBlankAnswer, flatFormValues, pptFormIssues, sameFormAnswer } = require('./pptFormPolicy');
const AVAILABILITY_DETAIL_FIELDS = [{ key: 'status' }, { key: 'lockInDate' }];
const COORDINATES = ['latitude', 'longitude'];
const sameCoordinate = (a, b) => (a ?? null) === (b ?? null);
const sameAnswer = (key, a, b) => sameFormAnswer(key === 'lockInDate' ? 'handoverDate' : key, a, b);
const formValidationError = issues => Object.assign(new Error(issues[0].message), {
    name: 'ValidationError', statusCode: 400, issues,
});
// Snapshots may contain old missing/legacy answers. They are typed values, never
// Prisma predicates, and are request-only metadata, not warehouse columns.
const expectedFormValuesSchema = z.object({
    ...Object.fromEntries(PPT_FORM_FIELDS.map(field => {
        const schema = (field.kind === 'boolean' ? z.boolean()
            : field.kind === 'areas' ? z.array(z.number().int()) : z.string()).nullable();
        return [field.key, field.snapshotOptional ? schema.optional() : schema];
    })),
    handoverType: z.enum(['FIXED', 'VARIABLE']).nullable(),
    handoverDate: z.union([z.string(), z.date()]).nullable(),
    handoverLeadValue: z.number().int().nullable(),
    handoverLeadUnit: z.enum(['DAYS', 'WEEKS', 'MONTHS']).nullable(),
    // Optional for older Dashboard/Scout clients. Updated forms include these
    // originals so two intentional edits cannot silently overwrite each other.
    status: z.string().nullable().optional(),
    lockInDate: z.union([z.string(), z.date()]).nullable().optional(),
    latitude: z.number().finite().nullable().optional(),
    longitude: z.number().finite().nullable().optional(),
}).strict();

function prepareCoordinates(original, edits, expected, staged) {
    const before = flatFormValues(original), patch = flatFormValues(edits);
    const target = staged ? edits : edits.warehouseData;
    const touched = COORDINATES.filter(key => Object.hasOwn(patch, key));
    const urlChanged = Object.hasOwn(edits, 'googleLocation') && !sameAnswer('googleLocation', edits.googleLocation, before.googleLocation);
    const hasBaseline = expected && COORDINATES.every(key => Object.hasOwn(expected, key));
    const drop = () => touched.forEach(key => { delete target[key]; });
    // A new URL owns its derived coordinates. Never trust the browser's preview.
    if (urlChanged) {
        if (hasBaseline && COORDINATES.some(key => !sameCoordinate(expected[key], before[key]))) throw formConflict();
        drop(); return;
    }
    if (!touched.length) return;
    if (touched.every(key => sameCoordinate(patch[key], before[key]))) { drop(); return; }
    if (hasBaseline && touched.every(key => sameCoordinate(patch[key], expected[key]))) { drop(); return; }
    // Old clients resend the old pin with an unchanged URL. When that URL has
    // since changed, preserve the new location rather than restoring the old pin.
    if (!hasBaseline && expected && !sameAnswer('googleLocation', expected.googleLocation, before.googleLocation)) { drop(); return; }
    if (!hasBaseline || !sameAnswer('googleLocation', expected.googleLocation, before.googleLocation)
        || COORDINATES.some(key => !sameCoordinate(expected[key], before[key]))) {
        throw formConflict('The location changed or its original coordinates are missing. Refresh and reopen the form before editing coordinates.');
    }
    // Keep the pair together for derived micro-market tagging as well as guards.
    for (const key of COORDINATES) target[key] = Object.hasOwn(patch, key) ? patch[key] : before[key] ?? null;
}

// Drop values the user did not edit, and compare intentional edits against the
// browser's original answers. The later UPDATE guard still closes the DB race.
function prepareFormUpdate(original, edits, expected, { staged = false } = {}) {
    const read = flatFormValues(original), patch = flatFormValues(edits);
    const guardedDetails = AVAILABILITY_DETAIL_FIELDS.filter(field => expected != null && Object.hasOwn(expected, field.key));
    const touched = [...PPT_FORM_FIELDS, ...guardedDetails].filter(field => Object.hasOwn(patch, field.key)
        && (!field.snapshotOptional || Object.hasOwn(expected || {}, field.key)));
    const timingTouched = HANDOVER_FIELDS.some(key => Object.hasOwn(patch, key));
    const coordinatesTouched = COORDINATES.some(key => Object.hasOwn(patch, key));
    if (!touched.length && !timingTouched && !coordinatesTouched) return;
    if (expected == null) {
        throw formConflict('Refresh the list and reopen this form before saving. Its original answers are missing.');
    }
    const result = expectedFormValuesSchema.safeParse(expected);
    if (!result.success) throw formValidationError(result.error.issues);
    expected = result.data;
    const remove = field => {
        if (field.nested && !staged) delete edits.warehouseData?.[field.key];
        else delete edits[field.key];
    };
    for (const field of touched) {
        const key = field.key;
        // Keep missing mandatory BTS answers in a full-form patch so validation
        // can request them, even when the browser's baseline was also blank.
        if (isBtsWarehouse({ ...read, ...patch }) && !BTS_OPTIONAL_FIELDS.includes(key)
            && isBlankAnswer(patch[key]) && isBlankAnswer(read[key])) continue;
        if (sameAnswer(key, patch[key], expected[key]) || sameAnswer(key, patch[key], read[key])) remove(field);
        else if (!sameAnswer(key, read[key], expected[key])) throw formConflict();
    }
    prepareCoordinates(original, edits, expected, staged);
    if (timingTouched) {
        const intended = { ...expected, ...Object.fromEntries(HANDOVER_FIELDS.filter(key => Object.hasOwn(patch, key)).map(key => [key, patch[key]])) };
        const equalTiming = (a, b) => HANDOVER_FIELDS.every(key => sameFormAnswer(key, a[key], b[key]));
        const missingBtsTiming = isBtsWarehouse({ ...read, ...patch }) && pptFormIssues(read, edits)
            .some(issue => HANDOVER_FIELDS.includes(issue.path[0]));
        if (!missingBtsTiming && (equalTiming(intended, expected) || equalTiming(intended, read))) HANDOVER_FIELDS.forEach(key => { delete edits[key]; });
        else if (!equalTiming(read, expected)) throw formConflict();
    }
    if (!staged && edits.warehouseData && !Object.keys(edits.warehouseData).length) delete edits.warehouseData;
}

// Compare to the stored row, so unchanged missing/legacy values need no migration
// or historical flags. Accept the master relation and the flat staging mirror.
async function validateFormChanges(original, edits) {
    const issues = pptFormIssues(original, edits);
    if (issues.length) throw formValidationError(issues);
    for (const key of ['ratePerSqft', 'compliances']) {
        if (Object.hasOwn(edits, key) && edits[key] == null) edits[key] = '';
    }
    if (typeof edits.googleLocation === 'string') edits.googleLocation = edits.googleLocation.trim();
    return null;
}

// Compare-and-set predicates are part of the same UPDATE that saves the form.
// This closes the gap between reading an old blank and another editor filling it.
function formUpdateGuard(original, edits, { staged = false } = {}) {
    const before = flatFormValues(original), patch = flatFormValues(edits);
    const root = {}, nested = {};
    const btsChanged = Object.hasOwn(patch, 'warehouseType') && isBtsWarehouse(before) !== isBtsWarehouse({ ...before, ...patch });
    for (const field of [...PPT_FORM_FIELDS, ...AVAILABILITY_DETAIL_FIELDS]) {
        if (!Object.hasOwn(patch, field.key) && !(btsChanged && PPT_FORM_FIELDS.includes(field))) continue;
        const value = before[field.key] ?? null;
        (field.nested && !staged ? nested : root)[field.key] = Array.isArray(value) ? { equals: value } : value;
    }
    if (btsChanged || HANDOVER_FIELDS.some(key => Object.hasOwn(patch, key))) {
        for (const key of HANDOVER_FIELDS) root[key] = before[key] ?? null;
    }
    // Requiredness depends on the type read during validation. A concurrent type
    // switch must not permit a clear that is only valid for BTS.
    if (Object.keys(patch).some(key => BTS_OPTIONAL_FIELDS.includes(key) || ['land_parcel_size', 'listing_type'].includes(key))
        || (isBtsWarehouse(before) && Object.keys(root).length)) root.warehouseType = before.warehouseType;
    if (Object.hasOwn(edits, 'googleLocation') || COORDINATES.some(key => Object.hasOwn(patch, key))) {
        // A Maps lookup happens outside the transaction. Protect the coordinate
        // pair it replaces as well as the URL, including a missing data row.
        const coordinates = staged ? original : original.WarehouseData || original.warehouseData || {};
        root.googleLocation = original.googleLocation ?? null;
        for (const key of COORDINATES) (staged ? root : nested)[key] = coordinates[key] ?? null;
    }
    if (Object.keys(nested).length) {
        root.WarehouseData = { is: original.WarehouseData || original.warehouseData ? nested : null };
        // Guarded nested edits also advance the parent timestamp. Checking it
        // prevents a relation predicate from using an older statement snapshot
        // after waiting for a concurrent transaction to release the parent lock.
        if (Object.hasOwn(original, 'status_updated_at')) root.status_updated_at = original.status_updated_at;
    }
    return Object.keys(root).length ? root : null;
}
const formConflict = (message = 'Warehouse details changed while this form was open. Refresh the list, reopen the record, and check the latest values before saving.') => Object.assign(new Error(message), {
    name: 'FormConflictError', statusCode: 409, code: 'FORM_FIELDS_CHANGED',
});

module.exports = { validateFormChanges, formValidationError, formUpdateGuard, formConflict, prepareFormUpdate, expectedFormValuesSchema };
