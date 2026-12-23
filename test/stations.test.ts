import { randomUUID } from 'node:crypto';
import { withTransaction } from '@barpraza/service-kit';
import { expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createKitchenQueue, type KitchenQueue } from '../src/application/kitchen-queue.js';
import { csrf, itemsSent, outboxOf, startHarness, START, type Harness, type ItemsSent } from './helpers.js';

const MINUTE = 60_000;
const KITCHEN = { id: randomUUID(), name: 'Plancha y fuegos', kind: 'kitchen' };
const BAR = { id: randomUUID(), name: 'Barra', kind: 'bar' };
const PULPO = randomUUID();
const BEER = randomUUID();
const PLAN = {
  stations: [KITCHEN, BAR],
  routes: [
    { product_id: PULPO, station_id: KITCHEN.id },
    { product_id: BEER, station_id: BAR.id },
  ],
};

let h: Harness;
let queue: KitchenQueue;

beforeAll(async () => {
  h = await startHarness();
  queue = createKitchenQueue({ pool: h.db.pool, now: () => h.clock.now });
});
beforeEach(() => h.reset());
afterAll(() => h.close());

const OWNER = ['hardware.manage', 'orders.view', 'console.status'];

const call = async (method: 'get' | 'put' | 'post', path: string, body?: object, perms = OWNER) => {
  const cookie = await h.staffCookie(perms);
  return request(h.app)[method](`/api/v1/stations${path}`).set('Cookie', cookie).use(csrf).send(body);
};

const send = (...events: ItemsSent[]) =>
  withTransaction(h.db.pool, async (tx) => {
    for (const event of events) await queue.addTicket(tx, event);
  });

/** An order with one pulpo, two beers and a dish without a station. */
function mixedOrder(number = '12', occurredAt = START): ItemsSent {
  const event = itemsSent({ number });
  event.occurred_at = occurredAt;
  const items = [
    { id: 'pulpo', product_id: PULPO, name: 'Pulpo á feira', qty: 1, note: 'sin sal', modifiers: ['Ración'] },
    { id: 'beer', product_id: BEER, name: 'Caña', qty: 2, note: null },
    { id: 'bread', product_id: randomUUID(), name: 'Pan', qty: 1, note: null },
  ];
  event.data.ticket = { number, channel: 'table', table_label: '4', items };
  return event;
}

const namesOn = async (station: string, list: 'tickets' | 'recent' = 'tickets') => {
  const res = await call('get', `/${station}/queue`);
  expect(res.status).toBe(200);
  expectMatchesOpenApi(res, 'hardware', 'getStationsByIdQueue');
  return (res.body[list] as { lines: { name: string }[] }[]).map((ticket) => ticket.lines.map(({ name }) => name));
};

