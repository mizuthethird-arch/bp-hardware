import { setTimeout as wait } from 'node:timers/promises';
import type { PrintJob } from './comanda.js';
import { PrinterError } from './printer.js';

export interface BridgeDeps {
  hardwareUrl: string;
  token: string;
  print: (job: PrintJob) => Promise<void>;
  onError: (error: unknown) => void;
  /** Wait after an error before the next poll. */
  retryMs: number;
}

const POLL_TIMEOUT_MS = 40_000;
const ACK_TIMEOUT_MS = 10_000;

/** Pulls the print jobs of one printer from bp-hardware, prints them and says how it went. */
export function createBridge({ hardwareUrl, token, print, onError, retryMs }: BridgeDeps) {
  const stopping = new AbortController();
  const printed = new Set<string>();
  let running: Promise<void> = Promise.resolve();

  async function call(path: string, init: RequestInit): Promise<Response> {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const res = await fetch(`${hardwareUrl}${path}`, { ...init, headers });
    if (!res.ok) throw new Error(`bp-hardware answered ${String(res.status)}`);
    return res;
  }

  /** Prints a job, unless it is here again only because its confirmation was lost. */
  async function printOnce(job: PrintJob) {
    if (printed.has(job.id)) return { status: 'printed' };
    try {
      await print(job);
    } catch (error) {
      return { status: 'failed', error: error instanceof PrinterError ? error.code : 'printer_error' };
    }
    printed.add(job.id);
    return { status: 'printed' };
  }

  async function step(): Promise<void> {
    try {
      const res = await call('/print-jobs/next', {
        signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
      });
      if (res.status === 204) return;
      const job = (await res.json()) as PrintJob;
      await call(`/print-jobs/${encodeURIComponent(job.id)}/ack`, {
        method: 'POST',
        body: JSON.stringify(await printOnce(job)),
        signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
      });
      printed.delete(job.id);
    } catch (error) {
      if (stopping.signal.aborted) return;
      onError(error);
      await wait(retryMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  }

  async function run(): Promise<void> {
    while (!stopping.signal.aborted) await step();
  }

  return {
    step,
    start() {
      running = run();
    },
    /** Ends a waiting poll at once; a job that is printing is confirmed first. */
    async stop() {
      stopping.abort();
      await running;
    },
  };
}
