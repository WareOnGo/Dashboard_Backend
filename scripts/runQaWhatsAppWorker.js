// Run under a process supervisor on a host with continuous CPU, alongside the
// HTTP service. Both consumers share the same database leases/idempotency keys.
const { FieldReviewNotifications, configuration } = require('../src/fieldReview/notifications');

async function startWorker({ db, config, events = process, logger = console }) {
  const worker = new FieldReviewNotifications(db, { config, logger });
  try {
    if (!config) throw new Error('QA_WHATSAPP_DISABLED');
    await db.$connect();
    if (!await worker.storageReady()) throw new Error('QA_WHATSAPP_STORAGE_UNAVAILABLE');
  } catch (error) {
    await db.$disconnect();
    throw error;
  }
  let closing;
  const stop = () => {
    if (!closing) closing = (async () => {
      events.removeListener('SIGINT', onSignal);
      events.removeListener('SIGTERM', onSignal);
      await worker.stop();
      await db.$disconnect();
    })();
    return closing;
  };
  const onSignal = () => { void stop().catch(() => {
    logger.error('[qa-whatsapp-worker]', { code: 'SHUTDOWN_FAILED' });
    process.exitCode = 1;
  }); };
  events.once('SIGINT', onSignal);
  events.once('SIGTERM', onSignal);
  worker.start({ keepAlive: true });
  return { worker, stop };
}

module.exports = { startWorker };
if (require.main === module) {
  require('dotenv').config({ path: require('node:path').resolve(__dirname, '../.env'), quiet: true });
  Promise.resolve().then(() => {
    const config = configuration();
    if (!config) throw new Error('QA_WHATSAPP_DISABLED');
    const { PrismaClient } = require('@prisma/client');
    return startWorker({ db: new PrismaClient({ log: [] }), config });
  }).catch(() => {
    console.error('[qa-whatsapp-worker]', { code: 'STARTUP_FAILED' });
    process.exitCode = 1;
  });
}
