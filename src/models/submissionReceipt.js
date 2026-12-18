const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { toSubmissionResult } = require('../utils/submissionResult');

const WAIT_FOR_RECEIPT_MS = 2000;
const RECOVER_AFTER_MS = 60000;
const receiptFields = { submittedAt: true, reviewMeta: true, reviewStatus: true };

function isProcessing(row) {
    return Boolean(row.reviewMeta?.submission?.processingId) && row.reviewStatus === 'PENDING'
        && Date.now() - row.submittedAt.getTime() < RECOVER_AFTER_MS;
}

function requestHash(value) {
    // Object key order can change when rehydrating a draft. Array order matters.
    const json = JSON.stringify(value, (_, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    });
    return createHash('sha256').update(json).digest('hex');
}

function submissionError(message, statusCode = 409) {
    return Object.assign(new Error(message), { name: 'SubmissionError', statusCode });
}

function submissionRequest(key, source, actor, submission) {
    if (key === undefined) return null; // Older clients send no key.
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(key)) {
        throw submissionError('Invalid Idempotency-Key.', 400);
    }
    const owner = actor.id ?? actor.empid ?? actor.email;
    if (owner == null) throw submissionError('Missing submission identity.', 401);

    // Name-based UUIDv8. Keep the form identity independent of its contents
    // so changing an already accepted payload causes a conflict.
    const bytes = createHash('sha256').update(JSON.stringify([source, owner, key])).digest();
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.subarray(0, 16).toString('hex');
    const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    return { id, requestHash: requestHash(submission) };
}

function readSubmission(row, request) {
    const saved = row?.reviewMeta?.submission;
    if (!saved || saved.receipt?.id !== request.id) {
        throw submissionError('The original submission is no longer available.');
    }
    if (saved.requestHash !== request.requestHash) {
        throw submissionError('This form was already submitted with different details. Check the original before starting a new form.');
    }
    return saved;
}

// Only the original writer, a reviewer or recovery can settle a pending save.
// Promotion competes for this same row and records the warehouse ID atomically.
// Never reconstruct the receipt from editable fields or a later review decision.
async function settlePending(db, request, processingId) {
    const [updated] = await db.$queryRaw`
        UPDATE "StagedWarehouse"
        SET "reviewMeta" = "reviewMeta" #- '{submission,processingId}'
        WHERE id = ${request.id}
          AND "reviewMeta" #>> '{submission,processingId}' = ${processingId}
        RETURNING "reviewMeta"
    `;
    const row = updated || await db.stagedWarehouse.findUnique({ where: { id: request.id }, select: receiptFields });
    const saved = readSubmission(row, request);
    if (saved.processingId) throw submissionError('Submission still processing. Retry shortly.');
    return saved.receipt;
}

async function replaySubmission(db, request) {
    const deadline = Date.now() + WAIT_FOR_RECEIPT_MS;
    let wait = 40;
    for (;;) {
        const row = await db.stagedWarehouse.findUnique({ where: { id: request.id }, select: receiptFields });
        if (!row) return null;
        const saved = readSubmission(row, request);
        if (!saved.processingId) return { ...saved.receipt, replayed: true };
        if (!isProcessing(row)) {
            return { ...await settlePending(db, request, saved.processingId), replayed: true };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw submissionError('Submission still processing. Retry shortly.');
        await delay(Math.min(wait, remaining));
        wait = Math.min(500, wait * 2);
    }
}

async function createOnce(db, request, staged, approve) {
    // Insert the original pending receipt with the form. Only the winning
    // insert owns the right to attempt automatic approval.
    const { id, requestHash } = request;
    const processingId = randomUUID();
    const receipt = toSubmissionResult({ ...staged, id });
    const [created] = await db.stagedWarehouse.createManyAndReturn({
        data: [{
            ...staged, id, submittedAt: new Date(),
            reviewMeta: { ...staged.reviewMeta, submission: { requestHash, receipt, processingId } },
        }],
        skipDuplicates: true,
    });
    if (!created) {
        const replay = await replaySubmission(db, request);
        if (replay) return replay;
        throw submissionError('The original submission is no longer available.');
    }
    const result = await approve(created);
    // Successful automatic promotion already committed this receipt. On an
    // uncertain outcome settlePending reads back the durable result instead.
    if (result.reviewStatus === 'APPROVED') return toSubmissionResult(result);
    return settlePending(db, request, processingId);
}

module.exports = { submissionRequest, replaySubmission, createOnce, settlePending, isProcessing };
