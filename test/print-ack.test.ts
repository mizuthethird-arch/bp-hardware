import { expectEventMatches, expectMatchesOpenApi } from '@barpraza/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { outboxOf, startHarness, type Harness, type NewPrinter } from './helpers.js';

const PRINTED = { status: 'printed' };
const OFFLINE = { status: 'failed', error: 'printer_offline' };

let h: Harness;
let printer: NewPrinter;

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(async () => {
  await h.reset();
  printer = await h.addPrinter();
  await h.addJob();
});
afterAll(() => h.close());

const nextId = async () => {
  const res = await h.next(printer.token);
  expect(res.status).toBe(200);
  return String(res.body.id);
};
const nothingToPrint = async () => (await h.next(printer.token)).status === 204;

/** Takes the job and says it failed, as many times as asked, waiting for each new try. */
const failTimes = async (times: number, body: object = OFFLINE) => {
  let id = '';
  for (let attempt = 1; attempt <= times; attempt += 1) {
    id = await nextId();
    expect((await h.ack(printer.token, id, body)).status).toBe(204);
    if (attempt < times) h.tick(attempt < 3 ? 2000 : 15_000);
  }
  return id;
};

describe('a printed job', () => {
  it('ends, and may be confirmed twice', async () => {
    const id = await nextId();
    const res = await h.ack(printer.token, id, PRINTED);
    expect(res.status).toBe(204);
    expectMatchesOpenApi(res, 'hardware', 'postPrintJobsByIdAck');
    expect((await h.ack(printer.token, id, PRINTED)).status).toBe(204);
    h.tick(60_000);
    expect(await nothingToPrint()).toBe(true);
  });

  it('is not printed again by a late failure', async () => {
    const id = await nextId();
    await h.ack(printer.token, id, PRINTED);
    expect((await h.ack(printer.token, id, OFFLINE)).status).toBe(204);
    h.tick(60_000);
    expect(await nothingToPrint()).toBe(true);
  });
});

describe('a failed job', () => {
  it('is given again after 2 s', async () => {
    const id = await failTimes(1);
    h.tick(1900);
    expect(await nothingToPrint()).toBe(true);
    h.tick(100);
    expect(await nextId()).toBe(id);
  });

  it('is given again every 15 s from the third failure', async () => {
    const id = await failTimes(3);
    for (let round = 0; round < 2; round += 1) {
      h.tick(14_900);
      expect(await nothingToPrint()).toBe(true);
      h.tick(100);
      expect(await nextId()).toBe(id);
      await h.ack(printer.token, id, OFFLINE);
    }
  });

  it('writes print.failed once, at the third failure', async () => {
    await h.addJob({ number: '13' });
    const [first, second] = [await nextId(), await nextId()];
    const failFirst = async () => {
      expect((await h.ack(printer.token, first, { status: 'failed', error: 'paper_out' })).status).toBe(204);
      h.tick(15_000);
      const again = await h.next(printer.token);
      expect(again.body.id).toBe(first);
    };
    await failFirst();
    await failFirst();
    expect(await outboxOf(h.db, 'print.failed')).toEqual([]);
    await failFirst();
    const events = await outboxOf(h.db, 'print.failed');
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      job_id: first,
      printer_id: printer.id,
      printer_name: 'Cocina',
      error: 'paper_out',
      pending_jobs: 2,
    });
    expectEventMatches(events[0], 'print.failed');
    await h.ack(printer.token, second, PRINTED);
    await failFirst();
    expect(await outboxOf(h.db, 'print.failed')).toHaveLength(1);
  });

  it('does not warn once it is too old to print', async () => {
    await failTimes(2);
    h.tick(2 * 60 * 60 * 1000 - 5000);
    const id = await nextId();
    h.tick(5000);
    expect((await h.ack(printer.token, id, OFFLINE)).status).toBe(204);
    expect(await outboxOf(h.db, 'print.failed')).toEqual([]);
  });

  it('still prints when the printer is back', async () => {
    const id = await failTimes(4);
    h.tick(15_000);
    expect(await nextId()).toBe(id);
    expect((await h.ack(printer.token, id, PRINTED)).status).toBe(204);
    h.tick(60_000);
    expect(await nothingToPrint()).toBe(true);
  });
});

describe('an ack that cannot be read or is about another job', () => {
  it.each([
    [{}],
    [{ status: 'done' }],
    [{ status: 'failed' }],
    [{ status: 'failed', error: 'bridge_offline' }],
    [{ status: 'printed', error: 'paper_out' }],
    [{ status: 'printed', extra: 1 }],
  ])('is refused with 400: %j', async (body) => {
    const res = await h.ack(printer.token, await nextId(), body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('answers 404 for an unknown job', async () => {
    const res = await h.ack(printer.token, 'nope', PRINTED);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it('answers 404 for the job of another station and leaves it waiting', async () => {
    const bar = await h.addPrinter('bar', 'Barra');
    const id = await nextId();
    expect((await h.ack(bar.token, id, PRINTED)).status).toBe(404);
    h.tick(60_000);
    expect(await nextId()).toBe(id);
  });
});
