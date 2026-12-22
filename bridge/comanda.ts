/** What GET /print-jobs/next answers. */
export interface PrintJob {
  id: string;
  station: string;
  created_at: string;
  ticket: {
    number: string;
    channel: 'bar' | 'table' | 'phone';
    table_label: string | null;
    items: { id: string; name: string; qty: number; note: string | null; modifiers?: string[] }[];
  };
}

const RESET = '\x1b@';
const CENTER = '\x1ba\x01';
const LEFT = '\x1ba\x00';
const BOLD = '\x1bE\x01';
const PLAIN = '\x1bE\x00';
const DOUBLE_SIZE = '\x1d!\x11';
const DOUBLE_HEIGHT = '\x1d!\x01';
const NORMAL_SIZE = '\x1d!\x00';
const FEED = '\x1bd\x03';
const CUT = '\x1dV\x00';
const LINE = '-'.repeat(32);

const STATIONS: Record<string, string> = { kitchen: 'COCINA', bar: 'BARRA' };
const CHANNELS = { bar: 'Barra', table: 'Mesa', phone: 'Teléfono' };

const time = new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Replaces control characters, so the text of an order cannot command the printer. */
const clean = (text: string) => text.replace(/\p{Cc}/gu, ' ');

/** Writes a comanda as ESC/POS bytes. */
export function renderComanda({ station, created_at, ticket }: PrintJob): Buffer {
  const place = [CHANNELS[ticket.channel], ticket.table_label ?? ''].join(' ').trimEnd();
  const items = ticket.items.map(
    ({ qty, name, note, modifiers = [] }) =>
      `${BOLD}${DOUBLE_HEIGHT}${String(qty)} x ${clean(name)}\n${PLAIN}${NORMAL_SIZE}` +
      modifiers.map((modifier) => `  + ${clean(modifier)}\n`).join('') +
      (note === null ? '' : `  > ${clean(note)}\n`),
  );
  return Buffer.from(
    [
      `${RESET}${CENTER}${BOLD}${DOUBLE_SIZE}${STATIONS[station] ?? clean(station).toUpperCase()}\n`,
      `${LEFT}${PLAIN}${NORMAL_SIZE}${clean(place)}\n`,
      `Cuenta ${clean(ticket.number)}\n`,
      `${time.format(new Date(created_at))}\n`,
      `${LINE}\n`,
      ...items,
      `${FEED}${CUT}`,
    ].join(''),
  );
}
