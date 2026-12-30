import { gunzipSync } from 'node:zlib';
import { VectorTile, classifyRings } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { PMTiles } from 'pmtiles';
import { TtlCache } from './cache.js';
import { fetchMapFeatures } from './overpass.js';
import type {
  BuildingRoofShape,
  CityBuilding,
  CityData,
  CityDetailLine,
  CityDetailPolygon,
  CityGreeneryLine,
  CityPolygon,
  CityRoad,
  CityWall,
  CityWaterway,
  GeoBounds,
  NormalizedPoint,
} from './types.js';

export const OVERTURE_RELEASE = '2026-12-16.0';
const DEFAULT_BASE_URL = `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE_RELEASE}`;

const MAX_BUILDINGS = 14000;
const MAX_ROADS = 12000;
const MAX_DETAILS = 2500;
const MAX_WALLS = 1200;
const MAX_TILES_PER_THEME = 16;

const overtureCache = new TtlCache<CityData>(30 * 60 * 1000, 32);
const pmtilesClients = new Map<string, PMTiles>();

function getPMTilesClient(theme: 'buildings' | 'transportation' | 'base'): PMTiles {
  const baseUrl = (process.env.OVERTURE_PMTILES_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const url = `${baseUrl}/${theme}.pmtiles`;
  let client = pmtilesClients.get(url);
  if (!client) {
    client = new PMTiles(url);
    pmtilesClients.set(url, client);
  }
  return client;
}

function lonToTileX(lon: number, zoom: number): number {
  const n = Math.pow(2, zoom);
  return Math.floor(((lon + 180) / 360) * n);
}

function latToTileY(lat: number, zoom: number): number {
  const n = Math.pow(2, zoom);
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n);
}

function tileCoordToLonLat(
  z: number,
  x: number,
  y: number,
  px: number,
  py: number,
  extent: number
): { lon: number; lat: number } {
  const n = Math.pow(2, z);
  const lon = ((x + px / extent) / n) * 360 - 180;
  const mercN = Math.PI - (2 * Math.PI * (y + py / extent)) / n;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(mercN) - Math.exp(-mercN)));
  return { lon, lat };
}

function chooseTileZoom(bounds: GeoBounds, maxZoom: number): number {
  for (let z = maxZoom; z >= 10; z--) {
    const x0 = lonToTileX(bounds.west, z);
    const x1 = lonToTileX(bounds.east, z);
    const y0 = latToTileY(bounds.north, z);
    const y1 = latToTileY(bounds.south, z);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES_PER_THEME) {
      return z;
    }
  }
  return 10;
}

function getCoveringTiles(bounds: GeoBounds, zoom: number): Array<{ z: number; x: number; y: number }> {
  const x0 = lonToTileX(bounds.west, zoom);
  const x1 = lonToTileX(bounds.east, zoom);
  const y0 = latToTileY(bounds.north, zoom);
  const y1 = latToTileY(bounds.south, zoom);
  const tiles: Array<{ z: number; x: number; y: number }> = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      tiles.push({ z: zoom, x, y });
    }
  }
  return tiles;
}

async function fetchDecodedTile(
  client: PMTiles,
  z: number,
  x: number,
  y: number
): Promise<VectorTile | null> {
  const res = await client.getZxy(z, x, y);
  if (!res || !res.data || res.data.byteLength === 0) return null;
  let buf = Buffer.from(res.data);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = gunzipSync(buf);
  }
  return new VectorTile(new PbfReader(buf));
}

function toNormalized(lon: number, lat: number, bounds: GeoBounds): NormalizedPoint {
  return {
    x: (lon - bounds.west) / (bounds.east - bounds.west),
    y: (bounds.north - lat) / (bounds.north - bounds.south),
  };
}

function ringInBounds(pts: NormalizedPoint[]): boolean {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return maxX >= 0 && minX <= 1 && maxY >= 0 && minY <= 1;
}

function polygonAbsArea(pts: NormalizedPoint[]): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area2) * 0.5;
}

