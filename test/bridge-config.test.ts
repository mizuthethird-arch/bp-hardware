import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadBridgeConfig } from '../bridge/config.js';

const env = {
  HARDWARE_URL: 'http://gateway:3000/api/v1',
  PRINTER_HOST: '192.168.1.50',
  PRINT_TOKEN: 'secret-token',
};

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'bp-bridge-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const failure = (source: Record<string, string | undefined>) => {
  try {
    loadBridgeConfig(source);
  } catch (error) {
    return String(error);
  }
  throw new Error('the settings were accepted');
};

describe('loadBridgeConfig', () => {
  it('reads the settings, with port 9100 by default', () => {
    expect(loadBridgeConfig(env)).toMatchObject({ ...env, PRINTER_PORT: 9100 });
    expect(loadBridgeConfig({ ...env, PRINTER_PORT: '9101' }).PRINTER_PORT).toBe(9101);
  });

  it('reads the token from a file, without the final newline', () => {
    const file = join(dir, 'token');
    writeFileSync(file, 'token-of-the-file\n');
    const config = loadBridgeConfig({ ...env, PRINT_TOKEN: undefined, PRINT_TOKEN_FILE: file });
    expect(config.PRINT_TOKEN).toBe('token-of-the-file');
  });

  it.each(['HARDWARE_URL', 'PRINTER_HOST', 'PRINT_TOKEN'])('names a missing %s and shows no value', (name) => {
    const message = failure({ ...env, [name]: undefined });
    expect(message).toContain(name);
    expect(message).not.toContain('secret-token');
  });

  it.each([
    ['HARDWARE_URL', 'not-a-url'],
    ['PRINTER_PORT', '99999'],
    ['PRINTER_PORT', 'usb-port'],
  ])('refuses %s=%s and shows no value', (name, value) => {
    const message = failure({ ...env, [name]: value });
    expect(message).toContain(name);
    expect(message).not.toContain(value);
    expect(message).not.toContain('secret-token');
  });
});
