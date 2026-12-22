import { setTimeout as wait } from 'node:timers/promises';
import { AppError } from '@barpraza/service-kit';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { PrintJobs } from '../application/print-jobs.js';
import type { Printer, Printers } from '../application/printers.js';
import { refuse } from './body.js';

export interface PrintJobsRoutesDeps {
  printers: Printers;
  printJobs: PrintJobs;
  /** How long GET /print-jobs/next waits for a job. */
  longPollMs: number;
  /** How often it looks for one while it waits. */
  pollEveryMs: number;
}

const ackBody = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('printed') }),
  z.strictObject({ status: z.literal('failed'), error: z.enum(['paper_out', 'printer_offline', 'printer_error']) }),
]);

const BEARER = /^Bearer ([A-Za-z0-9_-]{1,100})$/;

/** The /print-jobs routes of the print bridge. They need the token of a printer as a bearer token. */
export function registerPrintJobs(app: Express, deps: PrintJobsRoutesDeps): void {
  const { printers, printJobs, longPollMs, pollEveryMs } = deps;

  const withPrinter =
    (handler: (req: Request, res: Response, printer: Printer) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      const token = BEARER.exec(req.get('authorization') ?? '')?.[1];
      const printer = token === undefined ? undefined : await printers.signIn(token);
      if (printer) await handler(req, res, printer);
      else refuse(res, 401, 'unauthorized', 'Unknown printer token');
    };

  app.get(
    '/api/v1/print-jobs/next',
    withPrinter(async (_req, res, printer) => {
      const endsAt = Date.now() + longPollMs;
      while (!res.closed) {
        const job = await printJobs.next(printer);
        if (job) {
          res.json(job);
          return;
        }
        if (Date.now() >= endsAt) {
          res.status(204).end();
          return;
        }
        await wait(pollEveryMs);
      }
    }),
  );

  app.post(
    '/api/v1/print-jobs/:id/ack',
    withPrinter(async (req, res, printer) => {
      const parsed = ackBody.safeParse(req.body);
      if (!parsed.success) throw new AppError('validation_error', 'Say printed, or failed with its error');
      if (!(await printJobs.ack(printer, String(req.params['id']), parsed.data))) {
        throw new AppError('not_found', 'Print job not found');
      }
      res.status(204).end();
    }),
  );
}
