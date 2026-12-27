import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MemoryAuthRepository } from '../src/auth/memoryRepository.js';
import { hashPassword } from '../src/auth/password.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return '';
  return raw.split(';')[0];
}

const SAMPLE_ORDER_PAYLOAD = {
  customerName: 'Marko Petrović',
  customerEmail: 'marko@example.com',
  customerPhone: '+381601234567',
  shippingAddress: 'Knez Mihailova 12, Beograd',
  customerNote: 'Please wrap as gift',
  currency: 'RSD' as const,
  items: [
    {
      title: 'BEOGRAD',
      subtitle: '44.82° N · 20.44° E',
      mode: 'city' as const,
      frameSizeLabel: '30 × 30 cm',
      woodFinishLabel: 'Prirodni Hrast',
      materialLabel: 'Mat Slonovača',
      dimensionsMm: '270×270 mm (ram 310×310 mm)',
      priceRsd: 7900,
      mapConfig: {
        bounds: { north: 44.825, south: 44.805, east: 20.455, west: 20.425 },
        mode: 'city',
        frameSizeId: '30x30',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 3.5,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 1,
        buildingScale: 1.0,
        plaqueTitle: 'BEOGRAD',
        plaqueSubtitle: '44.82° N · 20.44° E',
        layers: { elevation: true, water: true, greenery: true, roads: true, buildings: true },
        colorStyle: 'natural',
        waterCutout: true,
        markers: [],
      },
    },
  ],
};

describe('Order persistence & Admin Portal API (SIG-008)', () => {
  async function setupApp() {
    const authRepo = new MemoryAuthRepository();
    await authRepo.createUser({
      email: 'cust@example.com',
      name: 'Customer',
      passwordHash: await hashPassword('CustPass123!'),
      role: 'CUSTOMER',
    });
    await authRepo.createUser({
      email: 'op@example.com',
      name: 'Operator',
      passwordHash: await hashPassword('OpPass123!'),
      role: 'OPERATOR',
    });
    await authRepo.createUser({
      email: 'admin@example.com',
      name: 'Admin',
      passwordHash: await hashPassword('AdminPass123!'),
      role: 'ADMIN',
    });

    const app = await buildApp({ authRepo, offlineMapFallback: true });
    const login = async (email: string, password: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password },
      });
      expect(res.statusCode).toBe(200);
      return extractCookie(res.headers['set-cookie']);
    };
    return { app, login };
  }

  it('creates an order, gates admin endpoints by RBAC, enforces state machine & reports status', async () => {
    const { app, login } = await setupApp();

    // Public order submission -> 201
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      payload: SAMPLE_ORDER_PAYLOAD,
    });
    expect(createRes.statusCode).toBe(201);
    const created = (createRes.json() as { order: { id: string; orderNumber: string; status: string; totalRsd: number; statusEvents: unknown[] } }).order;
    expect(created.orderNumber).toMatch(/^ZMI-\d{4}-0001$/);
    expect(created.status).toBe('NEW');
    expect(created.totalRsd).toBe(7900);
    expect(created.statusEvents).toHaveLength(1);

    // Guest -> 401
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/orders' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/status' })).statusCode).toBe(401);

    // Customer -> 403
    const custCookie = await login('cust@example.com', 'CustPass123!');
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/v1/admin/orders',
          headers: { cookie: custCookie },
        })
      ).statusCode
    ).toBe(403);

    // Operator -> 200 list + search + filter
    const opCookie = await login('op@example.com', 'OpPass123!');
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/orders?status=NEW&q=Marko',
      headers: { cookie: opCookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json() as { orders: unknown[]; counts: { ALL: number; NEW: number } };
    expect(listed.orders).toHaveLength(1);
    expect(listed.counts.NEW).toBe(1);

    // Invalid jump NEW -> SHIPPED -> 400
    const badRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/orders/${created.id}/status`,
      headers: { cookie: opCookie },
      payload: { toStatus: 'SHIPPED' },
    });
    expect(badRes.statusCode).toBe(400);
    expect((badRes.json() as { code: string }).code).toBe('INVALID_TRANSITION');

    // Valid transition NEW -> CONFIRMED -> READY_FOR_FABRICATION
    const adminCookie = await login('admin@example.com', 'AdminPass123!');
    const t1 = await app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/orders/${created.id}/status`,
      headers: { cookie: adminCookie },
      payload: { toStatus: 'CONFIRMED', note: 'Confirmed by phone' },
    });
    expect(t1.statusCode).toBe(200);
    const t1Order = (t1.json() as { order: { status: string; statusEvents: Array<{ toStatus: string }> } }).order;
    expect(t1Order.status).toBe('CONFIRMED');
    expect(t1Order.statusEvents).toHaveLength(2);

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/status',
      headers: { cookie: adminCookie },
    });
    expect(statusRes.statusCode).toBe(200);
    const statusBody = statusRes.json() as { counts: { CONFIRMED: number }; jobPrepWorker: { status: string } };
    expect(statusBody.counts.CONFIRMED).toBe(1);
    expect(statusBody.jobPrepWorker.status).toBe('LOCAL_DIRECT');

    await app.close();
  });
});
