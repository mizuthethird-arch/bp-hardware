import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import type { EventEnvelope } from '@barpraza/contracts';
import { createBroker, type Broker, type Consumer } from '@barpraza/service-kit';
import { expectEventMatches, expectMatchesOpenApi, startRabbit, type RabbitHandle } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKitchenQueue, type KitchenQueue } from '../src/application/kitchen-queue.js';
import { consumeOrderEvents } from '../src/consumers/order-events.js';
import { countJobs, itemsSent, LONG_POLL_MS, START, startHarness, type Harness, type ItemsSent } from './helpers.js';

const QUEUE = 'hardware.events.print-jobs-test';
const onError = vi.fn();

let h: Harness;
let rabbit: RabbitHandle;
let broker: Broker;
let consumer: Consumer;
let kitchenQueue: KitchenQueue;

beforeAll(async () => {
  h = await startHarness();
  rabbit = await startRabbit();
  broker = createBroker(rabbit.url, { declareExchanges: true });
  kitchenQueue = createKitchenQueue({ pool: h.db.pool, now: () => h.clock.now });
  consumer = await consumeOrderEvents({
    broker,
    pool: h.db.pool,
    printJobs: h.printJobs,
    kitchenQueue,
    onError,
    queue: QUEUE,
  });
});
beforeEach(async () => {
  await h.reset();
  onError.mockReset();
});
afterAll(async () => {
  await consumer.stop();
  await broker.close();
  await rabbit.stop();
  await h.close();
});

const publish = async (...events: (ItemsSent | EventEnvelope<'order.cancelled'>)[]) => {
  const channel = await broker.confirmChannel();
  for (const event of events) {
    expectEventMatches(event, event.type);
    channel.publish('bp.events', event.type, Buffer.from(JSON.stringify(event)), { messageId: event.id });
  }
  await channel.waitForConfirms();
  await channel.close();
};

const handled = (events: number) =>
  vi.waitFor(
    async () => {
      const [rows] = await h.db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM inbox');
      expect(Number(rows[0]?.['n'])).toBe(events);
    },
    { timeout: 10_000 },
  );

