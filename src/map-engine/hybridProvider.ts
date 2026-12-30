import { TtlCache } from './cache.js';
import { fetchMapFeatures } from './overpass.js';
import { fetchOvertureMapFeatures, type OvertureFetchOptions } from './overtureProvider.js';
import type {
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

const MAX_HYBRID_BUILDINGS = 16000;
const hybridCache = new TtlCache<CityData>(20 * 60 * 1000, 32);

interface BBox2D {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function polyBBox(poly: NormalizedPoint[]): BBox2D {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of poly) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, maxX, minY, maxY };
}

function polyCentroid(poly: NormalizedPoint[]): NormalizedPoint {
  if (poly.length === 0) return { x: 0, y: 0 };
  let cx = 0;
  let cy = 0;
  for (const p of poly) {
    cx += p.x;
    cy += p.y;
  }
  return { x: cx / poly.length, y: cy / poly.length };
}

function lineMidpoint(pts: NormalizedPoint[]): NormalizedPoint {
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return pts[0];
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    total += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
  }
  if (total < 1e-9) return pts[0];
  let acc = 0;
  const target = total * 0.5;
  for (let i = 0; i < pts.length - 1; i++) {
    const seg = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    if (acc + seg >= target) {
      const t = seg > 1e-9 ? (target - acc) / seg : 0;
      return {
        x: pts[i].x + (pts[i + 1].x - pts[i].x) * t,
        y: pts[i].y + (pts[i + 1].y - pts[i].y) * t,
      };
    }
    acc += seg;
  }
  return pts[Math.floor(pts.length / 2)];
}