export function clipPolygonToUnitBox(pts: NormalizedPoint[]): NormalizedPoint[] {
  const clipEdge = (
    poly: NormalizedPoint[],
    inside: (p: NormalizedPoint) => boolean,
    intersect: (a: NormalizedPoint, b: NormalizedPoint) => NormalizedPoint
  ): NormalizedPoint[] => {
    if (poly.length === 0) return [];
    const out: NormalizedPoint[] = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const inA = inside(a);
      const inB = inside(b);
      if (inA && inB) {
        out.push(b);
      } else if (inA && !inB) {
        out.push(intersect(a, b));
      } else if (!inA && inB) {
        out.push(intersect(a, b));
        out.push(b);
      }
    }
    return out;
  };

  let cur = pts;
  cur = clipEdge(
    cur,
    (p) => p.x >= 0,
    (a, b) => {
      const t = (0 - a.x) / (b.x - a.x || 1e-12);
      return { x: 0, y: a.y + (b.y - a.y) * t };
    }
  );
  cur = clipEdge(
    cur,
    (p) => p.x <= 1,
    (a, b) => {
      const t = (1 - a.x) / (b.x - a.x || 1e-12);
      return { x: 1, y: a.y + (b.y - a.y) * t };
    }
  );
  cur = clipEdge(
    cur,
    (p) => p.y >= 0,
    (a, b) => {
      const t = (0 - a.y) / (b.y - a.y || 1e-12);
      return { x: a.x + (b.x - a.x) * t, y: 0 };
    }
  );
  cur = clipEdge(
    cur,
    (p) => p.y <= 1,
    (a, b) => {
      const t = (1 - a.y) / (b.y - a.y || 1e-12);
      return { x: a.x + (b.x - a.x) * t, y: 1 };
    }
  );

  // Strip consecutive duplicate vertices (< 1e-7)
  const clean: NormalizedPoint[] = [];
  for (const p of cur) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-7) {
      clean.push(p);
    }
  }
  if (
    clean.length >= 2 &&
    Math.hypot(clean[0].x - clean[clean.length - 1].x, clean[0].y - clean[clean.length - 1].y) <= 1e-7
  ) {
    clean.pop();
  }
  return clean.length >= 3 ? clean : [];
}

export function clipPolylineToBox(
  pts: Array<{ x: number; y: number }>,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number
): Array<Array<{ x: number; y: number }>> {
  if (pts.length < 2) return [];
  const results: Array<Array<{ x: number; y: number }>> = [];
  let current: Array<{ x: number; y: number }> = [];

  const flush = () => {
    if (current.length >= 2) {
      results.push(current);
    }
    current = [];
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;

    let t0 = 0;
    let t1 = 1;
    let rejected = false;

    const checks: Array<[number, number]> = [
      [-dx, a.x - minX],
      [dx, maxX - a.x],
      [-dy, a.y - minY],
      [dy, maxY - a.y],
    ];
    for (const [p, q] of checks) {
      if (Math.abs(p) < 1e-12) {
        if (q < 0) {
          rejected = true;
          break;
        }
      } else {
        const r = q / p;
        if (p < 0) {
          if (r > t1) {
            rejected = true;
            break;
          }
          if (r > t0) t0 = r;
        } else {
          if (r < t0) {
            rejected = true;
            break;
          }
          if (r < t1) t1 = r;
        }
      }
    }

    if (rejected || t1 <= t0 + 1e-9) {
      flush();
      continue;
    }

    const pStart = { x: a.x + dx * t0, y: a.y + dy * t0 };
    const pEnd = { x: a.x + dx * t1, y: a.y + dy * t1 };

    if (current.length === 0) {
      current.push(pStart);
    } else {
      const prev = current[current.length - 1];
      if (Math.hypot(pStart.x - prev.x, pStart.y - prev.y) > 1e-6) {
        flush();
        current.push(pStart);
      }
    }
    const last = current[current.length - 1];
    if (Math.hypot(pEnd.x - last.x, pEnd.y - last.y) > 1e-6) {
      current.push(pEnd);
    }
    if (t1 < 1 - 1e-9) {
      flush();
    }
  }

  flush();
  return results;
}

function stripClosingPoint(pts: NormalizedPoint[]): NormalizedPoint[] {
  if (pts.length >= 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
      return pts.slice(0, -1);
    }
  }
  return pts;
}

function hashBuildingFallbackHeight(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const t = ((h >>> 0) % 1000) / 1000;
  return 6.0 + t * 4.5;
}

const VALID_ROOF_SHAPES = new Set<BuildingRoofShape>([
  'gabled',
  'hipped',
  'half_hipped',
  'pyramidal',
  'dome',
  'mansard',
  'round',
  'onion',
  'conical',
  'saltbox',
  'skillion',
]);

function normalizeRoofShape(raw: unknown): BuildingRoofShape | undefined {
  if (typeof raw !== 'string') return undefined;
  const k = raw.toLowerCase().trim() as BuildingRoofShape;
  return VALID_ROOF_SHAPES.has(k) ? k : undefined;
}

