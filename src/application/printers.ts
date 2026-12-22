import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createAudit, withTransaction, type DbPool, type Outbox } from '@barpraza/service-kit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { BRIDGE_SILENT_MS, JOB_LIFE_MS, before } from './times.js';

export interface Printer {
  id: string;
  name: string;
  station: string;
}

/** The staff member who changes a printer. */
export interface Actor {
  staffId: string;
  requestId: string;
}

interface PrinterRow extends RowDataPacket {
  id: string;
  name: string;
  station: string;
  last_seen_at: Date | null;
  pending_jobs: number;
  error: string | null;
}

export interface PrintersDeps {
  pool: DbPool;
  outbox: Outbox;
  now: () => Date;
}

const isDuplicate = (error: unknown) => (error as { code?: unknown }).code === 'ER_DUP_ENTRY';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** The printers of the venue, one for each station, and the tokens of their bridges. */
export function createPrinters({ pool, outbox, now }: PrintersDeps) {
  const audit = createAudit(outbox);

  return {
    async list() {
      const freshSince = before(now(), JOB_LIFE_MS);
      const [rows] = await pool.query<PrinterRow[]>(
        `SELECT p.id, p.name, p.station, p.last_seen_at,
           (SELECT COUNT(*) FROM print_jobs j
             WHERE j.station = p.station AND j.status = 'pending' AND j.created_at > ?) AS pending_jobs,
           (SELECT j.error FROM print_jobs j
             WHERE j.station = p.station AND j.status = 'pending' AND j.created_at > ? AND j.error IS NOT NULL
             ORDER BY j.available_at DESC LIMIT 1) AS error
         FROM printers p WHERE p.revoked_at IS NULL ORDER BY p.created_at, p.id`,
        [freshSince, freshSince],
      );
      const onlineSince = before(now(), BRIDGE_SILENT_MS);
      return rows.map(({ id, name, station, last_seen_at, pending_jobs, error }) => {
        const online = last_seen_at !== null && last_seen_at > onlineSince;
        return { id, name, station, bridge_online: online, pending_jobs, error: online ? error : 'bridge_offline' };
      });
    },

    /** Adds a printer and returns it with its token, or undefined when the station already has one. */
    async add(name: string, station: string, actor: Actor): Promise<(Printer & { token: string }) | undefined> {
      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      try {
        await withTransaction(pool, async (tx) => {
          await tx.query('INSERT INTO printers (id, name, station, token_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
            id,
            name,
            station,
            hashToken(token),
            now(),
          ]);
          await audit(tx, {
            actor_kind: 'staff',
            actor_id: actor.staffId,
            action: 'printer.added',
            entity: 'printer',
            entity_id: id,
            data: { name, station },
            request_id: actor.requestId,
          });
        });
      } catch (error) {
        if (isDuplicate(error)) return undefined;
        throw error;
      }
      return { id, name, station, token };
    },

    /** Revokes a printer and its token. Returns false when there is no active printer with this id. */
    async revoke(id: string, actor: Actor): Promise<boolean> {
      return withTransaction(pool, async (tx) => {
        const [result] = await tx.query<ResultSetHeader>(
          'UPDATE printers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
          [now(), id],
        );
        if (result.affectedRows === 0) return false;
        await audit(tx, {
          actor_kind: 'staff',
          actor_id: actor.staffId,
          action: 'printer.revoked',
          entity: 'printer',
          entity_id: id,
          request_id: actor.requestId,
        });
        return true;
      });
    },

    /** Finds the active printer of a bridge token and notes that its bridge called. */
    async signIn(token: string): Promise<Printer | undefined> {
      const hash = hashToken(token);
      const [rows] = await pool.query<PrinterRow[]>(
        'SELECT id, name, station FROM printers WHERE token_hash = ? AND revoked_at IS NULL',
        [hash],
      );
      if (rows[0]) await pool.query('UPDATE printers SET last_seen_at = ? WHERE token_hash = ?', [now(), hash]);
      return rows[0];
    },
  };
}

export type Printers = ReturnType<typeof createPrinters>;
