import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderComanda } from '../bridge/comanda.js';

type Job = Parameters<typeof renderComanda>[0];

const job = (ticket: Partial<Job['ticket']> = {}, rest: Partial<Omit<Job, 'ticket'>> = {}): Job => ({
  id: 'job-1',
  station: 'kitchen',
  created_at: '2026-12-22T12:05:00.000Z',
  ...rest,
  ticket: {
    number: '12',
    channel: 'table',
    table_label: '4',
    items: [
      { id: 'i1', name: 'Pulpo á feira', qty: 2, note: 'sin sal' },
      { id: 'i2', name: 'Pan', qty: 1, note: null },
    ],
    ...ticket,
  },
});

/** The bytes as text, with every printer command written as <ESC a 1>. */
function readable(bytes: Buffer): string {
  const parts: string[] = [];
  let text: number[] = [];
  let index = 0;
  while (index < bytes.length) {
    const byte = bytes[index] ?? 0;
    if (byte !== 0x1b && byte !== 0x1d) {
      text.push(byte);
      index += 1;
      continue;
    }
    const command = String.fromCharCode(bytes[index + 1] ?? 0);
    const value = command === '@' ? '' : ` ${String(bytes[index + 2])}`;
    parts.push(Buffer.from(text).toString('utf8'), `<${byte === 0x1b ? 'ESC' : 'GS'} ${command}${value}>`);
    text = [];
    index += command === '@' ? 2 : 3;
  }
  return [...parts, Buffer.from(text).toString('utf8')].join('');
}

const lines = (value: Job) =>
  readable(renderComanda(value))
    .replace(/<(ESC|GS) [^>]*>/g, '')
    .split('\n');

describe('renderComanda', () => {
  it('prints the golden comanda', () => {
    expect(`${readable(renderComanda(job()))}\n`).toBe(readFileSync('test/golden/comanda.txt', 'utf8'));
  });

  it.each([
    ['kitchen', 'COCINA'],
    ['bar', 'BARRA'],
    ['grill-2', 'GRILL-2'],
  ])('titles the station %s as %s', (station, title) => {
    expect(lines(job({}, { station }))[0]).toBe(title);
  });

  it.each([
    ['table', '4', 'Mesa 4'],
    ['table', null, 'Mesa'],
    ['bar', null, 'Barra'],
    ['phone', null, 'Teléfono'],
  ] as const)('writes channel %s with table %s as "%s"', (channel, table_label, text) => {
    expect(lines(job({ channel, table_label }))[1]).toBe(text);
  });

  it.each([
    ['2026-12-22T23:30:00.000Z', '00:30'],
    ['2026-07-01T12:05:00.000Z', '14:05'],
  ])('writes %s as %s, the time in Madrid', (created_at, time) => {
    expect(lines(job({}, { created_at }))[3]).toBe(time);
  });

  it('prints each modifier under its dish, before the note', () => {
    const items = [
      { id: 'i1', name: 'Hamburguesa', qty: 2, note: 'sin sal', modifiers: ['Muy hecha', 'Queso'] },
      { id: 'i2', name: 'Pan', qty: 1, note: null, modifiers: ['Centeno'] },
    ];
    expect(lines(job({ items })).slice(5, 11)).toEqual([
      '2 x Hamburguesa',
      '  + Muy hecha',
      '  + Queso',
      '  > sin sal',
      '1 x Pan',
      '  + Centeno',
    ]);
  });

  it('prints nothing more for a dish whose list of modifiers is empty or absent', () => {
    const item = { id: 'i1', name: 'Pan', qty: 1, note: null };
    const plain = renderComanda(job({ items: [item] }));
    expect(renderComanda(job({ items: [{ ...item, modifiers: [] }] }))).toEqual(plain);
    expect(readable(plain)).not.toContain('  + ');
  });

  it('turns the control characters of a modifier into spaces', () => {
    const items = [{ id: 'i1', name: 'Pan', qty: 1, note: null, modifiers: ['Queso\x1b@\n\x1dV\x00'] }];
    const text = readable(renderComanda(job({ items })));
    expect(text).toContain('  + Queso @  V \n');
    expect(text.match(/<GS V/g)).toHaveLength(1);
    expect(text.match(/<ESC @>/g)).toHaveLength(1);
  });

  it('turns control characters into spaces, so an order cannot command the printer', () => {
    const bytes = renderComanda(
      job({
        table_label: '4\x1b@',
        items: [{ id: 'i1', name: 'Pan\x1dV\x00\x7f\u009b!', qty: 1, note: 'sin\nsal\t\x10' }],
      }),
    );
    const text = readable(bytes);
    expect(text).toContain('Mesa 4 @\n');
    expect(text).toContain('1 x Pan V   !\n');
    expect(text).toContain('  > sin sal  \n');
    expect(text.match(/<GS V/g)).toHaveLength(1);
    expect(text.match(/<ESC @>/g)).toHaveLength(1);
  });
});