function parseRoadTier(cls: string): CityRoad['tier'] | null {
  switch (cls) {
    case 'motorway':
    case 'trunk':
      return 'motorway';
    case 'primary':
      return 'primary';
    case 'secondary':
    case 'tertiary':
      return 'secondary';
    case 'residential':
    case 'unclassified':
    case 'living_street':
    case 'pedestrian':
      return 'residential';
    case 'service':
      return 'service';
    case 'footway':
    case 'cycleway':
    case 'path':
    case 'steps':
    case 'track':
      return 'footway';
    default:
      return null;
  }
}

const ROAD_TIER_RANK: Record<CityRoad['tier'], number> = {
  motorway: 7,
  primary: 6,
  secondary: 5,
  rail: 4,
  residential: 3,
  service: 2,
  footway: 1,
};

const GREEN_CLASSES = new Set([
  'park',
  'dog_park',
  'garden',
  'grass',
  'meadow',
  'forest',
  'wood',
  'recreation_ground',
  'playground',
  'nature_reserve',
  'orchard',
  'vineyard',
  'allotments',
  'camp_site',
  'greenfield',
  'shrub',
  'wetland',
]);

const GREEN_LAND_COVER_SUBTYPES = new Set(['forest', 'grass', 'shrub', 'wetland']);

const SKIP_WATER_CLASSES = new Set<string>();
const SKIP_WATERLINE_CLASSES = new Set(['drain', 'ditch']);

export function makeOvertureFeatureDedupeKey(
  rawId: string | null,
  tileX: number,
  tileY: number,
  partIdx: number,
  fallbackId: string
): string {
  return rawId ? `${rawId}-${tileX}-${tileY}-${partIdx}` : `${fallbackId}-${partIdx}`;
}

export interface OvertureFetchOptions {
  includeBuildings: boolean;
  includeMinorRoads?: boolean;
  offlineFallbackOnly?: boolean;
}

