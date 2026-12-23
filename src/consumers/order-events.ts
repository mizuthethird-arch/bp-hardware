import { consume, type Broker, type Consumer, type DbPool } from '@barpraza/service-kit';
import type { EventEnvelope } from '@barpraza/contracts';
import type { KitchenQueue } from '../application/kitchen-queue.js';
import type { PrintJobs } from '../application/print-jobs.js';

type OrderEvent = EventEnvelope<'order.items_sent' | 'order.cancelled'>;

export interface OrderEventsDeps {
  broker: Broker;
  pool: DbPool;
  printJobs: PrintJobs;
  kitchenQueue: KitchenQueue;
  onError: (error: unknown) => void;
  queue?: string;
}

/** Turns each order sent to a station into a print job and a ticket on the kitchen screens, and takes cancelled orders off them. */
export function consumeOrderEvents({
  broker,
  pool,
  printJobs,
  kitchenQueue,
  onError,
  queue = 'hardware.events',
}: OrderEventsDeps): Promise<Consumer> {
  return consume({
    broker,
    pool,
    queue,
    bindings: ['order.items_sent', 'order.cancelled'],
    handler: async (message, tx) => {
      const event = message as OrderEvent;
      if (event.type === 'order.cancelled') {
        await kitchenQueue.removeOrder(tx, event.data.order_id);
        return;
      }
      await printJobs.addJob(tx, event);
      await kitchenQueue.addTicket(tx, event);
    },
    onError,
  });
}
