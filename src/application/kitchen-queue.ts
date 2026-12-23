import type { DbPool } from '@barpraza/service-kit';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { ItemsSent } from './print-jobs.js';
import { before, JOB_KEPT_MS, KITCHEN_LINE_LIFE_MS, RECENT_MS } from './times.js';

/** The id of the screen that shows the lines of every station. */
export const EVERY_STATION = 'all';

interface LineRow extends RowDataPacket {
  line_id: string;
  ticket_id: string;
  number: string;
  channel: string;
  table_label: string | null;
  name: string;
  qty: number;
  note: string | null;
  modifiers: string[];
  sent_at: Date;
  ready_at: Date | null;
  ready_by: string | null;
  station_id: string | null;
}

const LINES = 'kds_lines l LEFT JOIN product_stations p ON p.product_id = l.product_id';
/** A line shows on the screen of its station. Without a station it shows on every screen. */
const ON_SCREEN = `(? = '${EVERY_STATION}' OR p.station_id IS NULL OR p.station_id = ?)`;

function toTickets(rows: LineRow[]) {
  const ids = [...new Set(rows.map((row) => row.ticket_id))];
  return ids.map((id) => {
    const lines = rows.filter((row) => row.ticket_id === id);
    const first = lines[0] as LineRow;
    return {
      id,
      number: first.number,
      channel: first.channel,
      table_label: first.table_label,
      sent_at: first.sent_at.toISOString(),
      ready_at: first.ready_at?.toISOString() ?? null,
      ready_by: first.ready_by,
      lines: lines.map((line) => ({
        id: line.line_id,
        name: line.name,
        qty: line.qty,
        note: line.note,
        modifiers: line.modifiers,
        routed: line.station_id !== null,
      })),
    };
  });
}

/** What each kitchen screen has to prepare, built from the order events. */
export function createKitchenQueue({ pool, now }: { pool: DbPool; now: () => Date }) {
  return {
    /** Stores the lines of an order sent to the kitchen. An event without a ticket does nothing. */
    async addTicket(tx: PoolConnection, event: ItemsSent): Promise<void> {
      const { ticket, order_id: orderId } = event.data;
      if (!ticket || ticket.items.length === 0) return;
      await tx.query(
        `INSERT INTO kds_lines (line_id, ticket_id, order_id, number, channel, table_label,
           position, product_id, name, qty, note, modifiers, sent_at) VALUES ?`,
        [
          ticket.items.map((item, position) => [
            item.id,
            event.id,
            orderId,
            ticket.number,
            ticket.channel,
            ticket.table_label,
            position,
            item.product_id ?? null,
            item.name,
            item.qty,
            item.note,
            JSON.stringify(item.modifiers ?? []),
            new Date(event.occurred_at),
          ]),
        ],
      );
    },

    /** Takes a cancelled order off every screen. */
    async removeOrder(tx: PoolConnection, orderId: string): Promise<void> {
      await tx.query('DELETE FROM kds_lines WHERE order_id = ?', [orderId]);
    },

    /** The tickets to prepare on a screen, oldest first, and the ones marked ready lately, newest first. */
    async read(stationId: string) {
      const [rows] = await pool.query<LineRow[]>(
        `SELECT l.*, p.station_id FROM ${LINES}
         WHERE ${ON_SCREEN} AND ((l.ready_at IS NULL AND l.sent_at > ?) OR l.ready_at > ?)
         ORDER BY l.sent_at, l.ticket_id, l.position`,
        [stationId, stationId, before(now(), KITCHEN_LINE_LIFE_MS), before(now(), RECENT_MS)],
      );
      const ready = rows.filter((row) => row.ready_at !== null);
      ready.sort((a, b) => Number(b.ready_at) - Number(a.ready_at));
      return { tickets: toTickets(rows.filter((row) => row.ready_at === null)), recent: toTickets(ready) };
    },

    /** Marks the lines of a ticket that show on this screen as ready. Returns false when there is none. */
    async bump(stationId: string, ticketId: string, staffName: string | null): Promise<boolean> {
      const [result] = await pool.query<ResultSetHeader>(
        `UPDATE ${LINES}
         SET l.ready_by = IF(l.ready_at IS NULL, ?, l.ready_by), l.ready_at = COALESCE(l.ready_at, ?)
         WHERE l.ticket_id = ? AND ${ON_SCREEN}`,
        [staffName, now(), ticketId, stationId, stationId],
      );
      return result.affectedRows > 0;
    },

    /** Brings the lines of a ticket back to this screen. Returns false when there is none. */
    async recall(stationId: string, ticketId: string): Promise<boolean> {
      const [result] = await pool.query<ResultSetHeader>(
        `UPDATE ${LINES} SET l.ready_at = NULL, l.ready_by = NULL WHERE l.ticket_id = ? AND ${ON_SCREEN}`,
        [ticketId, stationId, stationId],
      );
      return result.affectedRows > 0;
    },

    /** Deletes the old lines. */
    async sweep(): Promise<void> {
      await pool.query('DELETE FROM kds_lines WHERE sent_at < ?', [before(now(), JOB_KEPT_MS)]);
    },
  };
}

export type KitchenQueue = ReturnType<typeof createKitchenQueue>;