export async function fetchOvertureMapFeatures(
  bounds: GeoBounds,
  options: OvertureFetchOptions
): Promise<CityData> {
  if (options.offlineFallbackOnly) {
    return fetchMapFeatures(bounds, { ...options, offlineFallbackOnly: true });
  }

  const cacheKey = [
    OVERTURE_RELEASE,
    bounds.south.toFixed(4),
    bounds.west.toFixed(4),
    bounds.north.toFixed(4),
    bounds.east.toFixed(4),
    options.includeBuildings ? 1 : 0,
    options.includeMinorRoads ? 1 : 0,
  ].join('|');

  const cached = overtureCache.get(cacheKey);
  if (cached) return cached;

  try {
    const detailZoom = chooseTileZoom(bounds, 14);
    const baseZoom = chooseTileZoom(bounds, 13);
    const detailTiles = getCoveringTiles(bounds, detailZoom);
    const baseTiles = getCoveringTiles(bounds, baseZoom);

    const buildingsClient = getPMTilesClient('buildings');
    const transportClient = getPMTilesClient('transportation');
    const baseClient = getPMTilesClient('base');

    const [bldgTilesRes, transTilesRes, baseTilesRes] = await Promise.all([
      options.includeBuildings
        ? Promise.all(
            detailTiles.map((t) =>
              fetchDecodedTile(buildingsClient, t.z, t.x, t.y).then((vt) => ({ t, vt }))
            )
          )
        : Promise.resolve([]),
      Promise.all(
        detailTiles.map((t) =>
          fetchDecodedTile(transportClient, t.z, t.x, t.y).then((vt) => ({ t, vt }))
        )
      ),
      Promise.all(
        baseTiles.map((t) =>
          fetchDecodedTile(baseClient, t.z, t.x, t.y).then((vt) => ({ t, vt }))
        )
      ),
    ]);

    const rawBuildings: Array<{ building: CityBuilding; area: number }> = [];
    const seenBuildingIds = new Set<string>();
    const seenBuildingGeom = new Set<string>();
    const rawRoads: CityRoad[] = [];
    const seenRoadIds = new Set<string>();
    const bridges: CityPolygon[] = [];
    const water: CityPolygon[] = [];
    const waterLines: CityWaterway[] = [];
    const parks: CityPolygon[] = [];
    const greeneryLines: CityGreeneryLine[] = [];
    const details: CityDetailPolygon[] = [];
    const detailLines: CityDetailLine[] = [];
    const walls: CityWall[] = [];

    // 1. Collect ALL building_part features across every tile FIRST so we know every parent building_id
    // that has detailed 3D parts, then collect building outlines (skipping has_parts shells that would bury parts).
    const buildingsWithParts = new Set<string>();
    for (const layerName of ['building_part', 'building'] as const) {
      for (const { t, vt } of bldgTilesRes) {
        if (!vt) continue;
        const lyr = vt.layers[layerName];
        if (!lyr) continue;
        for (let i = 0; i < lyr.length; i++) {
          const f = lyr.feature(i);
          if (f.type !== 3) continue;
          const p = f.properties;
          if (p.is_underground === true) continue;
          const rawId = typeof p.id === 'string' ? p.id : null;
          if (layerName === 'building_part' && typeof p.building_id === 'string' && p.building_id) {
            buildingsWithParts.add(p.building_id);
          }
          if (layerName === 'building' && p.has_parts === true && rawId && buildingsWithParts.has(rawId)) {
            continue;
          }
          const fid = rawId ?? `${t.z}-${t.x}-${t.y}-${layerName}-${i}`;

          let heightMeters: number;
          if (typeof p.height === 'number' && Number.isFinite(p.height) && p.height > 0) {
            heightMeters = Math.min(900, p.height);
          } else if (
            typeof p.num_floors === 'number' &&
            Number.isFinite(p.num_floors) &&
            p.num_floors > 0
          ) {
            heightMeters = Math.min(900, p.num_floors * 3.2);
          } else {
            heightMeters = hashBuildingFallbackHeight(fid);
          }

          let minHeightMeters: number | undefined;
          if (typeof p.min_height === 'number' && Number.isFinite(p.min_height) && p.min_height > 0) {
            const clamped = Math.min(heightMeters - 0.5, p.min_height);
            if (clamped > 0) minHeightMeters = clamped;
          } else if (
            typeof p.min_floors === 'number' &&
            Number.isFinite(p.min_floors) &&
            p.min_floors > 0
          ) {
            const clamped = Math.min(heightMeters - 0.5, p.min_floors * 3.2);
            if (clamped > 0) minHeightMeters = clamped;
          }

          const roofHeightMeters =
            typeof p.roof_height === 'number' && Number.isFinite(p.roof_height) && p.roof_height > 0
              ? Math.min(heightMeters, p.roof_height)
              : undefined;

          const roofDirectionDeg =
            typeof p.roof_direction === 'number' && Number.isFinite(p.roof_direction)
              ? ((p.roof_direction % 360) + 360) % 360
              : undefined;

          const isPart = layerName === 'building_part' || undefined;

          const polys = classifyRings(f.loadGeometry());
          for (let pi = 0; pi < polys.length; pi++) {
            const rings = polys[pi];
            if (rings.length === 0) continue;
            const dedupeKey = makeOvertureFeatureDedupeKey(rawId, t.x, t.y, pi, fid);
            if (seenBuildingIds.has(dedupeKey)) continue;

            const outer = stripClosingPoint(
              rings[0].map((pt) => {
                const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                return toNormalized(lon, lat, bounds);
              })
            );
            if (outer.length < 3 || !ringInBounds(outer)) continue;
            const clippedOuter = clipPolygonToUnitBox(outer);
            if (clippedOuter.length < 3 || polygonAbsArea(clippedOuter) < 1e-10) continue;

            let cx = 0;
            let cy = 0;
            for (const pt of clippedOuter) {
              cx += pt.x;
              cy += pt.y;
            }
            cx /= clippedOuter.length;
            cy /= clippedOuter.length;
            const geomKey = `${layerName}|${Math.round(cx * 10000)},${Math.round(cy * 10000)},${clippedOuter.length},${Math.round(heightMeters)},${Math.round(minHeightMeters ?? 0)}`;
            if (seenBuildingGeom.has(geomKey)) continue;

            seenBuildingIds.add(dedupeKey);
            seenBuildingGeom.add(geomKey);

            const holes = rings
              .slice(1)
              .map((hr) =>
                clipPolygonToUnitBox(
                  stripClosingPoint(
                    hr.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    })
                  )
                )
              )
              .filter((hr) => hr.length >= 3);
            const roofShape = normalizeRoofShape(p.roof_shape);
            rawBuildings.push({
              building: {
                id: `ov-${fid}-${pi}`,
                polygon: clippedOuter,
                holes: holes.length > 0 ? holes : undefined,
                heightMeters,
                minHeightMeters,
                roofShape,
                roofHeightMeters,
                roofDirectionDeg,
                isPart,
              },
              area: polygonAbsArea(clippedOuter),
            });
          }
        }
      }
    }

    const buildings =
      rawBuildings.length > MAX_BUILDINGS
        ? rawBuildings
            .sort((a, b) => {
              const pa = a.building.isPart || a.building.heightMeters >= 40 ? 1 : 0;
              const pb = b.building.isPart || b.building.heightMeters >= 40 ? 1 : 0;
              if (pb !== pa) return pb - pa;
              return b.area - a.area;
            })
            .slice(0, MAX_BUILDINGS)
            .map((entry) => entry.building)
        : rawBuildings.map((entry) => entry.building);

    // 2. Collect ALL transportation segments across every tile (no West->East early cutoff)
    for (const { t, vt } of transTilesRes) {
      if (!vt) continue;
      const segLyr = vt.layers.segment;
      if (!segLyr) continue;
      for (let i = 0; i < segLyr.length; i++) {
        const f = segLyr.feature(i);
        if (f.type !== 2) continue;
        const p = f.properties;
        const subtype = typeof p.subtype === 'string' ? p.subtype : '';
        const cls = typeof p.class === 'string' ? p.class : '';
        const roadFlags = typeof p.road_flags === 'string' ? p.road_flags : '';
        const railFlags = typeof p.rail_flags === 'string' ? p.rail_flags : '';
        if (roadFlags.includes('is_tunnel') || roadFlags.includes('is_underground')) continue;
        if (railFlags.includes('is_tunnel') || railFlags.includes('is_underground')) continue;

        const isBridge = roadFlags.includes('is_bridge') || railFlags.includes('is_bridge');
        let tier: CityRoad['tier'] | null = null;
        if (subtype === 'road') {
          tier = parseRoadTier(cls);
          if ((tier === 'residential' || tier === 'service' || tier === 'footway') && !options.includeMinorRoads && !isBridge) {
            continue;
          }
        } else if (subtype === 'rail') {
          tier = 'rail';
        }
        if (!tier) continue;

        const rawId = typeof p.id === 'string' ? p.id : null;
        const fid = rawId ?? `${t.z}-${t.x}-${t.y}-seg-${i}`;
        const lines = f.loadGeometry();
        for (let li = 0; li < lines.length; li++) {
          const dedupeKey = makeOvertureFeatureDedupeKey(rawId, t.x, t.y, li, fid);
          if (seenRoadIds.has(dedupeKey)) continue;

          // Clip to unbuffered tile extent [0, extent] to prevent cross-tile buffer duplication
          const tileSubLines = clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent);
          let partCounter = 0;
          for (const subTile of tileSubLines) {
            const normPts = subTile.map((pt) => {
              const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
              return toNormalized(lon, lat, bounds);
            });
            const clippedLines = clipPolylineToBox(normPts, 0, 1, 0, 1);
            for (const cPts of clippedLines) {
              if (tier === 'footway') {
                let normLen = 0;
                for (let k = 0; k < cPts.length - 1; k++) {
                  normLen += Math.hypot(cPts[k + 1].x - cPts[k].x, cPts[k + 1].y - cPts[k].y);
                }
                if (normLen < 0.004) continue;
              }
              rawRoads.push({
                id: `ov-r-${fid}-${li}-${partCounter++}`,
                points: cPts,
                tier,
                isBridge,
              });
            }
          }
          if (partCounter > 0) seenRoadIds.add(dedupeKey);
        }
      }
    }

    const roads =
      rawRoads.length > MAX_ROADS
        ? rawRoads
            .sort((a, b) => {
              if (Boolean(a.isBridge) !== Boolean(b.isBridge)) return a.isBridge ? -1 : 1;
              return ROAD_TIER_RANK[b.tier] - ROAD_TIER_RANK[a.tier];
            })
            .slice(0, MAX_ROADS)
        : rawRoads;

    // 3. Base layer: water, land_use + land_cover greenery, bridge decks (z13 max)
    for (const { t, vt } of baseTilesRes) {
      if (!vt) continue;

      const waterLyr = vt.layers.water;
      if (waterLyr) {
        for (let i = 0; i < waterLyr.length; i++) {
          const f = waterLyr.feature(i);
          const p = f.properties;
          const cls = typeof p.class === 'string' ? p.class : '';
          const subtype = typeof p.subtype === 'string' ? p.subtype : '';
          if (SKIP_WATER_CLASSES.has(cls)) continue;

          if (f.type === 3) {
            const polys = classifyRings(f.loadGeometry());
            for (let pi = 0; pi < polys.length; pi++) {
              const rings = polys[pi];
              if (rings.length === 0) continue;
              const outer = stripClosingPoint(
                rings[0].map((pt) => {
                  const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                  return toNormalized(lon, lat, bounds);
                })
              );
              if (outer.length < 3 || !ringInBounds(outer)) continue;
              const clippedOuter = clipPolygonToUnitBox(outer);
              if (clippedOuter.length < 3) continue;
              const holes = rings
                .slice(1)
                .map((hr) =>
                  clipPolygonToUnitBox(
                    stripClosingPoint(
                      hr.map((pt) => {
                        const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                        return toNormalized(lon, lat, bounds);
                      })
                    )
                  )
                )
                .filter((hr) => hr.length >= 3);
              if (cls === 'swimming_pool') {
                if (details.length < MAX_DETAILS) {
                  details.push({
                    id: `ov-d-pool-${t.x}-${t.y}-${i}-${pi}`,
                    polygon: clippedOuter,
                    holes: holes.length > 0 ? holes : undefined,
                    kind: 'pool',
                  });
                }
              } else {
                water.push({
                  id: `ov-w-${t.x}-${t.y}-${i}-${pi}`,
                  polygon: clippedOuter,
                  holes: holes.length > 0 ? holes : undefined,
                });
              }
            }
          } else if (f.type === 2) {
            if (SKIP_WATERLINE_CLASSES.has(cls)) continue;
            const wlTier: CityWaterway['tier'] =
              subtype === 'river' || cls === 'river'
                ? 'river'
                : subtype === 'canal' || cls === 'canal'
                  ? 'canal'
                  : 'stream';
            const lines = f.loadGeometry();
            for (let li = 0; li < lines.length; li++) {
              const tileSubLines = clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent);
              let partCounter = 0;
              for (const subTile of tileSubLines) {
                const normPts = subTile.map((pt) => {
                  const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                  return toNormalized(lon, lat, bounds);
                });
                const clippedLines = clipPolylineToBox(normPts, 0, 1, 0, 1);
                for (const cPts of clippedLines) {
                  waterLines.push({
                    id: `ov-wl-${t.x}-${t.y}-${i}-${li}-${partCounter++}`,
                    points: cPts,
                    tier: wlTier,
                  });
                }
              }
            }
          }
        }
      }

      const landUseLyr = vt.layers.land_use;
      if (landUseLyr) {
        for (let i = 0; i < landUseLyr.length; i++) {
          const f = landUseLyr.feature(i);
          const p = f.properties;
          const subtype = typeof p.subtype === 'string' ? p.subtype : '';
          const cls = typeof p.class === 'string' ? p.class : '';

          if (f.type === 2 && cls === 'track' && detailLines.length < MAX_DETAILS) {
            const lines = f.loadGeometry();
            for (let li = 0; li < lines.length; li++) {
              const tileSubLines = clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent);
              for (const subTile of tileSubLines) {
                const normPts = subTile.map((pt) => {
                  const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                  return toNormalized(lon, lat, bounds);
                });
                for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                  if (detailLines.length < MAX_DETAILS) {
                    detailLines.push({
                      id: `ov-dl-tr-${t.x}-${t.y}-${i}-${li}`,
                      points: cPts,
                      kind: 'track',
                    });
                  }
                }
              }
            }
            continue;
          }

          if (f.type !== 3) continue;

          const detailKind: CityDetailPolygon['kind'] | null =
            cls === 'pitch'
              ? 'pitch'
              : cls === 'stadium'
                ? 'stadium'
                : cls === 'cemetery' || subtype === 'cemetery'
                  ? 'cemetery'
                  : cls === 'plaza' || (subtype === 'pedestrian' && cls === 'pedestrian')
                    ? 'plaza'
                    : cls === 'marina'
                      ? 'pier'
                      : null;

          if (!detailKind && subtype !== 'park' && !GREEN_CLASSES.has(cls)) continue;
          const polys = classifyRings(f.loadGeometry());
          for (let pi = 0; pi < polys.length; pi++) {
            const rings = polys[pi];
            if (rings.length === 0) continue;
            const outer = stripClosingPoint(
              rings[0].map((pt) => {
                const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                return toNormalized(lon, lat, bounds);
              })
            );
            if (outer.length < 3 || !ringInBounds(outer)) continue;
            const clippedOuter = clipPolygonToUnitBox(outer);
            if (clippedOuter.length < 3) continue;
            if (detailKind) {
              if (details.length < MAX_DETAILS) {
                details.push({
                  id: `ov-d-${detailKind}-${t.x}-${t.y}-${i}-${pi}`,
                  polygon: clippedOuter,
                  kind: detailKind,
                });
              }
            } else {
              parks.push({
                id: `ov-p-${t.x}-${t.y}-${i}-${pi}`,
                polygon: clippedOuter,
              });
            }
          }
        }
      }

      const landLyr = vt.layers.land;
      if (landLyr) {
        for (let i = 0; i < landLyr.length; i++) {
          const f = landLyr.feature(i);
          const subtype = typeof f.properties.subtype === 'string' ? f.properties.subtype : '';
          const cls = typeof f.properties.class === 'string' ? f.properties.class : '';

          if (f.type === 2) {
            if (subtype === 'tree' || cls === 'tree_row') {
              if (greeneryLines.length < MAX_DETAILS) {
                const lines = f.loadGeometry();
                for (let li = 0; li < lines.length; li++) {
                  for (const subTile of clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent)) {
                    const normPts = subTile.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    });
                    for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                      if (greeneryLines.length < MAX_DETAILS) {
                        greeneryLines.push({
                          id: `ov-gl-tr-${t.x}-${t.y}-${i}-${li}`,
                          points: cPts,
                          kind: 'tree_row',
                        });
                      }
                    }
                  }
                }
              }
            } else if (subtype === 'physical' && cls === 'cliff') {
              if (walls.length < MAX_WALLS) {
                const lines = f.loadGeometry();
                for (let li = 0; li < lines.length; li++) {
                  for (const subTile of clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent)) {
                    const normPts = subTile.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    });
                    for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                      if (walls.length < MAX_WALLS) {
                        walls.push({
                          id: `ov-wl-cliff-${t.x}-${t.y}-${i}-${li}`,
                          points: cPts,
                          kind: 'cliff',
                        });
                      }
                    }
                  }
                }
              }
            }
            continue;
          }

          if (f.type !== 3) continue;
          if (subtype !== 'sand' && cls !== 'beach' && cls !== 'sand') continue;
          const polys = classifyRings(f.loadGeometry());
          for (let pi = 0; pi < polys.length; pi++) {
            const rings = polys[pi];
            if (rings.length === 0) continue;
            const outer = stripClosingPoint(
              rings[0].map((pt) => {
                const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                return toNormalized(lon, lat, bounds);
              })
            );
            if (outer.length < 3 || !ringInBounds(outer)) continue;
            const clippedOuter = clipPolygonToUnitBox(outer);
            if (clippedOuter.length >= 3 && details.length < MAX_DETAILS) {
              details.push({
                id: `ov-d-beach-${t.x}-${t.y}-${i}-${pi}`,
                polygon: clippedOuter,
                kind: 'beach',
              });
            }
          }
        }
      }

      const landCoverLyr = vt.layers.land_cover;
      if (landCoverLyr) {
        for (let i = 0; i < landCoverLyr.length; i++) {
          const f = landCoverLyr.feature(i);
          if (f.type !== 3) continue;
          const subtype = typeof f.properties.subtype === 'string' ? f.properties.subtype : '';
          if (!GREEN_LAND_COVER_SUBTYPES.has(subtype)) continue;
          const polys = classifyRings(f.loadGeometry());
          for (let pi = 0; pi < polys.length; pi++) {
            const rings = polys[pi];
            if (rings.length === 0) continue;
            const outer = stripClosingPoint(
              rings[0].map((pt) => {
                const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                return toNormalized(lon, lat, bounds);
              })
            );
            if (outer.length < 3 || !ringInBounds(outer)) continue;
            const clippedOuter = clipPolygonToUnitBox(outer);
            if (clippedOuter.length < 3) continue;
            parks.push({
              id: `ov-lc-${t.x}-${t.y}-${i}-${pi}`,
              polygon: clippedOuter,
            });
          }
        }
      }

      const infraLyr = vt.layers.infrastructure;
      if (infraLyr) {
        for (let i = 0; i < infraLyr.length; i++) {
          const f = infraLyr.feature(i);
          const subtype = typeof f.properties.subtype === 'string' ? f.properties.subtype : '';
          const cls = typeof f.properties.class === 'string' ? f.properties.class : '';

          if (f.type === 2) {
            if (subtype === 'barrier' && (cls === 'city_wall' || cls === 'retaining_wall' || cls === 'wall')) {
              if (walls.length < MAX_WALLS) {
                const lines = f.loadGeometry();
                for (let li = 0; li < lines.length; li++) {
                  for (const subTile of clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent)) {
                    const normPts = subTile.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    });
                    for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                      if (walls.length < MAX_WALLS) {
                        walls.push({
                          id: `ov-wl-${cls}-${t.x}-${t.y}-${i}-${li}`,
                          points: cPts,
                          kind: cls,
                        });
                      }
                    }
                  }
                }
              }
            } else if (subtype === 'barrier' && cls === 'hedge') {
              if (greeneryLines.length < MAX_DETAILS) {
                const lines = f.loadGeometry();
                for (let li = 0; li < lines.length; li++) {
                  for (const subTile of clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent)) {
                    const normPts = subTile.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    });
                    for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                      if (greeneryLines.length < MAX_DETAILS) {
                        greeneryLines.push({
                          id: `ov-gl-hg-${t.x}-${t.y}-${i}-${li}`,
                          points: cPts,
                          kind: 'hedge',
                        });
                      }
                    }
                  }
                }
              }
            } else if (
              subtype === 'pier' ||
              cls === 'pier' ||
              cls === 'breakwater' ||
              cls === 'dam' ||
              cls === 'quay' ||
              cls === 'runway' ||
              cls === 'taxiway'
            ) {
              const dlKind: CityDetailLine['kind'] =
                cls === 'runway' || cls === 'taxiway' ? 'runway' : 'pier';
              if (detailLines.length < MAX_DETAILS) {
                const lines = f.loadGeometry();
                for (let li = 0; li < lines.length; li++) {
                  for (const subTile of clipPolylineToBox(lines[li], 0, f.extent, 0, f.extent)) {
                    const normPts = subTile.map((pt) => {
                      const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                      return toNormalized(lon, lat, bounds);
                    });
                    for (const cPts of clipPolylineToBox(normPts, 0, 1, 0, 1)) {
                      if (detailLines.length < MAX_DETAILS) {
                        detailLines.push({
                          id: `ov-dl-${dlKind}-${t.x}-${t.y}-${i}-${li}`,
                          points: cPts,
                          kind: dlKind,
                        });
                      }
                    }
                  }
                }
              }
            }
            continue;
          }

          if (f.type !== 3) continue;

          const detailKind: CityDetailPolygon['kind'] | null =
            cls === 'bridge'
              ? null
              : subtype === 'transit' && cls === 'parking'
                ? 'parking'
                : cls === 'platform' || (subtype === 'transit' && cls === 'platform')
                  ? 'platform'
                  : subtype === 'pier' ||
                      cls === 'pier' ||
                      cls === 'breakwater' ||
                      cls === 'dam' ||
                      cls === 'quay'
                    ? 'pier'
                    : subtype === 'airport' ||
                        cls === 'runway' ||
                        cls === 'taxiway' ||
                        cls === 'apron'
                      ? 'runway'
                      : null;

          if (cls !== 'bridge' && !detailKind) continue;
          const polys = classifyRings(f.loadGeometry());
          for (let pi = 0; pi < polys.length; pi++) {
            const rings = polys[pi];
            if (rings.length === 0) continue;
            const outer = stripClosingPoint(
              rings[0].map((pt) => {
                const { lon, lat } = tileCoordToLonLat(t.z, t.x, t.y, pt.x, pt.y, f.extent);
                return toNormalized(lon, lat, bounds);
              })
            );
            if (outer.length < 3 || !ringInBounds(outer)) continue;
            const clippedOuter = clipPolygonToUnitBox(outer);
            if (clippedOuter.length < 3) continue;
            if (cls === 'bridge') {
              bridges.push({
                id: `ov-br-${t.x}-${t.y}-${i}-${pi}`,
                polygon: clippedOuter,
              });
            } else if (detailKind && details.length < MAX_DETAILS) {
              details.push({
                id: `ov-d-${detailKind}-${t.x}-${t.y}-${i}-${pi}`,
                polygon: clippedOuter,
                kind: detailKind,
              });
            }
          }
        }
      }
    }

    const result: CityData = {
      bounds,
      buildings,
      roads,
      bridges: bridges.length > 0 ? bridges : undefined,
      water,
      waterLines: waterLines.length > 0 ? waterLines : undefined,
      parks,
      greeneryLines: greeneryLines.length > 0 ? greeneryLines : undefined,
      details: details.length > 0 ? details : undefined,
      detailLines: detailLines.length > 0 ? detailLines : undefined,
      walls: walls.length > 0 ? walls : undefined,
      source: 'overture-pmtiles',
    };
    overtureCache.set(cacheKey, result);
    return result;
  } catch {
    return fetchMapFeatures(bounds, options);
  }
}
