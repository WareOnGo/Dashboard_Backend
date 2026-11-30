const request = require('supertest');
const { app, prisma, reset, tokenFor, active } = require('../helpers/app');
const SettingsService = require('../../src/services/settingsService');
const notifications = require('../../src/container').resolve('fieldReviewNotifications');
const path = '/api/field-reviews/settings/whatsapp-alerts';
const where = { application: 'dashboard', key: SettingsService.QA_WHATSAPP_KEY };
const auth = call => call.set('Authorization', 'Bearer ' + tokenFor());
let rows, config, wake;
beforeEach(() => {
  reset();
  config = notifications.config;
  notifications.config = { endpoint: 'https://ramesh.invalid/v1/outbound-messages', key: 'private-fixture', dashboardUrl: 'https://dashboard.invalid' };
  wake = jest.spyOn(notifications, 'wake').mockResolvedValue();
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ adminAccess: true }));
  prisma.$queryRaw.mockResolvedValue([{ ready: true }]);
  rows = new Map([['auto_approve_submissions', { value: true }]]);
  prisma.appSetting.findUnique.mockImplementation(async ({ where }) => rows.get(where.application_key.key) || null);
  prisma.appSetting.upsert.mockImplementation(async ({ where, create, update }) => {
    const row = rows.has(where.application_key.key) ? { ...rows.get(where.application_key.key), ...update } : create;
    rows.set(where.application_key.key, row);
    return row;
  });
});
afterEach(() => { notifications.config = config; wake.mockRestore(); });

test('reads default-off without returning transport credentials', async () => {
  const response = await auth(request(app).get(path)).expect(200);
  expect(response.body).toEqual({ success: true, data: { enabled: false, available: true } });
  expect(prisma.appSetting.findUnique).toHaveBeenCalledWith({ where: { application_key: where } });
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
});

test('on/off persists under the dashboard namespace with the authenticated admin and preserves other settings', async () => {
  for (const enabled of [true, false]) {
    expect((await auth(request(app).patch(path)).send({ enabled }).expect(200)).body.data).toEqual({ enabled, available: true });
    expect((await auth(request(app).get(path)).expect(200)).body.data.enabled).toBe(enabled);
    expect(rows.get(where.key)).toMatchObject({ ...where, value: enabled, updatedBy: 'user@wareongo.com' });
  }
  expect(rows.get('auto_approve_submissions').value).toBe(true);
  expect(wake).toHaveBeenCalledTimes(1);
});

test.each([{}, { reviewerAccess: true }, { adminAccess: true, is_active: false }])('non-admin or inactive users cannot read or change the setting: %j', async role => {
  prisma.verifiedNumber.findFirst.mockResolvedValue(active(role));
  await auth(request(app).get(path)).expect(403);
  await auth(request(app).patch(path)).send({ enabled: true }).expect(403);
  expect(prisma.appSetting.findUnique).not.toHaveBeenCalled();
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
});

test('anonymous requests are rejected', async () => {
  await request(app).get(path).expect(401);
  await request(app).patch(path).send({ enabled: true }).expect(401);
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
});

test('revoked admin access takes effect on the next request', async () => {
  await auth(request(app).get(path)).expect(200);
  prisma.verifiedNumber.findFirst.mockResolvedValue(active({ reviewerAccess: true }));
  await auth(request(app).patch(path)).send({ enabled: true }).expect(403);
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
});

test.each([{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }, { enabled: false, updatedBy: 'spoofed@example.test' }])('requires a strict boolean setting: %j', async body => {
  await auth(request(app).patch(path)).send(body).expect(400);
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
});

test('reports unavailable transport and allows disabling an existing preference', async () => {
  notifications.config = null;
  rows.set(where.key, { ...where, value: true });
  expect((await auth(request(app).get(path)).expect(200)).body.data).toEqual({ enabled: true, available: false });
  await auth(request(app).patch(path)).send({ enabled: true }).expect(503);
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
  expect((await auth(request(app).patch(path)).send({ enabled: false }).expect(200)).body.data).toEqual({ enabled: false, available: false });
});

test('failed persistence does not report a successful toggle or wake the sender', async () => {
  prisma.appSetting.upsert.mockRejectedValue(new Error('settings write failed'));
  await auth(request(app).patch(path)).send({ enabled: true }).expect(500);
  expect(rows.has(where.key)).toBe(false);
  expect(wake).not.toHaveBeenCalled();
});

test('the panel cannot enable alerts when storage has not been migrated', async () => {
  prisma.$queryRaw.mockResolvedValue([{ ready: false }]);
  expect((await auth(request(app).get(path)).expect(200)).body.data).toEqual({ enabled: false, available: false });
  await auth(request(app).patch(path)).send({ enabled: true }).expect(503);
  expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});
