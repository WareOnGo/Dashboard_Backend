const { btsForm, btsOptionalPaths } = require('../fixtures/btsForm');
const { completePptForm, patchForPath } = require('../fixtures/pptForm');
const { pptFormIssues, pptFieldRequired, pptFormSnapshot } = require('../../src/utils/pptFormPolicy');
const WarehouseValidator = require('../../src/validators/warehouseValidator');
const StagingValidator = require('../../src/validators/stagingValidator');
const { prepareFormUpdate, validateFormChanges, formUpdateGuard, expectedFormValuesSchema } = require('../../src/utils/formChanges');

test('BTS can be created with only land/site details and a construction lead time', () => {
    expect(pptFormIssues(null, btsForm())).toEqual([]);
    expect(WarehouseValidator.validateCreate(btsForm())).toMatchObject({ success: true, data: { ratePerSqft: '', compliances: '' } });
});

test.each(btsOptionalPaths)('BTS accepts blank %s on creation and intentional clearing on edit', path => {
    for (const value of [undefined, null, '', ' ']) {
        const patch = patchForPath(path, value);
        const data = { ...btsForm(), ...patch, warehouseData: { ...btsForm().warehouseData, ...patch.warehouseData } };
        expect(pptFormIssues(null, data)).toEqual([]);
        // Boolean controls send null for an unanswered choice, never a string.
        expect(WarehouseValidator.validateCreate(data).success)
            .toBe(path !== 'warehouseData.fireNocAvailable' || typeof value !== 'string');
        expect(pptFormIssues({ ...completePptForm(), warehouseType: 'BTS', land_parcel_size: '2 acres' }, patch)).toEqual([]);
    }
    expect(pptFieldRequired(null, path.split('.').at(-1), btsForm())).toBe(false);
});

test.each(['PEB', 'RCC', 'Shed'])('switching a saved BTS to %s requires all newly mandatory answers', warehouseType => {
    const issues = pptFormIssues(btsForm(), { warehouseType });
    expect(issues.map(issue => issue.path.join('.')).sort()).toEqual([...btsOptionalPaths].sort());
    for (const path of btsOptionalPaths) expect(pptFieldRequired(btsForm(), path.split('.').at(-1), { warehouseType })).toBe(true);
    expect(pptFieldRequired(btsForm(), 'land_parcel_size', { warehouseType })).toBe(false);
    expect(pptFormIssues(btsForm(), { ...completePptForm(), warehouseType, handoverLeadValue: 9, handoverLeadUnit: 'MONTHS' })).toEqual([]);
});

test('switching to BTS requires a land parcel size and retains existing building answers', () => {
    expect(pptFormIssues(completePptForm(), { warehouseType: 'BTS' })).toEqual([
        expect.objectContaining({ path: ['land_parcel_size'] }),
    ]);
    expect(pptFormIssues(completePptForm(), { warehouseType: 'BTS', land_parcel_size: '2 acres' })).toEqual([]);
    expect(pptFormIssues(null, completePptForm())).toEqual([]);
});

test('switching to BTS preserves unchanged legacy optional answers but rejects newly entered invalid ones', () => {
    const original = { ...completePptForm(), clearHeightFt: '20–25 feet', washroom_count: '5 total', ventilationType: 'Natural' };
    const changeType = { warehouseType: 'BTS', land_parcel_size: '2 acres' };
    expect(pptFormIssues(original, changeType)).toEqual([]);
    expect(pptFormIssues(original, { ...original, ...changeType })).toEqual([]);
    expect(pptFormIssues(original, { ...changeType, clearHeightFt: '30 bananas' }))
        .toEqual([expect.objectContaining({ path: ['clearHeightFt'] })]);
});

