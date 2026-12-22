import { createAuth, createLogger, type Broker } from '@barpraza/service-kit';
import { BAR_PRAZA_VENUE_ID, startMysql, type MysqlHandle, type TestDatabase } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadHardwareConfig } from '../src/config.js';
import { csrfOptions } from './helpers.js';

let mysql: MysqlHandle;
let db: TestDatabase;

const broker = (up: boolean): Broker =>
  ({
    channel: () => (up ? Promise.resolve({ close: () => Promise.resolve() }) : Promise.reject(new Error('down'))),
  }) as unknown as Broker;

const appWith = (up: boolean) =>
  buildApp({
    serviceName: 'bp-hardware',
    pool: db.pool,
    logger: createLogger('silent'),
    broker: broker(up),
    auth: createAuth({ jwksUrl: 'http://127.0.0.1:1/jwks', issuer: 'test' }),
    csrf: csrfOptions,
    venueId: BAR_PRAZA_VENUE_ID,
    now: () => new Date(),
    longPollMs: 100,
    pollEveryMs: 20,
  });

beforeAll(async () => {
  mysql = await startMysql();
  db = await mysql.createDatabase({ migrationsDir: 'migrations' });
});
afterAll(async () => {
  await db.drop();
  await mysql.stop();
});

describe('health', () => {
  it('answers /healthz and /readyz', async () => {
    const app = appWith(true);
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/readyz')).status).toBe(200);
  });

  it('answers /readyz 503 and /healthz 200 when RabbitMQ is down', async () => {
    const app = appWith(false);
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/readyz')).status).toBe(503);
  });

  it('answers 404 in the error format for an unknown route', async () => {
    const res = await request(appWith(true)).get('/api/v1/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
});

describe('config', () => {
  const env = {
    SERVICE_NAME: 'bp-hardware',
    DB_HOST: 'mysql',
    DB_NAME: 'hardware',
    DB_USER: 'hardware',
    DB_PASSWORD: 'x',
    RABBITMQ_URL: 'amqp://hardware:hardware@rabbitmq:5672/bp',
    VENUE_ID: BAR_PRAZA_VENUE_ID,
    VALKEY_URL: 'redis://valkey:6379',
    JWKS_URL: 'http://identity:3000/.well-known/jwks.json',
    JWT_ISSUER: 'https://identity.barpraza.test',
    CSRF_ALLOWED_ORIGINS: 'https://bp.localhost, https://other.localhost',
  };

  it('reads the hardware settings and defaults the staff cookie', () => {
    const config = loadHardwareConfig(env);
    expect(config.VENUE_ID).toBe(BAR_PRAZA_VENUE_ID);
    expect(config.STAFF_COOKIE).toBe('__Host-bp_s_at');
  });

  it('reads the CSRF settings', () => {
    const config = loadHardwareConfig(env);
    expect(config.CSRF_COOKIE).toBe('__Host-bp_csrf');
    expect(config.CSRF_ALLOWED_ORIGINS).toEqual(['https://bp.localhost', 'https://other.localhost']);
  });

  it.each(['VALKEY_URL', 'JWKS_URL', 'JWT_ISSUER', 'CSRF_ALLOWED_ORIGINS'])('refuses a missing %s', (name) => {
    expect(() => loadHardwareConfig({ ...env, [name]: undefined })).toThrow(new RegExp(name));
  });

  it('refuses a JWKS address that is not a URL', () => {
    expect(() => loadHardwareConfig({ ...env, JWKS_URL: 'identity' })).toThrow(/JWKS_URL/);
  });

  it('refuses a missing venue id', () => {
    expect(() => loadHardwareConfig({ ...env, VENUE_ID: '' })).toThrow();
  });
});
