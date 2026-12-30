import { inflateRawSync } from 'node:zlib';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { MemoryAuthRepository } from '../src/auth/memoryRepository.js';
import { hashPassword } from '../src/auth/password.js';
import { findFrameSize, getMarkerSocketSpec, resolveFrameSize } from '../src/map-engine/catalog.js';
import {
  MAX_ELEVATION_TILES,
  chooseOptimalZoom,
  computeTileSpan,
} from '../src/map-engine/elevation.js';
import {
  MAX_PREVIEW_GRID,
  buildMarkerPinsGeometries,
  buildTier1Preview,
  buildUnifiedMapMeshes,
  buildWaterBackingPlateGeometry,
} from '../src/map-engine/meshBuilder.js';
import { analyzePrintability } from '../src/map-engine/printabilityCheck.js';
import { mergeOvertureAndOsm } from '../src/map-engine/hybridProvider.js';
import {
  assembleMultipolygonRings,
  buildOverpassQuery,
  filterParentBuildingsWithParts,
} from '../src/map-engine/overpass.js';
import {
  clipPolygonToUnitBox,
  clipPolylineToBox,
  makeOvertureFeatureDedupeKey,
} from '../src/map-engine/overtureProvider.js';
import { splitNamedPartsIntoTiles } from '../src/map-engine/tileSplitter.js';
import type { CityData, TerrainGrid, Tier1PreviewResponse } from '../src/map-engine/types.js';

function countGeometryManifoldDefects(geom: THREE.BufferGeometry): {
  open: number;
  nonManifold: number;
  reversedPairs: number;
} {
  const nonIdx = geom.index ? geom.toNonIndexed() : geom;
  try {
    const pos = nonIdx.getAttribute('position');
    if (!pos || pos.count < 3) return { open: 0, nonManifold: 0, reversedPairs: 0 };
    const shellAttr = nonIdx.getAttribute('shellId');
    const arr = pos.array as ArrayLike<number>;
    const q = (v: number) => Math.round(v * 1000);
    const vk = (sid: number, x: number, y: number, z: number) => `${sid}:${q(x)},${q(y)},${q(z)}`;
    const dir = new Map<string, number>();
    const undir = new Map<string, number>();
    const seenTris = new Set<string>();
    for (let t = 0; t < Math.floor(pos.count / 3); t++) {
      const i = t * 9;
      const sid = shellAttr ? Math.round(shellAttr.getX(t * 3)) : 0;
      const a = vk(sid, arr[i], arr[i + 1], arr[i + 2]);
      const b = vk(sid, arr[i + 3], arr[i + 4], arr[i + 5]);
      const c = vk(sid, arr[i + 6], arr[i + 7], arr[i + 8]);
      if (a === b || b === c || a === c) continue;
      const triKey =
        a < b && a < c ? `${a}|${b}|${c}` : b < a && b < c ? `${b}|${c}|${a}` : `${c}|${a}|${b}`;
      if (seenTris.has(triKey)) continue;
      seenTris.add(triKey);
      for (const [u, v] of [
        [a, b],
        [b, c],
        [c, a],
      ]) {
        dir.set(`${u}->${v}`, (dir.get(`${u}->${v}`) ?? 0) + 1);
        const uk = u < v ? `${u}|${v}` : `${v}|${u}`;
        undir.set(uk, (undir.get(uk) ?? 0) + 1);
      }
    }
    let open = 0;
    let nonManifold = 0;
    let reversedPairs = 0;
    for (const [uk, cnt] of undir) {
      if (cnt === 1) open++;
      else if (cnt > 2) nonManifold++;
      else {
        const [u, v] = uk.split('|');
        if ((dir.get(`${u}->${v}`) ?? 0) !== 1 || (dir.get(`${v}->${u}`) ?? 0) !== 1) {
          reversedPairs++;
        }
      }
    }
    return { open, nonManifold, reversedPairs };
  } finally {
    if (nonIdx !== geom) nonIdx.dispose();
  }
}

function count3mfXmlManifoldDefects(modelXml: string): Array<{
  name: string;
  open: number;
  nonManifold: number;
  reversedPairs: number;
}> {
  const results: Array<{
    name: string;
    open: number;
    nonManifold: number;
    reversedPairs: number;
  }> = [];
  const objRe = /<object id="\d+" type="model" name="([^"]+)"[^>]*>\s*<mesh>([\s\S]*?)<\/mesh>\s*<\/object>/g;
  let m: RegExpExecArray | null;
  while ((m = objRe.exec(modelXml)) !== null) {
    const name = m[1];
    const body = m[2];
    const dir = new Map<string, number>();
    const undir = new Map<string, number>();
    const triRe = /<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"\s*\/>/g;
    let tm: RegExpExecArray | null;
    while ((tm = triRe.exec(body)) !== null) {
      const v1 = tm[1];
      const v2 = tm[2];
      const v3 = tm[3];
      for (const [u, v] of [
        [v1, v2],
        [v2, v3],
        [v3, v1],
      ]) {
        dir.set(`${u}->${v}`, (dir.get(`${u}->${v}`) ?? 0) + 1);
        const uk = Number(u) < Number(v) ? `${u}|${v}` : `${v}|${u}`;
        undir.set(uk, (undir.get(uk) ?? 0) + 1);
      }
    }
    let open = 0;
    let nonManifold = 0;
    let reversedPairs = 0;
    for (const [uk, cnt] of undir) {
      if (cnt === 1) open++;
      else if (cnt > 2) nonManifold++;
      else {
        const [u, v] = uk.split('|');
        if ((dir.get(`${u}->${v}`) ?? 0) !== 1 || (dir.get(`${v}->${u}`) ?? 0) !== 1) {
          reversedPairs++;
        }
      }
    }
    results.push({ name, open, nonManifold, reversedPairs });
  }
  return results;
}

