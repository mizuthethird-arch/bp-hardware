import type { Request, Response } from 'express';
import type { Actor } from '../application/printers.js';
import { readCookie } from './csrf.js';

/** The staff member of a request that requireStaff let through. */
export const actorOf = (res: Response): Actor => ({
  staffId: (res.locals.staff as { userId: string }).userId,
  requestId: String(res.locals.requestId),
});

/** The name in the staff token that requireStaff already verified, or null when it has none. */
export function staffNameOf(req: Request, staffCookie: string): string | null {
  const payload = readCookie(req, staffCookie).split('.')[1] ?? '';
  const { name } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { name?: unknown };
  return typeof name === 'string' ? name.slice(0, 120) : null;
}
