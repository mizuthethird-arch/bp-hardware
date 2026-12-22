import { randomUUID } from 'node:crypto';
import type { DbPool } from '@barpraza/service-kit';
import { hashToken } from './printers.js';

/** Adds a printer with a known token. It changes nothing when the token or the station is already in use. */
export async function seedPrinter(
  pool: DbPool,
  printer: { name: string; station: string; token: string },
  now: Date,
): Promise<void> {
  await pool.query('INSERT IGNORE INTO printers (id, name, station, token_hash, created_at) VALUES (?, ?, ?, ?, ?)', [
    randomUUID(),
    printer.name,
    printer.station,
    hashToken(printer.token),
    now,
  ]);
}
