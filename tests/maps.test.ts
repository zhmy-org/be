import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MemoryAuthRepository } from '../src/auth/memoryRepository.js';
import { hashPassword } from '../src/auth/password.js';
import {
  MAX_ELEVATION_TILES,
  chooseOptimalZoom,
  computeTileSpan,
} from '../src/map-engine/elevation.js';
import { MAX_PREVIEW_GRID } from '../src/map-engine/meshBuilder.js';
import type { Tier1PreviewResponse } from '../src/map-engine/types.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) return '';
  return raw.split(';')[0];
}

const SAMPLE_MAP_PAYLOAD = {
  bounds: {
    north: 44.915,
    south: 44.885,
    east: 21.438,
    west: 21.398,
  },
  mode: 'city' as const,
  frameSizeId: '30x30',
  woodFinishId: 'oak',
  reliefMaterialId: 'pla-ivory',
  baseThicknessMm: 3.5,
  maxReliefHeightMm: 14,
  exaggeration: 1.4,
  smoothing: 1,
  resolution: 120,
  contourLayers: 8,
  buildingScale: 1.0,
  plaqueTitle: 'Bela Crkva Test',
  plaqueSubtitle: '44.90° N · 21.42° E',
  layers: {
    elevation: true,
    water: true,
    greenery: true,
    roads: true,
    buildings: true,
  },
  colorStyle: 'natural' as const,
  waterCutout: true,
};

