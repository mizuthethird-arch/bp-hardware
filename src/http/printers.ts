import { AppError, type createAuth } from '@barpraza/service-kit';
import type { Express, Response } from 'express';
import { z } from 'zod';
import type { Printers } from '../application/printers.js';
import { refuse } from './body.js';
import { requireCsrf, type CsrfOptions } from './csrf.js';

export interface PrintersRoutesDeps {
  auth: ReturnType<typeof createAuth>;
  csrf: CsrfOptions;
  printers: Printers;
}

const newPrinter = z.strictObject({
  name: z.string().min(1).max(40),
  station: z.string().regex(/^[a-z][a-z0-9-]{0,19}$/),
});

const actorOf = (res: Response) => ({
  staffId: (res.locals.staff as { userId: string }).userId,
  requestId: String(res.locals.requestId),
});

/** The /printers routes of the panel. They need hardware.manage. */
export function registerPrinters(app: Express, { auth, csrf, printers }: PrintersRoutesDeps): void {
  const canManage = auth.requireStaff('hardware.manage');

  app.get('/api/v1/printers', canManage, async (_req, res) => {
    res.json({ items: await printers.list() });
  });

  app.post('/api/v1/printers', canManage, requireCsrf(csrf), async (req, res) => {
    const parsed = newPrinter.safeParse(req.body);
    if (!parsed.success) throw new AppError('validation_error', 'Give a name and a station');
    const { name, station } = parsed.data;
    const printer = await printers.add(name, station, actorOf(res));
    if (!printer) {
      refuse(res, 409, 'station_taken', 'This station already has a printer');
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(printer);
  });

  app.delete('/api/v1/printers/:id', canManage, requireCsrf(csrf), async (req, res) => {
    if (!(await printers.revoke(String(req.params['id']), actorOf(res)))) {
      throw new AppError('not_found', 'Printer not found');
    }
    res.status(204).end();
  });
}
