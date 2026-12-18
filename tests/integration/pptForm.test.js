jest.mock('../../src/models/imagePipelineRepository.cjs', () => ({ registerWarehouseImages: jest.fn(async () => {}) }));
const { randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { createSchema } = require('../helpers/availabilityReviewDatabase');
const testDatabaseUrl = require('../helpers/testDatabaseUrl');
const WarehouseModel = require('../../src/models/warehouseModel');
const WarehouseService = require('../../src/services/warehouseService');
const StagedWarehouseModel = require('../../src/models/stagedWarehouseModel');
const StagingService = require('../../src/services/stagingService');
const WarehouseValidator = require('../../src/validators/warehouseValidator');
const { completePptForm, requiredPaths, patchForPath } = require('../fixtures/pptForm');
const { btsForm } = require('../fixtures/btsForm');
const { formUpdateGuard } = require('../../src/utils/formChanges');
const { pptFormSnapshot } = require('../../src/utils/pptFormPolicy');
const schema = 'behavior_qa_' + randomBytes(8).toString('hex');
const base = testDatabaseUrl(process.env.TEST_DATABASE_URL), url = new URL(base);
url.searchParams.set('schema', schema);
const root = new PrismaClient({ datasources: { db: { url: base } } });
const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
const model = new WarehouseModel(db), stagedModel = new StagedWarehouseModel(db);
const service = new WarehouseService(model), staging = new StagingService(stagedModel, service);
service.applyMicroMarketTags = jest.fn();
let created = false;
beforeAll(async () => {
    await root.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`); created = true;
    await createSchema(db);
    for (const table of ['Warehouse', 'StagedWarehouse']) await db.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "availabilityLastReviewedOn" date`);
});
afterAll(async () => {
    await db.$disconnect();
    if (created) await root.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    await root.$disconnect();
});
afterEach(() => { jest.restoreAllMocks(); });
const input = () => service.applyCreateBusinessRules(WarehouseValidator.validateCreateOrThrow({ ...completePptForm(), zone: 'NORTH' }));
const staged = data => stagedModel.create(staging.toStagedRow(data, { source: 'DASHBOARD', submittedBy: 'fixture@example.test' }));
const editMaster = async (id, edits, original) => service.updateWarehouse(id,
    { expectedFormValues: pptFormSnapshot(original || await model.findById(id)), ...edits });
const editStaged = async (id, edits, original) => staging.editSubmission(id,
    { expectedFormValues: pptFormSnapshot(original || await stagedModel.findByStagedId(id)), ...edits });

test('BTS blanks survive staging, approval, reopen and clearing without a database migration', async () => {
    const data = service.applyCreateBusinessRules(WarehouseValidator.validateCreateOrThrow(btsForm()));
    const row = await staged(data);
    expect(row).toMatchObject({ ratePerSqft: '', compliances: '', clearHeightFt: null, fireNocAvailable: null });
    const master = await staging.approveSubmission(row.id, { email: 'reviewer@example.test' });
    await editMaster(master.id, { ratePerSqft: '25', clearHeightFt: '30 feet', warehouseData: { fireNocAvailable: false } });
    await editMaster(master.id, { ratePerSqft: null, clearHeightFt: null, warehouseData: { fireNocAvailable: null } });
    expect(await model.findById(master.id)).toMatchObject({ warehouseType: 'BTS', ratePerSqft: '', compliances: '',
        clearHeightFt: null, WarehouseData: { fireNocAvailable: null } });
    await expect(editMaster(master.id, { warehouseType: 'PEB' })).rejects.toMatchObject({ statusCode: 400 });
    await editMaster(master.id, { ...completePptForm(), handoverLeadValue: 9, handoverLeadUnit: 'MONTHS' });
    expect(await model.findById(master.id)).toMatchObject({ warehouseType: 'PEB', ratePerSqft: '25', clearHeightFt: '30 feet' });
});

