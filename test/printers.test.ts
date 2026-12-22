import { createHash } from 'node:crypto';
import { createOutbox } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, expectEventMatches, expectMatchesOpenApi } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrinters } from '../src/application/printers.js';
import { csrf, outboxOf, startHarness, type Harness } from './helpers.js';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(() => h.reset());
afterAll(() => h.close());

const add = async (body: object) =>
  request(h.app)
    .post('/api/v1/printers')
    .set('Cookie', await h.staffCookie())
    .use(csrf)
    .send(body);
const list = async () =>
  request(h.app)
    .get('/api/v1/printers')
    .set('Cookie', await h.staffCookie());
const revoke = async (id: string) =>
  request(h.app)
    .delete(`/api/v1/printers/${id}`)
    .set('Cookie', await h.staffCookie())
    .use(csrf);

describe('POST /printers', () => {
  it('answers the new printer with a token of 32 random bytes', async () => {
    const res = await add({ name: 'Cocina', station: 'kitchen' });
    expect(res.status).toBe(201);
    expectMatchesOpenApi(res, 'hardware', 'postPrinters');
    expect(res.body).toEqual({
      id: expect.any(String),
      name: 'Cocina',
      station: 'kitchen',
      token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const other = await h.addPrinter('bar', 'Barra');
    expect(other.token).not.toBe(res.body.token);
  });

  it('stores only the SHA-256 of the token', async () => {
    const { token } = await h.addPrinter();
    const [rows] = await h.db.pool.query<RowDataPacket[]>('SELECT * FROM printers');
    const stored = JSON.stringify(rows);
    expect(stored).toContain(createHash('sha256').update(token).digest('hex'));
    expect(stored).not.toContain(token);
  });

  it('refuses a second printer for the same station with 409 station_taken', async () => {
    await h.addPrinter('kitchen');
    const res = await add({ name: 'Otra', station: 'kitchen' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('station_taken');
    expectMatchesOpenApi(res, 'hardware', 'postPrinters');
  });

  it('gives a station to only one of two printers added at once', async () => {
    const answers = await Promise.all([
      add({ name: 'Una', station: 'kitchen' }),
      add({ name: 'Otra', station: 'kitchen' }),
    ]);
    expect(answers.map((res) => res.status).sort()).toEqual([201, 409]);
  });

  it.each([
    [{}],
    [{ name: 'Cocina' }],
    [{ station: 'kitchen' }],
    [{ name: '', station: 'kitchen' }],
    [{ name: 'x'.repeat(41), station: 'kitchen' }],
    [{ name: 'Cocina', station: 'Kitchen' }],
    [{ name: 'Cocina', station: '1kitchen' }],
    [{ name: 'Cocina', station: `k${'x'.repeat(20)}` }],
    [{ name: 'Cocina', station: 'kitchen', token: 'mine' }],
  ])('refuses %j with 400', async (body) => {
    const res = await add(body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });
});

describe('a database error', () => {
  it('is not taken for a busy station', async () => {
    const outbox = createOutbox({ producer: 'hardware', venueId: BAR_PRAZA_VENUE_ID });
    const printers = createPrinters({ pool: h.db.pool, outbox, now: () => h.clock.now });
    const adding = printers.add('Cocina', 'x'.repeat(21), { staffId: 'staff-1', requestId: 'r' });
    await expect(adding).rejects.toMatchObject({ code: 'ER_DATA_TOO_LONG' });
  });
});

describe('GET /printers', () => {
  it('is empty without printers', async () => {
    expect((await list()).body).toEqual({ items: [] });
  });

  it('lists the printers and never a token', async () => {
    const kitchen = await h.addPrinter('kitchen', 'Cocina');
    const bar = await h.addPrinter('bar', 'Barra');
    await h.addJob();
    const res = await list();
    expect(res.status).toBe(200);
    expectMatchesOpenApi(res, 'hardware', 'getPrinters');
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: kitchen.id, name: 'Cocina', station: 'kitchen', pending_jobs: 1 }),
        expect.objectContaining({ id: bar.id, name: 'Barra', station: 'bar', pending_jobs: 0 }),
      ]),
    );
    expect(res.text).not.toContain('token');
    expect(res.text).not.toContain(kitchen.token);
  });

  it('says if the bridge calls and what is wrong with the printer', async () => {
    const { token } = await h.addPrinter();
    const state = async () => (await list()).body.items[0] as { bridge_online: boolean; error: string | null };
    expect((await state()).bridge_online).toBe(false);

    await h.addJob();
    const job = await h.next(token);
    expect(await state()).toMatchObject({ bridge_online: true, error: null });

    await h.ack(token, job.body.id, { status: 'failed', error: 'paper_out' });
    expect(await state()).toMatchObject({ bridge_online: true, error: 'paper_out' });

    await h.ack(token, job.body.id, { status: 'printed' });
    expect(await state()).toMatchObject({ bridge_online: true, error: null });

    h.tick(60_000);
    expect(await state()).toMatchObject({ bridge_online: false, error: 'bridge_offline' });
  });
});

describe('DELETE /printers/{id}', () => {
  it('revokes a printer once, then answers 404', async () => {
    const { id } = await h.addPrinter();
    const res = await revoke(id);
    expect(res.status).toBe(204);
    expectMatchesOpenApi(res, 'hardware', 'deletePrintersById');
    expect((await list()).body.items).toEqual([]);
    const again = await revoke(id);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('not_found');
    expect((await revoke('nope')).status).toBe(404);
  });

  it('frees the station, and the new printer gets the waiting jobs', async () => {
    const old = await h.addPrinter();
    await h.addJob({ number: '31' });
    await revoke(old.id);
    const fresh = await h.addPrinter('kitchen', 'Cocina nueva');
    const res = await h.next(fresh.token);
    expect(res.status).toBe(200);
    expect(res.body.ticket.number).toBe('31');
  });
});

describe('writes from the panel', () => {
  it('are refused with 403 without the CSRF token, and change nothing', async () => {
    const { id } = await h.addPrinter();
    const cookie = await h.staffCookie();
    const added = await request(h.app)
      .post('/api/v1/printers')
      .set('Cookie', cookie)
      .send({ name: 'Barra', station: 'bar' });
    const revoked = await request(h.app).delete(`/api/v1/printers/${id}`).set('Cookie', cookie);
    expect([added.status, revoked.status]).toEqual([403, 403]);
    expect((await list()).body.items).toHaveLength(1);
  });

  it('leave an audit.entry each, without the token', async () => {
    const { id, token } = await h.addPrinter();
    await revoke(id);
    const audits = await outboxOf(h.db, 'audit.entry');
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expectEventMatches(audit, 'audit.entry');
      expect(audit.data).toMatchObject({ actor_kind: 'staff', actor_id: 'staff-1', entity: 'printer', entity_id: id });
    }
    expect(audits.map((audit) => audit.data['action']).sort()).toEqual(['printer.added', 'printer.revoked']);
    expect(JSON.stringify(audits)).not.toContain(token);
    expect(JSON.stringify(audits)).not.toContain(createHash('sha256').update(token).digest('hex'));
  });

  it('leave no audit.entry when they are refused', async () => {
    await h.addPrinter();
    await add({ name: 'Otra', station: 'kitchen' });
    await revoke('nope');
    expect(await outboxOf(h.db, 'audit.entry')).toHaveLength(1);
  });
});
