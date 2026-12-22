import { connect } from 'node:net';

export type PrinterErrorCode = 'paper_out' | 'printer_offline';

export class PrinterError extends Error {
  constructor(readonly code: PrinterErrorCode) {
    super(code);
    this.name = 'PrinterError';
  }
}

const ASK_PAPER = Buffer.from([0x10, 0x04, 0x04]);
const NO_PAPER = 0x60;

/**
 * Sends the bytes to an ESC/POS printer over TCP, after asking if it has paper. A printer that does not
 * answer the question within statusMs prints anyway. connectMs also limits the wait for the printer to close.
 */
export function sendToPrinter(
  { host, port }: { host: string; port: number },
  data: Buffer,
  { connectMs = 3000, statusMs = 500 }: { connectMs?: number; statusMs?: number } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let sent = false;

    const finish = (error?: PrinterError) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const offline = () => finish(new PrinterError('printer_offline'));
    const print = () => {
      clearTimeout(timer);
      sent = true;
      socket.end(data);
      timer = setTimeout(finish, connectMs);
    };

    let timer = setTimeout(offline, connectMs);
    socket.on('connect', () => {
      clearTimeout(timer);
      socket.write(ASK_PAPER);
      timer = setTimeout(print, statusMs);
    });
    socket.on('data', (answer: Buffer) => {
      if (sent) return;
      if ((answer.readUInt8(0) & NO_PAPER) === NO_PAPER) finish(new PrinterError('paper_out'));
      else print();
    });
    socket.on('error', offline);
    socket.on('close', () => (sent ? finish() : offline()));
  });
}
