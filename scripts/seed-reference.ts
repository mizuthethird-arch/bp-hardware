import { createPool, loadConfig } from '@barpraza/service-kit';
import { z } from 'zod';
import { seedPrinter } from '../src/application/seed.js';

const config = loadConfig({ SEED_PRINT_TOKEN: z.string().min(1).optional() });
if (config.SEED_PRINT_TOKEN) {
  const pool = createPool(config);
  await seedPrinter(pool, { name: 'Cocina', station: 'kitchen', token: config.SEED_PRINT_TOKEN }, new Date());
  await pool.end();
  console.log('The kitchen printer is ready');
} else {
  console.log('No SEED_PRINT_TOKEN: no printer was added');
}