test.each([false, true])('a concurrent switch away from BTS prevents clearing a now-required field (staged=%s)', async pending => {
    const data = { ...input(), warehouseType: 'BTS', land_parcel_size: '2 acres' };
    const row = pending ? await staged(data) : await model.create(data);
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    jest.spyOn(pending ? stagedModel : model, pending ? 'findByStagedId' : 'findById').mockImplementationOnce(async (...args) => {
        const old = await read(...args);
        await (pending ? db.stagedWarehouse : db.warehouse).update({ where: { id: row.id }, data: { warehouseType: 'PEB' } });
        return old;
    });
    const edits = { expectedFormValues: pptFormSnapshot(row), clearHeightFt: null };
    await expect(pending ? staging.editSubmission(row.id, edits) : service.updateWarehouse(row.id, edits))
        .rejects.toMatchObject({ statusCode: 409, code: 'FORM_FIELDS_CHANGED' });
    expect(await read(row.id)).toMatchObject({ warehouseType: 'PEB', clearHeightFt: '30 feet' });
});

test('submission, staged correction, approval and master edits preserve complete answers', async () => {
    const row = await staged(input());
    await editStaged(row.id, { numberOfDocks: '2' });
    const master = await staging.approveSubmission(row.id, { email: 'reviewer@example.test' });
    expect(await model.findById(master.id)).toMatchObject({ numberOfDocks: '2', washroom_count: 'Male: 0; Female: 0',
        plinthHeightFt: '0 feet', WarehouseData: { fireNocAvailable: false, powerKva: 'As per requirement' } });
    await editMaster(master.id, { warehouseData: { powerKva: '125 HP' } });
    expect((await model.findById(master.id)).WarehouseData.powerKva).toBe('125 HP');
    await expect(staging.approveSubmission(row.id, { email: 'reviewer@example.test' })).rejects.toMatchObject({ statusCode: 409 });
});
test.each(requiredPaths)('staged and master writes cannot erase %s', async path => {
    const row = await staged(input());
    await expect(editStaged(row.id, patchForPath(path, null))).rejects.toMatchObject({ statusCode: 400 });
    const master = await staging.approveSubmission(row.id, { email: 'reviewer@example.test' });
    const before = await model.findById(master.id);
    await expect(editMaster(master.id, patchForPath(path, null))).rejects.toMatchObject({ name: 'ValidationError' });
    expect(await model.findById(master.id)).toEqual(before);
});
test('old pending submissions and master blanks survive unrelated edits, then become protected after filling', async () => {
    const data = input(); data.clearHeightFt = null; data.warehouseData.fireNocAvailable = null;
    data.handoverDate = null;
    const row = await staged(data);
    await editStaged(row.id, { scoutNotes: 'Confirmed owner', clearHeightFt: null, handoverDate: null });
    const master = await staging.approveSubmission(row.id, { email: 'reviewer@example.test' });
    await editMaster(master.id, { scoutNotes: 'Visit arranged', warehouseData: { fireNocAvailable: null } });
    await editMaster(master.id, { clearHeightFt: '10 metres', warehouseData: { fireNocAvailable: false } });
    await expect(editMaster(master.id, { clearHeightFt: null })).rejects.toMatchObject({ statusCode: 400 });
    await expect(editMaster(master.id, { warehouseData: { fireNocAvailable: null } })).rejects.toMatchObject({ statusCode: 400 });
});
test.each([false, true].flatMap(pending => ['clearHeightFt', 'warehouseData.powerKva'].map(path => ({ pending, path }))))(
    'a value filled after the service read cannot be overwritten (staged=$pending, field=$path)', async ({ pending, path }) => {
    const nested = path.startsWith('warehouseData.');
    const key = path.split('.').at(-1), answer = nested ? '100 HP' : '40 feet';
    const data = input(); (nested ? data.warehouseData : data)[key] = null;
    const row = pending ? await staged(data) : await model.create(data);
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    jest.spyOn(pending ? stagedModel : model, pending ? 'findByStagedId' : 'findById').mockImplementationOnce(async (...args) => {
        const old = await read(...args);
        await (pending ? db.stagedWarehouse : nested ? db.warehouseData : db.warehouse).update({
            where: pending || !nested ? { id: row.id } : { warehouseId: row.id }, data: { [key]: answer },
        });
        return old;
    });
    const update = { expectedFormValues: pptFormSnapshot(row), scoutNotes: 'Stale full form', ...patchForPath(path, nested ? '200 HP' : '50 feet') };
    await expect(pending ? staging.editSubmission(row.id, update) : service.updateWarehouse(row.id, update))
        .rejects.toMatchObject({ statusCode: 409, code: 'FORM_FIELDS_CHANGED' });
    const saved = await read(row.id);
    expect((nested && !pending ? saved.WarehouseData : saved)[key]).toBe(answer);
});

