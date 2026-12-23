import { checkPermissionMatrix, permissionCases, routesMissingFromContract } from '@barpraza/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { csrf, startHarness, type Harness, type NewPrinter } from './helpers.js';

const NEXT = '/api/v1/print-jobs/next';
const ACK = '/api/v1/print-jobs/x/ack';

let h: Harness;
let printer: NewPrinter;

beforeAll(async () => {
  h = await startHarness();
});
beforeEach(async () => {
  await h.reset();
  printer = await h.addPrinter();
});
afterAll(() => h.close());

/** The answers of both bridge routes to the same headers. */
const bridgeStatuses = async (headers: Record<string, string>) => [
  (await request(h.app).get(NEXT).set(headers)).status,
  (await request(h.app).post(ACK).set(headers).send({ status: 'printed' })).status,
];

describe('permission matrix generated from hardware.yaml', () => {
  it('covers every route of the service', () => {
    const routes = new Set(permissionCases('hardware').map((c) => `${c.method} ${c.url}`));
    expect([...routes].sort()).toEqual([
      'DELETE /api/v1/printers/x',
      'GET /api/v1/print-jobs/next',
      'GET /api/v1/printers',
      'GET /api/v1/stations',
      'GET /api/v1/stations/x/queue',
      'POST /api/v1/print-jobs/x/ack',
      'POST /api/v1/printers',
      'POST /api/v1/stations/x/tickets/x/bump',
      'POST /api/v1/stations/x/tickets/x/recall',
      'PUT /api/v1/stations',
    ]);
  });

  it('refuses every caller the contract does not allow', async () => {
    expect(await checkPermissionMatrix(h.app, 'hardware', h.jwks)).toEqual([]);
  });

  it('registers no route the contract does not declare, besides the service-kit health routes that ops.yaml declares', () => {
    const health = ['GET /healthz', 'GET /api/health-check', 'GET /readyz'];
    expect(routesMissingFromContract(h.app, 'hardware').filter((route) => !health.includes(route))).toEqual([]);
  });
});

describe('the token of a bridge', () => {
  it.each([
    ['no header', {}],
    ['no scheme', { authorization: 'token' }],
    ['another scheme', { authorization: 'Basic dG9rZW4=' }],
    ['an empty token', { authorization: 'Bearer ' }],
    ['an unknown token', { authorization: `Bearer ${'a'.repeat(43)}` }],
    ['a very long token', { authorization: `Bearer ${'a'.repeat(5000)}` }],
  ])('is refused with 401 with %s', async (_name, headers) => {
    expect(await bridgeStatuses(headers as Record<string, string>)).toEqual([401, 401]);
  });

  it('is refused with 401 once the printer is revoked', async () => {
    await request(h.app)
      .delete(`/api/v1/printers/${printer.id}`)
      .set('Cookie', await h.staffCookie())
      .use(csrf);
    expect(await bridgeStatuses({ authorization: `Bearer ${printer.token}` })).toEqual([401, 401]);
  });

  it('is ignored in the query string', async () => {
    expect((await request(h.app).get(`${NEXT}?token=${printer.token}`)).status).toBe(401);
    expect((await request(h.app).get(`${NEXT}?access_token=${printer.token}`)).status).toBe(401);
  });

  it('does not open the routes of the panel', async () => {
    const authorization = `Bearer ${printer.token}`;
    expect((await request(h.app).get('/api/v1/printers').set({ authorization })).status).toBe(401);
    const added = await request(h.app)
      .post('/api/v1/printers')
      .set({ authorization })
      .use(csrf)
      .send({ name: 'Barra', station: 'bar' });
    expect(added.status).toBe(401);
  });
});

describe('a staff session', () => {
  it('does not open the routes of the bridge', async () => {
    expect(await bridgeStatuses({ cookie: await h.staffCookie() })).toEqual([401, 401]);
  });

  it('needs hardware.manage to see the printers', async () => {
    const res = await request(h.app)
      .get('/api/v1/printers')
      .set('Cookie', await h.staffCookie(['orders.view']));
    expect(res.status).toBe(403);
  });
});
