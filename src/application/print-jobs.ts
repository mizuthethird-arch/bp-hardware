import { randomUUID } from 'node:crypto';
import type { eventSchemas } from '@barpraza/contracts';
import { withTransaction, type DbPool, type Outbox } from '@barpraza/service-kit';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { z } from 'zod';
import type { Printer } from './printers.js';
import {
  after,
  before,
  BRIDGE_SILENT_MS,
  FIRST_RETRIES_MS,
  JOB_KEPT_MS,
  JOB_LIFE_MS,
  LATER_RETRIES_MS,
  LEASE_MS,
} from './times.js';

export type ItemsSent = z.infer<(typeof eventSchemas)['order.items_sent']>;

export type AckResult =
  { status: 'printed' } | { status: 'failed'; error: 'paper_out' | 'printer_offline' | 'printer_error' };

interface JobRow extends RowDataPacket {
  id: string;
  station: string;
  ticket: NonNullable<ItemsSent['data']['ticket']>;
  created_at: Date;
}

interface AckRow extends RowDataPacket {
  status: 'pending' | 'printed';
  attempts: number;
  warned_at: Date | null;
}

interface SilentRow extends RowDataPacket {
  job_id: string;
  id: string;
  name: string;
  station: string;
}

export interface PrintJobsDeps {
  pool: DbPool;
  outbox: Outbox;
  now: () => Date;
}

const FAILURES_BEFORE_WARNING = 3;

/** The queue of comandas of each station. A job waits until the bridge of the station says it is printed. */
export function createPrintJobs({ pool, outbox, now }: PrintJobsDeps) {
  /** Sends print.failed for a job, once. A job too old to print does not warn. */
  async function warn(tx: PoolConnection, printer: Printer, jobId: string, error: string): Promise<void> {
    const [rows] = await tx.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM print_jobs WHERE station = ? AND status = 'pending' AND created_at > ?",
      [printer.station, before(now(), JOB_LIFE_MS)],
    );
    const pending = Number(rows[0]?.['n']);
    if (pending === 0) return;
    await tx.query('UPDATE print_jobs SET warned_at = ? WHERE id = ?', [now(), jobId]);
    await outbox.enqueue(tx, 'print.failed', {
      job_id: jobId,
      printer_id: printer.id,
      printer_name: printer.name,
      error,
      pending_jobs: pending,
    });
  }

  return {
    /** Stores the ticket of an order for the printer of its station. An order without a ticket or a printer, or too old, does nothing. */
    async addJob(tx: PoolConnection, event: ItemsSent): Promise<void> {
      const { ticket, station, order_id: orderId } = event.data;
      if (!ticket || new Date(event.occurred_at) <= before(now(), JOB_LIFE_MS)) return;
      await tx.query(
        `INSERT INTO print_jobs (id, order_id, station, ticket, available_at, created_at)
         SELECT ?, ?, active_station, ?, ?, ? FROM printers WHERE active_station = ?`,
        [randomUUID(), orderId, JSON.stringify(ticket), now(), now(), station],
      );
    },

    /** Gives the oldest waiting job of the printer's station and keeps it for this bridge until the lease ends. */
    async next(printer: Printer) {
      return withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<JobRow[]>(
          `SELECT id, station, ticket, created_at FROM print_jobs
           WHERE station = ? AND status = 'pending' AND created_at > ? AND available_at <= ?
             AND EXISTS (SELECT 1 FROM printers WHERE id = ? AND revoked_at IS NULL)
           ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [printer.station, before(now(), JOB_LIFE_MS), now(), printer.id],
        );
        const job = rows[0];
        if (!job) return undefined;
        await tx.query('UPDATE print_jobs SET available_at = ? WHERE id = ?', [after(now(), LEASE_MS), job.id]);
        return { id: job.id, station: job.station, created_at: job.created_at.toISOString(), ticket: job.ticket };
      });
    },

    /** Saves what the bridge says about a job. Returns false when the station has no such job. */
    async ack(printer: Printer, id: string, result: AckResult): Promise<boolean> {
      return withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<AckRow[]>(
          'SELECT status, attempts, warned_at FROM print_jobs WHERE id = ? AND station = ? FOR UPDATE',
          [id, printer.station],
        );
        const job = rows[0];
        if (!job) return false;
        if (job.status === 'printed') return true;
        if (result.status === 'printed') {
          await tx.query("UPDATE print_jobs SET status = 'printed', error = NULL, printed_at = ? WHERE id = ?", [
            now(),
            id,
          ]);
          return true;
        }
        const attempts = job.attempts + 1;
        const waitMs = attempts < FAILURES_BEFORE_WARNING ? FIRST_RETRIES_MS : LATER_RETRIES_MS;
        await tx.query('UPDATE print_jobs SET attempts = ?, error = ?, available_at = ? WHERE id = ?', [
          attempts,
          result.error,
          after(now(), waitMs),
          id,
        ]);
        if (attempts >= FAILURES_BEFORE_WARNING && job.warned_at === null) await warn(tx, printer, id, result.error);
        return true;
      });
    },

    /** Warns about the jobs that wait for a silent bridge and deletes the old ones. */
    async sweep(): Promise<void> {
      await withTransaction(pool, async (tx) => {
        const [rows] = await tx.query<SilentRow[]>(
          `SELECT j.id AS job_id, p.id, p.name, p.station
           FROM print_jobs j JOIN printers p ON p.active_station = j.station
           WHERE j.status = 'pending' AND j.warned_at IS NULL AND j.created_at > ?
             AND COALESCE(p.last_seen_at, p.created_at) <= ?
           ORDER BY j.created_at FOR UPDATE OF j SKIP LOCKED`,
          [before(now(), JOB_LIFE_MS), before(now(), BRIDGE_SILENT_MS)],
        );
        for (const row of rows) await warn(tx, row, row.job_id, 'bridge_offline');
      });
      await pool.query('DELETE FROM print_jobs WHERE created_at < ?', [before(now(), JOB_KEPT_MS)]);
    },
  };
}

export type PrintJobs = ReturnType<typeof createPrintJobs>;