function pointInPoly(x: number, y: number, poly: NormalizedPoint[], box: BBox2D): boolean {
  if (x < box.minX || x > box.maxX || y < box.minY || y > box.maxY) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const hit = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function mergePolyList<T extends { polygon: NormalizedPoint[] }>(
  baseList: T[],
  extraList: T[],
  centroidTol = 0.003
): T[] {
  const out = [...baseList];
  if (extraList.length === 0) return out;
  const indexed = baseList.map((item) => ({
    poly: item.polygon,
    box: polyBBox(item.polygon),
    c: polyCentroid(item.polygon),
  }));
  const tolSq = centroidTol * centroidTol;

  for (const cand of extraList) {
    if (cand.polygon.length < 3) continue;
    const c = polyCentroid(cand.polygon);
    let dup = false;
    for (let i = 0; i < indexed.length; i++) {
      const ref = indexed[i];
      const dx = c.x - ref.c.x;
      const dy = c.y - ref.c.y;
      if (dx * dx + dy * dy <= tolSq || pointInPoly(c.x, c.y, ref.poly, ref.box)) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      out.push(cand);
    }
  }
  return out;
}

function mergeLineList<T extends { points: NormalizedPoint[] }>(
  baseList: T[],
  extraList: T[],
  tol = 0.003
): T[] {
  const out = [...baseList];
  if (extraList.length === 0) return out;
  const mids = baseList.map((item) => lineMidpoint(item.points));
  const tolSq = tol * tol;

  for (const cand of extraList) {
    if (cand.points.length < 2) continue;
    const m = lineMidpoint(cand.points);
    let dup = false;
    for (let i = 0; i < mids.length; i++) {
      const dx = m.x - mids[i].x;
      const dy = m.y - mids[i].y;
      if (dx * dx + dy * dy <= tolSq) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      out.push(cand);
    }
  }
  return out;
}

/**
 * Merges Overture PMTiles (fast, ML-enriched base) with live OSM Overpass (fresh local detail,
 * exact roof:shape tags, fortress walls, pitches, parking, pools, cliffs, tree rows).
 */
export function mergeOvertureAndOsm(overture: CityData, osm: CityData): CityData {
  // 1. Buildings: enrich matching Overture footprints with OSM roof metadata, append missing OSM buildings,
  // and prevent OSM parent shells from burying Overture's detailed building_parts.
  const buildings: CityBuilding[] = overture.buildings.map((b) => ({ ...b }));
  const B_GRID = 32;
  const bGrid: number[][] = Array.from({ length: B_GRID * B_GRID }, () => []);
  const bMeta = buildings.map((b) => ({
    poly: b.polygon,
    box: polyBBox(b.polygon),
    c: polyCentroid(b.polygon),
    heightMeters: b.heightMeters,
    minHeightMeters: b.minHeightMeters ?? 0,
    isPart: Boolean(b.isPart),
  }));
  const overturePartCentroids = bMeta.filter((m) => m.isPart).map((m) => m.c);

  for (let i = 0; i < bMeta.length; i++) {
    const box = bMeta[i].box;
    const gx0 = Math.max(0, Math.min(B_GRID - 1, Math.floor(box.minX * B_GRID)));
    const gx1 = Math.max(0, Math.min(B_GRID - 1, Math.floor(box.maxX * B_GRID)));
    const gy0 = Math.max(0, Math.min(B_GRID - 1, Math.floor(box.minY * B_GRID)));
    const gy1 = Math.max(0, Math.min(B_GRID - 1, Math.floor(box.maxY * B_GRID)));
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        bGrid[gy * B_GRID + gx].push(i);
      }
    }
  }

  for (const ob of osm.buildings) {
    if (ob.polygon.length < 3) continue;
    if (!ob.isPart && overturePartCentroids.length >= 2) {
      const obBox = polyBBox(ob.polygon);
      let enclosedParts = 0;
      for (let i = 0; i < overturePartCentroids.length; i++) {
        const pc = overturePartCentroids[i];
        if (pointInPoly(pc.x, pc.y, ob.polygon, obBox)) {
          enclosedParts++;
          if (enclosedParts >= 2) break;
        }
      }
      if (enclosedParts >= 2) continue;
    }

    const c = polyCentroid(ob.polygon);
    const gx = Math.max(0, Math.min(B_GRID - 1, Math.floor(c.x * B_GRID)));
    const gy = Math.max(0, Math.min(B_GRID - 1, Math.floor(c.y * B_GRID)));
    const cell = bGrid[gy * B_GRID + gx];
    let matchedIdx = -1;
    const obMinH = ob.minHeightMeters ?? 0;
    for (let k = 0; k < cell.length; k++) {
      const idx = cell[k];
      const ref = bMeta[idx];
      if (
        (ob.isPart || ref.isPart) &&
        (Math.abs(ref.heightMeters - ob.heightMeters) > 12 ||
          Math.abs(ref.minHeightMeters - obMinH) > 10)
      ) {
        continue;
      }
      if (
        Math.hypot(c.x - ref.c.x, c.y - ref.c.y) <= 0.0008 ||
        pointInPoly(c.x, c.y, ref.poly, ref.box)
      ) {
        matchedIdx = idx;
        break;
      }
    }
    if (matchedIdx !== -1) {
      if (!buildings[matchedIdx].roofShape && ob.roofShape) {
        buildings[matchedIdx].roofShape = ob.roofShape;
      }
      if (buildings[matchedIdx].roofHeightMeters === undefined && ob.roofHeightMeters !== undefined) {
        buildings[matchedIdx].roofHeightMeters = ob.roofHeightMeters;
      }
      if (buildings[matchedIdx].roofDirectionDeg === undefined && ob.roofDirectionDeg !== undefined) {
        buildings[matchedIdx].roofDirectionDeg = ob.roofDirectionDeg;
      }
    } else if (buildings.length < MAX_HYBRID_BUILDINGS) {
      buildings.push(ob);
    }
  }

  // 2. Roads: 64x64 midpoint spatial grid; append OSM roads where < 60% of segment midpoints overlap Overture
  const roads: CityRoad[] = [...overture.roads];
  const R_GRID = 64;
  const rGrid: Array<Array<{ x: number; y: number }>> = Array.from(
    { length: R_GRID * R_GRID },
    () => []
  );
  const addRoadMid = (x: number, y: number) => {
    const gx = Math.max(0, Math.min(R_GRID - 1, Math.floor(x * R_GRID)));
    const gy = Math.max(0, Math.min(R_GRID - 1, Math.floor(y * R_GRID)));
    rGrid[gy * R_GRID + gx].push({ x, y });
  };
  for (const r of overture.roads) {
    for (let i = 0; i < r.points.length - 1; i++) {
      addRoadMid(
        (r.points[i].x + r.points[i + 1].x) * 0.5,
        (r.points[i].y + r.points[i + 1].y) * 0.5
      );
    }
  }

  const ROAD_MATCH_TOL = 0.0025;
  const ROAD_MATCH_TOL_SQ = ROAD_MATCH_TOL * ROAD_MATCH_TOL;
  for (const or of osm.roads) {
    if (or.points.length < 2) continue;
    let totalSegs = 0;
    let matchedSegs = 0;
    for (let i = 0; i < or.points.length - 1; i++) {
      totalSegs++;
      const mx = (or.points[i].x + or.points[i + 1].x) * 0.5;
      const my = (or.points[i].y + or.points[i + 1].y) * 0.5;
      const gx = Math.max(0, Math.min(R_GRID - 1, Math.floor(mx * R_GRID)));
      const gy = Math.max(0, Math.min(R_GRID - 1, Math.floor(my * R_GRID)));
      let found = false;
      for (let dy = -1; dy <= 1 && !found; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= R_GRID) continue;
        for (let dx = -1; dx <= 1 && !found; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= R_GRID) continue;
          const bucket = rGrid[ny * R_GRID + nx];
          for (let k = 0; k < bucket.length; k++) {
            const ex = mx - bucket[k].x;
            const ey = my - bucket[k].y;
            if (ex * ex + ey * ey <= ROAD_MATCH_TOL_SQ) {
              found = true;
              break;
            }
          }
        }
      }
      if (found) matchedSegs++;
    }
    if (totalSegs > 0 && matchedSegs / totalSegs < 0.6) {
      roads.push(or);
    }
  }

  // 3. Polygons: water, parks, bridges, details
  const water: CityPolygon[] = mergePolyList(overture.water, osm.water);
  const parks: CityPolygon[] = mergePolyList(overture.parks, osm.parks);
  const bridges: CityPolygon[] = mergePolyList(overture.bridges ?? [], osm.bridges ?? []);
  const details: CityDetailPolygon[] = mergePolyList(overture.details ?? [], osm.details ?? []);

  // 4. Lines: waterLines, detailLines, walls, greeneryLines
  const waterLines: CityWaterway[] = mergeLineList(
    overture.waterLines ?? [],
    osm.waterLines ?? []
  );
  const detailLines: CityDetailLine[] = mergeLineList(
    overture.detailLines ?? [],
    osm.detailLines ?? []
  );
  const walls: CityWall[] = mergeLineList(overture.walls ?? [], osm.walls ?? []);
  const greeneryLines: CityGreeneryLine[] = mergeLineList(
    overture.greeneryLines ?? [],
    osm.greeneryLines ?? []
  );

  return {
    bounds: overture.bounds,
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
    source: 'overture-osm-hybrid',
  };
}