function unzipEntries(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    entries.set(name, inflateRawSync(zip.subarray(dataStart, dataStart + compSize)));
    offset = dataStart + compSize;
  }
  return entries;
}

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

  it('produces smooth sub-cell Marching Squares shoreline vertices for diagonal water cutouts', () => {
    const frame = findFrameSize('30x30');
    expect(frame).toBeDefined();

    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [],
      roads: [],
      parks: [],
      water: [
        {
          id: 'diag-lake',
          polygon: [
            { x: 0.25, y: 0.5 },
            { x: 0.5, y: 0.22 },
            { x: 0.78, y: 0.48 },
            { x: 0.52, y: 0.77 },
          ],
        },
      ],
      source: 'osm-overpass',
    };

    const preview = buildTier1Preview(null, cityData, frame!, {
      mode: SAMPLE_MAP_PAYLOAD.mode,
      frameSizeId: SAMPLE_MAP_PAYLOAD.frameSizeId,
      woodFinishId: SAMPLE_MAP_PAYLOAD.woodFinishId,
      reliefMaterialId: SAMPLE_MAP_PAYLOAD.reliefMaterialId,
      baseThicknessMm: SAMPLE_MAP_PAYLOAD.baseThicknessMm,
      maxReliefHeightMm: SAMPLE_MAP_PAYLOAD.maxReliefHeightMm,
      exaggeration: SAMPLE_MAP_PAYLOAD.exaggeration,
      smoothing: SAMPLE_MAP_PAYLOAD.smoothing,
      resolution: SAMPLE_MAP_PAYLOAD.resolution,
      contourLayers: SAMPLE_MAP_PAYLOAD.contourLayers,
      buildingScale: SAMPLE_MAP_PAYLOAD.buildingScale,
      plaqueTitle: SAMPLE_MAP_PAYLOAD.plaqueTitle,
      plaqueSubtitle: SAMPLE_MAP_PAYLOAD.plaqueSubtitle,
      layers: {
        elevation: false,
        water: true,
        greenery: false,
        roads: false,
        buildings: false,
      },
      colorStyle: 'natural',
      waterCutout: true,
    });

    expect(preview.hasWaterCutout).toBe(true);
    expect(preview.waterCutoutCells).toBeGreaterThan(0);

    const cellCols = preview.stats.gridWidth - 1;
    const cellRows = preview.stats.gridHeight - 1;
    const basePos = decodeFloat32Base64(preview.layers.base.positionsBase64);
    expect(basePos.length).toBeGreaterThan(0);

    let maxAbsXY = 0;
    let minZ = Infinity;
    let subCellVertices = 0;

    for (let i = 0; i < basePos.length; i += 3) {
      const x = basePos[i];
      const y = basePos[i + 1];
      const z = basePos[i + 2];
      const absX = Math.abs(x);
      const absY = Math.abs(y);
      if (absX > maxAbsXY) maxAbsXY = absX;
      if (absY > maxAbsXY) maxAbsXY = absY;
      if (z < minZ) minZ = z;

      // In normalized preview coordinates with square frame, X/Y span [-0.5, +0.5]
      const gx = (x + 0.5) * cellCols;
      const gy = (0.5 - y) * cellRows;
      const distX = Math.abs(gx - Math.round(gx));
      const distY = Math.abs(gy - Math.round(gy));
      if (distX > 0.02 || distY > 0.02) {
        subCellVertices++;
      }
    }

    expect(maxAbsXY).toBeLessThanOrEqual(0.501);
    expect(minZ).toBeGreaterThan(0);
    expect(subCellVertices).toBeGreaterThan(20);
  });

  it('requests water multipolygon relation members with out geom; and stitches reversed segments', () => {
    const bbox = '44.805000,20.425000,44.825000,20.455000';
    for (const includeBuildings of [true, false]) {
      const q = buildOverpassQuery(bbox, includeBuildings, includeBuildings);
      const relBlockIdx = q.indexOf('relation["natural"="water"]');
      expect(relBlockIdx).toBeGreaterThan(-1);
      expect(q).toContain('relation["waterway"="riverbank"]');
      expect(q).toContain('relation["landuse"~"^(reservoir|basin)$"]');
      expect(q).toContain('man_made"="bridge"');
      expect(q).toContain('motorway_link');
      const afterRels = q.slice(relBlockIdx);
      expect(afterRels).toContain('out geom;');
      expect(afterRels).not.toContain('out tags geom;');
      if (includeBuildings) {
        expect(q).toContain('way["building:part"]');
        expect(afterRels).toContain('relation["building"]');
      } else {
        expect(afterRels).not.toContain('relation["building"]');
      }
    }

    const rings = assembleMultipolygonRings([
      [
        { x: 0.2, y: 0.2 },
        { x: 0.8, y: 0.2 },
      ],
      [
        { x: 0.8, y: 0.8 },
        { x: 0.8, y: 0.2 },
      ],
      [
        { x: 0.2, y: 0.8 },
        { x: 0.8, y: 0.8 },
      ],
      [
        { x: 0.2, y: 0.8 },
        { x: 0.2, y: 0.2 },
      ],
    ]);
    expect(rings).toHaveLength(1);
    expect(rings[0].length).toBeGreaterThanOrEqual(4);
    for (const pt of rings[0]) {
      expect(pt.x).toBeGreaterThanOrEqual(0);
      expect(pt.x).toBeLessThanOrEqual(1);
      expect(pt.y).toBeGreaterThanOrEqual(0);
      expect(pt.y).toBeLessThanOrEqual(1);
    }
  });

  it('snaps riverside non-bridge roads to the dry bank while keeping implicit and explicit bridges continuous', () => {
    const frame = findFrameSize('30x30');
    expect(frame).toBeDefined();

    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [],
      parks: [],
      water: [
        {
          id: 'test-river',
          polygon: [
            { x: 0.46, y: 0.0 },
            { x: 0.54, y: 0.0 },
            { x: 0.54, y: 1.0 },
            { x: 0.46, y: 1.0 },
          ],
        },
      ],
      roads: [
        {
          // Riverside N-S road dipping slightly inside the West river bank (x=0.468 vs edge 0.46)
          id: 'riverside-road',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.468, y: 0.15 },
            { x: 0.468, y: 0.85 },
          ],
        },
        {
          // Untagged bank-to-bank crossing -> implicit bridge
          id: 'implicit-bridge',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.2, y: 0.25 },
            { x: 0.8, y: 0.25 },
          ],
        },
        {
          // Explicit OSM bridge=yes crossing
          id: 'explicit-bridge',
          tier: 'primary',
          isBridge: true,
          points: [
            { x: 0.2, y: 0.75 },
            { x: 0.8, y: 0.75 },
          ],
        },
      ],
      source: 'osm-overpass',
    };

    const preview = buildTier1Preview(null, cityData, frame!, {
      mode: SAMPLE_MAP_PAYLOAD.mode,
      frameSizeId: SAMPLE_MAP_PAYLOAD.frameSizeId,
      woodFinishId: SAMPLE_MAP_PAYLOAD.woodFinishId,
      reliefMaterialId: SAMPLE_MAP_PAYLOAD.reliefMaterialId,
      baseThicknessMm: SAMPLE_MAP_PAYLOAD.baseThicknessMm,
      maxReliefHeightMm: SAMPLE_MAP_PAYLOAD.maxReliefHeightMm,
      exaggeration: SAMPLE_MAP_PAYLOAD.exaggeration,
      smoothing: SAMPLE_MAP_PAYLOAD.smoothing,
      resolution: SAMPLE_MAP_PAYLOAD.resolution,
      contourLayers: SAMPLE_MAP_PAYLOAD.contourLayers,
      buildingScale: SAMPLE_MAP_PAYLOAD.buildingScale,
      plaqueTitle: SAMPLE_MAP_PAYLOAD.plaqueTitle,
      plaqueSubtitle: SAMPLE_MAP_PAYLOAD.plaqueSubtitle,
      layers: {
        elevation: false,
        water: true,
        greenery: false,
        roads: true,
        buildings: false,
      },
      colorStyle: 'natural',
      waterCutout: true,
    });

    const roadPos = decodeFloat32Base64(preview.layers.roads.positionsBase64);
    expect(roadPos.length).toBeGreaterThan(0);

    let riversideInWater = 0;
    let riversideUpper = 0;
    let riversideLower = 0;
    let riversideMaxCenterX = -Infinity;
    let implicitBridgeInWater = 0;
    let explicitBridgeInWater = 0;

    for (let i = 0; i < roadPos.length; i += 9) {
      const xs = [roadPos[i], roadPos[i + 3], roadPos[i + 6]];
      const ys = [roadPos[i + 1], roadPos[i + 4], roadPos[i + 7]];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const avgX = (xs[0] + xs[1] + xs[2]) / 3;
      const avgY = (ys[0] + ys[1] + ys[2]) / 3;
      const overlapsRiverInterior = maxX > -0.025 && minX < 0.025;

      if (avgY > 0.23 && avgY < 0.27) {
        if (overlapsRiverInterior) implicitBridgeInWater++;
      } else if (avgY < -0.23 && avgY > -0.27) {
        if (overlapsRiverInterior) explicitBridgeInWater++;
      } else {
        // Strictly the riverside N-S road
        if (Math.abs(avgY) < 0.18) {
          if (overlapsRiverInterior) riversideInWater++;
          if (avgX > riversideMaxCenterX) riversideMaxCenterX = avgX;
        }
        if (avgY > 0.3) riversideUpper++;
        if (avgY < -0.3) riversideLower++;
      }
    }

    expect(riversideInWater).toBe(0);
    expect(riversideMaxCenterX).toBeLessThan(-0.038);
    expect(riversideUpper).toBeGreaterThan(0);
    expect(riversideLower).toBeGreaterThan(0);
    expect(implicitBridgeInWater).toBeGreaterThan(0);
    expect(explicitBridgeInWater).toBeGreaterThan(0);
  });

  it('includes 3D-printable POI icon markers in Tier 1 preview, STL, SVG, and JSON exports (SIG-007)', async () => {
    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');
    const markerPayload = {
      ...SAMPLE_MAP_PAYLOAD,
      markers: [
        {
          id: 'm-home',
          icon: 'home' as const,
          lat: 44.9,
          lng: 21.418,
          color: '#c83e37',
          sizeMm: 14,
          heightMm: 4.5,
          label: 'Home',
        },
        {
          id: 'm-heart',
          icon: 'heart' as const,
          lat: 44.896,
          lng: 21.41,
          color: '#d97706',
          sizeMm: 12,
          heightMm: 4,
        },
      ],
    };

    const prevRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie: adminCookie, 'accept-encoding': 'identity' },
      payload: markerPayload,
    });
    expect(prevRes.statusCode).toBe(200);
    const preview = prevRes.json() as Tier1PreviewResponse;
    expect(preview.layers.markers.vertexCount).toBeGreaterThan(0);
    expect(preview.layers.markers.colorsBase64).toBeTruthy();

    const markerPos = decodeFloat32Base64(preview.layers.markers.positionsBase64);
    let minZ = Infinity;
    for (let i = 2; i < markerPos.length; i += 3) {
      if (markerPos[i] < minZ) minZ = markerPos[i];
    }
    expect(minZ).toBeGreaterThan(0);

    const svgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...markerPayload, format: 'svg' },
    });
    expect(svgRes.statusCode).toBe(200);
    expect(svgRes.body).toContain('<g id="layer-markers"');
    expect(svgRes.body).toContain('data-icon="home"');
    expect(svgRes.body).toContain('data-icon="heart"');

    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...markerPayload, format: 'json' },
    });
    expect(jsonRes.statusCode).toBe(200);
    const spec = jsonRes.json() as { markers: Array<{ icon: string; insideBounds: boolean }> };
    expect(spec.markers).toHaveLength(2);
    expect(spec.markers.every((m) => m.insideBounds)).toBe(true);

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
    expect(svgRes.body).toContain('width="190mm"');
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

  it('grounds all non-bridge STL layers to Z=0, skips waterfront floating structures, and isolates bridge overhangs', () => {
    const frame = findFrameSize('30x30')!;
    const gridW = 24;
    const gridH = 24;
    const heights = new Float32Array(gridW * gridH);
    for (let r = 0; r < gridH; r++) {
      for (let c = 0; c < gridW; c++) {
        heights[r * gridW + c] = 100 + c * 6 + r * 3;
      }
    }
    const slopedGrid: TerrainGrid = {
      width: gridW,
      height: gridH,
      elevations: heights,
      minElevationM: 100,
      maxElevationM: 310,
      source: 'terrarium',
    };

    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      water: [
        {
          id: 'river-cut',
          polygon: [
            { x: 0.44, y: 0.0 },
            { x: 0.56, y: 0.0 },
            { x: 0.56, y: 1.0 },
            { x: 0.44, y: 1.0 },
          ],
        },
      ],
      parks: [
        {
          id: 'land-park',
          polygon: [
            { x: 0.1, y: 0.1 },
            { x: 0.25, y: 0.1 },
            { x: 0.25, y: 0.25 },
            { x: 0.1, y: 0.25 },
          ],
        },
        {
          id: 'water-park',
          polygon: [
            { x: 0.47, y: 0.3 },
            { x: 0.53, y: 0.3 },
            { x: 0.53, y: 0.4 },
            { x: 0.47, y: 0.4 },
          ],
        },
      ],
      buildings: [
        {
          id: 'land-building',
          heightMeters: 18,
          polygon: [
            { x: 0.15, y: 0.55 },
            { x: 0.25, y: 0.55 },
            { x: 0.25, y: 0.65 },
            { x: 0.15, y: 0.65 },
          ],
        },
        {
          id: 'floating-pier-building',
          heightMeters: 10,
          polygon: [
            { x: 0.47, y: 0.6 },
            { x: 0.53, y: 0.6 },
            { x: 0.53, y: 0.68 },
            { x: 0.47, y: 0.68 },
          ],
        },
      ],
      roads: [
        {
          id: 'riverside-road',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.445, y: 0.12 },
            { x: 0.445, y: 0.88 },
          ],
        },
        {
          id: 'explicit-bridge',
          tier: 'primary',
          isBridge: true,
          points: [
            { x: 0.25, y: 0.5 },
            { x: 0.75, y: 0.5 },
          ],
        },
      ],
      source: 'osm-overpass',
    };

    const baseSettings = {
      mode: 'city' as const,
      frameSizeId: '30x30',
      woodFinishId: 'oak',
      reliefMaterialId: 'pla-ivory',
      baseThicknessMm: 3.5,
      maxReliefHeightMm: 14,
      exaggeration: 1.4,
      smoothing: 1,
      resolution: 48,
      contourLayers: 8,
      buildingScale: 1.0,
      plaqueTitle: 'Printability Test',
      plaqueSubtitle: '',
      layers: {
        elevation: true,
        water: true,
        greenery: true,
        roads: true,
        buildings: true,
      },
      colorStyle: 'natural' as const,
      markers: [
        {
          id: 'm1',
          icon: 'star' as const,
          lat: 44.9,
          lng: 21.408,
          color: '#c83e37',
          sizeMm: 12,
          heightMm: 4,
        },
      ],
    };

    // With water cutout: non-bridge layers grounded, bridge spans reported separately
    const builtCutout = buildUnifiedMapMeshes(
      slopedGrid,
      cityData,
      frame,
      { ...baseSettings, waterCutout: true },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      const report = analyzePrintability(builtCutout);
      expect(report.minZMm).toBe(0);
      expect(report.nonBridgeOverhangTriangles).toBe(0);
      expect(report.isSupportFreeNonBridge).toBe(true);
      expect(report.bridgeOverhangTriangles).toBeGreaterThan(0);
      expect(report.hasBridgeSpansOverCutout).toBe(true);

      // Verify waterfront building centroid inside water was skipped
      const bPos = builtCutout.buildingsGeometry.getAttribute('position');
      let maxBldgX = -Infinity;
      for (let i = 0; i < bPos.count; i++) {
        const x = bPos.getX(i);
        if (x > maxBldgX) maxBldgX = x;
      }
      // Land building ends at x=0.25 -> (0.25 - 0.5) * 190 = -47.5 mm
      expect(maxBldgX).toBeLessThan(-45);
    } finally {
      builtCutout.allExportGeometries.forEach((g) => g.dispose());
    }

    // Without water cutout: completely support-free (even bridges grounded to Z=0)
    const builtSolid = buildUnifiedMapMeshes(
      slopedGrid,
      cityData,
      frame,
      { ...baseSettings, waterCutout: false },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      const report = analyzePrintability(builtSolid);
      expect(report.minZMm).toBe(0);
      expect(report.nonBridgeOverhangTriangles).toBe(0);
      expect(report.bridgeOverhangTriangles).toBe(0);
      expect(report.hasBridgeSpansOverCutout).toBe(false);
      expect(report.isSupportFreeNonBridge).toBe(true);
    } finally {
      builtSolid.allExportGeometries.forEach((g) => g.dispose());
    }
  });

  it('grounds non-bridge lake causeway roads to Z=0 with zero bridge overhangs when no explicit bridges exist', () => {
    const frame = findFrameSize('30x30')!;
    const causewayCity: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      water: [
        {
          id: 'west-lake',
          polygon: [
            { x: 0.2, y: 0.2 },
            { x: 0.48, y: 0.2 },
            { x: 0.48, y: 0.8 },
            { x: 0.2, y: 0.8 },
          ],
        },
        {
          id: 'east-lake',
          polygon: [
            { x: 0.52, y: 0.2 },
            { x: 0.8, y: 0.2 },
            { x: 0.8, y: 0.8 },
            { x: 0.52, y: 0.8 },
          ],
        },
      ],
      parks: [],
      buildings: [],
      roads: [
        {
          id: 'causeway-road',
          tier: 'residential',
          isBridge: false,
          points: [
            { x: 0.485, y: 0.1 },
            { x: 0.495, y: 0.35 },
            { x: 0.505, y: 0.65 },
            { x: 0.515, y: 0.9 },
          ],
        },
      ],
      source: 'osm-overpass',
    };

    const built = buildUnifiedMapMeshes(
      null,
      causewayCity,
      frame,
      {
        mode: 'city',
        frameSizeId: '30x30',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 3.5,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 1,
        resolution: 64,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Causeway Test',
        plaqueSubtitle: '',
        layers: {
          elevation: false,
          water: true,
          greenery: false,
          roads: true,
          buildings: false,
        },
        colorStyle: 'natural',
        waterCutout: true,
      },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      const report = analyzePrintability(built);
      expect(report.minZMm).toBe(0);
      expect(report.nonBridgeOverhangTriangles).toBe(0);
      expect(report.bridgeOverhangTriangles).toBe(0);
      expect(report.hasBridgeSpansOverCutout).toBe(false);
      expect(report.isSupportFreeNonBridge).toBe(true);
    } finally {
      built.allExportGeometries.forEach((g) => g.dispose());
    }
  });

  it('gates POST /api/v1/admin/maps/printability to OPERATOR/ADMIN', async () => {
    const { app, login } = await setupAppWithUsers();

    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/maps/printability',
          payload: SAMPLE_MAP_PAYLOAD,
        })
      ).statusCode
    ).toBe(401);

    const custCookie = await login('customer@example.com', 'CustPass123!');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/admin/maps/printability',
          headers: { cookie: custCookie },
          payload: SAMPLE_MAP_PAYLOAD,
        })
      ).statusCode
    ).toBe(403);

    const adminCookie = await login('admin@example.com', 'AdminPass123!');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/printability',
      headers: { cookie: adminCookie },
      payload: SAMPLE_MAP_PAYLOAD,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      printability: {
        isSupportFreeNonBridge: boolean;
        minZMm: number;
        nonBridgeOverhangTriangles: number;
        totalTriangles: number;
      };
    };
    expect(body.printability.totalTriangles).toBeGreaterThan(0);
    expect(body.printability.minZMm).toBe(0);
    expect(body.printability.nonBridgeOverhangTriangles).toBe(0);
    expect(body.printability.isSupportFreeNonBridge).toBe(true);

    await app.close();
  });

  it('cuts crisp negative pin sockets into base STL with 0 non-bridge overhangs and scales Small/Large pegs', () => {
    const bounds = SAMPLE_MAP_PAYLOAD.bounds;
    const marker = {
      id: 'm-sock',
      icon: 'home' as const,
      lat: (bounds.north + bounds.south) / 2,
      lng: (bounds.east + bounds.west) / 2,
      color: '#c83e37',
      sizeMm: 14,
      heightMm: 4.5,
    };

    for (const [frameId, expectedHoleMm] of [
      ['30x30', 3.35],
      ['54x54', 4.35],
    ] as const) {
      const frame = resolveFrameSize(frameId)!;
      expect(getMarkerSocketSpec(frame).holeDiameterMm).toBe(expectedHoleMm);

      const built = buildUnifiedMapMeshes(
        null,
        null,
        frame,
        {
          mode: 'city',
          frameSizeId: frameId,
          woodFinishId: 'oak',
          reliefMaterialId: 'pla-ivory',
          baseThicknessMm: 3.5,
          maxReliefHeightMm: 14,
          exaggeration: 1.4,
          smoothing: 1,
          resolution: 64,
          contourLayers: 8,
          buildingScale: 1.0,
          plaqueTitle: 'Socket Test',
          plaqueSubtitle: '',
          layers: {
            elevation: false,
            water: false,
            greenery: false,
            roads: false,
            buildings: false,
          },
          colorStyle: 'natural',
          waterCutout: false,
          markerMount: 'socket',
          markers: [marker],
        },
        bounds
      );
      try {
        expect(built.markersGeometry.getAttribute('position').count).toBe(0);
        const report = analyzePrintability(built);
        expect(report.minZMm).toBe(0);
        expect(report.nonBridgeOverhangTriangles).toBe(0);
        expect(report.isSupportFreeNonBridge).toBe(true);

        // Verify exact 16-sided circle vertices at radius = expectedHoleMm / 2 around (0, 0)
        const expectedR = expectedHoleMm / 2;
        const pos = built.baseGeometry.getAttribute('position');
        let ringVerts = 0;
        for (let i = 0; i < pos.count; i++) {
          const r = Math.hypot(pos.getX(i), pos.getY(i));
          if (Math.abs(r - expectedR) < 0.05) ringVerts++;
        }
        expect(ringVerts).toBeGreaterThanOrEqual(16);
      } finally {
        built.allExportGeometries.forEach((g) => g.dispose());
      }
    }
  });

  it('exports support-free upside-down Pins STL and rejects empty markers', async () => {
    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');

    const emptyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, markers: [], format: 'pins-stl' },
    });
    expect(emptyRes.statusCode).toBe(400);

    const markerPayload = {
      ...SAMPLE_MAP_PAYLOAD,
      markers: [
        {
          id: 'm1',
          icon: 'flag' as const,
          lat: 44.9,
          lng: 21.418,
          color: '#c83e37',
          sizeMm: 14,
          heightMm: 4.5,
        },
        {
          id: 'm2',
          icon: 'star' as const,
          lat: 44.895,
          lng: 21.41,
          color: '#eab308',
          sizeMm: 12,
          heightMm: 4.0,
        },
      ],
    };

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: { ...markerPayload, format: 'pins-stl' },
    });
    expect(res.statusCode).toBe(200);
    const stlBuf = res.rawPayload;
    expect(stlBuf.length).toBeGreaterThan(84);
    const triCount = stlBuf.readUInt32LE(80);
    expect(stlBuf.length).toBe(84 + triCount * 50);

    // Check zero downward overhangs above Z=0 on pin geometries
    const frame = resolveFrameSize('30x30')!;
    const geoms = buildMarkerPinsGeometries(frame, {
      ...markerPayload,
      markerMount: 'socket',
    });
    try {
      let minZ = Infinity;
      let overhangs = 0;
      for (const raw of geoms) {
        const g = raw.index ? raw.toNonIndexed() : raw;
        const pos = g.getAttribute('position');
        const arr = pos.array;
        for (let t = 0; t < Math.floor(pos.count / 3); t++) {
          const i = t * 9;
          const [ax, ay, az, bx, by, bz, cx, cy, cz] = arr.slice(i, i + 9);
          const triMinZ = Math.min(az, bz, cz);
          if (triMinZ < minZ) minZ = triMinZ;
          const abx = bx - ax, aby = by - ay, abz = bz - az;
          const acx = cx - ax, acy = cy - ay, acz = cz - az;
          const nx = aby * acz - abz * acy;
          const ny = abz * acx - abx * acz;
          const nz = abx * acy - aby * acx;
          const len = Math.hypot(nx, ny, nz);
          if (len > 1e-4 && nz / len < -0.5 && triMinZ > 0.15) overhangs++;
        }
        if (g !== raw) g.dispose();
      }
      expect(Math.abs(minZ)).toBeLessThan(0.01);
      expect(overhangs).toBe(0);
    } finally {
      geoms.forEach((g) => g.dispose());
    }

    await app.close();
  });

  it('supports custom X2D multi-plate frame sizes up to 8x8 (1520x1520mm insert) and 95x95/190x95 entry sizes', async () => {
    const mini95 = resolveFrameSize('14x14')!;
    expect(mini95.innerWidthMm).toBe(95);
    expect(mini95.innerHeightMm).toBe(95);
    expect(getMarkerSocketSpec(mini95).tier).toBe('small');

    const desk190x95 = resolveFrameSize('24x14')!;
    expect(desk190x95.innerWidthMm).toBe(190);
    expect(desk190x95.innerHeightMm).toBe(95);
    expect(desk190x95.outerHeightMm).toBe(145);
    expect(getMarkerSocketSpec(desk190x95).tier).toBe('small');

    const custom8x8 = resolveFrameSize('custom', 8, 8)!;
    expect(custom8x8.innerWidthMm).toBe(1520);
    expect(custom8x8.innerHeightMm).toBe(1520);
    expect(custom8x8.outerWidthMm).toBe(1600);
    expect(custom8x8.outerHeightMm).toBe(1600);
    expect(getMarkerSocketSpec(custom8x8).tier).toBe('large');

    // Legacy IDs still resolve cleanly
    expect(resolveFrameSize('20x20')?.id).toBe('24x14');
    expect(resolveFrameSize('24x15')?.id).toBe('24x14');
    expect(resolveFrameSize('30x30')?.id).toBe('25x25');
    expect(resolveFrameSize('30x40')?.id).toBe('44x25');
    expect(resolveFrameSize('54x30')?.id).toBe('44x25');
    expect(resolveFrameSize('40x50')?.id).toBe('44x44');
    expect(resolveFrameSize('54x54')?.id).toBe('44x44');

    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');

    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        frameSizeId: 'custom',
        customPlatesX: 8,
        customPlatesY: 8,
        format: 'json',
      },
    });
    expect(jsonRes.statusCode).toBe(200);
    const spec = jsonRes.json() as {
      plates: { cols: number; rows: number; tileMm: number };
      woodFrameCutListMm: { innerInsertWidthMm: number; outerWidthMm: number };
      markerSocketSpec: { tier: string; holeDiameterMm: number };
    };
    expect(spec.plates).toEqual({ cols: 8, rows: 8, tileMm: 190 });
    expect(spec.woodFrameCutListMm.innerInsertWidthMm).toBe(1520);
    expect(spec.woodFrameCutListMm.outerWidthMm).toBe(1600);
    expect(spec.markerSocketSpec).toMatchObject({ tier: 'large', holeDiameterMm: 4.35 });

    await app.close();
  });

  it('validates mapProvider and accepts both overpass and overture options', async () => {
    const { app, login } = await setupAppWithUsers();
    const cookie = await login('customer@example.com', 'CustPass123!');

    const invalidRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, mapProvider: 'invalid-provider' },
    });
    expect(invalidRes.statusCode).toBe(400);

    const overpassRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, mapProvider: 'overpass' },
    });
    expect(overpassRes.statusCode).toBe(200);

    const overtureRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, mapProvider: 'overture' },
    });
    expect(overtureRes.statusCode).toBe(200);

    const hybridRes = await app.inject({
      method: 'POST',
      url: '/api/v1/maps/preview',
      headers: { cookie },
      payload: { ...SAMPLE_MAP_PAYLOAD, mapProvider: 'hybrid' },
    });
    expect(hybridRes.statusCode).toBe(200);

    await app.close();
  });

  it('exports valid multi-part Bambu Studio 3MF archive and supports thin 1.6-1.8mm bases', async () => {
    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');

    const res3mf = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        colorStyle: 'material',
        filamentColorCount: 4,
        roadColorHex: '#cfa247',
        buildingColorHex: '#f4f1ea',
        greeneryColorHex: '#395744',
        baseThicknessMm: 1.6,
        buildingScale: 1.0,
        mapProvider: 'overpass',
        format: '3mf',
      },
    });
    expect(res3mf.statusCode).toBe(200);
    expect(String(res3mf.headers['content-type'])).toContain('model/3mf');
    const zip = res3mf.rawPayload;
    expect(zip.readUInt32LE(0)).toBe(0x04034b50); // PK\x03\x04 local header

    // Walk local ZIP entries and inflate to verify every part and XML structure
    const entries = new Map<string, string>();
    let offset = 0;
    while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
      const compSize = zip.readUInt32LE(offset + 18);
      const nameLen = zip.readUInt16LE(offset + 26);
      const extraLen = zip.readUInt16LE(offset + 28);
      const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
      const dataStart = offset + 30 + nameLen + extraLen;
      const raw = inflateRawSync(zip.subarray(dataStart, dataStart + compSize));
      entries.set(name, raw.toString('utf8'));
      offset = dataStart + compSize;
    }

    expect(entries.has('[Content_Types].xml')).toBe(true);
    expect(entries.has('_rels/.rels')).toBe(true);
    const modelXml = entries.get('3D/3dmodel.model') ?? '';
    expect(modelXml).toContain('unit="millimeter"');
    expect(modelXml).toContain('<basematerials id="200">');
    expect(modelXml).toContain('#CFA247FF');
    expect(modelXml).toContain('#F4F1EAFF');
    expect(modelXml).toContain('#395744FF');
    expect(modelXml).toContain('name="Base"');
    expect(modelXml).toContain('name="Parks"');
    expect(modelXml).toContain('name="Roads"');
    expect(modelXml).toContain('name="Buildings"');
    expect(modelXml).toContain('<components>');

    // Verify Job Sheet JSON reflects selected 4-color filament assignments
    const jsonRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        colorStyle: 'material',
        filamentColorCount: 4,
        roadColorHex: '#cfa247',
        buildingColorHex: '#f4f1ea',
        greeneryColorHex: '#395744',
        format: 'json',
      },
    });
    expect(jsonRes.statusCode).toBe(200);
    const jsonSpec = jsonRes.json() as {
      filamentColors: {
        count: number;
        roadHex: string;
        buildingHex: string;
        greeneryHex: string;
      };
    };
    expect(jsonSpec.filamentColors).toMatchObject({
      count: 4,
      roadHex: '#cfa247',
      buildingHex: '#f4f1ea',
      greeneryHex: '#395744',
    });

    // Verify thin 1.8mm base single-color STL remains grounded & support-free
    const printRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/printability',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        baseThicknessMm: 1.8,
        buildingScale: 1.0,
        mapProvider: 'overpass',
      },
    });
    expect(printRes.statusCode).toBe(200);
    const printBody = printRes.json() as {
      printability: {
        isSupportFreeNonBridge: boolean;
        minZMm: number;
        nonBridgeOverhangTriangles: number;
      };
    };
    expect(printBody.printability.minZMm).toBe(0);
    expect(printBody.printability.nonBridgeOverhangTriangles).toBe(0);
    expect(printBody.printability.isSupportFreeNonBridge).toBe(true);

    await app.close();
  });

  it('clips non-bridge roads outside building footprints while preserving outside halves and bridges', () => {
    const frame = findFrameSize('30x30')!;
    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      water: [],
      parks: [],
      buildings: [
        {
          id: 'center-block',
          heightMeters: 18,
          polygon: [
            { x: 0.4, y: 0.4 },
            { x: 0.6, y: 0.4 },
            { x: 0.6, y: 0.6 },
            { x: 0.4, y: 0.6 },
          ],
        },
      ],
      roads: [
        {
          id: 'ground-road',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.1, y: 0.5 },
            { x: 0.9, y: 0.5 },
          ],
        },
        {
          id: 'overpass-bridge',
          tier: 'primary',
          isBridge: true,
          points: [
            { x: 0.1, y: 0.45 },
            { x: 0.9, y: 0.45 },
          ],
        },
      ],
      source: 'osm-overpass',
    };

    const built = buildUnifiedMapMeshes(
      null,
      cityData,
      frame,
      {
        mode: 'city',
        frameSizeId: '30x30',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 1,
        resolution: 64,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Clip Test',
        plaqueSubtitle: '',
        layers: {
          elevation: false,
          water: false,
          greenery: false,
          roads: true,
          buildings: true,
        },
        colorStyle: 'material',
        waterCutout: false,
      },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      const roadPos = built.roadsGeometry.getAttribute('position');
      expect(roadPos.count).toBeGreaterThan(0);

      // In 190x190mm coords: building spans X=[-19, 19], Y=[-19, 19]
      // Ground road runs along y=0.5 -> Y=0; bridge runs along y=0.45 -> Y=+9.5
      let groundInside = 0;
      let groundWest = 0;
      let groundEast = 0;
      let bridgeInside = 0;

      for (let i = 0; i < roadPos.count; i += 3) {
        const minX = Math.min(roadPos.getX(i), roadPos.getX(i + 1), roadPos.getX(i + 2));
        const maxX = Math.max(roadPos.getX(i), roadPos.getX(i + 1), roadPos.getX(i + 2));
        const cy = (roadPos.getY(i) + roadPos.getY(i + 1) + roadPos.getY(i + 2)) / 3;
        const overlapsBuildingX = maxX > -15 && minX < 15;
        if (Math.abs(cy - 0) < 4) {
          if (overlapsBuildingX) groundInside++;
          if (minX < -22) groundWest++;
          if (maxX > 22) groundEast++;
        } else if (Math.abs(cy - 9.5) < 4) {
          if (overlapsBuildingX) bridgeInside++;
        }
      }

      expect(groundInside).toBe(0);
      expect(groundWest).toBeGreaterThan(0);
      expect(groundEast).toBeGreaterThan(0);
      expect(bridgeInside).toBeGreaterThan(0);
    } finally {
      built.allExportGeometries.forEach((g) => g.dispose());
    }
  });

  it('splits multi-plate exports along complementary 45-degree scarf planes into ZIP archives', async () => {
    // Unit test on a 380x190x4mm (2x1) box centered at Z=[0, 4]
    const frame2x1 = resolveFrameSize('44x25')!;
    const box = new THREE.BoxGeometry(380, 190, 4);
    box.translate(0, 0, 2);
    const tiles = splitNamedPartsIntoTiles([{ name: 'Base', geometry: box }], frame2x1);
    try {
      expect(tiles).toHaveLength(2);
      const leftPos = tiles[0].parts[0].geometry.getAttribute('position');
      const rightPos = tiles[1].parts[0].geometry.getAttribute('position');
      expect(leftPos.count).toBeGreaterThan(0);
      expect(rightPos.count).toBeGreaterThan(0);

      let lMinX = Infinity, lMaxX = -Infinity, lMinZ = Infinity, lMaxXAtTop = -Infinity, lMaxXAtBot = -Infinity;
      for (let i = 0; i < leftPos.count; i++) {
        const x = leftPos.getX(i);
        const z = leftPos.getZ(i);
        if (x < lMinX) lMinX = x;
        if (x > lMaxX) lMaxX = x;
        if (z < lMinZ) lMinZ = z;
        if (z > 3.9 && x > lMaxXAtTop) lMaxXAtTop = x;
        if (z < 0.1 && x > lMaxXAtBot) lMaxXAtBot = x;
      }

      let rMinX = Infinity, rMaxX = -Infinity, rMinZ = Infinity, rMinXAtTop = Infinity, rMinXAtBot = Infinity;
      for (let i = 0; i < rightPos.count; i++) {
        const x = rightPos.getX(i);
        const z = rightPos.getZ(i);
        if (x < rMinX) rMinX = x;
        if (x > rMaxX) rMaxX = x;
        if (z < rMinZ) rMinZ = z;
        if (z > 3.9 && x < rMinXAtTop) rMinXAtTop = x;
        if (z < 0.1 && x < rMinXAtBot) rMinXAtBot = x;
      }

      expect(Math.abs(lMinZ)).toBeLessThan(1e-3);
      expect(Math.abs(rMinZ)).toBeLessThan(1e-3);
      // Left plate (centered at x=-95) keeps x - z <= 0 -> at z=0: x=+95, at z=4: x=+99 (4mm scarf overhang!)
      expect(Math.abs(lMaxXAtBot - 95)).toBeLessThan(0.05);
      expect(Math.abs(lMaxXAtTop - 99)).toBeLessThan(0.05);
      expect(Math.abs(lMinX - -95)).toBeLessThan(0.05);
      // Right plate (centered at x=+95) keeps x - z >= 0 -> at z=0: x=-95, at z=4: x=-91 (exact mating bevel!)
      expect(Math.abs(rMinXAtBot - -95)).toBeLessThan(0.05);
      expect(Math.abs(rMinXAtTop - -91)).toBeLessThan(0.05);
      expect(Math.abs(rMaxX - 95)).toBeLessThan(0.05);
    } finally {
      box.dispose();
      for (const t of tiles) {
        for (const p of t.parts) p.geometry.dispose();
      }
    }

    // Integration tests via admin export endpoint
    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');

    // 2x2 (44x44) 3MF export -> ZIP of 4 valid .3mf files + README-plates.txt
    const zip3mfRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        frameSizeId: '44x44',
        resolution: 48,
        mapProvider: 'overpass',
        format: '3mf',
      },
    });
    expect(zip3mfRes.statusCode).toBe(200);
    expect(String(zip3mfRes.headers['content-type'])).toContain('application/zip');
    expect(String(zip3mfRes.headers['content-disposition'])).toContain('-plates-2x2-3mf.zip');

    const outer3mf = unzipEntries(zip3mfRes.rawPayload);
    expect(outer3mf.has('README-plates.txt')).toBe(true);
    const threeMfNames = [...outer3mf.keys()].filter((k) => k.endsWith('.3mf'));
    expect(threeMfNames).toHaveLength(4);

    const c1r1 = outer3mf.get(threeMfNames.find((n) => n.endsWith('-plate-c1-r1.3mf'))!)!;
    const inner3mf = unzipEntries(c1r1);
    const modelXml = (inner3mf.get('3D/3dmodel.model') ?? Buffer.alloc(0)).toString('utf8');
    expect(modelXml).toContain('name="Base"');
    expect(modelXml).toContain('name="Roads"');
    expect(modelXml).toContain('name="Buildings"');

    // 2x1 (44x25) STL export -> ZIP of 2 valid binary .stl files + README-plates.txt
    const zipStlRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        frameSizeId: '44x25',
        resolution: 48,
        mapProvider: 'overpass',
        format: 'stl',
      },
    });
    expect(zipStlRes.statusCode).toBe(200);
    expect(String(zipStlRes.headers['content-type'])).toContain('application/zip');
    expect(String(zipStlRes.headers['content-disposition'])).toContain('-plates-2x1-stl.zip');

    const outerStl = unzipEntries(zipStlRes.rawPayload);
    expect(outerStl.has('README-plates.txt')).toBe(true);
    const stlNames = [...outerStl.keys()].filter((k) => k.endsWith('.stl'));
    expect(stlNames).toHaveLength(2);
    for (const name of stlNames) {
      const buf = outerStl.get(name)!;
      expect(buf.length).toBeGreaterThan(84);
      const triCount = buf.readUInt32LE(80);
      expect(triCount).toBeGreaterThan(0);
      expect(buf.length).toBe(84 + triCount * 50);
    }

    await app.close();
  });

  it('keeps Overture feature halves across adjacent tiles via tile-scoped deduplication key', () => {
    const kTileA = makeOvertureFeatureDedupeKey('uuid-123', 9123, 5912, 0, 'fallback-a');
    const kTileB = makeOvertureFeatureDedupeKey('uuid-123', 9124, 5912, 0, 'fallback-b');
    const kTileADup = makeOvertureFeatureDedupeKey('uuid-123', 9123, 5912, 0, 'fallback-a');
    const kNoId = makeOvertureFeatureDedupeKey(null, 9123, 5912, 1, '14-9123-5912-seg-7');

    expect(kTileA).not.toBe(kTileB);
    expect(kTileA).toBe(kTileADup);
    expect(kNoId).toBe('14-9123-5912-seg-7-1');
  });

  it('produces 0 open, 0 non-manifold, and 0 reversed edges across clipped border polygons, touching buildings, and 2x2 split 3MF XML', async () => {
    // 1. Exact polygon & polyline clipping
    const borderPoly = clipPolygonToUnitBox([
      { x: -0.2, y: 0.2 },
      { x: 0.3, y: 0.2 },
      { x: 0.3, y: 0.8 },
      { x: -0.2, y: 0.8 },
    ]);
    expect(borderPoly.length).toBeGreaterThanOrEqual(4);
    expect(borderPoly.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1)).toBe(true);

    const clippedLine = clipPolylineToBox(
      [
        { x: -0.5, y: 0.5 },
        { x: 0.5, y: 0.5 },
        { x: 1.5, y: 0.5 },
      ],
      0,
      1,
      0,
      1
    );
    expect(clippedLine).toHaveLength(1);
    expect(clippedLine[0][0].x).toBeCloseTo(0, 6);
    expect(clippedLine[0][clippedLine[0].length - 1].x).toBeCloseTo(1, 6);

    // 2. 2x2 split city with water cutout, touching row-houses crossing interior seams, and roads
    const frame2x2 = resolveFrameSize('54x54')!;
    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      water: [
        {
          id: 'seam-river',
          polygon: [
            { x: 0.44, y: 0 },
            { x: 0.56, y: 0 },
            { x: 0.56, y: 1 },
            { x: 0.44, y: 1 },
          ],
        },
      ],
      parks: [
        {
          id: 'corner-park',
          polygon: borderPoly,
        },
      ],
      buildings: [
        // Two touching row-houses sharing a party wall at x=0.25 AND straddling horizontal seam y=0.5
        {
          id: 'row-a',
          heightMeters: 16,
          polygon: [
            { x: 0.2, y: 0.46 },
            { x: 0.25, y: 0.46 },
            { x: 0.25, y: 0.54 },
            { x: 0.2, y: 0.54 },
          ],
        },
        {
          id: 'row-b',
          heightMeters: 22,
          polygon: [
            { x: 0.25, y: 0.46 },
            { x: 0.3, y: 0.46 },
            { x: 0.3, y: 0.54 },
            { x: 0.25, y: 0.54 },
          ],
        },
        // Building straddling the exact 4-plate corner (0.5, 0.5) on dry land side
        {
          id: 'east-block',
          heightMeters: 14,
          polygon: [
            { x: 0.65, y: 0.46 },
            { x: 0.72, y: 0.46 },
            { x: 0.72, y: 0.54 },
            { x: 0.65, y: 0.54 },
          ],
        },
      ],
      roads: [
        {
          id: 'west-ave',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.12, y: 0.1 },
            { x: 0.12, y: 0.9 },
          ],
        },
        {
          id: 'west-ave-dup',
          tier: 'primary',
          isBridge: false,
          points: [
            { x: 0.12, y: 0.9 },
            { x: 0.12, y: 0.1 },
          ],
        },
      ],
      source: 'overture-pmtiles',
    };

    const built = buildUnifiedMapMeshes(
      null,
      cityData,
      frame2x2,
      {
        mode: 'city',
        frameSizeId: '54x54',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 1,
        resolution: 64,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Manifold Test',
        plaqueSubtitle: '',
        layers: {
          elevation: false,
          water: true,
          greenery: true,
          roads: true,
          buildings: true,
        },
        colorStyle: 'material',
        waterCutout: true,
        filamentColorCount: 2,
      },
      SAMPLE_MAP_PAYLOAD.bounds,
      true
    );
    const parts = [
      { name: 'Base', geometry: built.baseGeometry },
      { name: 'Parks', geometry: built.parksGeometry },
      { name: 'Roads', geometry: built.roadsGeometry },
      { name: 'Buildings', geometry: built.buildingsGeometry },
    ];
    const tiles = splitNamedPartsIntoTiles(parts, frame2x2);
    try {
      expect(tiles).toHaveLength(4);
      for (const tile of tiles) {
        for (const tp of tile.parts) {
          const defects = countGeometryManifoldDefects(tp.geometry);
          expect(defects, `tile c${tile.col + 1}-r${tile.row + 1} ${tp.name}`).toEqual({
            open: 0,
            nonManifold: 0,
            reversedPairs: 0,
          });
        }
      }
    } finally {
      for (const t of tiles) {
        for (const p of t.parts) p.geometry.dispose();
      }
      built.allExportGeometries.forEach((g) => g.dispose());
    }

    // 3. Serialized 3MF XML topology verification on POST /api/v1/admin/maps/export
    const { app, login } = await setupAppWithUsers();
    const adminCookie = await login('admin@example.com', 'AdminPass123!');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/maps/export',
      headers: { cookie: adminCookie },
      payload: {
        ...SAMPLE_MAP_PAYLOAD,
        frameSizeId: '54x54',
        resolution: 48,
        mapProvider: 'overpass',
        format: '3mf',
      },
    });
    expect(res.statusCode).toBe(200);
    const outer = unzipEntries(res.rawPayload);
    for (const [entryName, buf] of outer) {
      if (!entryName.endsWith('.3mf')) continue;
      const inner = unzipEntries(buf);
      const xml = (inner.get('3D/3dmodel.model') ?? Buffer.alloc(0)).toString('utf8');
      const objDefects = count3mfXmlManifoldDefects(xml);
      expect(objDefects.length).toBeGreaterThan(0);
      for (const d of objDefects) {
        expect(d, `${entryName} -> ${d.name}`).toEqual({
          name: d.name,
          open: 0,
          nonManifold: 0,
          reversedPairs: 0,
        });
      }
    }
    await app.close();
  });

  it('builds all 8 rich map layers (rails, footways, service, details, piers, walls, 3D roofs) with proper Z hierarchy and 0 manifold defects', () => {
    const frame = resolveFrameSize('44x44')!;
    const rect = (x0: number, y0: number, x1: number, y1: number) => [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ];
    const cityData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      water: [{ id: 'w1', polygon: rect(0.45, 0.0, 0.55, 1.0) }],
      parks: [{ id: 'p1', polygon: rect(0.05, 0.05, 0.2, 0.2) }],
      greeneryLines: [
        { id: 'gl-tree', kind: 'tree_row', points: [{ x: 0.22, y: 0.08 }, { x: 0.36, y: 0.08 }] },
        { id: 'gl-hedge', kind: 'hedge', points: [{ x: 0.22, y: 0.14 }, { x: 0.36, y: 0.14 }] },
      ],
      roads: [
        { id: 'r-pri', tier: 'primary', points: [{ x: 0.1, y: 0.3 }, { x: 0.35, y: 0.3 }] },
        { id: 'r-rail', tier: 'rail', points: [{ x: 0.1, y: 0.36 }, { x: 0.35, y: 0.36 }] },
        { id: 'r-svc', tier: 'service', points: [{ x: 0.1, y: 0.42 }, { x: 0.35, y: 0.42 }] },
        { id: 'r-ft', tier: 'footway', points: [{ x: 0.1, y: 0.48 }, { x: 0.35, y: 0.48 }] },
      ],
      details: [
        { id: 'd-beach', kind: 'beach', polygon: rect(0.08, 0.6, 0.16, 0.66) },
        { id: 'd-pool', kind: 'pool', polygon: rect(0.08, 0.82, 0.15, 0.88) },
        { id: 'd-cem', kind: 'cemetery', polygon: rect(0.18, 0.82, 0.26, 0.88) },
        { id: 'd-plat', kind: 'platform', polygon: rect(0.28, 0.82, 0.36, 0.88) },
        { id: 'd-park', kind: 'parking', polygon: rect(0.18, 0.6, 0.26, 0.66) },
        { id: 'd-plaza', kind: 'plaza', polygon: rect(0.28, 0.6, 0.36, 0.66) },
        { id: 'd-pitch', kind: 'pitch', polygon: rect(0.08, 0.72, 0.16, 0.78) },
        { id: 'd-runway', kind: 'runway', polygon: rect(0.18, 0.72, 0.26, 0.78) },
        { id: 'd-stadium', kind: 'stadium', polygon: rect(0.28, 0.72, 0.36, 0.78) },
        // Pier extending directly into the water cutout — must stay grounded to Z=0!
        { id: 'd-pier', kind: 'pier', polygon: rect(0.43, 0.48, 0.52, 0.52) },
      ],
      detailLines: [
        { id: 'dl-track', kind: 'track', points: [{ x: 0.6, y: 0.72 }, { x: 0.78, y: 0.72 }] },
      ],
      walls: [
        { id: 'cw1', kind: 'city_wall', points: [{ x: 0.6, y: 0.3 }, { x: 0.85, y: 0.3 }] },
        { id: 'cl1', kind: 'cliff', points: [{ x: 0.6, y: 0.2 }, { x: 0.85, y: 0.2 }] },
        { id: 'w1', kind: 'wall', points: [{ x: 0.6, y: 0.25 }, { x: 0.85, y: 0.25 }] },
      ],
      buildings: [
        { id: 'b-flat', heightMeters: 15, polygon: rect(0.62, 0.42, 0.67, 0.47) },
        { id: 'b-dome', heightMeters: 15, roofShape: 'dome', polygon: rect(0.7, 0.42, 0.75, 0.47) },
        { id: 'b-pyr', heightMeters: 15, roofShape: 'pyramidal', polygon: rect(0.78, 0.42, 0.83, 0.47) },
        { id: 'b-gab', heightMeters: 15, roofShape: 'gabled', polygon: rect(0.62, 0.52, 0.7, 0.56) },
        { id: 'b-man', heightMeters: 15, roofShape: 'mansard', polygon: rect(0.74, 0.52, 0.81, 0.58) },
      ],
      source: 'overture-pmtiles',
    };

    const built = buildUnifiedMapMeshes(
      null,
      cityData,
      frame,
      {
        mode: 'city',
        frameSizeId: '44x44',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 1,
        resolution: 48,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'All Layers Test',
        plaqueSubtitle: '',
        layers: {
          elevation: false,
          water: true,
          greenery: true,
          roads: true,
          buildings: true,
        },
        colorStyle: 'natural',
        waterCutout: true,
      },
      SAMPLE_MAP_PAYLOAD.bounds,
      false
    );

    const maxZInBox = (geom: THREE.BufferGeometry, yNormMin: number, yNormMax: number, xNormMin = 0, xNormMax = 1) => {
      const pos = geom.getAttribute('position');
      let maxZ = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const nx = pos.getX(i) / frame.innerWidthMm + 0.5;
        const ny = 0.5 - pos.getY(i) / frame.innerHeightMm;
        if (nx >= xNormMin && nx <= xNormMax && ny >= yNormMin && ny <= yNormMax) {
          const z = pos.getZ(i);
          if (z > maxZ) maxZ = z;
        }
      }
      return maxZ;
    };

    try {
      expect(built.detailsGeometry.getAttribute('position').count).toBeGreaterThan(0);
      expect(built.detailsGeometry.getAttribute('color')).toBeDefined();
      expect(built.roadsGeometry.getAttribute('color')).toBeDefined();
      expect(built.buildingsGeometry.getAttribute('color')).toBeDefined();

      // Printability: pier over water cutout grounded to Z=0 -> zero non-bridge overhangs!
      const report = analyzePrintability(built);
      expect(report.minZMm).toBe(0);
      expect(report.nonBridgeOverhangTriangles).toBe(0);
      expect(report.isSupportFreeNonBridge).toBe(true);

      // Z-height hierarchy check on buildings/roofs
      const flatZ = maxZInBox(built.buildingsGeometry, 0.41, 0.48, 0.61, 0.68);
      const domeZ = maxZInBox(built.buildingsGeometry, 0.41, 0.48, 0.69, 0.76);
      const pyrZ = maxZInBox(built.buildingsGeometry, 0.41, 0.48, 0.77, 0.84);
      expect(domeZ).toBeGreaterThan(flatZ + 0.5);
      expect(pyrZ).toBeGreaterThan(flatZ + 0.5);

      // Z-height hierarchy check on roads & fortress walls
      const wallZ = maxZInBox(built.buildingsGeometry, 0.28, 0.32, 0.58, 0.87);
      const priZ = maxZInBox(built.roadsGeometry, 0.28, 0.32, 0.08, 0.37);
      const railZ = maxZInBox(built.roadsGeometry, 0.34, 0.38, 0.08, 0.37);
      const svcZ = maxZInBox(built.roadsGeometry, 0.4, 0.44, 0.08, 0.37);
      const ftZ = maxZInBox(built.roadsGeometry, 0.46, 0.5, 0.08, 0.37);
      expect(wallZ).toBeGreaterThan(priZ);
      expect(priZ).toBeGreaterThan(railZ);
      expect(railZ).toBeGreaterThan(svcZ);
      expect(svcZ).toBeGreaterThan(ftZ);

      // Z-height hierarchy check on details
      const beachZ = maxZInBox(built.detailsGeometry, 0.59, 0.67, 0.07, 0.17);
      const parkZ = maxZInBox(built.detailsGeometry, 0.59, 0.67, 0.17, 0.27);
      const plazaZ = maxZInBox(built.detailsGeometry, 0.59, 0.67, 0.27, 0.37);
      const pitchZ = maxZInBox(built.detailsGeometry, 0.71, 0.79, 0.07, 0.17);
      const stadiumZ = maxZInBox(built.detailsGeometry, 0.71, 0.79, 0.27, 0.37);
      expect(stadiumZ).toBeGreaterThan(pitchZ);
      expect(pitchZ).toBeGreaterThan(plazaZ);
      expect(plazaZ).toBeGreaterThan(parkZ);
      expect(parkZ).toBeGreaterThan(beachZ);

      // 2x2 tile split must keep 0 open / 0 non-manifold / 0 reversed on every layer including Details
      const tiles = splitNamedPartsIntoTiles(
        [
          { name: 'Base', geometry: built.baseGeometry },
          { name: 'Details', geometry: built.detailsGeometry },
          { name: 'Roads', geometry: built.roadsGeometry },
          { name: 'Buildings', geometry: built.buildingsGeometry },
        ],
        frame
      );
      try {
        expect(tiles).toHaveLength(4);
        for (const tile of tiles) {
          for (const tp of tile.parts) {
            expect(countGeometryManifoldDefects(tp.geometry), `c${tile.col + 1}-r${tile.row + 1} ${tp.name}`).toEqual({
              open: 0,
              nonManifold: 0,
              reversedPairs: 0,
            });
          }
        }
      } finally {
        for (const t of tiles) for (const p of t.parts) p.geometry.dispose();
      }
    } finally {
      built.allExportGeometries.forEach((g) => g.dispose());
    }
  });

  it('merges Overture and OSM in hybrid mode by enriching roofShape and appending missing features without duplicating', () => {
    const rect = (x0: number, y0: number, x1: number, y1: number) => [
      { x: x0, y: y0 },
      { x: x1, y: y0 },
      { x: x1, y: y1 },
      { x: x0, y: y1 },
    ];
    const overture: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [{ id: 'ov-b1', heightMeters: 14, polygon: rect(0.2, 0.2, 0.26, 0.26) }],
      roads: [{ id: 'ov-r1', tier: 'primary', points: [{ x: 0.1, y: 0.5 }, { x: 0.4, y: 0.5 }] }],
      water: [],
      parks: [],
      source: 'overture-pmtiles',
    };
    const osm: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [
        { id: 'osm-b1', heightMeters: 14, roofShape: 'dome', polygon: rect(0.201, 0.201, 0.259, 0.259) },
        { id: 'osm-b2', heightMeters: 10, polygon: rect(0.7, 0.7, 0.75, 0.75) },
      ],
      roads: [
        { id: 'osm-r1', tier: 'primary', points: [{ x: 0.1, y: 0.5005 }, { x: 0.4, y: 0.5005 }] },
        { id: 'osm-r2', tier: 'footway', points: [{ x: 0.6, y: 0.2 }, { x: 0.85, y: 0.2 }] },
      ],
      water: [],
      parks: [],
      greeneryLines: [{ id: 'osm-tr1', kind: 'tree_row', points: [{ x: 0.1, y: 0.8 }, { x: 0.3, y: 0.8 }] }],
      details: [
        { id: 'osm-pool', kind: 'pool', polygon: rect(0.4, 0.7, 0.45, 0.75) },
        { id: 'osm-cem', kind: 'cemetery', polygon: rect(0.5, 0.7, 0.58, 0.78) },
      ],
      walls: [{ id: 'osm-cliff', kind: 'cliff', points: [{ x: 0.1, y: 0.9 }, { x: 0.4, y: 0.9 }] }],
      source: 'osm-overpass',
    };

    const merged = mergeOvertureAndOsm(overture, osm);
    expect(merged.source).toBe('overture-osm-hybrid');
    expect(merged.buildings).toHaveLength(2);
    expect(merged.buildings[0].roofShape).toBe('dome');
    expect(merged.roads).toHaveLength(2);
    expect(merged.roads.some((r) => r.id === 'osm-r2')).toBe(true);
    expect(merged.greeneryLines).toHaveLength(1);
    expect(merged.details).toHaveLength(2);
    expect(merged.walls).toHaveLength(1);
  });

  it('prevents alpine brown/snow colors on flat towns (e.g. Bela Crkva) and exports P3C 7-color 3MF + X2D grouped layers ZIP', async () => {
    // 1. Flat town (65m span) must not produce snow-white alpine peaks
    const frame = resolveFrameSize('25x25')!;
    const flatW = 24;
    const flatH = 24;
    const elevations = new Float32Array(flatW * flatH);
    for (let i = 0; i < elevations.length; i++) {
      elevations[i] = 80 + (i / (elevations.length - 1)) * 65;
    }
    const flatGrid: TerrainGrid = {
      width: flatW,
      height: flatH,
      elevations,
      minElevation: 80,
      maxElevation: 145,
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      source: 'aws-terrarium',
    };
    const flatBuilt = buildUnifiedMapMeshes(
      flatGrid,
      null,
      frame,
      {
        mode: 'city',
        frameSizeId: '25x25',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.4,
        smoothing: 0,
        resolution: 24,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Bela Crkva',
        plaqueSubtitle: '',
        layers: { elevation: true, water: true, greenery: true, roads: true, buildings: true },
        colorStyle: 'natural',
        waterCutout: true,
      },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      const colAttr = flatBuilt.baseGeometry.getAttribute('color');
      expect(colAttr).toBeTruthy();
      let maxSnowPixels = 0;
      for (let i = 0; i < colAttr.count; i++) {
        if (colAttr.getX(i) > 0.9 && colAttr.getY(i) > 0.9 && colAttr.getZ(i) > 0.9) {
          maxSnowPixels++;
        }
      }
      expect(maxSnowPixels).toBe(0);
    } finally {
      flatBuilt.allExportGeometries.forEach((g) => g.dispose());
    }

    // 2. Water backing plate must be watertight 2-manifold
    const backing = buildWaterBackingPlateGeometry(190, 190, 1.0);
    try {
      expect(countGeometryManifoldDefects(backing)).toEqual({
        open: 0,
        nonManifold: 0,
        reversedPairs: 0,
      });
    } finally {
      backing.dispose();
    }

    // 3. P3C custom layer colors in 3MF + X2D grouped layers ZIP via HTTP route
    const { app, login } = await setupAppWithUsers();
    try {
      const cookie = await login('admin@example.com', 'AdminPass123!');
      const customPayload = {
        ...SAMPLE_MAP_PAYLOAD,
        colorStyle: 'material',
        waterCutout: true,
        baseColorHex: '#2c3035',
        waterColorHex: '#1d7fa3',
        greeneryColorHex: '#395744',
        roadColorHex: '#cfa247',
        buildingColorHex: '#f4f1ea',
        detailsColorHex: '#c85a32',
        markers: [
          {
            id: 'm1',
            icon: 'pin',
            lat: 44.82,
            lng: 20.454,
            color: '#c83e37',
            sizeMm: 12,
            heightMm: 4,
          },
        ],
      };

      const p3cRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/maps/export',
        headers: { cookie },
        payload: { ...customPayload, format: '3mf' },
      });
      expect(p3cRes.statusCode).toBe(200);
      expect(p3cRes.headers['content-type']).toContain('model/3mf');
      const p3cBuf = p3cRes.rawPayload;
      expect(p3cBuf[0]).toBe(0x50);
      expect(p3cBuf[1]).toBe(0x4b);
      const p3cEntries = unzipEntries(p3cBuf);
      const p3cModelXml = p3cEntries.get('3D/3dmodel.model')?.toString('utf8') ?? '';
      expect(p3cModelXml.toUpperCase()).toContain('#2C3035');
      expect(p3cModelXml.toUpperCase()).toContain('#CFA247');
      expect(p3cModelXml.toUpperCase()).toContain('#F4F1EA');

      const x2dRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/maps/export',
        headers: { cookie },
        payload: { ...customPayload, format: 'x2d-layers' },
      });
      expect(x2dRes.statusCode).toBe(200);
      expect(x2dRes.headers['content-type']).toContain('application/zip');
      const zipStr = x2dRes.rawPayload.toString('latin1');
      expect(zipStr).toContain('01-water-backing.3mf');
      expect(zipStr).toContain('02-map-relief.3mf');
      expect(zipStr).toContain('03-pins.stl');
      expect(zipStr).toContain('README-x2d-assembly.txt');
    } finally {
      await app.close();
    }
  });

  it('renders S3DB multi-part landmarks (e.g. Eiffel Tower) without parent shell burial, preserves stacked skillion/dome/spire tiers watertight, and keeps roads under elevated decks', () => {
    // 1. filterParentBuildingsWithParts omits parent shell enclosing >= 2 parts
    const parentShell = {
      id: 'parent-eiffel',
      heightMeters: 330,
      roofShape: 'pyramidal' as const,
      polygon: [
        { x: 0.4, y: 0.4 },
        { x: 0.6, y: 0.4 },
        { x: 0.6, y: 0.6 },
        { x: 0.4, y: 0.6 },
      ],
    };
    // Concave L-shaped leg with skillion roof sloped outward
    const concaveLeg = {
      id: 'leg-se',
      isPart: true,
      heightMeters: 57.63,
      minHeightMeters: 4,
      roofShape: 'skillion' as const,
      roofHeightMeters: 53.63,
      roofDirectionDeg: 134,
      polygon: [
        { x: 0.51, y: 0.51 },
        { x: 0.55, y: 0.51 },
        { x: 0.55, y: 0.53 },
        { x: 0.535, y: 0.53 },
        { x: 0.535, y: 0.56 },
        { x: 0.51, y: 0.56 },
      ],
    };
    const deck1 = {
      id: 'deck-1',
      isPart: true,
      heightMeters: 64,
      minHeightMeters: 57.63,
      roofShape: 'flat' as const,
      polygon: [
        { x: 0.45, y: 0.45 },
        { x: 0.55, y: 0.45 },
        { x: 0.55, y: 0.55 },
        { x: 0.45, y: 0.55 },
      ],
      holes: [
        [
          { x: 0.48, y: 0.48 },
          { x: 0.52, y: 0.48 },
          { x: 0.52, y: 0.52 },
          { x: 0.48, y: 0.52 },
        ],
      ],
    };
    const upperShaft = {
      id: 'shaft-upper',
      isPart: true,
      heightMeters: 276.13,
      minHeightMeters: 115.73,
      roofShape: 'skillion' as const,
      roofHeightMeters: 157.4,
      roofDirectionDeg: 224,
      polygon: [
        { x: 0.48, y: 0.48 },
        { x: 0.52, y: 0.48 },
        { x: 0.52, y: 0.52 },
        { x: 0.48, y: 0.52 },
      ],
    };
    const topDome = {
      id: 'top-3',
      isPart: true,
      heightMeters: 300,
      minHeightMeters: 276.13,
      roofShape: 'dome' as const,
      roofHeightMeters: 10,
      polygon: [
        { x: 0.488, y: 0.488 },
        { x: 0.512, y: 0.488 },
        { x: 0.512, y: 0.512 },
        { x: 0.488, y: 0.512 },
      ],
    };
    const spire = {
      id: 'spire',
      isPart: true,
      heightMeters: 330,
      minHeightMeters: 300,
      roofShape: 'flat' as const,
      polygon: [
        { x: 0.496, y: 0.496 },
        { x: 0.504, y: 0.496 },
        { x: 0.504, y: 0.504 },
        { x: 0.496, y: 0.504 },
      ],
    };
    const neighborBlock = {
      id: 'neighbor-1',
      heightMeters: 20,
      polygon: [
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.1 },
        { x: 0.2, y: 0.2 },
        { x: 0.1, y: 0.2 },
      ],
    };

    const filtered = filterParentBuildingsWithParts([
      parentShell,
      concaveLeg,
      deck1,
      upperShaft,
      topDome,
      spire,
      neighborBlock,
    ]);
    expect(filtered.find((b) => b.id === 'parent-eiffel')).toBeUndefined();
    expect(filtered.find((b) => b.id === 'neighbor-1')).toBeDefined();
    expect(filtered.filter((b) => b.isPart).length).toBe(5);

    // 2. mergeOvertureAndOsm keeps stacked tiers at different heights & blocks OSM parent shell
    const ovData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [concaveLeg, deck1, upperShaft, topDome, spire, neighborBlock],
      roads: [
        {
          id: 'under-deck-path',
          tier: 'footway',
          points: [
            { x: 0.35, y: 0.5 },
            { x: 0.65, y: 0.5 },
          ],
        },
      ],
      water: [],
      parks: [],
      source: 'overture-pmtiles',
    };
    const osmData: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [
        { ...parentShell, id: 'osm-parent-shell' },
        { ...upperShaft, id: 'osm-stacked-tier', heightMeters: 120, minHeightMeters: 115.7 },
      ],
      roads: [],
      water: [],
      parks: [],
      source: 'osm-overpass',
    };
    const merged = mergeOvertureAndOsm(ovData, osmData);
    expect(merged.buildings.find((b) => b.id === 'osm-parent-shell')).toBeUndefined();
    expect(merged.buildings.find((b) => b.id === 'osm-stacked-tier')).toBeDefined();

    // 3. buildUnifiedMapMeshes produces watertight geometry, full landmark spire height, and keeps footpath under elevated deck
    const frame = resolveFrameSize('25x25')!;
    const built = buildUnifiedMapMeshes(
      null,
      ovData,
      frame,
      {
        mode: 'city',
        frameSizeId: '25x25',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.0,
        smoothing: 0,
        resolution: 24,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Tour Eiffel',
        plaqueSubtitle: '',
        layers: { elevation: false, water: true, greenery: true, roads: true, buildings: true },
        colorStyle: 'natural',
        waterCutout: false,
      },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      expect(countGeometryManifoldDefects(built.buildingsGeometry)).toEqual({
        open: 0,
        nonManifold: 0,
        reversedPairs: 0,
      });
      expect(built.totalThicknessMm).toBeGreaterThan(18);
      const roadPos = built.roadsGeometry.getAttribute('position');
      expect(roadPos && roadPos.count).toBeGreaterThan(0);
    } finally {
      built.allExportGeometries.forEach((g) => g.dispose());
    }
  });

  it('conforms parks and details to sloped terrain and subdivides roads/paths so nothing overlaps on hills', () => {
    const frame = resolveFrameSize('25x25')!;
    const w = 32;
    const h = 32;
    const elevations = new Float32Array(w * h);
    let minE = Infinity;
    let maxE = -Infinity;
    for (let r = 0; r < h; r++) {
      const ny = r / (h - 1);
      for (let c = 0; c < w; c++) {
        const nx = c / (w - 1);
        // 50m ramp north-to-south + mid-hill bump so flat slabs would severely overlap downhill paths
        const bump = Math.exp(-((nx - 0.5) ** 2 + (ny - 0.5) ** 2) / 0.04) * 28;
        const e = 30 + (1 - ny) * 50 + bump;
        elevations[r * w + c] = e;
        if (e < minE) minE = e;
        if (e > maxE) maxE = e;
      }
    }
    const slopedGrid: TerrainGrid = {
      width: w,
      height: h,
      elevations,
      minElevation: minE,
      maxElevation: maxE,
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      source: 'aws-terrarium',
    };
    const city: CityData = {
      bounds: SAMPLE_MAP_PAYLOAD.bounds,
      buildings: [],
      parks: [
        {
          id: 'hill-park',
          polygon: [
            { x: 0.15, y: 0.15 },
            { x: 0.85, y: 0.15 },
            { x: 0.85, y: 0.85 },
            { x: 0.15, y: 0.85 },
          ],
        },
      ],
      details: [
        {
          id: 'slope-plaza',
          kind: 'plaza',
          polygon: [
            { x: 0.2, y: 0.2 },
            { x: 0.8, y: 0.2 },
            { x: 0.8, y: 0.45 },
            { x: 0.2, y: 0.45 },
          ],
        },
      ],
      roads: [
        {
          id: 'diag-footpath',
          tier: 'footway',
          points: [
            { x: 0.2, y: 0.82 },
            { x: 0.8, y: 0.18 },
          ],
        },
        {
          id: 'cross-slope-road',
          tier: 'residential',
          points: [
            { x: 0.15, y: 0.5 },
            { x: 0.85, y: 0.5 },
          ],
        },
      ],
      water: [],
      source: 'overture-pmtiles',
    };

    const built = buildUnifiedMapMeshes(
      slopedGrid,
      city,
      frame,
      {
        mode: 'city',
        frameSizeId: '25x25',
        woodFinishId: 'oak',
        reliefMaterialId: 'pla-ivory',
        baseThicknessMm: 1.8,
        maxReliefHeightMm: 14,
        exaggeration: 1.0,
        smoothing: 0,
        resolution: 32,
        contourLayers: 8,
        buildingScale: 1.0,
        plaqueTitle: 'Hill Slope Test',
        plaqueSubtitle: '',
        layers: { elevation: true, water: true, greenery: true, roads: true, buildings: true },
        colorStyle: 'natural',
        waterCutout: false,
      },
      SAMPLE_MAP_PAYLOAD.bounds
    );
    try {
      expect(countGeometryManifoldDefects(built.parksGeometry)).toEqual({
        open: 0,
        nonManifold: 0,
        reversedPairs: 0,
      });
      expect(countGeometryManifoldDefects(built.detailsGeometry)).toEqual({
        open: 0,
        nonManifold: 0,
        reversedPairs: 0,
      });
      expect(countGeometryManifoldDefects(built.roadsGeometry)).toEqual({
        open: 0,
        nonManifold: 0,
        reversedPairs: 0,
      });

      // Downhill edge of park (y ≈ 0.82 -> mesh y = (0.5 - 0.82) * 190 ≈ -60.8mm) must conform down near baseMm + 0.35
      const parkPos = built.parksGeometry.getAttribute('position');
      let maxDownhillParkZ = -Infinity;
      let downhillCount = 0;
      for (let i = 0; i < parkPos.count; i++) {
        if (parkPos.getY(i) < -55) {
          downhillCount++;
          const z = parkPos.getZ(i);
          if (z > maxDownhillParkZ) maxDownhillParkZ = z;
        }
      }
      expect(downhillCount).toBeGreaterThan(0);
      expect(maxDownhillParkZ).toBeLessThan(4.0);

      // Roads must be subdivided over the mid-hill bump and sit clearly above the park peak
      const roadPos = built.roadsGeometry.getAttribute('position');
      let maxCrestRoadZ = -Infinity;
      let maxCrestParkZ = -Infinity;
      for (let i = 0; i < roadPos.count; i++) {
        if (Math.abs(roadPos.getX(i)) < 8 && Math.abs(roadPos.getY(i)) < 8) {
          const z = roadPos.getZ(i);
          if (z > maxCrestRoadZ) maxCrestRoadZ = z;
        }
      }
      for (let i = 0; i < parkPos.count; i++) {
        if (Math.abs(parkPos.getX(i)) < 8 && Math.abs(parkPos.getY(i)) < 8) {
          const z = parkPos.getZ(i);
          if (z > maxCrestParkZ) maxCrestParkZ = z;
        }
      }
      expect(maxDownhillParkZ).toBeLessThan(maxCrestParkZ - 3.0);
      expect(roadPos.count).toBeGreaterThan(1000);
      expect(maxCrestRoadZ).toBeGreaterThan(maxCrestParkZ + 0.3);
    } finally {
      built.allExportGeometries.forEach((g) => g.dispose());
    }
  });
});
