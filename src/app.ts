import {
  createOutbox,
  createService,
  pingBroker,
  pingDb,
  type Broker,
  type createAuth,
  type DbPool,
} from '@barpraza/service-kit';
import type { Express } from 'express';
import type { Logger } from 'pino';
import { createKitchenQueue } from './application/kitchen-queue.js';
import { createPrintJobs } from './application/print-jobs.js';
import { createPrinters } from './application/printers.js';
import { createStations } from './application/stations.js';
import type { CsrfOptions } from './http/csrf.js';
import { registerPrintJobs } from './http/print-jobs.js';
import { registerPrinters } from './http/printers.js';
import { registerStations } from './http/stations.js';

export interface AppDeps {
  serviceName: string;
  pool: DbPool;
  logger: Logger;
  broker: Broker;
  auth: ReturnType<typeof createAuth>;
  csrf: CsrfOptions;
  staffCookie: string;
  venueId: string;
  now: () => Date;
  longPollMs: number;
  pollEveryMs: number;
}

/** Builds the Express app of bp-hardware: health routes from service-kit (/readyz checks MySQL and RabbitMQ), the printers and their jobs, the stations and the kitchen screens. */
export function buildApp(deps: AppDeps): Express {
  const { pool, now } = deps;
  const outbox = createOutbox({ producer: 'hardware', venueId: deps.venueId });
  const printers = createPrinters({ pool, outbox, now });
  const printJobs = createPrintJobs({ pool, outbox, now });
  const stations = createStations({ pool, outbox });
  const kitchenQueue = createKitchenQueue({ pool, now });
  return createService({
    serviceName: deps.serviceName,
    logger: deps.logger,
    ping: () => pingDb(pool),
    pingBroker: () => pingBroker(deps.broker),
    routes: (app) => {
      registerPrinters(app, { ...deps, printers });
      registerPrintJobs(app, { ...deps, printers, printJobs });
      registerStations(app, { ...deps, stations, kitchenQueue });
    },
  });
}