test.each([false, true])('stale unchanged answers are preserved, intentional conflicts rejected, retries idempotent (staged=%s)', async pending => {
    const row = pending ? await staged(input()) : await model.create(input());
    const edit = pending ? editStaged : editMaster;
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    const power = row => pending ? row.powerKva : row.WarehouseData.powerKva;
    await edit(row.id, { warehouseData: { powerKva: '200 kVA' } }, row);
    await edit(row.id, { address: 'Address edited in stale browser', warehouseData: { powerKva: power(row) } }, row);
    expect(power(await read(row.id))).toBe('200 kVA');
    await expect(edit(row.id, { warehouseData: { powerKva: '300 kVA' } }, row))
        .rejects.toMatchObject({ statusCode: 409, code: 'FORM_FIELDS_CHANGED' });
    const current = await read(row.id);
    const payload = { warehouseData: { powerKva: '300 kVA' } };
    await edit(row.id, payload, current);
    const afterFirstSave = await read(row.id);
    await edit(row.id, payload, current);
    expect(await read(row.id)).toEqual(afterFirstSave);
});
test.each([false, true])('saved washroom components and inactive handover values cannot be cleared (staged=%s)', async pending => {
    const data = { ...input(), washroom_count: 'Male: 3; Female: 2', handoverType: 'VARIABLE', handoverLeadValue: 2, handoverLeadUnit: 'WEEKS' };
    const row = pending ? await staged(data) : await model.create(data);
    const edit = pending ? editStaged : editMaster;
    for (const patch of [{ washroom_count: 'Female: 2' }, { washroom_count: 'Male: 3' }, { handoverDate: null }]) {
        await expect(edit(row.id, patch, row)).rejects.toMatchObject({ statusCode: 400 });
    }
    await edit(row.id, { washroom_count: 'Male: 0; Female: 2' }, row);
});
test.each([false, true])('unconfirmed floor loads preserve newer answers and reject stale replacements (staged=%s)', async pending => {
    const data = { ...input(), floorStrengthPerSqm: 'To be confirmed' };
    const row = pending ? await staged(data) : await model.create(data);
    const edit = pending ? editStaged : editMaster;
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    await edit(row.id, { floorStrengthPerSqm: '6 tonnes/sq m' }, row);
    await edit(row.id, { address: 'Address edited in stale browser', floorStrengthPerSqm: 'To be confirmed' }, row);
    expect((await read(row.id)).floorStrengthPerSqm).toBe('6 tonnes/sq m');
    await expect(edit(row.id, { floorStrengthPerSqm: '7 tonnes/sq m' }, row))
        .rejects.toMatchObject({ statusCode: 409, code: 'FORM_FIELDS_CHANGED' });
    const current = await read(row.id);
    await expect(edit(row.id, { floorStrengthPerSqm: null }, current)).rejects.toMatchObject({ statusCode: 400 });
    await edit(row.id, { floorStrengthPerSqm: 'To be confirmed' }, current);
    const saved = await read(row.id);
    expect(saved.floorStrengthPerSqm).toBe('To be confirmed');
    await edit(row.id, { floorStrengthPerSqm: 'To be confirmed' }, current);
    expect(await read(row.id)).toEqual(saved);
});
test('an old warehouse without WarehouseData can save unrelated edits and fill its missing answers', async () => {
    const row = await model.create(input());
    await db.warehouseData.deleteMany({ where: { warehouseId: row.id } });
    const old = await model.findById(row.id);
    await editMaster(row.id, { address: 'Legacy locality updated', warehouseData: { powerKva: null, fireNocAvailable: null } }, old);
    expect((await model.findById(row.id)).WarehouseData).toBeNull();
    await editMaster(row.id, { warehouseData: { powerKva: '100 kVA', fireNocAvailable: false } });
    expect((await model.findById(row.id)).WarehouseData).toMatchObject({ powerKva: '100 kVA', fireNocAvailable: false });
    await expect(editMaster(row.id, { warehouseData: { powerKva: null } })).rejects.toMatchObject({ statusCode: 400 });
});
test('two simultaneous fills of a missing details row have one winner', async () => {
    const row = await model.create(input());
    await db.warehouseData.deleteMany({ where: { warehouseId: row.id } });
    const old = await model.findById(row.id);
    const updates = ['100 kVA', '200 kVA'].map(powerKva => ({ warehouseData: { powerKva } }));
    const results = await Promise.allSettled(updates.map(update => model.update(row.id, update, undefined, undefined, formUpdateGuard(old, update))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
    expect(await db.warehouseData.count({ where: { warehouseId: row.id } })).toBe(1);
});
test.each([false, true])('missing browser baselines cannot bypass enforcement (staged=%s)', async pending => {
    const row = pending ? await staged(input()) : await model.create(input());
    const payload = { warehouseData: { powerKva: '200 kVA' } };
    await expect(pending ? staging.editSubmission(row.id, payload) : service.updateWarehouse(row.id, payload))
        .rejects.toMatchObject({ statusCode: 409, code: 'FORM_FIELDS_CHANGED' });
});
test.each([false, true])('concurrent guarded writes allow only one winner (nestedOnly=%s)', async nestedOnly => {
    const row = await model.create(input());
    const before = await model.findById(row.id);
    const edits = [
        { ...(!nestedOnly && { numberOfDocks: '2' }), warehouseData: { powerKva: '100 HP' } },
        { ...(!nestedOnly && { numberOfDocks: '3' }), warehouseData: { powerKva: '200 HP' } },
    ];
    const results = await Promise.allSettled(edits.map(edit => model.update(row.id, edit, undefined, undefined, formUpdateGuard(before, edit))));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason).toMatchObject({ statusCode: 409 });
    const winner = results.findIndex(r => r.status === 'fulfilled');
    expect(await model.findById(row.id)).toMatchObject({ ...(!nestedOnly && { numberOfDocks: edits[winner].numberOfDocks }), WarehouseData: edits[winner].warehouseData });
});

const locationSnapshot = row => ({ ...pptFormSnapshot(row),
    latitude: (row.WarehouseData || row).latitude ?? null, longitude: (row.WarehouseData || row).longitude ?? null });
test.each([false, true])('stale unrelated form cannot undo geocoding; manual stale edits conflict (staged=%s)', async pending => {
    const data = input(); data.warehouseData = { ...data.warehouseData, latitude: 12, longitude: 77 };
    const row = pending ? await staged(data) : await model.create(data);
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    const edit = patch => pending ? staging.editSubmission(row.id, patch) : service.updateWarehouse(row.id, patch);
    const next = 'https://www.google.com/maps?q=13,78';
    await edit({ expectedFormValues: locationSnapshot(row), googleLocation: next });
    await edit({ expectedFormValues: locationSnapshot(row), address: 'Unrelated correction', googleLocation: row.googleLocation,
        warehouseData: { latitude: 12, longitude: 77 } });
    const saved = await read(row.id);
    expect(saved.googleLocation).toBe(next);
    expect(saved.WarehouseData || saved).toMatchObject({ latitude: 13, longitude: 78 });
    await expect(edit({ expectedFormValues: locationSnapshot(row), warehouseData: { latitude: 14 } }))
        .rejects.toMatchObject({ statusCode: 409 });
    await edit({ expectedFormValues: locationSnapshot(saved), warehouseData: { latitude: 14 } });
    expect((await read(row.id)).WarehouseData || await read(row.id)).toMatchObject({ latitude: 14, longitude: 78 });
});

test.each([false, true])('a Maps edit after reading a manual coordinate update loses the guarded write (staged=%s)', async pending => {
    const data = input(); data.warehouseData = { ...data.warehouseData, latitude: 12, longitude: 77 };
    const row = pending ? await staged(data) : await model.create(data);
    const read = pending ? stagedModel.findByStagedId.bind(stagedModel) : model.findById.bind(model);
    jest.spyOn(pending ? stagedModel : model, pending ? 'findByStagedId' : 'findById').mockImplementationOnce(async (...args) => {
        const old = await read(...args);
        if (pending) await db.stagedWarehouse.update({ where: { id: row.id }, data: { googleLocation: 'https://www.google.com/maps?q=15,80', latitude: 15, longitude: 80 } });
        else await model.update(row.id, { googleLocation: 'https://www.google.com/maps?q=15,80', warehouseData: { latitude: 15, longitude: 80 } });
        return old;
    });
    const patch = { expectedFormValues: locationSnapshot(row), warehouseData: { latitude: 14 } };
    await expect(pending ? staging.editSubmission(row.id, patch) : service.updateWarehouse(row.id, patch))
        .rejects.toMatchObject({ statusCode: 409 });
    const saved = await read(row.id);
    expect(saved.WarehouseData || saved).toMatchObject({ latitude: 15, longitude: 80 });
});

describe('one receipt per warehouse form', () => {
    const { randomUUID } = require('node:crypto');
    const { toSubmissionResult } = require('../../src/utils/submissionResult');
    const user = { id: 'a', email: 'qa@example.test' };
    const form = () => ({ idempotencyKey: randomUUID(), user, submission: input() });

    test.each([false, true])('simultaneous retries run approval once and return the same receipt (auto=%s)', async auto => {
        const policy = { getAutoApprove: jest.fn(async () => auto) };
        const endpoint = new StagingService(stagedModel, service, policy);
        const data = form();
        const before = [await db.stagedWarehouse.count(), await db.warehouse.count()];
        const results = await Promise.all(Array.from({ length: 6 }, () => endpoint.createDashboardSubmission(data)));
        const receipt = toSubmissionResult(results[0]);
        expect(results.map(toSubmissionResult)).toEqual(Array(6).fill(receipt));
        expect(receipt.autoApproved).toBe(auto);
        expect(results.filter(row => !row.replayed)).toHaveLength(1);
        expect(policy.getAutoApprove).toHaveBeenCalledTimes(1);
        expect(await db.stagedWarehouse.count()).toBe(before[0] + 1);
        expect(await db.warehouse.count()).toBe(before[1] + Number(auto));
        const row = await stagedModel.findByStagedId(receipt.submissionId);
        expect(require('../../src/validators/stagingValidator').idSchema.safeParse({ id: row.id }).success).toBe(true);
        expect(row.rawPayload).toEqual(JSON.parse(JSON.stringify(data.submission)));
        expect(row.reviewMeta.submission.receipt).toEqual(receipt);
        expect(JSON.stringify(row)).not.toContain(data.idempotencyKey);

        // A retry describes the original save. It cannot undo a later decision.
        const reviewer = { email: 'reviewer@example.test' };
        if (auto) await endpoint.reopenSubmission(row.id, reviewer);
        else await endpoint.approveSubmission(row.id, reviewer);
        const retry = await endpoint.createDashboardSubmission(data);
        expect(toSubmissionResult(retry)).toEqual(receipt);
        expect(policy.getAutoApprove).toHaveBeenCalledTimes(1);
        expect(await db.stagedWarehouse.count()).toBe(before[0] + 1);
        expect(await db.warehouse.count()).toBe(before[1] + Number(!auto));
        expect((await stagedModel.findByStagedId(row.id)).reviewStatus).toBe(auto ? 'PENDING' : 'APPROVED');
    });

    test('edits and rejection keep the original receipt and other review metadata intact', async () => {
        const data = form();
        const reviewer = { email: 'reviewer@example.test' };
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const decide = jest.spyOn(endpoint, 'maybeAutoApprove').mockImplementationOnce(async row => {
            await db.stagedWarehouse.update({ where: { id: row.id },
                data: { reviewMeta: { ...row.reviewMeta, provenance: 'review fixture' } } });
            return row;
        });
        const first = await endpoint.createDashboardSubmission(data);
        await editStaged(first.id, { city: 'Another city' }, first);
        await endpoint.rejectSubmission(first.id, reviewer, 'Address needs confirmation');
        const retry = await endpoint.createDashboardSubmission(data);
        expect(toSubmissionResult(retry)).toEqual(toSubmissionResult(first));
        expect(decide).toHaveBeenCalledTimes(1);
        expect(await stagedModel.findByStagedId(first.id)).toMatchObject({
            reviewStatus: 'REJECTED', city: 'Another city', reviewMeta: { provenance: 'review fixture' },
        });
    });

    test('only the same submitter, source, key and content replay a saved form', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        const save = overrides => endpoint.createDashboardSubmission({ ...data, ...overrides });
        const first = await save({});
        const reordered = Object.fromEntries(Object.entries(data.submission).reverse());
        expect((await save({ submission: reordered })).id).toBe(first.id);
        await expect(save({ submission: { ...data.submission, city: 'Changed' } })).rejects.toMatchObject({ statusCode: 409 });
        await expect(save({ idempotencyKey: 'bad' })).rejects.toMatchObject({ statusCode: 400 });
        const second = await save({ idempotencyKey: randomUUID() });
        const other = await save({ user: { id: 'b', email: 'other@example.test' } });
        const scout = await endpoint.createScoutSubmission({ ...data, scout: user });
        expect(new Set([first.id, second.id, other.id, scout.id]).size).toBe(4);
    });

    test('a failed insert releases the key so a retry can create the row', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        const before = await db.stagedWarehouse.count();
        await db.$executeRawUnsafe('ALTER TABLE "StagedWarehouse" ADD CONSTRAINT block_insert CHECK (false) NOT VALID');
        try {
            await expect(endpoint.createDashboardSubmission(data)).rejects.toThrow();
            expect(await db.stagedWarehouse.count()).toBe(before);
        } finally {
            await db.$executeRawUnsafe('ALTER TABLE "StagedWarehouse" DROP CONSTRAINT block_insert');
        }
        await expect(endpoint.createDashboardSubmission(data)).resolves.toMatchObject({ reviewStatus: 'PENDING' });
        expect(await db.stagedWarehouse.count()).toBe(before + 1);
    });

    test('Scout can replay a receipt after attachment access expires without claiming the file again', async () => {
        const voice = { withAttachments: jest.fn(async (notes, scout, save) => save([{ ...notes[0], storageKey: 'private' }])) };
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false }, voice);
        const data = { scout: user, submission: { ...input(), scoutVoiceNotes: [{ id: randomUUID() }] }, idempotencyKey: randomUUID() };
        const first = await endpoint.createScoutSubmission(data);
        voice.withAttachments.mockRejectedValue(new Error('expired'));
        const replay = await endpoint.createScoutSubmission(data);
        expect(toSubmissionResult(replay)).toEqual(toSubmissionResult(first));
        expect(voice.withAttachments).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(replay)).not.toContain('private');
    });

    test('a voice note cannot substitute for the form key or replay later reviewer changes', async () => {
        const VoiceNoteService = require('../../src/services/voiceNoteService');
        const voice = new VoiceNoteService(db);
        const asset = { id: randomUUID(), createdAt: new Date(), storageKey: 'private/audio.m4a' };
        // Stub only the upload and lease. Look up parent references in PostgreSQL.
        jest.spyOn(voice, 'requireEnabled').mockImplementation(() => {});
        jest.spyOn(voice, 'ownAsset').mockResolvedValue(asset);
        jest.spyOn(voice, 'assets', 'get').mockReturnValue({ updateMany: async () => ({ count: 1 }) });
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false }, voice);
        const data = { scout: user, submission: { ...input(), scoutVoiceNotes: [{ id: asset.id }] }, idempotencyKey: randomUUID() };
        const first = await endpoint.createScoutSubmission(data);
        await editStaged(first.id, { city: 'Reviewer correction' });
        await expect(endpoint.createScoutSubmission({ ...data, idempotencyKey: randomUUID() }))
            .rejects.toMatchObject({ statusCode: 409 });

        // Simulate the concurrent insert landing between the initial lookup
        // and the recording claim. The original receipt still wins.
        jest.spyOn(db.stagedWarehouse, 'findUnique').mockResolvedValueOnce(null);
        const replay = await endpoint.createScoutSubmission(data);
        expect(replay.replayed).toBe(true);
        expect(toSubmissionResult(replay)).toEqual(toSubmissionResult(first));
        const legacy = await endpoint.createScoutSubmission({ ...data, idempotencyKey: undefined });
        expect(legacy.replayed).toBe(true);
        expect(toSubmissionResult(legacy)).toEqual(toSubmissionResult(first));
    });

    test('recovery after a manual approval never returns reviewer edits or calls it auto-approved', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        jest.spyOn(endpoint, 'maybeAutoApprove').mockRejectedValueOnce(new Error('interrupted'));
        await expect(endpoint.createDashboardSubmission(data)).rejects.toThrow('interrupted');
        const saved = endpoint.maybeAutoApprove.mock.calls[0][0];
        await editStaged(saved.id, { city: 'Reviewer correction' }, saved);
        const published = await endpoint.approveSubmission(saved.id, { email: 'reviewer@example.test' });
        await db.stagedWarehouse.update({ where: { id: saved.id }, data: { submittedAt: new Date(0) } });
        const receipt = await endpoint.createDashboardSubmission(data);
        expect(toSubmissionResult(receipt)).toEqual(toSubmissionResult(saved));
        expect((await stagedModel.findByStagedId(saved.id)).warehouseId).toBe(published.id);
    });

    test('auto-approval saves its receipt before a crash and a subsequent reopen', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => true });
        const data = form();
        const decide = endpoint.maybeAutoApprove.bind(endpoint);
        let promoted;
        jest.spyOn(endpoint, 'maybeAutoApprove').mockImplementationOnce(async row => {
            promoted = await decide(row);
            throw new Error('interrupted after promotion');
        });
        await expect(endpoint.createDashboardSubmission(data)).rejects.toThrow('interrupted after promotion');
        expect(promoted.reviewStatus).toBe('APPROVED');
        await endpoint.reopenSubmission(promoted.id, { email: 'reviewer@example.test' });
        await db.stagedWarehouse.update({ where: { id: promoted.id }, data: { submittedAt: new Date(0) } });
        const retry = await endpoint.createDashboardSubmission(data);
        expect(toSubmissionResult(retry)).toEqual(toSubmissionResult(promoted));
        expect((await stagedModel.findByStagedId(promoted.id)).reviewStatus).toBe('PENDING');
    });

    test('a slow save returns a retryable conflict until the original approval finishes', async () => {
        const entered = Promise.withResolvers();
        const resume = Promise.withResolvers();
        const endpoint = new StagingService(stagedModel, service, {
            getAutoApprove: async () => { entered.resolve(); return resume.promise; },
        });
        const data = form();
        const before = await db.warehouse.count();
        const first = endpoint.createDashboardSubmission(data);
        await entered.promise;
        try {
            await expect(endpoint.createDashboardSubmission(data))
                .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('still processing') });
        } finally { resume.resolve(true); }
        const receipt = toSubmissionResult(await first);
        expect(receipt.autoApproved).toBe(true);
        expect(toSubmissionResult(await endpoint.createDashboardSubmission(data))).toEqual(receipt);
        expect(await db.warehouse.count()).toBe(before + 1);
    });

    test('a lost database acknowledgement after publication returns the committed warehouse ID', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => true });
        const promote = stagedModel.promote.bind(stagedModel);
        let published;
        jest.spyOn(stagedModel, 'promote').mockImplementationOnce(async (...args) => {
            published = await promote(...args);
            throw new Error('connection lost after commit');
        });
        const data = form();
        const first = await endpoint.createDashboardSubmission(data);
        expect(first).toMatchObject({ warehouseId: published.id, autoApproved: true });
        expect(toSubmissionResult(await endpoint.createDashboardSubmission(data))).toEqual(toSubmissionResult(first));
        expect(stagedModel.promote).toHaveBeenCalledTimes(1);
    });

    test('a stalled auto-approver cannot publish after a retry recovered a pending receipt', async () => {
        const entered = Promise.withResolvers();
        const resume = Promise.withResolvers();
        const endpoint = new StagingService(stagedModel, service, {
            getAutoApprove: async () => { entered.resolve(); return resume.promise; },
        });
        const data = form();
        const before = await db.warehouse.count();
        const decide = jest.spyOn(endpoint, 'maybeAutoApprove');
        const first = endpoint.createDashboardSubmission(data);
        await entered.promise;
        const saved = decide.mock.calls[0][0];
        let retry;
        try {
            await db.stagedWarehouse.update({ where: { id: saved.id }, data: { submittedAt: new Date(0) } });
            retry = await endpoint.createDashboardSubmission(data);
        } finally { resume.resolve(true); }
        expect(toSubmissionResult(await first)).toEqual(toSubmissionResult(retry));
        expect(retry.reviewStatus).toBe('PENDING');
        expect((await stagedModel.findByStagedId(saved.id)).reviewStatus).toBe('PENDING');
        expect(await db.warehouse.count()).toBe(before);
    });

    test('deletion waits for a save but a crashed writer cannot block permanent deletion forever', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        jest.spyOn(endpoint, 'maybeAutoApprove').mockRejectedValueOnce(new Error('interrupted'));
        await expect(endpoint.createDashboardSubmission(data)).rejects.toThrow('interrupted');
        const { id } = endpoint.maybeAutoApprove.mock.calls[0][0];
        await expect(endpoint.deleteSubmission(id)).rejects.toMatchObject({ statusCode: 409 });
        await db.stagedWarehouse.update({ where: { id }, data: { submittedAt: new Date(0) } });
        await endpoint.deleteSubmission(id);
        expect(await db.stagedWarehouse.findUnique({ where: { id } })).toBeNull();
    });

    test('a delete racing with approval cannot erase the new warehouse link or its receipt', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        const receipt = await endpoint.createDashboardSubmission(data);
        const stale = await stagedModel.findByStagedId(receipt.id);
        const published = await endpoint.approveSubmission(receipt.id, { email: 'reviewer@example.test' });
        await expect(stagedModel.deleteStaged(stale)).rejects.toMatchObject({ statusCode: 409 });
        expect((await endpoint.createDashboardSubmission(data)).replayed).toBe(true);
        await endpoint.deleteSubmission(receipt.id);
        expect(await stagedModel.findByStagedId(receipt.id)).toBeNull();
        expect(await db.warehouse.count({ where: { id: published.id } })).toBe(1);
    });

    test('a crash after staging permits receipt recovery without another promotion attempt', async () => {
        const endpoint = new StagingService(stagedModel, service, { getAutoApprove: async () => false });
        const data = form();
        jest.spyOn(endpoint, 'maybeAutoApprove').mockRejectedValueOnce(new Error('simulated interruption'));
        await expect(endpoint.createDashboardSubmission(data)).rejects.toThrow('simulated interruption');
        const saved = endpoint.maybeAutoApprove.mock.calls[0][0];
        await db.stagedWarehouse.update({ where: { id: saved.id }, data: { submittedAt: new Date(0) } });
        const replay = await endpoint.createDashboardSubmission(data);
        expect(replay).toMatchObject({ id: saved.id, reviewStatus: 'PENDING', replayed: true });
        expect(endpoint.maybeAutoApprove).toHaveBeenCalledTimes(1);
    });
});