function decodeFloat32Base64(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

describe('Protected Map Preview (Tier 1), Search Proxy, Hardening & Admin Export routes', () => {
  async function setupAppWithUsers(previewRateLimitMax = 20) {
    const repo = new MemoryAuthRepository();
    await repo.createUser({
      email: 'customer@example.com',
      name: 'Customer',
      passwordHash: await hashPassword('CustPass123!'),
      role: 'CUSTOMER',
    });
    await repo.createUser({
      email: 'operator@example.com',
      name: 'Operator',
      passwordHash: await hashPassword('OpPass123!'),
      role: 'OPERATOR',
    });
    await repo.createUser({
      email: 'admin@example.com',
      name: 'Admin',
      passwordHash: await hashPassword('AdminPass123!'),
      role: 'ADMIN',
    });

    const app = await buildApp({
      authRepo: repo,
      offlineMapFallback: true,
      previewRateLimitMax,
    });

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

  it('caps elevation zoom so wide bboxes never explode back up to z=8 (SIG-035)', () => {
    const wideBounds = { north: 55, south: 25, east: 40, west: 0 };
    const zoom = chooseOptimalZoom(wideBounds, 120);
    const span = computeTileSpan(wideBounds, zoom);
    expect(zoom).toBeLessThan(5);
    expect(span.tileCount).toBeLessThanOrEqual(MAX_ELEVATION_TILES);
  });

  it('rejects unauthenticated preview requests with 401, oversized bboxes with 400, and returns compressed Tier 1 open-shell mesh', async () => {
    const { app, login } = await setupAppWithUsers();

    const guestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      payload: SAMPLE_MAP_PAYLOAD,
    });
    expect(guestRes.statusCode).toBe(401);

    const customerCookie = await login('customer@example.com', 'CustPass123!');

    // Whole-world bbox rejected with 400 (SIG-035)
    const oversizedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie: customerCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        bounds: { north: 85, south: -85, east: 180, west: -180 },
      },
    });
    expect(oversizedRes.statusCode).toBe(400);

    // Valid request with gzip compression (SIG-037)
    const gzipRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie: customerCookie, 'accept-encoding': 'gzip' },
      payload: SAMPLE_MAP_PAYLOAD,
    });
    expect(gzipRes.statusCode).toBe(200);
    expect(gzipRes.headers['content-encoding']).toBe('gzip');

    // Uncompressed request to verify Tier 1 open-shell geometry invariants
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie: customerCookie, 'accept-encoding': 'identity' },
      payload: SAMPLE_MAP_PAYLOAD,
    });
    expect(res.statusCode).toBe(200);

    const preview = res.json() as Tier1PreviewResponse;
    expect(preview.tier).toBe(1);
    expect(preview.openShell).toBe(true);
    expect(preview.hasWaterCutout).toBe(true);
    expect(preview.stats.gridWidth).toBeLessThanOrEqual(MAX_PREVIEW_GRID);
    expect(preview.stats.gridHeight).toBeLessThanOrEqual(MAX_PREVIEW_GRID);

    const basePos = decodeFloat32Base64(preview.layers.base.positionsBase64);
    expect(basePos.length).toBeGreaterThan(0);
    expect(basePos.length % 9).toBe(0);

    let maxAbsXY = 0;
    let minZ = Infinity;
    for (let i = 0; i < basePos.length; i += 3) {
      const absX = Math.abs(basePos[i]);
      const absY = Math.abs(basePos[i + 1]);
      const z = basePos[i + 2];
      if (absX > maxAbsXY) maxAbsXY = absX;
      if (absY > maxAbsXY) maxAbsXY = absY;
      if (z < minZ) minZ = z;
    }
    expect(maxAbsXY).toBeLessThanOrEqual(0.501);
    expect(minZ).toBeGreaterThan(0);

    await app.close();
  });

  it('proxies place search via GET /api/v1/maps/search with caching (SIG-030)', async () => {
    const app = await buildApp({
      authRepo: new MemoryAuthRepository(),
      offlineMapFallback: true,
    });

    const bad = await app.inject({ method: 'GET', url: '/api/v1/maps/search?q=a' });
    expect(bad.statusCode).toBe(400);

    const first = await app.inject({ method: 'GET', url: '/api/v1/maps/search?q=Belgrade' });
    expect(first.statusCode).toBe(200);
    expect((first.json() as { results: unknown[]; cached: boolean }).results.length).toBeGreaterThan(0);

    const second = await app.inject({ method: 'GET', url: '/api/v1/maps/search?q=belgrade' });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { cached: boolean }).cached).toBe(true);

    await app.close();
  });

  it('rate-limits preview endpoint per user with 429', async () => {
    const { app, login } = await setupAppWithUsers(2);
    const cookie = await login('customer@example.com', 'CustPass123!');

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/maps/preview',
          headers: { cookie },
          payload: SAMPLE_MAP_PAYLOAD,
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/maps/preview',
          headers: { cookie },
          payload: SAMPLE_MAP_PAYLOAD,
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/maps/preview',
          headers: { cookie },
          payload: SAMPLE_MAP_PAYLOAD,
        })
      ).statusCode
    ).toBe(429);

    await app.close();
  });

  it('gates admin export to OPERATOR/ADMIN and produces valid STL, 16-bit PNG, SVG, and JSON', async () => {
    const { app, login } = await setupAppWithUsers();

    // Guest -> 401
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/maps/export',
          payload: { ...SAMPLE_MAP_PAYLOAD, format: 'stl' },
        })
      ).statusCode
    ).toBe(401);

    // Customer -> 403
    const custCookie = await login('customer@example.com', 'CustPass123!');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/maps/export',
          headers: { cookie: custCookie },
          payload: { ...SAMPLE_MAP_PAYLOAD, format: 'stl' },
        })
      ).statusCode
    ).toBe(403);

    // Operator -> 200 STL
    const opCookie = await login('operator@example.com', 'OpPass123!');
    const stlRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: opCookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, format: 'stl' },
    });
    expect(stlRes.statusCode).toBe(200);
    const stlBuf = stlRes.rawPayload;
    expect(stlBuf.length).toBeGreaterThan(84);
    const triCount = stlBuf.readUInt32LE(80);
    expect(triCount).toBeGreaterThan(0);
    expect(stlBuf.length).toBe(84 + triCount * 50);

    // Admin -> 200 16-bit grayscale PNG
    const adminCookie = await login('admin@example.com', 'AdminPass123!');
    const pngRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, format: 'png' },
    });
    expect(pngRes.statusCode).toBe(200);
    const pngBuf = pngRes.rawPayload;
    expect(Array.from(pngBuf.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(pngBuf.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(pngBuf[24]).toBe(16);
    expect(pngBuf[25]).toBe(0);

    // Admin -> 200 SVG with mm dimensions & #water-cutout
    const svgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, format: 'svg' },
    });
    expect(svgRes.statusCode).toBe(200);
    expect(svgRes.body).toContain('width="270mm"');
    expect(svgRes.body).toContain('<g id="water-cutout"');

    // Admin -> 200 JSON job spec
    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, format: 'json' },
    });
    expect(jsonRes.statusCode).toBe(200);
    const spec = jsonRes.json() as { woodFrameCutListMm: { rabbetClearanceMm: number } };
    expect(spec.woodFrameCutListMm.rabbetClearanceMm).toBe(0.5);

    await app.close();
  });
});
