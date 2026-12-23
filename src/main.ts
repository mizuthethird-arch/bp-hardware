import {
  createAuth,
  createBroker,
  createLogger,
  createOutbox,
  createPool,
  createRelay,
  createSessionDenylist,
  listenForShutdown,
} from '@barpraza/service-kit';
import { Redis } from 'ioredis';
import { buildApp } from './app.js';
import { createKitchenQueue } from './application/kitchen-queue.js';
import { createPrintJobs } from './application/print-jobs.js';
import { loadHardwareConfig } from './config.js';
import { consumeOrderEvents } from './consumers/order-events.js';

const SWEEP_EVERY_MS = 10_000;
const POLLS_END_MS = 3000;

const config = loadHardwareConfig();
const logger = createLogger(config.LOG_LEVEL);
const pool = createPool(config);
const broker = createBroker(config.RABBITMQ_URL);
const valkey = new Redis(config.VALKEY_URL, { maxRetriesPerRequest: 1 });
valkey.on('error', (error) => logger.error({ err: error }, 'valkey failed'));
const relay = createRelay({ pool, broker, onError: (error) => logger.error({ err: error }, 'outbox relay failed') });
relay.start();
const now = () => new Date();
const printJobs = createPrintJobs({
  pool,
  outbox: createOutbox({ producer: 'hardware', venueId: config.VENUE_ID }),
  now,
});
const kitchenQueue = createKitchenQueue({ pool, now });

const app = buildApp({
  serviceName: config.SERVICE_NAME,
  pool,
  logger,
  broker,
  venueId: config.VENUE_ID,
  now,
  auth: createAuth({
    jwksUrl: config.JWKS_URL,
    issuer: config.JWT_ISSUER,
    staffCookie: config.STAFF_COOKIE,
    denylist: createSessionDenylist(valkey),
  }),
  staffCookie: config.STAFF_COOKIE,
  csrf: { allowedOrigins: config.CSRF_ALLOWED_ORIGINS, cookieName: config.CSRF_COOKIE },
  longPollMs: 25_000,
  pollEveryMs: 500,
});

const sweep = setInterval(() => {
  Promise.all([printJobs.sweep(), kitchenQueue.sweep()]).catch((error: unknown) =>
    logger.error({ err: error }, 'sweep failed'),
  );
}, SWEEP_EVERY_MS);

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'listening');
});
const consumer = await consumeOrderEvents({
  broker,
  pool,
  printJobs,
  kitchenQueue,
  onError: (error) => logger.error({ err: error }, 'hardware consumer failed'),
});
listenForShutdown({
  server: {
    close: (done) => {
      server.close(done);
      setTimeout(() => server.closeAllConnections(), POLLS_END_MS);
    },
  },
  pool,
  logger,
  consumers: [
    { stop: async () => clearInterval(sweep) },
    consumer,
    relay,
    { stop: () => broker.close() },
    { stop: async () => valkey.disconnect() },
  ],
});
