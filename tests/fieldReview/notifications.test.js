const { FieldReviewNotifications, configuration, phoneE164 } = require('../../src/fieldReview/notifications');
const config = { endpoint: 'https://ramesh.invalid/v1/outbound-messages', dashboardUrl: 'https://dashboard.invalid', key: 'fixture-secret' };
const job = {
  id: 'event-1', reviewId: 'review-1', warehouseId: 4821, assigneeId: 2, leaseToken: 'lease-1', attempts: 1,
  payload: { to: '+919876543210', text: 'WH4821 assigned for QA', expiresInSeconds: 86400 }
};
let db, fetch, notifications;
beforeEach(() => {
  db = {
    appSetting: { findUnique: jest.fn().mockResolvedValue({ value: true }) },
    warehouseFieldReview: { findUnique: jest.fn().mockResolvedValue({ assigneeId: 2, closedAt: null }) },
    verifiedNumber: { count: jest.fn().mockResolvedValue(1), findUnique: jest.fn().mockResolvedValue({ phone_number: '98765 43210', is_active: true,
      email: 'employee@example.test', adminAccess: false, dashboardAccess: true,
      viewOwnWarehouseEntries: true, viewAllWarehouseEntries: true }) },
    warehouse: { findUnique: jest.fn().mockResolvedValue({ id: 4821, uploadedBy: 'employee@example.test' }) },
    warehouseFieldFlag: { count: jest.fn().mockResolvedValue(1) },
    $executeRaw: jest.fn().mockResolvedValue(1), $queryRaw: jest.fn().mockResolvedValue([])
  };
  fetch = jest.fn().mockResolvedValue({ status: 202, json: async () => ({ status: 'queued', messageId: 'message-1' }) });
  notifications = new FieldReviewNotifications(db, { config, fetch, logger: { warn: jest.fn() } });
  jest.spyOn(notifications, 'finish').mockResolvedValue();
  jest.spyOn(notifications, 'storageReady').mockResolvedValue(true);
});

test.each([
  ['9876543210', '+919876543210'], ['09876543210', '+919876543210'],
  ['+91 (98765) 43210', '+919876543210'], ['919876543210', '+919876543210'],
  ['00919876543210', '+919876543210'], ['+31612345678', '+31612345678'],
  ['+3312345678', '+3312345678'], ['test-9876543210', null], ['123', null],
  ['', null], [null, null], ['+0009876543210', null], ['1234567890123456', null]
])('normalizes stored phone %s', (input, expected) => expect(phoneE164(input)).toBe(expected));