test.each([
    ['clearHeightFt', '30 bananas'], ['numberOfDocks', '-1'], ['floorStrengthPerSqm', '0'],
    ['warehouseData.fireNocAvailable', 'false'], ['ventilationType', 'None, Turbo'],
    ['land_parcel_size', '0 acres'], ['land_parcel_size', '2 bananas'],
])('optional BTS fields still validate supplied %s', (path, value) => {
    expect(pptFormIssues(btsForm(), patchForPath(path, value))).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: path.split('.') }),
    ]));
});

test('BTS accepts genuine zero counts, No and a partial washroom count', () => {
    expect(pptFormIssues(btsForm(), { numberOfDocks: '0', plinthHeightFt: '0 feet', washroom_count: 'Male: 0',
        warehouseData: { fireNocAvailable: false, powerKva: '0 kVA' } })).toEqual([]);
    expect(pptFormIssues({ ...btsForm(), washroom_count: 'Male: 2; Female: 1' }, { washroom_count: 'Female: 1' })).toEqual([]);
});

test('mandatory land and handover blanks are rejected on full BTS edits after snapshot preparation', async () => {
    const original = { ...btsForm(), land_parcel_size: null, handoverLeadValue: null, handoverLeadUnit: null };
    const edits = { ...original, expectedFormValues: undefined };
    prepareFormUpdate(original, edits, pptFormSnapshot(original));
    await expect(validateFormChanges(original, edits)).rejects.toMatchObject({ issues: expect.arrayContaining([
        expect.objectContaining({ path: ['land_parcel_size'] }),
        expect.objectContaining({ path: ['handoverLeadValue'] }),
        expect.objectContaining({ path: ['handoverLeadUnit'] }),
    ]) });
    // Availability-only users can still save an unrelated partial update.
    await expect(validateFormChanges(original, { availability: 'Yes' })).resolves.toBeNull();
});

test('partial parsing never inserts unanswered commercial fields into unrelated edits or ingest', () => {
    expect(WarehouseValidator.validateUpdate({ address: 'New address' }).data).toEqual({ address: 'New address' });
    expect(StagingValidator.ingestSchema.parse({ address: 'New address' })).toEqual({ address: 'New address' });
});

test.each(['handoverLeadValue', 'handoverLeadUnit'])('an unchanged incomplete BTS %s is still required', key => {
    const row = { ...btsForm(), [key]: null };
    const edits = { ...row };
    prepareFormUpdate(row, edits, pptFormSnapshot(row));
    expect(pptFormIssues(row, edits)).toEqual(expect.arrayContaining([expect.objectContaining({ path: [key] })]));
});

test('old snapshots are compatible while new land/compliance snapshots reject stale edits', () => {
    const oldSnapshot = pptFormSnapshot(completePptForm());
    for (const key of ['compliances', 'land_parcel_size', 'listing_type']) delete oldSnapshot[key];
    expect(expectedFormValuesSchema.safeParse(oldSnapshot).success).toBe(true);
    expect(() => prepareFormUpdate(completePptForm(), { compliances: 'Updated' }, oldSnapshot)).not.toThrow();
    for (const key of ['compliances', 'land_parcel_size']) {
        const original = { ...btsForm(), compliances: 'CLU' };
        expect(() => prepareFormUpdate({ ...original, [key]: 'Concurrent edit' }, { [key]: 'My edit' }, pptFormSnapshot(original)))
            .toThrow(expect.objectContaining({ code: 'FORM_FIELDS_CHANGED' }));
    }
});

test('concurrent type changes and edits to previously blank specifications are guarded together', () => {
    expect(formUpdateGuard(btsForm(), { warehouseData: { powerKva: null } })).toMatchObject({ warehouseType: 'BTS' });
    expect(formUpdateGuard(btsForm(), { warehouseType: 'PEB', ...completePptForm() })).toMatchObject({
        warehouseType: 'BTS', clearHeightFt: null, compliances: null, handoverLeadValue: 9,
        WarehouseData: { is: expect.objectContaining({ powerKva: null, landType: 'Warehouse CLU' }) },
    });
});