/**
 * Default Hybrid Provider: fetches Overture PMTiles and live OSM Overpass in parallel.
 * Overpass uses a short 4.5s timeout with no slow fallback; if it times out or rate-limits,
 * pure Overture data is returned immediately with zero errors.
 */
export async function fetchHybridMapFeatures(
  bounds: GeoBounds,
  options: OvertureFetchOptions
): Promise<CityData> {
  if (options.offlineFallbackOnly) {
    return fetchMapFeatures(bounds, options);
  }

  const cacheKey = [
    'hybrid',
    bounds.south.toFixed(4),
    bounds.west.toFixed(4),
    bounds.north.toFixed(4),
    bounds.east.toFixed(4),
    options.includeBuildings ? 1 : 0,
    options.includeMinorRoads ? 1 : 0,
  ].join('|');

  const cached = hybridCache.get(cacheKey);
  if (cached) return cached;

  const [overture, osm] = await Promise.all([
    fetchOvertureMapFeatures(bounds, options),
    fetchMapFeatures(bounds, {
      ...options,
      timeoutMs: 4500,
      skipSlowFallback: true,
    }).catch(() => null),
  ]);

  const merged =
    osm && osm.source === 'osm-overpass' ? mergeOvertureAndOsm(overture, osm) : overture;

  hybridCache.set(cacheKey, merged);
  return merged;
}
