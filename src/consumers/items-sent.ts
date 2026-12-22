import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { ItemsSent, PrintJobs } from '../application/print-jobs.js';

export interface ItemsSentDeps {
  broker: Broker;
  pool: DbPool;
  printJobs: PrintJobs;
  onError: (error: unknown) => void;
  queue?: string;
}

/** Turns each order sent to a station into a print job. */
export function consumeItemsSent({
  broker,
  pool,
  printJobs,
  onError,
  queue = 'hardware.events',
}: ItemsSentDeps): Promise<Consumer> {
  return consume({
    broker,
    pool,
    queue,
    bindings: ['order.items_sent'],
    handler: (event, tx) => printJobs.addJob(tx, event as ItemsSent),
    onError,
  });
}
