import { AppError, type createAuth } from '@barpraza/service-kit';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { EVERY_STATION, type KitchenQueue } from '../application/kitchen-queue.js';
import type { Stations } from '../application/stations.js';
import { actorOf, staffNameOf } from './actor.js';
import { requireCsrf, type CsrfOptions } from './csrf.js';

export interface StationsRoutesDeps {
  auth: ReturnType<typeof createAuth>;
  csrf: CsrfOptions;
  staffCookie: string;
  stations: Stations;
  kitchenQueue: KitchenQueue;
}

const areUnique = (values: string[]) => new Set(values).size === values.length;

const plan = z
  .strictObject({
    stations: z
      .array(
        z.strictObject({
          id: z.guid().toLowerCase(),
          name: z.string().trim().min(1).max(40),
          kind: z.enum(['kitchen', 'bar']),
        }),
      )
      .max(20),
    routes: z
      .array(z.strictObject({ product_id: z.guid().toLowerCase(), station_id: z.guid().toLowerCase() }))
      .max(2000),
  })
  .refine(({ stations }) => areUnique(stations.map(({ id }) => id)))
  .refine(({ stations }) => areUnique(stations.map(({ name }) => name.toLowerCase())))
  .refine(({ routes }) => areUnique(routes.map((route) => route.product_id)))
  .refine(({ stations, routes }) => routes.every((route) => stations.some(({ id }) => id === route.station_id)));

/** The /stations routes: the setup of the owner and the queue of each kitchen screen. */
export function registerStations(app: Express, deps: StationsRoutesDeps): void {
  const { auth, stations, kitchenQueue } = deps;
  const canView = auth.requireStaff('orders.view');
  const canBump = auth.requireStaff('console.status');
  const csrf = requireCsrf(deps.csrf);

  async function stationOf(req: Request): Promise<string> {
    const id = String(req.params['id']);
    if (id !== EVERY_STATION && !(await stations.exists(id))) throw new AppError('not_found', 'Station not found');
    return id;
  }

  app.get('/api/v1/stations', canView, async (_req, res) => {
    res.json(await stations.read());
  });

  app.put('/api/v1/stations', auth.requireStaff('hardware.manage'), csrf, async (req, res) => {
    const parsed = plan.safeParse(req.body);
    if (!parsed.success) throw new AppError('validation_error', 'Check the stations and their products');
    res.json(await stations.replace(parsed.data, actorOf(res)));
  });

  app.get('/api/v1/stations/:id/queue', canView, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await kitchenQueue.read(await stationOf(req)));
  });

  app.post('/api/v1/stations/:id/tickets/:ticketId/bump', canBump, csrf, async (req, res) => {
    const station = await stationOf(req);
    const staffName = staffNameOf(req, deps.staffCookie);
    if (!(await kitchenQueue.bump(station, String(req.params['ticketId']), staffName))) {
      throw new AppError('not_found', 'Ticket not found');
    }
    res.status(204).end();
  });

  app.post('/api/v1/stations/:id/tickets/:ticketId/recall', canBump, csrf, async (req, res) => {
    if (!(await kitchenQueue.recall(await stationOf(req), String(req.params['ticketId'])))) {
      throw new AppError('not_found', 'Ticket not found');
    }
    res.status(204).end();
  });
}
