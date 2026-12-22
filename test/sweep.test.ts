import { expectEventMatches } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { countJobs, outboxOf, startHarness, type Harness, type NewPrinter } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let h: Harness;
let printer: NewPrinter;

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(async () => {
  await h.reset();
  printer = await h.addPrinter();
});
afterAll(() => h.close());

const warnings = async () => {
  await h.printJobs.sweep();
  return outboxOf(h.db, 'print.failed');
};
const pendingJobs = async () => {
  const res = await request(h.app)
    .get('/api/v1/printers')
    .set('Cookie', await h.staffCookie());
  return res.body.items[0].pending_jobs as number;
};

describe('a bridge that does not call', () => {
  it('warns once per waiting job after 60 s, not after 59 s', async () => {
    await h.next(printer.token);
    await h.addJob({ number: '1' });
    await h.addJob({ number: '2' });
    h.tick(59_000);
    expect(await warnings()).toEqual([]);
    h.tick(1000);
    const events = await warnings();
    expect(events).toHaveLength(2);
    expect(new Set(events.map((event) => event.data['job_id'])).size).toBe(2);
    for (const event of events) {
      expectEventMatches(event, 'print.failed');
      expect(event.data).toEqual({
        job_id: expect.any(String),
        printer_id: printer.id,
        printer_name: 'Cocina',
        error: 'bridge_offline',
        pending_jobs: 2,
      });
    }
    h.tick(60_000);
    expect(await warnings()).toHaveLength(2);
  });

  it('warns when it never called since the printer was added', async () => {
    await h.addJob();
    h.tick(59_000);
    expect(await warnings()).toEqual([]);
    h.tick(1000);
    expect(await warnings()).toHaveLength(1);
  });

  it('says nothing without waiting jobs', async () => {
    await h.addJob();
    const job = await h.next(printer.token);
    await h.ack(printer.token, job.body.id, { status: 'printed' });
    h.tick(120_000);
    expect(await warnings()).toEqual([]);
  });

  it('says nothing about a job that already warned', async () => {
    await h.addJob();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const job = await h.next(printer.token);
      await h.ack(printer.token, job.body.id, { status: 'failed', error: 'paper_out' });
      h.tick(2000);
    }
    h.tick(60_000);
    const events = await warnings();
    expect(events.map((event) => event.data['error'])).toEqual(['paper_out']);
  });
});

describe('old jobs', () => {
  it('older than 2 h are not given, not counted and do not warn', async () => {
    await h.addJob();
    h.tick(2 * HOUR_MS - 1000);
    expect(await pendingJobs()).toBe(1);
    h.tick(2000);
    expect(await pendingJobs()).toBe(0);
    expect(await warnings()).toEqual([]);
    expect((await h.next(printer.token)).status).toBe(204);
  });

  it('are not stored when the order arrives more than 2 h late', async () => {
    h.tick(2 * HOUR_MS);
    await h.addJob();
    expect(await countJobs(h.db)).toBe(0);
  });

  it('older than 7 days are deleted', async () => {
    await h.addJob();
    h.tick(7 * DAY_MS - 1000);
    await h.printJobs.sweep();
    expect(await countJobs(h.db)).toBe(1);
    h.tick(2000);
    await h.printJobs.sweep();
    expect(await countJobs(h.db)).toBe(0);
  });
});
