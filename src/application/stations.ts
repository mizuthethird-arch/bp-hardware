import { createAudit, withTransaction, type DbPool, type Outbox } from '@barpraza/service-kit';
import type { RowDataPacket } from 'mysql2/promise';
import type { Actor } from './printers.js';

export interface Station {
  id: string;
  name: string;
  kind: 'kitchen' | 'bar';
}

export interface StationsPlan {
  stations: Station[];
  routes: { product_id: string; station_id: string }[];
}

/** The stations of the kitchen and the bar, and the station that prepares each product. */
export function createStations({ pool, outbox }: { pool: DbPool; outbox: Outbox }) {
  const audit = createAudit(outbox);

  async function read(): Promise<StationsPlan> {
    const [stations] = await pool.query<RowDataPacket[]>('SELECT id, name, kind FROM stations ORDER BY name');
    const [routes] = await pool.query<RowDataPacket[]>(
      'SELECT product_id, station_id FROM product_stations ORDER BY product_id',
    );
    return { stations: stations as Station[], routes: routes as unknown as StationsPlan['routes'] };
  }

  return {
    read,

    async exists(id: string): Promise<boolean> {
      const [rows] = await pool.query<RowDataPacket[]>('SELECT 1 FROM stations WHERE id = ?', [id]);
      return rows.length > 0;
    },

    /** Replaces every station and route. */
    async replace({ stations, routes }: StationsPlan, actor: Actor): Promise<StationsPlan> {
      await withTransaction(pool, async (tx) => {
        await tx.query('DELETE FROM stations');
        if (stations.length > 0) {
          await tx.query('INSERT INTO stations (id, name, kind) VALUES ?', [
            stations.map(({ id, name, kind }) => [id, name, kind]),
          ]);
        }
        if (routes.length > 0) {
          await tx.query('INSERT INTO product_stations (product_id, station_id) VALUES ?', [
            routes.map((route) => [route.product_id, route.station_id]),
          ]);
        }
        await audit(tx, {
          actor_kind: 'staff',
          actor_id: actor.staffId,
          action: 'stations.changed',
          entity: 'station',
          entity_id: 'all',
          data: { stations: stations.map(({ name }) => name).join(', '), routes: String(routes.length) },
          request_id: actor.requestId,
        });
      });
      return read();
    },
  };
}

export type Stations = ReturnType<typeof createStations>;
