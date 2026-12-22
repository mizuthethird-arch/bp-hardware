import { createLogger } from '@barpraza/service-kit';
import { createBridge } from './bridge.js';
import { renderComanda } from './comanda.js';
import { loadBridgeConfig } from './config.js';
import { sendToPrinter } from './printer.js';

const config = loadBridgeConfig();
const logger = createLogger('info');
const printer = { host: config.PRINTER_HOST, port: config.PRINTER_PORT };

const bridge = createBridge({
  hardwareUrl: config.HARDWARE_URL,
  token: config.PRINT_TOKEN,
  print: async (job) => {
    await sendToPrinter(printer, renderComanda(job)).catch((error: unknown) => {
      logger.warn({ err: error, job: job.id }, 'the comanda was not printed');
      throw error;
    });
    logger.info({ job: job.id }, 'comanda printed');
  },
  onError: (error) => logger.error({ err: error }, 'the print bridge failed'),
  retryMs: 2000,
});

bridge.start();
logger.info({ printer }, 'print bridge started');
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void bridge.stop());