describe('PUT /stations', () => {
  it('replaces the stations and the routing, and leaves an audit entry', async () => {
    const saved = await call('put', '', PLAN);
    expect(saved.status).toBe(200);
    expectMatchesOpenApi(saved, 'hardware', 'putStations');
    expect(saved.body.stations).toEqual([BAR, KITCHEN]);
    expect(saved.body.routes).toHaveLength(2);

    const onlyBar = await call('put', '', { stations: [BAR], routes: [] });
    expect(onlyBar.body).toEqual({ stations: [BAR], routes: [] });
    const read = await call('get', '');
    expectMatchesOpenApi(read, 'hardware', 'getStations');
    expect(read.body).toEqual(onlyBar.body);
    expect((await outboxOf(h.db, 'audit.entry')).map(({ data }) => data['action'])).toEqual([
      'stations.changed',
      'stations.changed',
    ]);
  });

  it('takes no stations at all', async () => {
    await call('put', '', PLAN);
    expect((await call('put', '', { stations: [], routes: [] })).body).toEqual({ stations: [], routes: [] });
  });

  it.each([
    ['a repeated id', { stations: [KITCHEN, { ...BAR, id: KITCHEN.id }], routes: [] }],
    ['a repeated name', { stations: [KITCHEN, { ...BAR, name: 'PLANCHA Y FUEGOS' }], routes: [] }],
    ['a product twice', { stations: [KITCHEN], routes: [PLAN.routes[0], PLAN.routes[0]] }],
    ['a route to no station', { stations: [KITCHEN], routes: PLAN.routes }],
    ['an empty name', { stations: [{ ...KITCHEN, name: ' ' }], routes: [] }],
    ['an unknown kind', { stations: [{ ...KITCHEN, kind: 'garden' }], routes: [] }],
    ['an unknown field', { ...PLAN, venue: 'x' }],
    ['nothing', {}],
  ])('refuses %s and keeps the old setup', async (_name, body) => {
    await call('put', '', PLAN);
    const res = await call('put', '', body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect((await call('get', '')).body.routes).toHaveLength(2);
  });

  it('is only for hardware.manage and needs the CSRF header', async () => {
    expect((await call('put', '', PLAN, ['orders.view', 'console.status'])).status).toBe(403);
    const res = await request(h.app)
      .put('/api/v1/stations')
      .set('Cookie', await h.staffCookie())
      .send(PLAN);
    expect(res.body.error.code).toBe('csrf');
  });
});

describe('GET /stations/{id}/queue', () => {
  it('shows each line on the screen of its station and a line without one on every screen', async () => {
    await call('put', '', PLAN);
    await send(mixedOrder());
    expect(await namesOn(KITCHEN.id)).toEqual([['Pulpo á feira', 'Pan']]);
    expect(await namesOn(BAR.id)).toEqual([['Caña', 'Pan']]);
    expect(await namesOn('all')).toEqual([['Pulpo á feira', 'Caña', 'Pan']]);

    const { body } = await call('get', `/${KITCHEN.id}/queue`);
    expect(body.tickets[0]).toMatchObject({
      number: '12',
      channel: 'table',
      table_label: '4',
      sent_at: START,
      ready_at: null,
      ready_by: null,
    });
    expect(body.tickets[0].lines).toEqual([
      { id: 'pulpo', name: 'Pulpo á feira', qty: 1, note: 'sin sal', modifiers: ['Ración'], routed: true },
      { id: 'bread', name: 'Pan', qty: 1, note: null, modifiers: [], routed: false },
    ]);
  });

  it('shows every line everywhere before any routing, and an event without product ids too', async () => {
    await call('put', '', { ...PLAN, routes: [] });
    await send(itemsSent());
    expect(await namesOn(BAR.id)).toEqual([['Pulpo á feira']]);
  });

  it('gives the oldest ticket first and forgets a line after 12 hours', async () => {
    await send(mixedOrder('2', new Date(Date.parse(START) + 5 * MINUTE).toISOString()), mixedOrder('1'));
    const { body } = await call('get', '/all/queue');
    expect(body.tickets.map((ticket: { number: string }) => ticket.number)).toEqual(['1', '2']);
    h.tick(12 * 60 * MINUTE);
    expect(await namesOn('all')).toHaveLength(1);
  });

  it('is empty without a ticket in the event, and takes a cancelled order away', async () => {
    const plain = itemsSent();
    delete plain.data.ticket;
    const empty = itemsSent();
    empty.data.ticket = { number: '13', channel: 'table', table_label: '4', items: [] };
    const order = mixedOrder();
    await send(plain, empty, order);
    expect(await namesOn('all')).toHaveLength(1);
    await withTransaction(h.db.pool, (tx) => queue.removeOrder(tx, order.data.order_id));
    expect(await namesOn('all')).toEqual([]);
  });

  it('answers 404 for an unknown station', async () => {
    const res = await call('get', `/${randomUUID()}/queue`);
    expect(res.status).toBe(404);
    expectMatchesOpenApi(res, 'hardware', 'getStationsByIdQueue');
  });
});

describe('bump and recall', () => {
  beforeEach(async () => {
    await call('put', '', PLAN);
  });

  it('marks ready only what the screen shows, and brings it back', async () => {
    const order = mixedOrder();
    await send(order);
    const bumped = await call('post', `/${BAR.id}/tickets/${order.id}/bump`);
    expect(bumped.status).toBe(204);
    expectMatchesOpenApi(bumped, 'hardware', 'postStationsByIdTicketsByTicketIdBump');
    expect(await namesOn(BAR.id)).toEqual([]);
    expect(await namesOn(BAR.id, 'recent')).toEqual([['Caña', 'Pan']]);
    expect(await namesOn(KITCHEN.id)).toEqual([['Pulpo á feira']]);

    const recalled = await call('post', `/${BAR.id}/tickets/${order.id}/recall`);
    expect(recalled.status).toBe(204);
    expectMatchesOpenApi(recalled, 'hardware', 'postStationsByIdTicketsByTicketIdRecall');
    expect(await namesOn(BAR.id)).toEqual([['Caña', 'Pan']]);
    expect(await namesOn(BAR.id, 'recent')).toEqual([]);
  });

  it('keeps who bumped first and when, also when it is bumped twice', async () => {
    const order = mixedOrder();
    await send(order);
    await call('post', `/all/tickets/${order.id}/bump`);
    h.tick(MINUTE);
    expect((await call('post', `/all/tickets/${order.id}/bump`)).status).toBe(204);
    const { body } = await call('get', '/all/queue');
    expect(body.recent[0]).toMatchObject({ ready_at: START, ready_by: 'Brais Otero' });
  });

  it('keeps no name when the token has none', async () => {
    const order = mixedOrder();
    await send(order);
    const token = await h.jwks.signStaffToken({ role: 'kitchen', perms: OWNER });
    await request(h.app)
      .post(`/api/v1/stations/all/tickets/${order.id}/bump`)
      .set('Cookie', `bp_staff=${token}; __Host-bp_csrf=csrf-token`)
      .use(csrf)
      .expect(204);
    expect((await call('get', '/all/queue')).body.recent[0].ready_by).toBeNull();
  });

  it('lists the ready ones for 30 minutes, the last one first', async () => {
    const [first, second] = [mixedOrder('1'), mixedOrder('2')];
    await send(first, second);
    await call('post', `/all/tickets/${first.id}/bump`);
    h.tick(10 * MINUTE);
    await call('post', `/all/tickets/${second.id}/bump`);
    const recent = (await call('get', '/all/queue')).body.recent as { number: string }[];
    expect(recent.map(({ number }) => number)).toEqual(['2', '1']);
    h.tick(20 * MINUTE);
    expect(await namesOn('all', 'recent')).toHaveLength(1);
  });

  it.each(['bump', 'recall'])('answers 404 to %s an unknown ticket or station', async (action) => {
    const order = mixedOrder();
    await send(order);
    expect((await call('post', `/all/tickets/${randomUUID()}/${action}`)).status).toBe(404);
    expect((await call('post', `/${randomUUID()}/tickets/${order.id}/${action}`)).status).toBe(404);
    expect((await call('post', `/all/tickets/${order.id}/${action}`, undefined, ['orders.view'])).status).toBe(403);
  });

  it('deletes the lines after a week', async () => {
    await send(mixedOrder());
    h.tick(7 * 24 * 60 * MINUTE);
    await queue.sweep();
    const count = async () => (await h.db.pool.query<RowDataPacket[]>('SELECT 1 FROM kds_lines'))[0].length;
    expect(await count()).toBe(3);
    h.tick(1);
    await queue.sweep();
    expect(await count()).toBe(0);
  });
});