describe('order.items_sent', () => {
  it('becomes one job for its station, also when it is delivered twice', async () => {
    const { token } = await h.addPrinter();
    const event = itemsSent();
    const marker = itemsSent({ station: 'nowhere' });
    await publish(event);
    await handled(1);
    await publish(event, marker);
    await handled(2);
    expect(await countJobs(h.db)).toBe(1);
    const res = await h.next(token);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'hardware', 'getPrintJobsNext');
    expect(res.body).toEqual({
      id: expect.any(String),
      station: 'kitchen',
      created_at: START,
      ticket: event.data.ticket,
    });
  });

  it('keeps the modifiers of each line in the job', async () => {
    const { token } = await h.addPrinter();
    const event = itemsSent();
    const items = [
      { id: 'line-1', name: 'Hamburguesa', qty: 1, note: null, modifiers: ['Muy hecha', 'Queso'] },
      { id: 'line-2', name: 'Pan', qty: 1, note: null },
    ];
    event.data.ticket = { number: '12', channel: 'table', table_label: '4', items };
    await publish(event);
    await handled(1);
    const res = await h.next(token);
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'hardware', 'getPrintJobsNext');
    expect(res.body.ticket.items).toEqual(items);
    expect(onError).not.toHaveBeenCalled();
  });

  it('is ignored without a ticket or without a printer for the station', async () => {
    await h.addPrinter('kitchen');
    const plain = itemsSent();
    delete plain.data.ticket;
    await publish(plain, itemsSent({ station: 'bar' }));
    await handled(2);
    expect(await countJobs(h.db)).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it('shows on the kitchen screens until the order is cancelled', async () => {
    const order = itemsSent();
    await publish(order);
    await handled(1);
    expect((await kitchenQueue.read('all')).tickets).toHaveLength(1);
    await publish({
      id: randomUUID(),
      type: 'order.cancelled',
      occurred_at: START,
      producer: 'ordering',
      venue_id: order.venue_id,
      data: { order_id: order.data.order_id, reason: 'Sin pulpo', cancelled_by: 'staff-1' },
    });
    await handled(2);
    expect((await kitchenQueue.read('all')).tickets).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('is read from the hardware.events queue by default', async () => {
    const other = await consumeOrderEvents({
      broker,
      pool: h.db.pool,
      printJobs: h.printJobs,
      kitchenQueue,
      onError,
    });
    const channel = await broker.channel();
    expect((await channel.checkQueue('hardware.events')).consumerCount).toBe(1);
    await channel.close();
    await other.stop();
  });
});

describe('GET /print-jobs/next', () => {
  it('answers at once when a job waits', async () => {
    const { token } = await h.addPrinter();
    await h.addJob();
    const startedAt = Date.now();
    expect((await h.next(token)).status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(LONG_POLL_MS);
  });

  it('answers when a job arrives during the wait', async () => {
    const { token } = await h.addPrinter();
    const [res] = await Promise.all([h.next(token), wait(100).then(() => h.addJob({ number: '33' }))]);
    expect(res.status).toBe(200);
    expect(res.body.ticket.number).toBe('33');
  });

  it('answers 204 when nothing arrives', async () => {
    const { token } = await h.addPrinter();
    const startedAt = Date.now();
    const res = await h.next(token);
    expect(res.status).toBe(204);
    expectMatchesOpenApi(res, 'hardware', 'getPrintJobsNext');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(LONG_POLL_MS - 50);
  });

  it('waits 25 s in the running service', () => {
    expect(readFileSync('src/main.ts', 'utf8')).toMatch(/longPollMs: 25_000\b/);
  });

  it('gives the oldest job first', async () => {
    const { token } = await h.addPrinter();
    for (const number of ['1', '2', '3']) {
      await h.addJob({ number });
      h.tick(1000);
    }
    const numbers = [await h.next(token), await h.next(token), await h.next(token)].map(
      (res) => res.body.ticket.number as string,
    );
    expect(numbers).toEqual(['1', '2', '3']);
  });

  it('gives a job again only 60 s after it was handed out', async () => {
    const { token } = await h.addPrinter();
    await h.addJob();
    const first = await h.next(token);
    h.tick(59_000);
    expect((await h.next(token)).status).toBe(204);
    h.tick(1000);
    expect((await h.next(token)).body.id).toBe(first.body.id);
  });

  it('never gives the same job to two calls at once', async () => {
    const { token } = await h.addPrinter();
    await h.addJob({ number: '1' });
    const one = await Promise.all([h.next(token), h.next(token)]);
    expect(one.map((res) => res.status).sort()).toEqual([200, 204]);
    await h.addJob({ number: '2' });
    await h.addJob({ number: '3' });
    const two = await Promise.all([h.next(token), h.next(token)]);
    expect(two.map((res) => res.body.ticket.number as string).sort()).toEqual(['2', '3']);
  });

  it('never gives the job of another station', async () => {
    const bar = await h.addPrinter('bar', 'Barra');
    await h.addPrinter('kitchen');
    await h.addJob({ station: 'kitchen' });
    expect((await h.next(bar.token)).status).toBe(204);
  });

  it('keeps the job for the next caller when the first one disconnected', async () => {
    const { token } = await h.addPrinter();
    const server: Server = createServer(h.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1/print-jobs/next`;
    const caller = new AbortController();
    const call = fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: caller.signal });
    call.catch(() => undefined);
    await wait(100);
    caller.abort();
    await expect(call).rejects.toThrow();
    await wait(100);
    await h.addJob();
    await wait(100);
    expect((await h.next(token)).status).toBe(200);
    await new Promise((resolve) => server.close(resolve));
  });
});