test('disabled alerts need no credentials and do no database or network work', async () => {
  expect(configuration({})).toBeNull();
  const disabled = new FieldReviewNotifications(db, { config: null, fetch });
  await disabled.enqueue(db, {}, {});
  disabled.start();
  await disabled.wake();
  await disabled.stop();
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('enabled configuration validates server credentials and dashboard destination', () => {
  const env = { QA_WHATSAPP_ENABLED: 'true', RAMESH_API_URL: 'https://ramesh.invalid', RAMESH_AUTOMATION_API_KEY: 'fixture-secret', FRONTEND_URL: 'https://dashboard.invalid' };
  expect(configuration(env)).toEqual({ ...config, dashboardUrl: config.dashboardUrl + '/' });
  for (const changed of [{ RAMESH_AUTOMATION_API_KEY: '' }, { RAMESH_API_URL: 'http://public.invalid' }, { FRONTEND_URL: 'javascript:alert(1)' }, { RAMESH_API_URL: 'https://secret@public.invalid' }])
    expect(() => configuration({ ...env, ...changed })).toThrow('QA WhatsApp alerts require');
});

test.each(['RESPONDED', 'VERIFIED', 'CANCELLED', 'RETURNED'])('%s does not create an assignment alert', async action => {
  await notifications.enqueue(db, { action }, {});
  expect(db.$executeRaw).not.toHaveBeenCalled();
});

test('a no-op reassignment sends no alert', async () => {
  await notifications.enqueue(db, { action: 'REASSIGNED', payload: { previousAssigneeId: 2 } }, { assigneeId: 2 });
  expect(db.$executeRaw).not.toHaveBeenCalled();
});

test.each(['queued', 'duplicate'])('uses the exact Ramesh API contract for %s acceptance', async status => {
  fetch.mockResolvedValue({ status: 202, json: async () => ({ status, messageId: 'message-1' }) });
  await notifications.dispatch(job);
  expect(fetch).toHaveBeenCalledWith(config.endpoint, expect.objectContaining({
    method: 'POST', redirect: 'error', body: JSON.stringify(job.payload),
    headers: { 'Content-Type': 'application/json', 'X-Ramesh-Api-Key': config.key, 'Idempotency-Key': 'qa-assignment:event-1' }
  }));
  expect(notifications.finish).toHaveBeenCalledWith(job, 'ACCEPTED', null, 'message-1');
});

test.each([408, 429, 500, 503])('retries HTTP %s without changing the key or request', async status => {
  fetch.mockResolvedValue({ status });
  await notifications.dispatch(job);
  await notifications.dispatch({ ...job, attempts: 2 });
  expect(fetch.mock.calls[0][1].headers).toEqual(fetch.mock.calls[1][1].headers);
  expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
  expect(notifications.finish).toHaveBeenCalledWith(job, 'PENDING', 'HTTP_' + status);
});

test.each([400, 401, 403, 404, 409])('retains permanent HTTP %s failure for inspection', async status => {
  fetch.mockResolvedValue({ status });
  await notifications.dispatch(job);
  expect(notifications.finish).toHaveBeenCalledWith(job, 'FAILED', 'HTTP_' + status);
});

test('an ambiguous network response is retried without logging provider details', async () => {
  fetch.mockRejectedValue(new Error('secret provider body +919876543210'));
  await notifications.dispatch(job);
  expect(notifications.finish).toHaveBeenCalledWith(job, 'PENDING', 'TRANSPORT_ERROR');
  expect(notifications.logger.warn).not.toHaveBeenCalled();
});

test('an invalid acceptance response is retried', async () => {
  fetch.mockResolvedValue({ status: 202, json: async () => ({ status: 'full' }) });
  await notifications.dispatch(job);
  expect(notifications.finish).toHaveBeenCalledWith(job, 'PENDING', 'INVALID_RESPONSE');
});

test.each([
  ['warehouseFieldReview', { assigneeId: 3 }, 'ASSIGNMENT_CHANGED'],
  ['warehouseFieldReview', { assigneeId: 2, closedAt: new Date() }, 'ASSIGNMENT_CHANGED'],
  ['verifiedNumber', { is_active: false, phone_number: '9876543210' }, 'RECIPIENT_CHANGED'],
  ['verifiedNumber', { is_active: true, phone_number: '8765432109' }, 'RECIPIENT_CHANGED'],
  ['warehouse', null, 'WAREHOUSE_DELETED']
])('suppresses stale work when %s changes', async (model, row, code) => {
  db[model].findUnique.mockResolvedValue(row);
  await notifications.dispatch(job);
  expect(fetch).not.toHaveBeenCalled();
  expect(notifications.finish).toHaveBeenCalledWith(job, 'SKIPPED', code);
});

test('worker database failures are contained and a later wake can retry', async () => {
  db.$queryRaw.mockRejectedValueOnce(new Error('private database details'));
  await expect(notifications.wake()).resolves.toBeUndefined();
  expect(notifications.logger.warn).toHaveBeenCalledWith('[qa-whatsapp]', { code: 'DISPATCH_FAILED' });
  await notifications.wake();
  expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  await notifications.stop();
  await notifications.wake();
  expect(db.$queryRaw).toHaveBeenCalledTimes(2);
});

test('startup recovers pending work and shutdown stops the periodic retry worker', async () => {
  jest.useFakeTimers();
  try {
    jest.spyOn(notifications, 'wake').mockResolvedValue();
    notifications.start();
    notifications.start();
    expect(notifications.wake).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(15000);
    expect(notifications.wake).toHaveBeenCalledTimes(2);
    await notifications.stop();
    jest.advanceTimersByTime(15000);
    expect(notifications.wake).toHaveBeenCalledTimes(2);
  } finally { jest.useRealTimers(); }
});

test.each([null, { value: false }, { value: 'true' }])('an absent or non-boolean-enabled app setting disables admission and dispatch: %j', async setting => {
  db.appSetting.findUnique.mockResolvedValue(setting);
  await notifications.enqueue(db, { id: 'event-1', action: 'CREATED' }, { id: 'review-1', assigneeId: 2 });
  await notifications.drain();
  expect(db.$executeRaw).toHaveBeenCalledTimes(1); // Expiry cleanup continues while paused.
  expect(db.$executeRaw.mock.calls[0][0].join('')).toContain("SET state='EXPIRED'");
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('switching off releases a claimed alert without sending or consuming a retry', async () => {
  db.appSetting.findUnique.mockResolvedValue({ value: false });
  expect(await notifications.dispatch(job)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(notifications.finish).not.toHaveBeenCalled();
  expect(db.$executeRaw.mock.calls[0][0].join('')).toContain('attempts=greatest(0,attempts-1)');
});

test('the worker checks the shared setting between messages', async () => {
  db.$queryRaw.mockResolvedValue([job]);
  db.appSetting.findUnique.mockResolvedValueOnce({ value: true })
    .mockResolvedValueOnce({ value: true }).mockResolvedValue({ value: false });
  await notifications.drain();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(db.$queryRaw).toHaveBeenCalledTimes(1);
});

test('a settings outage cannot fall back to sending', async () => {
  db.appSetting.findUnique.mockRejectedValue(new Error('settings unavailable'));
  await notifications.wake();
  expect(fetch).not.toHaveBeenCalled();
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(notifications.logger.warn).toHaveBeenCalledWith('[qa-whatsapp]', { code: 'DISPATCH_FAILED' });
});

test('missing outbox storage stops the worker before any table access or send', async () => {
  notifications.storageReady.mockResolvedValue(false);
  await notifications.drain();
  expect(db.$executeRaw).not.toHaveBeenCalled();
  expect(db.$queryRaw).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('losing the final send fence suppresses the external request', async () => {
  db.$executeRaw.mockResolvedValueOnce(0);
  expect(await notifications.dispatch(job)).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(notifications.finish).not.toHaveBeenCalled();
});
