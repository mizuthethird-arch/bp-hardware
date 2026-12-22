import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBridge } from '../bridge/bridge.js';
import { PrinterError } from '../bridge/printer.js';

const TOKEN = 'secret-bridge-token';
const RETRY_MS = 100;
const JOB = {
  id: 'job-1',
  station: 'kitchen',
  created_at: '2026-12-22T12:05:00.000Z',
  ticket: {
    number: '12',
    channel: 'table',
    table_label: '4',
    items: [{ id: 'i1', name: 'Pan', qty: 1, note: null }],
  },
};

type Answer = (res: ServerResponse) => void;
const status =
  (code: number): Answer =>
  (res) =>
    res.writeHead(code).end();
const give =
  (job: object): Answer =>
  (res) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(job));
const hold: Answer = () => undefined;

let server: Server;
let hardwareUrl: string;
/** What the service answers to each poll and each ack; the last answer repeats. */
let polls: Answer[];
let acks: Answer[];
let seen: { method: string; url: string; authorization: string | undefined; body: unknown }[];

const print = vi.fn<(job: unknown) => Promise<void>>();
const onError = vi.fn<(error: unknown) => void>();

const take = (answers: Answer[]) => (answers.length > 1 ? answers.shift() : answers[0]) ?? status(204);

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  seen.push({
    method: String(req.method),
    url: String(req.url),
    authorization: req.headers.authorization,
    body: text === '' ? undefined : JSON.parse(text),
  });
  take(req.method === 'GET' ? polls : acks)(res);
}

beforeAll(async () => {
  server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  hardwareUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/v1`;
});
beforeEach(() => {
  polls = [status(204)];
  acks = [status(204)];
  seen = [];
  print.mockReset().mockResolvedValue(undefined);
  onError.mockReset();
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const bridge = (options: { hardwareUrl?: string; retryMs?: number } = {}) =>
  createBridge({ hardwareUrl, token: TOKEN, print, onError, retryMs: RETRY_MS, ...options });
const sentAcks = () => seen.filter((call) => call.method === 'POST').map((call) => call.body);

describe('one step of the bridge', () => {
  it('takes a job, prints it and confirms it with the bearer token', async () => {
    polls = [give(JOB)];
    await bridge().step();
    expect(print).toHaveBeenCalledExactlyOnceWith(JOB);
    const authorization = `Bearer ${TOKEN}`;
    expect(seen).toEqual([
      { method: 'GET', url: '/api/v1/print-jobs/next', authorization, body: undefined },
      { method: 'POST', url: '/api/v1/print-jobs/job-1/ack', authorization, body: { status: 'printed' } },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('does nothing when no job waits', async () => {
    await bridge().step();
    expect(print).not.toHaveBeenCalled();
    expect(sentAcks()).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['paper_out', new PrinterError('paper_out'), 'paper_out'],
    ['printer_offline', new PrinterError('printer_offline'), 'printer_offline'],
    ['any other error', new Error('boom'), 'printer_error'],
  ])('confirms a failure with its reason: %s', async (_name, error, reason) => {
    polls = [give(JOB)];
    print.mockRejectedValue(error);
    await bridge().step();
    expect(sentAcks()).toEqual([{ status: 'failed', error: reason }]);
  });

  it('prints a failed job again when it comes back', async () => {
    polls = [give(JOB)];
    print.mockRejectedValueOnce(new PrinterError('paper_out'));
    const running = bridge();
    await running.step();
    await running.step();
    expect(print).toHaveBeenCalledTimes(2);
    expect(sentAcks()).toEqual([{ status: 'failed', error: 'paper_out' }, { status: 'printed' }]);
  });

  it('confirms again, without printing twice, a job whose confirmation was lost', async () => {
    polls = [give(JOB)];
    acks = [status(500), status(204)];
    const running = bridge();
    await running.step();
    await running.step();
    expect(print).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sentAcks()).toEqual([{ status: 'printed' }, { status: 'printed' }]);
  });

  it.each([401, 500, 503])('reports a %i and waits before it ends', async (code) => {
    polls = [status(code)];
    const startedAt = Date.now();
    await bridge().step();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(RETRY_MS - 10);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(print).not.toHaveBeenCalled();
  });

  it('reports a service that cannot be reached', async () => {
    await bridge({ hardwareUrl: 'http://127.0.0.1:1/api/v1' }).step();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('never shows the token in an error', async () => {
    polls = [status(401), give(JOB)];
    acks = [status(500)];
    const running = bridge();
    await running.step();
    await running.step();
    await bridge({ hardwareUrl: 'http://127.0.0.1:1/api/v1' }).step();
    expect(onError).toHaveBeenCalledTimes(3);
    expect(inspect(onError.mock.calls, { depth: 10 })).not.toContain(TOKEN);
  });
});

describe('the running bridge', () => {
  it('goes on with one job after the other until it is stopped', async () => {
    polls = [give(JOB), status(500), give({ ...JOB, id: 'job-2' }), hold];
    const running = bridge();
    running.start();
    await vi.waitFor(() => expect(seen).toHaveLength(6));
    await running.stop();
    expect(sentAcks()).toHaveLength(2);
    expect(print.mock.calls.map(([job]) => (job as typeof JOB).id)).toEqual(['job-1', 'job-2']);
  });

  it('ends a waiting poll at once when stopped, without an error', async () => {
    polls = [hold];
    const running = bridge();
    running.start();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const startedAt = Date.now();
    await running.stop();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(onError).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it('ends at once when stopped while it waits to retry', async () => {
    polls = [status(500)];
    const running = bridge({ retryMs: 60_000 });
    running.start();
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    const startedAt = Date.now();
    await running.stop();
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });
});
