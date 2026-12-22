import { readFileSync } from 'node:fs';
import type { RowDataPacket } from 'mysql2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedPrinter } from '../src/application/seed.js';
import { START, startHarness, type Harness } from './helpers.js';

const TOKEN = 's'.repeat(43);

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(() => h.reset());
afterAll(() => h.close());

const seed = (token = TOKEN, name = 'Cocina') =>
  seedPrinter(h.db.pool, { name, station: 'kitchen', token }, new Date(START));
const printers = async () => {
  const [rows] = await h.db.pool.query<RowDataPacket[]>('SELECT * FROM printers');
  return rows;
};

describe('seedPrinter', () => {
  it('adds a printer whose token works, and stores no plain token', async () => {
    await seed();
    await h.addJob();
    expect((await h.next(TOKEN)).status).toBe(200);
    expect(JSON.stringify(await printers())).not.toContain(TOKEN);
  });

  it('changes nothing the second time', async () => {
    await seed();
    const before = await printers();
    await seed();
    expect(before).toHaveLength(1);
    expect(await printers()).toEqual(before);
  });

  it('changes nothing when the station already has a printer', async () => {
    const { token } = await h.addPrinter('kitchen', 'La de siempre');
    const before = await printers();
    await seed();
    expect(await printers()).toEqual(before);
    await h.addJob();
    expect((await h.next(TOKEN)).status).toBe(401);
    expect((await h.next(token)).status).toBe(200);
  });
});

describe('make seed', () => {
  it('has a seed script, so make seed in bp-platform runs through bp-hardware', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['seed']).not.toContain('echo');
  });
});
