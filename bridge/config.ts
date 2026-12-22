import { readFileSync } from 'node:fs';
import { z } from 'zod';

const settings = z.object({
  HARDWARE_URL: z.url(),
  PRINTER_HOST: z.string().min(1),
  PRINTER_PORT: z.coerce.number().int().min(1).max(65535).default(9100),
  PRINT_TOKEN: z.string().min(1),
});

/** Reads the settings of the print bridge. An error names the variables, never their values. */
export function loadBridgeConfig(source: Record<string, string | undefined> = process.env) {
  const file = source['PRINT_TOKEN_FILE'];
  const token = file ? readFileSync(file, 'utf8').trim() : source['PRINT_TOKEN'];
  const parsed = settings.safeParse({ ...source, PRINT_TOKEN: token });
  if (parsed.success) return parsed.data;
  const names = parsed.error.issues.map((issue) => issue.path.join('.'));
  throw new Error(`Invalid print bridge configuration: ${names.join(', ')}`);
}
