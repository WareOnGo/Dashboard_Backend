const { EventEmitter } = require('node:events');
const { startWorker } = require('../../scripts/runQaWhatsAppWorker');
const { FieldReviewNotifications } = require('../../src/fieldReview/notifications');
const config = { endpoint: 'https://ramesh.invalid/v1/outbound-messages', dashboardUrl: 'https://dashboard.invalid', key: 'fixture-secret' };
let db, events, wake;
beforeEach(() => {
  db = { $connect: jest.fn().mockResolvedValue(), $disconnect: jest.fn().mockResolvedValue(),
    $queryRaw: jest.fn().mockResolvedValue([{ ready: true }]) };
  events = new EventEmitter();
  wake = jest.spyOn(FieldReviewNotifications.prototype, 'wake').mockResolvedValue();
});
afterEach(() => wake.mockRestore());

test('a standalone worker stays alive independently of HTTP requests and handles graceful stop', async () => {
  const { worker, stop } = await startWorker({ db, config, events });
  expect(db.$connect).toHaveBeenCalledTimes(1);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(worker.timer.hasRef()).toBe(true);
  expect(events.listenerCount('SIGTERM')).toBe(1);
  events.emit('SIGTERM');
  await stop();
  expect(worker.stopped).toBe(true);
  expect(db.$disconnect).toHaveBeenCalledTimes(1);
  expect(events.listenerCount('SIGTERM')).toBe(0);
  expect(events.listenerCount('SIGINT')).toBe(0);
});

test('shutdown drains a claimed message before closing the connection', async () => {
  const { worker, stop } = await startWorker({ db, config, events });
  let finish;
  worker.running = new Promise(resolve => { finish = resolve; });
  const closing = stop();
  await Promise.resolve();
  expect(db.$disconnect).not.toHaveBeenCalled();
  finish();
  await closing;
  expect(db.$disconnect).toHaveBeenCalledTimes(1);
});

test.each(['disabled', 'unmigrated', 'disconnected'])('refuses an unusable %s worker and cleans up', async condition => {
  if (condition === 'unmigrated') db.$queryRaw.mockResolvedValue([{ ready: false }]);
  if (condition === 'disconnected') db.$connect.mockRejectedValue(new Error('fixture connection failure'));
  await expect(startWorker({ db, config: condition === 'disabled' ? null : config, events })).rejects.toThrow();
  expect(db.$disconnect).toHaveBeenCalledTimes(1);
  expect(wake).not.toHaveBeenCalled();
  expect(events.listenerCount('SIGTERM')).toBe(0);
});
