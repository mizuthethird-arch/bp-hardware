import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PrinterError, sendToPrinter } from '../bridge/printer.js';

const HOST = '127.0.0.1';
const STATUS_QUERY = Buffer.from([0x10, 0x04, 0x04]);
const DATA = Buffer.from('comanda');

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running?.listening) await new Promise((resolve) => running.close(resolve));
});

/** Starts a printer; received resolves with all the bytes of the first connection once it closes. */
async function startPrinter(onConnection: (socket: Socket) => void) {
  let done: (bytes: Buffer) => void = () => undefined;
  const received = new Promise<Buffer>((resolve) => (done = resolve));
  server = createServer((socket) => {
    const chunks: Buffer[] = [];
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('close', () => done(Buffer.concat(chunks)));
    onConnection(socket);
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, HOST, resolve));
  return { host: HOST, port: (listening.address() as AddressInfo).port, received };
}

const answering = (status: number) => (socket: Socket) => {
  socket.once('data', () => socket.write(Buffer.from([status])));
};
const codeOf = async (sending: Promise<void>) => {
  const error: unknown = await sending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PrinterError);
  return (error as PrinterError).code;
};

describe('sendToPrinter', () => {
  it.each([
    ['ready', 0x12],
    ['near the end of its paper', 0x1e],
  ])('asks for the paper status and prints when the printer is %s', async (_name, status) => {
    const printer = await startPrinter(answering(status));
    await sendToPrinter(printer, DATA);
    expect(await printer.received).toEqual(Buffer.concat([STATUS_QUERY, DATA]));
  });

  it('prints after 500 ms when the printer does not answer the status', async () => {
    const printer = await startPrinter(() => undefined);
    const startedAt = Date.now();
    await sendToPrinter(printer, DATA);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(450);
    expect(await printer.received).toEqual(Buffer.concat([STATUS_QUERY, DATA]));
  });

  it('ignores what the printer says while it prints', async () => {
    const printer = await startPrinter((socket) => {
      socket.once('data', () => {
        socket.write(Buffer.from([0x12]));
        socket.once('data', () => socket.write(Buffer.from([0x72])));
      });
    });
    await sendToPrinter(printer, DATA);
    expect(await printer.received).toEqual(Buffer.concat([STATUS_QUERY, DATA]));
  });

  it('does not wait for ever for a printer that keeps the connection open', async () => {
    const sockets: Socket[] = [];
    const listening = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.push(socket.resume().on('error', () => undefined));
    });
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, HOST, resolve));
    const { port } = listening.address() as AddressInfo;
    await sendToPrinter({ host: HOST, port }, DATA, { connectMs: 100, statusMs: 50 });
    expect(sockets).toHaveLength(1);
    for (const socket of sockets) socket.destroy();
  });

  it('fails with paper_out and sends nothing without paper', async () => {
    const printer = await startPrinter(answering(0x72));
    expect(await codeOf(sendToPrinter(printer, DATA))).toBe('paper_out');
    expect((await printer.received).includes(DATA)).toBe(false);
  });

  it('fails with paper_out when the printer says so before it is asked', async () => {
    const printer = await startPrinter((socket) => socket.write(Buffer.from([0x72])));
    expect(await codeOf(sendToPrinter(printer, DATA))).toBe('paper_out');
  });

  it('fails with printer_offline when nothing listens', async () => {
    const { host, port } = await startPrinter(() => undefined);
    await new Promise((resolve) => server?.close(resolve));
    expect(await codeOf(sendToPrinter({ host, port }, DATA))).toBe('printer_offline');
  });

  it('fails with printer_offline when the printer closes early', async () => {
    const printer = await startPrinter((socket) => socket.destroy());
    expect(await codeOf(sendToPrinter(printer, DATA))).toBe('printer_offline');
  });

  it('fails with printer_offline when the connection takes too long', async () => {
    const unreachable = { host: '10.255.255.1', port: 9100 };
    expect(await codeOf(sendToPrinter(unreachable, DATA, { connectMs: 50, statusMs: 50 }))).toBe('printer_offline');
  });
});
