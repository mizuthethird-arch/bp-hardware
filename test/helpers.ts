import { randomUUID } from 'node:crypto';
import type { eventSchemas } from '@barpraza/contracts';
import { createAuth, createLogger, createOutbox, withTransaction, type Broker } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, startTestJwks, type TestDatabase, type TestJwks } from '@barpraza/testing';
import type { RowDataPacket } from 'mysql2';
import request, { type Test } from 'supertest';
import type { z } from 'zod';
import { buildApp } from '../src/app.js';
import { createPrintJobs } from '../src/application/print-jobs.js';

export type ItemsSent = z.infer<(typeof eventSchemas)['order.items_sent']>;

export const broker = { channel: () => Promise.resolve({ close: () => Promise.resolve() }) } as unknown as Broker;

export const ORIGIN = 'https://bp.localhost';
export const CSRF = 'csrf-token';
export const csrfOptions = { allowedOrigins: [ORIGIN], cookieName: '__Host-bp_csrf' };
export const LONG_POLL_MS = 400;
export const START = '2026-12-22T12:00:00.000Z';

/** Supertest plugin that adds the Origin and the X-CSRF-Token of a call from the panel. */
export function csrf(req: Test): void {
  req.set('Origin', ORIGIN).set('X-CSRF-Token', CSRF);
}

/** An order.items_sent message with a ticket of one line. */
export function itemsSent(options: { station?: string; number?: string } = {}): ItemsSent {
  return {
    id: randomUUID(),
    type: 'order.items_sent',
    occurred_at: START,
    producer: 'ordering',
    venue_id: BAR_PRAZA_VENUE_ID,
    data: {
      order_id: randomUUID(),
      item_ids: ['line-1'],
      station: options.station ?? 'kitchen',
      ticket: {
        number: options.number ?? '12',
        channel: 'table',
        table_label: '4',
        items: [{ id: 'line-1', name: 'Pulpo á feira', qty: 2, note: 'sin sal' }],
      },
    },
  };
}

export interface NewPrinter {
  id: string;
  name: string;
  station: string;
  token: string;
}

export interface Harness {
  db: TestDatabase;
  jwks: TestJwks;
  app: ReturnType<typeof buildApp>;
  clock: { now: Date };
  printJobs: ReturnType<typeof createPrintJobs>;
  /** Moves the clock of the service forward. */
  tick: (ms: number) => void;
  /** The cookies of a signed-in person, by default the owner. */
  staffCookie: (perms?: string[]) => Promise<string>;
  addPrinter: (station?: string, name?: string) => Promise<NewPrinter>;
  /** Stores the print job of an order sent to a station. */
  addJob: (options?: { station?: string; number?: string }) => Promise<void>;
  next: (token: string) => Test;
  ack: (token: string, id: string, body: object) => Test;
  /** Empties the tables and puts the clock back at START. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

/** Starts MySQL with the migrations, a test JWKS and the app on a clock the test moves. */
export async function startHarness(): Promise<Harness> {
  const mysql = await startMysql();
  const db = await mysql.createDatabase({ migrationsDir: 'migrations' });
  const jwks = await startTestJwks();
  const clock = { now: new Date(START) };
  const now = () => clock.now;
  const outbox = createOutbox({ producer: 'hardware', venueId: BAR_PRAZA_VENUE_ID });
  const printJobs = createPrintJobs({ pool: db.pool, outbox, now });
  const app = buildApp({
    serviceName: 'bp-hardware',
    pool: db.pool,
    logger: createLogger('silent'),
    broker,
    auth: createAuth({ jwksUrl: `${jwks.url}/jwks`, issuer: jwks.issuer }),
    csrf: csrfOptions,
    staffCookie: 'bp_staff',
    venueId: BAR_PRAZA_VENUE_ID,
    now,
    longPollMs: LONG_POLL_MS,
    pollEveryMs: 20,
  });
  const staffCookie = async (perms = ['hardware.manage']) =>
    `bp_staff=${await jwks.signStaffToken({ role: 'owner', perms, name: 'Brais Otero' })}; ${csrfOptions.cookieName}=${CSRF}`;
  return {
    db,
    jwks,
    app,
    clock,
    printJobs,
    tick: (ms) => {
      clock.now = new Date(clock.now.getTime() + ms);
    },
    staffCookie,
    addPrinter: async (station = 'kitchen', name = 'Cocina') => {
      const res = await request(app)
        .post('/api/v1/printers')
        .set('Cookie', await staffCookie())
        .use(csrf)
        .send({ name, station });
      if (res.status !== 201) throw new Error(`the printer was not added: ${String(res.status)}`);
      return res.body as NewPrinter;
    },
    addJob: async (options) => {
      await withTransaction(db.pool, (tx) => printJobs.addJob(tx, itemsSent(options)));
    },
    next: (token) => request(app).get('/api/v1/print-jobs/next').set('Authorization', `Bearer ${token}`),
    ack: (token, id, body) =>
      request(app).post(`/api/v1/print-jobs/${id}/ack`).set('Authorization', `Bearer ${token}`).send(body),
    reset: async () => {
      for (const table of ['kds_lines', 'stations', 'print_jobs', 'printers', 'outbox', 'inbox'])
        await db.pool.query(`DELETE FROM ${table}`);
      clock.now = new Date(START);
    },
    close: async () => {
      await jwks.close();
      await db.drop();
      await mysql.stop();
    },
  };
}

/** The outbox messages of one event type, oldest first. */
export async function outboxOf(db: TestDatabase, type: string): Promise<{ data: Record<string, unknown> }[]> {
  const [rows] = await db.pool.query<RowDataPacket[]>(
    'SELECT payload FROM outbox WHERE type = ? ORDER BY occurred_at, id',
    [type],
  );
  return rows.map((row) => row['payload'] as { data: Record<string, unknown> });
}

/** How many print jobs are stored. */
export async function countJobs(db: TestDatabase): Promise<number> {
  const [rows] = await db.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM print_jobs');
  return Number(rows[0]?.['n']);
}
