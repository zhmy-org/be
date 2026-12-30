import * as THREE from 'three';
import {
  calculatePriceRsd,
  findReliefMaterial,
  findWoodFinish,
  getMarkerSocketSpec,
} from './catalog.js';
import { smoothGrid } from './elevation.js';
import { getMarkerIconOutline } from './markerIcons.js';
import type {
  BuildingRoofShape,
  CityData,
  CityDetailKind,
  FabricationSettings,
  FrameSize,
  GeoBounds,
  NormalizedPoint,
  TerrainGrid,
  Tier1PreviewLayer,
  Tier1PreviewResponse,
} from './types.js';

export const MAX_PREVIEW_GRID = 112;

export interface UnifiedBuildResult {
  baseGeometry: THREE.BufferGeometry;
  waterGeometry: THREE.BufferGeometry;
  parksGeometry: THREE.BufferGeometry;
  detailsGeometry: THREE.BufferGeometry;
  roadsGeometry: THREE.BufferGeometry;
  buildingsGeometry: THREE.BufferGeometry;
  markersGeometry: THREE.BufferGeometry;
  allExportGeometries: THREE.BufferGeometry[];
  normalizedHeights: Float32Array;
  width: number;
  height: number;
  triangles: number;
  totalThicknessMm: number;
  waterCutoutCells: number;
}

function mergeNonIndexedGeometries(
  geometries: THREE.BufferGeometry[]
): THREE.BufferGeometry {
  if (geometries.length === 0) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    return empty;
  }

  const normalized: THREE.BufferGeometry[] = [];
  let totalVerts = 0;

  for (const g of geometries) {
    const nonIdx = g.index ? g.toNonIndexed() : g;
    const pos = nonIdx.getAttribute('position');
    if (pos && pos.count >= 3) {
      normalized.push(nonIdx);
      totalVerts += pos.count;
    }
  }

  const mergedPositions = new Float32Array(totalVerts * 3);
  const mergedShellIds = new Uint32Array(totalVerts);
  let posOffset = 0;
  let vertOffset = 0;
  let nextShellId = 0;

  for (const g of normalized) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const localShell = g.getAttribute('shellId') as THREE.BufferAttribute | undefined;
    mergedPositions.set(pos.array as Float32Array, posOffset);
    if (localShell) {
      let maxLocal = 0;
      for (let i = 0; i < pos.count; i++) {
        const val = Math.max(0, Math.round(localShell.getX(i)));
        mergedShellIds[vertOffset + i] = nextShellId + val;
        if (val > maxLocal) maxLocal = val;
      }
      nextShellId += maxLocal + 1;
    } else {
      mergedShellIds.fill(nextShellId, vertOffset, vertOffset + pos.count);
      nextShellId += 1;
    }
    posOffset += pos.count * 3;
    vertOffset += pos.count;
    if (!geometries.includes(g)) {
      g.dispose();
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(mergedPositions, 3));
  out.setAttribute('shellId', new THREE.BufferAttribute(mergedShellIds, 1));
  out.computeVertexNormals();
  return out;
}

function mergeColoredGeometries(
  items: Array<{ geom: THREE.BufferGeometry; colorHex: string }>
): THREE.BufferGeometry {
  if (items.length === 0) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    return empty;
  }

  const normalized: Array<{ g: THREE.BufferGeometry; owns: boolean; color: THREE.Color }> = [];
  let totalVerts = 0;

  for (const item of items) {
    const nonIdx = item.geom.index ? item.geom.toNonIndexed() : item.geom;
    const pos = nonIdx.getAttribute('position');
    if (pos && pos.count >= 3) {
      normalized.push({
        g: nonIdx,
        owns: nonIdx !== item.geom,
        color: new THREE.Color(item.colorHex),
      });
      totalVerts += pos.count;
    } else if (nonIdx !== item.geom) {
      nonIdx.dispose();
    }
  }

  if (totalVerts === 0) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    return empty;
  }

  const mergedPositions = new Float32Array(totalVerts * 3);
  const mergedColors = new Float32Array(totalVerts * 3);
  const mergedShellIds = new Uint32Array(totalVerts);
  let posOffset = 0;
  let vertOffset = 0;
  let nextShellId = 0;

  for (const entry of normalized) {
    const pos = entry.g.getAttribute('position') as THREE.BufferAttribute;
    const localShell = entry.g.getAttribute('shellId') as THREE.BufferAttribute | undefined;
    mergedPositions.set(pos.array as Float32Array, posOffset);
    const r = entry.color.r;
    const gCol = entry.color.g;
    const b = entry.color.b;
    let maxLocal = 0;
    for (let i = 0; i < pos.count; i++) {
      const ci = (vertOffset + i) * 3;
      mergedColors[ci] = r;
      mergedColors[ci + 1] = gCol;
      mergedColors[ci + 2] = b;
      if (localShell) {
        const val = Math.max(0, Math.round(localShell.getX(i)));
        mergedShellIds[vertOffset + i] = nextShellId + val;
        if (val > maxLocal) maxLocal = val;
      } else {
        mergedShellIds[vertOffset + i] = nextShellId;
      }
    }
    nextShellId += localShell ? maxLocal + 1 : 1;
    posOffset += pos.count * 3;
    vertOffset += pos.count;
    if (entry.owns) {
      entry.g.dispose();
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(mergedPositions, 3));
  out.setAttribute('color', new THREE.BufferAttribute(mergedColors, 3));
  out.setAttribute('shellId', new THREE.BufferAttribute(mergedShellIds, 1));
  out.computeVertexNormals();
  return out;
}

const DETAIL_HEIGHT_MM: Record<CityDetailKind, number> = {
  beach: 0.25,
  pool: 0.3,
  cemetery: 0.32,
  parking: 0.4,
  plaza: 0.45,
  pitch: 0.55,
  platform: 0.6,
  runway: 0.65,
  pier: 0.75,
  stadium: 0.95,
};

const DETAIL_COLOR_HEX: Record<CityDetailKind, string> = {
  beach: '#dfd0a8',
  pool: '#3db8e8',
  cemetery: '#8fa38b',
  parking: '#8d939b',
  plaza: '#cfc7b8',
  pitch: '#6fa856',
  platform: '#a5aab2',
  runway: '#696f77',
  pier: '#a8987e',
  stadium: '#b8865c',
};

function buildWatertightSkillionPrism(
  pts: THREE.Vector2[],
  holeRings: THREE.Vector2[][],
  zBottom: number,
  zTop: number,
  roofHMm: number,
  roofDirectionDeg?: number
): THREE.BufferGeometry | null {
  if (pts.length < 3) return null;
  const rad = ((roofDirectionDeg ?? 0) * Math.PI) / 180;
  // +X = East, +Y = North
  const dx = Math.sin(rad);
  const dy = Math.cos(rad);

  let minProj = Infinity;
  let maxProj = -Infinity;
  for (const p of pts) {
    const proj = p.x * dx + p.y * dy;
    if (proj < minProj) minProj = proj;
    if (proj > maxProj) maxProj = proj;
  }
  const span = maxProj - minProj;
  if (span < 1e-3) return null;

  const zEaves = Math.max(zBottom + 0.25, zTop - Math.max(0.25, roofHMm));
  const zAt = (p: THREE.Vector2): number => {
    const t = Math.max(0, Math.min(1, (p.x * dx + p.y * dy - minProj) / span));
    return zTop - t * (zTop - zEaves);
  };

  const faces = THREE.ShapeUtils.triangulateShape(pts, holeRings);
  if (faces.length === 0) return null;

  const all2d: THREE.Vector2[] = [...pts];
  for (const h of holeRings) {
    all2d.push(...h);
  }

  const tris: number[] = [];
  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    px: number, py: number, pz: number
  ) => {
    tris.push(ax, ay, az, bx, by, bz, px, py, pz);
  };

  for (const [raw0, raw1, raw2] of faces) {
    const a = all2d[raw0];
    let b = all2d[raw1];
    let c = all2d[raw2];
    const cross2d = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross2d) < 1e-9) continue;
    if (cross2d < 0) {
      const tmp = b;
      b = c;
      c = tmp;
    }
    // Top sloped cap (CCW, normal +Zish)
    pushTri(a.x, a.y, zAt(a), b.x, b.y, zAt(b), c.x, c.y, zAt(c));
    // Bottom flat cap (CW, normal -Z)
    pushTri(a.x, a.y, zBottom, c.x, c.y, zBottom, b.x, b.y, zBottom);
  }

  const emitRingWalls = (ring: THREE.Vector2[]) => {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      const za = zAt(a);
      const zb = zAt(b);
      pushTri(a.x, a.y, zBottom, b.x, b.y, zBottom, b.x, b.y, zb);
      pushTri(a.x, a.y, zBottom, b.x, b.y, zb, a.x, a.y, za);
    }
  };

  emitRingWalls(pts);
  for (const h of holeRings) {
    emitRingWalls(h);
  }

  if (tris.length < 36) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris), 3));
  geom.computeVertexNormals();
  return geom;
}

function buildWatertightRoofedPrism(
  pts: THREE.Vector2[],
  zBottom: number,
  zTop: number,
  roofShape: BuildingRoofShape,
  roofHMm?: number
): THREE.BufferGeometry | null {
  const n = pts.length;
  if (n < 3) return null;
  let cx = 0;
  let cy = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    cx += p.x;
    cy += p.y;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  cx /= n;
  cy /= n;

  // Strictly star-shaped check around centroid guarantees zero folded cap/roof faces
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const cross = (a.x - cx) * (b.y - cy) - (a.y - cy) * (b.x - cx);
    if (cross <= 1e-3) return null;
  }

  const wallDepth = Math.max(0.2, zTop - zBottom);
  const minSpan = Math.min(maxX - minX, maxY - minY);
  const hasExplicitRoofH = roofHMm !== undefined && roofHMm > 0.1;
  const effRoofH = hasExplicitRoofH
    ? Math.min(roofHMm, wallDepth * 0.92)
    : Math.max(0.8, Math.min(3.2, Math.min(minSpan * 0.35, wallDepth * 0.45)));
  const zWallTop = hasExplicitRoofH ? Math.max(zBottom + 0.25, zTop - effRoofH) : zTop;
  const roofPeakZ = zWallTop + effRoofH;

  const tris: number[] = [];
  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    px: number, py: number, pz: number
  ) => {
    tris.push(ax, ay, az, bx, by, bz, px, py, pz);
  };

  // Bottom cap (normal -Z, CW viewed from +Z)
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    pushTri(cx, cy, zBottom, b.x, b.y, zBottom, a.x, a.y, zBottom);
  }

  // Vertical side walls zBottom -> zWallTop (outward normal)
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    pushTri(a.x, a.y, zBottom, b.x, b.y, zBottom, b.x, b.y, zWallTop);
    pushTri(a.x, a.y, zBottom, b.x, b.y, zWallTop, a.x, a.y, zWallTop);
  }

  const makeScaledRing = (scale: number, z: number): Array<{ x: number; y: number; z: number }> =>
    pts.map((p) => ({
      x: cx + (p.x - cx) * scale,
      y: cy + (p.y - cy) * scale,
      z,
    }));

  const emitBand = (
    lower: Array<{ x: number; y: number; z: number }>,
    upper: Array<{ x: number; y: number; z: number }>
  ) => {
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const a0 = lower[i];
      const b0 = lower[next];
      const a1 = upper[i];
      const b1 = upper[next];
      pushTri(a0.x, a0.y, a0.z, b0.x, b0.y, b0.z, b1.x, b1.y, b1.z);
      pushTri(a0.x, a0.y, a0.z, b1.x, b1.y, b1.z, a1.x, a1.y, a1.z);
    }
  };

  const baseRing = pts.map((p) => ({ x: p.x, y: p.y, z: zWallTop }));
  if (roofShape === 'dome' || roofShape === 'onion' || roofShape === 'round') {
    const r1 = makeScaledRing(0.78, zWallTop + effRoofH * 0.52);
    const r2 = makeScaledRing(0.44, zWallTop + effRoofH * 0.86);
    emitBand(baseRing, r1);
    emitBand(r1, r2);
    for (let i = 0; i < n; i++) {
      const a = r2[i];
      const b = r2[(i + 1) % n];
      pushTri(a.x, a.y, a.z, b.x, b.y, b.z, cx, cy, roofPeakZ);
    }
  } else if (roofShape === 'mansard') {
    const topRing = makeScaledRing(0.68, zWallTop + effRoofH * 0.72);
    emitBand(baseRing, topRing);
    for (let i = 0; i < n; i++) {
      const a = topRing[i];
      const b = topRing[(i + 1) % n];
      pushTri(a.x, a.y, a.z, b.x, b.y, b.z, cx, cy, topRing[0].z);
    }
  } else if (
    roofShape === 'gabled' ||
    roofShape === 'hipped' ||
    roofShape === 'half_hipped' ||
    roofShape === 'saltbox'
  ) {
    // Find principal elongation axis via covariance
    let cxx = 0;
    let cyy = 0;
    let cxy = 0;
    for (const p of pts) {
      const dx = p.x - cx;
      const dy = p.y - cy;
      cxx += dx * dx;
      cyy += dy * dy;
      cxy += dx * dy;
    }
    const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    const vx = -uy;
    const vy = ux;
    const ridgeRing = pts.map((p) => {
      const dx = p.x - cx;
      const dy = p.y - cy;
      const pu = (dx * ux + dy * uy) * 0.72;
      const pv = (dx * vx + dy * vy) * 0.14;
      return {
        x: cx + pu * ux + pv * vx,
        y: cy + pu * uy + pv * vy,
        z: roofPeakZ,
      };
    });
    emitBand(baseRing, ridgeRing);
    for (let i = 0; i < n; i++) {
      const a = ridgeRing[i];
      const b = ridgeRing[(i + 1) % n];
      pushTri(a.x, a.y, a.z, b.x, b.y, b.z, cx, cy, roofPeakZ);
    }
  } else {
    // pyramidal / conical
    for (let i = 0; i < n; i++) {
      const a = baseRing[i];
      const b = baseRing[(i + 1) % n];
      pushTri(a.x, a.y, a.z, b.x, b.y, b.z, cx, cy, roofPeakZ);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tris), 3));
  geom.computeVertexNormals();
  return geom;
}

function signedAreaVec2(pts: THREE.Vector2[]): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2;
}

function pointInVec2Ring(pt: THREE.Vector2, ring: THREE.Vector2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    const hit = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function createPolygonPrism(
  polygon: NormalizedPoint[],
  widthMm: number,
  heightMm: number,
  zBottom: number,
  depth: number,
  holes?: NormalizedPoint[][],
  roofShape?: BuildingRoofShape,
  roofHeightMm?: number,
  roofDirectionDeg?: number
): THREE.BufferGeometry | null {
  if (polygon.length < 3 || depth <= 0.05) return null;

  const toCleanVec2 = (ring: NormalizedPoint[]): THREE.Vector2[] => {
    const out: THREE.Vector2[] = [];
    for (const p of ring) {
      const x = (p.x - 0.5) * widthMm;
      const y = (0.5 - p.y) * heightMm;
      const prev = out[out.length - 1];
      if (!prev || Math.hypot(prev.x - x, prev.y - y) > 0.08) {
        out.push(new THREE.Vector2(x, y));
      }
    }
    if (out.length >= 2 && out[0].distanceTo(out[out.length - 1]) < 0.08) {
      out.pop();
    }
    // Remove consecutive collinear vertices that can trigger degenerate earcut/side walls
    let changed = true;
    while (changed && out.length >= 3) {
      changed = false;
      const next: THREE.Vector2[] = [];
      for (let i = 0; i < out.length; i++) {
        const a = out[(i + out.length - 1) % out.length];
        const b = out[i];
        const c = out[(i + 1) % out.length];
        const abx = b.x - a.x;
        const aby = b.y - a.y;
        const bcx = c.x - b.x;
        const bcy = c.y - b.y;
        const cross = Math.abs(abx * bcy - aby * bcx);
        const lenProd = Math.hypot(abx, aby) * Math.hypot(bcx, bcy);
        if (lenProd < 1e-8 || cross < 2e-3 * lenProd) {
          changed = true;
          continue;
        }
        next.push(b);
      }
      if (changed) {
        out.length = 0;
        out.push(...next);
      }
    }
    return out;
  };

  const isPrismWatertight = (geom: THREE.BufferGeometry): boolean => {
    const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos || pos.count < 12) return false;
    const arr = pos.array as ArrayLike<number>;
    const edgeCounts = new Map<string, number>();
    const q = (v: number) => Math.round(v * 1000);
    const vk = (x: number, y: number, z: number) => `${q(x)},${q(y)},${q(z)}`;
    for (let t = 0; t < Math.floor(pos.count / 3); t++) {
      const i = t * 9;
      const a = vk(arr[i], arr[i + 1], arr[i + 2]);
      const b = vk(arr[i + 3], arr[i + 4], arr[i + 5]);
      const c = vk(arr[i + 6], arr[i + 7], arr[i + 8]);
      if (a === b || b === c || a === c) continue;
      for (const [u, v] of [
        [a, b],
        [b, c],
        [c, a],
      ]) {
        const uk = u < v ? `${u}|${v}` : `${v}|${u}`;
        edgeCounts.set(uk, (edgeCounts.get(uk) ?? 0) + 1);
      }
    }
    if (edgeCounts.size === 0) return false;
    for (const cnt of edgeCounts.values()) {
      if (cnt !== 2) return false;
    }
    return true;
  };

  const pts = toCleanVec2(polygon);
  if (pts.length < 3) return null;

  let area2 = signedAreaVec2(pts);
  if (Math.abs(area2) < 0.1) return null;
  if (area2 < 0) {
    pts.reverse();
    area2 = -area2;
  }

  const validHoles: THREE.Vector2[][] = [];
  if (holes && holes.length > 0) {
    for (const holeRing of holes) {
      const holePts = toCleanVec2(holeRing);
      if (holePts.length < 3) continue;
      const holeArea2 = signedAreaVec2(holePts);
      if (Math.abs(holeArea2) < 0.1) continue;
      if (holeArea2 > 0) holePts.reverse();
      if (holePts.every((hp) => pointInVec2Ring(hp, pts))) {
        validHoles.push(holePts);
      }
    }
  }

  const extrudeWithHoles = (withHoles: boolean): THREE.BufferGeometry => {
    const shape = new THREE.Shape(pts);
    if (withHoles && validHoles.length > 0) {
      for (const holePts of validHoles) {
        shape.holes.push(new THREE.Path(holePts));
      }
    }
    return new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: false,
      curveSegments: 1,
    });
  };

  if (roofShape === 'skillion') {
    const skillion = buildWatertightSkillionPrism(
      pts,
      validHoles,
      zBottom,
      zBottom + depth,
      roofHeightMm ?? depth * 0.5,
      roofDirectionDeg
    );
    if (skillion) {
      if (isPrismWatertight(skillion)) {
        return skillion;
      }
      skillion.dispose();
    }
  } else if (roofShape && roofShape !== 'flat' && validHoles.length === 0) {
    const roofed = buildWatertightRoofedPrism(
      pts,
      zBottom,
      zBottom + depth,
      roofShape,
      roofHeightMm
    );
    if (roofed) {
      if (isPrismWatertight(roofed)) {
        return roofed;
      }
      roofed.dispose();
    }
  }

  let geom = extrudeWithHoles(true);
  if (!isPrismWatertight(geom)) {
    geom.dispose();
    if (holes && holes.length > 0) {
      geom = extrudeWithHoles(false);
      if (!isPrismWatertight(geom)) {
        geom.dispose();
        return null;
      }
    } else {
      return null;
    }
  }
  geom.translate(0, 0, zBottom);
  return geom;
}

function buildTerrainConformingPrism(
  polygon: NormalizedPoint[],
  widthMm: number,
  heightMm: number,
  sampleZ: (nx: number, ny: number) => number,
  heightAboveMm: number,
  zBottomFn: (nx: number, ny: number) => number,
  holes?: NormalizedPoint[][],
  maxEdgeMm = 4.0,
  maxTris = 900
): THREE.BufferGeometry | null {
  if (polygon.length < 3) return null;

  const toCleanVec2 = (ring: NormalizedPoint[]): THREE.Vector2[] => {
    const out: THREE.Vector2[] = [];
    for (const p of ring) {
      const x = (p.x - 0.5) * widthMm;
      const y = (0.5 - p.y) * heightMm;
      const prev = out[out.length - 1];
      if (!prev || Math.hypot(prev.x - x, prev.y - y) > 0.08) {
        out.push(new THREE.Vector2(x, y));
      }
    }
    if (out.length >= 2 && out[0].distanceTo(out[out.length - 1]) < 0.08) {
      out.pop();
    }
    let changed = true;
    while (changed && out.length >= 3) {
      changed = false;
      const next: THREE.Vector2[] = [];
      for (let i = 0; i < out.length; i++) {
        const a = out[(i + out.length - 1) % out.length];
        const b = out[i];
        const c = out[(i + 1) % out.length];
        const abx = b.x - a.x;
        const aby = b.y - a.y;
        const bcx = c.x - b.x;
        const bcy = c.y - b.y;
        const cross = Math.abs(abx * bcy - aby * bcx);
        const lenProd = Math.hypot(abx, aby) * Math.hypot(bcx, bcy);
        if (lenProd < 1e-8 || cross < 2e-3 * lenProd) {
          changed = true;
          continue;
        }
        next.push(b);
      }
      if (changed) {
        out.length = 0;
        out.push(...next);
      }
    }
    return out;
  };

  const pts = toCleanVec2(polygon);
  if (pts.length < 3) return null;
  let area2 = signedAreaVec2(pts);
  if (Math.abs(area2) < 0.1) return null;
  if (area2 < 0) {
    pts.reverse();
    area2 = -area2;
  }

  const validHoles: THREE.Vector2[][] = [];
  if (holes && holes.length > 0) {
    for (const holeRing of holes) {
      const holePts = toCleanVec2(holeRing);
      if (holePts.length < 3) continue;
      const holeArea2 = signedAreaVec2(holePts);
      if (Math.abs(holeArea2) < 0.1) continue;
      if (holeArea2 > 0) holePts.reverse();
      if (holePts.every((hp) => pointInVec2Ring(hp, pts))) {
        validHoles.push(holePts);
      }
    }
  }

  const faces = THREE.ShapeUtils.triangulateShape(pts, validHoles);
  if (faces.length === 0) return null;

  const all2d: THREE.Vector2[] = [...pts];
  for (const h of validHoles) {
    all2d.push(...h);
  }

  const verts: Array<{ x: number; y: number }> = [];
  const vertMap = new Map<string, number>();
  const getOrAddVert = (x: number, y: number): number => {
    const k = `${Math.round(x * 10000)},${Math.round(y * 10000)}`;
    const existing = vertMap.get(k);
    if (existing !== undefined) return existing;
    const id = verts.length;
    verts.push({ x, y });
    vertMap.set(k, id);
    return id;
  };

  let tris: Array<[number, number, number]> = [];
  for (const [r0, r1, r2] of faces) {
    const a = all2d[r0];
    const b = all2d[r1];
    const c = all2d[r2];
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    if (Math.abs(cross) <= 1e-8) continue;
    const ia = getOrAddVert(a.x, a.y);
    let ib = getOrAddVert(b.x, b.y);
    let ic = getOrAddVert(c.x, c.y);
    if (ia === ib || ib === ic || ic === ia) continue;
    if (cross < 0) {
      const tmp = ib;
      ib = ic;
      ic = tmp;
    }
    tris.push([ia, ib, ic]);
  }
  if (tris.length === 0) return null;

  const edgeTooLong = (u: number, v: number): boolean => {
    const dx = verts[v].x - verts[u].x;
    const dy = verts[v].y - verts[u].y;
    return dx * dx + dy * dy > maxEdgeMm * maxEdgeMm;
  };

  // Up to 4 full conformal edge-split passes — NEVER break mid-pass so adjacent triangles never form T-junctions
  for (let pass = 0; pass < 4; pass++) {
    if (tris.length >= maxTris) break;
    const midCache = new Map<string, number>();
    const getMid = (u: number, v: number): number => {
      const key = u < v ? `${u}|${v}` : `${v}|${u}`;
      const existing = midCache.get(key);
      if (existing !== undefined) return existing;
      const mx = (verts[u].x + verts[v].x) * 0.5;
      const my = (verts[u].y + verts[v].y) * 0.5;
      const id = getOrAddVert(mx, my);
      midCache.set(key, id);
      return id;
    };

    const nextTris: Array<[number, number, number]> = [];
    let didSplit = false;
    for (let i = 0; i < tris.length; i++) {
      const [a, b, c] = tris[i];
      const s0 = edgeTooLong(a, b);
      const s1 = edgeTooLong(b, c);
      const s2 = edgeTooLong(c, a);
      const count = (s0 ? 1 : 0) + (s1 ? 1 : 0) + (s2 ? 1 : 0);
      if (count === 0) {
        nextTris.push([a, b, c]);
      } else if (count === 1) {
        didSplit = true;
        let p0 = a;
        let p1 = b;
        let p2 = c;
        if (s1) {
          p0 = b;
          p1 = c;
          p2 = a;
        } else if (s2) {
          p0 = c;
          p1 = a;
          p2 = b;
        }
        const m = getMid(p0, p1);
        nextTris.push([p0, m, p2], [m, p1, p2]);
      } else if (count === 2) {
        didSplit = true;
        let p0 = a;
        let p1 = b;
        let p2 = c;
        // Rotate so unsplit edge is (p2, p0)
        if (!s0) {
          p0 = b;
          p1 = c;
          p2 = a;
        } else if (!s1) {
          p0 = c;
          p1 = a;
          p2 = b;
        }
        const m0 = getMid(p0, p1);
        const m1 = getMid(p1, p2);
        nextTris.push([p0, m0, p2], [m0, p1, m1], [m0, m1, p2]);
      } else {
        didSplit = true;
        const m0 = getMid(a, b);
        const m1 = getMid(b, c);
        const m2 = getMid(c, a);
        nextTris.push([a, m0, m2], [m0, b, m1], [m2, m1, c], [m0, m1, m2]);
      }
    }
    tris = nextTris;
    if (!didSplit) break;
  }

  const zTop = new Float32Array(verts.length);
  const zBot = new Float32Array(verts.length);
  for (let i = 0; i < verts.length; i++) {
    const nx = verts[i].x / widthMm + 0.5;
    const ny = 0.5 - verts[i].y / heightMm;
    const top = sampleZ(nx, ny) + heightAboveMm;
    zTop[i] = top;
    zBot[i] = Math.min(top - 0.25, zBottomFn(nx, ny));
  }

  const dirSet = new Set<string>();
  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i];
    dirSet.add(`${a}->${b}`);
    dirSet.add(`${b}->${c}`);
    dirSet.add(`${c}->${a}`);
  }

  const outTris: number[] = [];
  const pushTri = (
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number
  ) => {
    outTris.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  };

  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i];
    const va = verts[a];
    const vb = verts[b];
    const vc = verts[c];
    pushTri(va.x, va.y, zTop[a], vb.x, vb.y, zTop[b], vc.x, vc.y, zTop[c]);
    pushTri(va.x, va.y, zBot[a], vc.x, vc.y, zBot[c], vb.x, vb.y, zBot[b]);
  }

  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i];
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      if (!dirSet.has(`${v}->${u}`)) {
        const vu = verts[u];
        const vv = verts[v];
        pushTri(vu.x, vu.y, zBot[u], vv.x, vv.y, zBot[v], vv.x, vv.y, zTop[v]);
        pushTri(vu.x, vu.y, zBot[u], vv.x, vv.y, zTop[v], vu.x, vu.y, zTop[u]);
      }
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(outTris), 3));
  geom.computeVertexNormals();

  // Verify watertightness before returning
  const pos = geom.getAttribute('position') as THREE.BufferAttribute;
  const arr = pos.array as ArrayLike<number>;
  const edgeCounts = new Map<string, number>();
  const q = (v: number) => Math.round(v * 1000);
  const vk = (x: number, y: number, z: number) => `${q(x)},${q(y)},${q(z)}`;
  for (let t = 0; t < Math.floor(pos.count / 3); t++) {
    const i = t * 9;
    const a = vk(arr[i], arr[i + 1], arr[i + 2]);
    const b = vk(arr[i + 3], arr[i + 4], arr[i + 5]);
    const c = vk(arr[i + 6], arr[i + 7], arr[i + 8]);
    if (a === b || b === c || a === c) continue;
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const uk = u < v ? `${u}|${v}` : `${v}|${u}`;
      edgeCounts.set(uk, (edgeCounts.get(uk) ?? 0) + 1);
    }
  }
  if (edgeCounts.size === 0) {
    geom.dispose();
    return null;
  }
  for (const cnt of edgeCounts.values()) {
    if (cnt !== 2) {
      geom.dispose();
      return null;
    }
  }
  return geom;
}

interface PolyBBox {
  poly: NormalizedPoint[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function toPolyBBox(poly: NormalizedPoint[]): PolyBBox {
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
  return { poly, minX, maxX, minY, maxY };
}

function pointInPolyBBox(x: number, y: number, pb: PolyBBox): boolean {
  if (x < pb.minX || x > pb.maxX || y < pb.minY || y > pb.maxY) return false;
  const poly = pb.poly;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToSegSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

const ELEV_STOPS: Array<{ t: number; c: THREE.Color }> = [
  { t: 0.0, c: new THREE.Color('#7aa367') },
  { t: 0.25, c: new THREE.Color('#5f8c4f') },
  { t: 0.52, c: new THREE.Color('#8a8659') },
  { t: 0.72, c: new THREE.Color('#877f76') },
  { t: 0.87, c: new THREE.Color('#b6b8ba') },
  { t: 1.0, c: new THREE.Color('#f2f5f8') },
];

const COLOR_GREENERY = new THREE.Color('#5a8f54');
const COLOR_URBAN_BASE = new THREE.Color('#d4d3ce');

function sampleHypsometricColor(norm: number, out: THREE.Color): void {
  const t = Math.max(0, Math.min(1, norm));
  for (let i = 0; i < ELEV_STOPS.length - 1; i++) {
    const a = ELEV_STOPS[i];
    const b = ELEV_STOPS[i + 1];
    if (t >= a.t && t <= b.t) {
      const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
      out.copy(a.c).lerp(b.c, f);
      return;
    }
  }
  out.copy(ELEV_STOPS[ELEV_STOPS.length - 1].c);
}

function createSlopedRoadRibbon(
  points: NormalizedPoint[],
  widthMm: number,
  heightMm: number,
  roadWidthMm: number,
  sampleZ: (nx: number, ny: number) => number,
  heightAboveMm: number,
  sinkBelowMm = 0.5,
  sampleBotZ?: (nx: number, ny: number) => number,
  skipSegment?: (ax: number, ay: number, bx: number, by: number) => boolean,
  subdivideMaxMm = 0
): THREE.BufferGeometry | null {
  if (points.length < 2) return null;
  let workPoints = points;
  if (subdivideMaxMm > 0) {
    const sub: NormalizedPoint[] = [points[0]];
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const lenMm = Math.hypot((p1.x - p0.x) * widthMm, (p1.y - p0.y) * heightMm);
      if (lenMm > subdivideMaxMm) {
        const steps = Math.min(64, Math.ceil(lenMm / subdivideMaxMm));
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          sub.push({
            x: p0.x + (p1.x - p0.x) * t,
            y: p0.y + (p1.y - p0.y) * t,
          });
        }
      }
      sub.push(p1);
    }
    workPoints = sub;
  }

  const halfW = roadWidthMm / 2;
  const botSink = Math.max(sinkBelowMm, 0.65);
  const segTris: number[] = [];
  const segShellIds: number[] = [];
  const localSeenSegs = new Set<string>();
  let nextSegShell = 0;

  const pushTri = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    sid: number
  ) => {
    segTris.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    segShellIds.push(sid, sid, sid);
  };

  for (let i = 0; i < workPoints.length - 1; i++) {
    const p0 = workPoints[i];
    const p1 = workPoints[i + 1];
    const ax = (p0.x - 0.5) * widthMm;
    const ay = (0.5 - p0.y) * heightMm;
    const bx = (p1.x - 0.5) * widthMm;
    const by = (0.5 - p1.y) * heightMm;
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    if (len < 0.2) continue;
    const ka = `${Math.round(ax * 20)},${Math.round(ay * 20)}`;
    const kb = `${Math.round(bx * 20)},${Math.round(by * 20)}`;
    const segKey = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    if (localSeenSegs.has(segKey)) continue;
    localSeenSegs.add(segKey);
    if (skipSegment && skipSegment(ax, ay, bx, by)) continue;

    const nx = (-dy / len) * halfW;
    const ny = (dx / len) * halfW;
    const ex = (dx / len) * (halfW * 0.35);
    const ey = (dy / len) * (halfW * 0.35);

    const aLx = ax - ex + nx;
    const aLy = ay - ey + ny;
    const aRx = ax - ex - nx;
    const aRy = ay - ey - ny;
    const bLx = bx + ex + nx;
    const bLy = by + ey + ny;
    const bRx = bx + ex - nx;
    const bRy = by + ey - ny;

    const zaC = sampleZ(p0.x, p0.y);
    const zaL = sampleZ(aLx / widthMm + 0.5, 0.5 - aLy / heightMm);
    const zaR = sampleZ(aRx / widthMm + 0.5, 0.5 - aRy / heightMm);
    const zbC = sampleZ(p1.x, p1.y);
    const zbL = sampleZ(bLx / widthMm + 0.5, 0.5 - bLy / heightMm);
    const zbR = sampleZ(bRx / widthMm + 0.5, 0.5 - bRy / heightMm);
    const midX = (p0.x + p1.x) * 0.5;
    const midY = (p0.y + p1.y) * 0.5;
    const zMid = sampleZ(midX, midY);

    const zaTop = Math.max(zaC, zaL, zaR, zMid) + heightAboveMm;
    const zbTop = Math.max(zbC, zbL, zbR, zMid) + heightAboveMm;
    const zaMin = Math.min(zaC, zaL, zaR);
    const zbMin = Math.min(zbC, zbL, zbR);
    const midBot = sampleBotZ ? sampleBotZ(midX, midY) : -1;
    const zaBot =
      sampleBotZ
        ? midBot > 0
          ? Math.max(0.25, zaMin - botSink)
          : midBot
        : Math.max(0.05, zaMin - botSink);
    const zbBot =
      sampleBotZ
        ? midBot > 0
          ? Math.max(0.25, zbMin - botSink)
          : midBot
        : Math.max(0.05, zbMin - botSink);
    const sid = nextSegShell++;

    pushTri(aLx, aLy, zaTop, aRx, aRy, zaTop, bRx, bRy, zbTop, sid);
    pushTri(aLx, aLy, zaTop, bRx, bRy, zbTop, bLx, bLy, zbTop, sid);
    pushTri(aLx, aLy, zaBot, bRx, bRy, zbBot, aRx, aRy, zaBot, sid);
    pushTri(aLx, aLy, zaBot, bLx, bLy, zbBot, bRx, bRy, zbBot, sid);
    pushTri(aLx, aLy, zaTop, bLx, bLy, zbTop, bLx, bLy, zbBot, sid);
    pushTri(aLx, aLy, zaTop, bLx, bLy, zbBot, aLx, aLy, zaBot, sid);
    pushTri(aRx, aRy, zaTop, aRx, aRy, zaBot, bRx, bRy, zbBot, sid);
    pushTri(aRx, aRy, zaTop, bRx, bRy, zbBot, bRx, bRy, zbTop, sid);
    pushTri(aLx, aLy, zaTop, aLx, aLy, zaBot, aRx, aRy, zaBot, sid);
    pushTri(aLx, aLy, zaTop, aRx, aRy, zaBot, aRx, aRy, zaTop, sid);
    pushTri(bLx, bLy, zbTop, bRx, bRy, zbBot, bLx, bLy, zbBot, sid);
    pushTri(bLx, bLy, zbTop, bRx, bRy, zbTop, bRx, bRy, zbBot, sid);
  }

  if (segTris.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(segTris), 3));
  geom.setAttribute('shellId', new THREE.BufferAttribute(new Uint32Array(segShellIds), 1));
  geom.computeVertexNormals();
  return geom;
}

function downsampleTerrainGrid(grid: TerrainGrid, maxLongestSide: number): TerrainGrid {
  const longest = Math.max(grid.width, grid.height);
  if (longest <= maxLongestSide) return grid;

  const scale = maxLongestSide / longest;
  const targetW = Math.max(16, Math.round(grid.width * scale));
  const targetH = Math.max(16, Math.round(grid.height * scale));
  const out = new Float32Array(targetW * targetH);
  let minE = Infinity;
  let maxE = -Infinity;

  for (let r = 0; r < targetH; r++) {
    const sy = (r / (targetH - 1)) * (grid.height - 1);
    const y0 = Math.floor(sy);
    const y1 = Math.min(grid.height - 1, y0 + 1);
    const fy = sy - y0;
    for (let c = 0; c < targetW; c++) {
      const sx = (c / (targetW - 1)) * (grid.width - 1);
      const x0 = Math.floor(sx);
      const x1 = Math.min(grid.width - 1, x0 + 1);
      const fx = sx - x0;

      const v00 = grid.elevations[y0 * grid.width + x0];
      const v10 = grid.elevations[y0 * grid.width + x1];
      const v01 = grid.elevations[y1 * grid.width + x0];
      const v11 = grid.elevations[y1 * grid.width + x1];
      const v =
        v00 * (1 - fx) * (1 - fy) +
        v10 * fx * (1 - fy) +
        v01 * (1 - fx) * fy +
        v11 * fx * fy;
      out[r * targetW + c] = v;
      if (v < minE) minE = v;
      if (v > maxE) maxE = v;
    }
  }

  return {
    width: targetW,
    height: targetH,
    elevations: out,
    minElevation: minE,
    maxElevation: maxE,
    bounds: grid.bounds,
    source: grid.source,
  };
}

function buildUnifiedInternal(
  terrainGrid: TerrainGrid | null,
  cityData: CityData | null,
  frame: FrameSize,
  settings: FabricationSettings,
  openShell: boolean,
  bounds?: GeoBounds,
  multiPartMode = false
): UnifiedBuildResult {
  const widthMm = frame.innerWidthMm;
  const heightMm = frame.innerHeightMm;
  const baseMm = settings.baseThicknessMm;
  const hasElevation = Boolean(settings.layers.elevation && terrainGrid);

  const maxGrid = openShell ? MAX_PREVIEW_GRID : 120;
  const effectiveGrid =
    hasElevation && terrainGrid
      ? openShell
        ? downsampleTerrainGrid(terrainGrid, MAX_PREVIEW_GRID)
        : terrainGrid
      : null;

  const cols = effectiveGrid ? effectiveGrid.width : maxGrid;
  const rows = effectiveGrid
    ? effectiveGrid.height
    : Math.max(32, Math.round(maxGrid * (heightMm / widthMm)));

  const normalizedHeights = new Float32Array(cols * rows);
  const heightsZ = new Float32Array(cols * rows);
  let elevSpanM = 0;
  let actualMaxZ = baseMm;

  if (effectiveGrid) {
    const smoothed =
      settings.smoothing > 0
        ? smoothGrid(effectiveGrid.elevations, cols, rows, settings.smoothing)
        : effectiveGrid.elevations;

    let minE = Infinity;
    let maxE = -Infinity;
    for (let i = 0; i < smoothed.length; i++) {
      const v = smoothed[i];
      if (v < minE) minE = v;
      if (v > maxE) maxE = v;
    }
    elevSpanM = Math.max(0, maxE - minE);
    const span = Math.max(1, elevSpanM);

    const reliefScale = settings.layers.buildings
      ? Math.min(1, Math.max(0.22, elevSpanM / 120))
      : 1;
    const effectiveMaxReliefMm = settings.maxReliefHeightMm * reliefScale;

    for (let i = 0; i < smoothed.length; i++) {
      const rawNorm = (smoothed[i] - minE) / span;
      const exag = Math.min(
        1,
        Math.pow(rawNorm, 1 / Math.max(0.5, Math.sqrt(settings.exaggeration))) *
          (0.72 + 0.28 * Math.min(1, settings.exaggeration / 2.2))
      );
      const clamped = Math.max(
        0,
        Math.min(1, settings.exaggeration === 1 ? rawNorm : exag)
      );
      normalizedHeights[i] = clamped;
      const z = baseMm + clamped * effectiveMaxReliefMm;
      heightsZ[i] = z;
      if (z > actualMaxZ) actualMaxZ = z;
    }
  } else {
    heightsZ.fill(baseMm);
    normalizedHeights.fill(0);
  }

  const sampleZ = (nx: number, ny: number): number => {
    const cx = Math.max(0, Math.min(1, nx)) * (cols - 1);
    const cy = Math.max(0, Math.min(1, ny)) * (rows - 1);
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(cols - 1, x0 + 1);
    const y1 = Math.min(rows - 1, y0 + 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const z00 = heightsZ[y0 * cols + x0];
    const z10 = heightsZ[y0 * cols + x1];
    const z01 = heightsZ[y1 * cols + x0];
    const z11 = heightsZ[y1 * cols + x1];
    return (
      z00 * (1 - fx) * (1 - fy) +
      z10 * fx * (1 - fy) +
      z01 * (1 - fx) * fy +
      z11 * fx * fy
    );
  };

  const cellCols = cols - 1;
  const cellRows = rows - 1;
  const waterVertSdf = new Float32Array(cols * rows);
  waterVertSdf.fill(1);
  let waterCutoutCells = 0;

  const minDistSqToRing = (x: number, y: number, ring: NormalizedPoint[]): number => {
    let best = Infinity;
    const len = ring.length;
    for (let i = 0; i < len; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % len];
      const dSq = distToSegSq(x, y, a.x, a.y, b.x, b.y);
      if (dSq < best) best = dSq;
    }
    return best;
  };

  if (settings.layers.water && settings.waterCutout && cityData) {
    const waterBoxes = cityData.water.map((w) => ({
      outer: toPolyBBox(w.polygon),
      holes: (w.holes ?? []).map(toPolyBBox),
    }));
    const minCell = Math.max(1 / cellCols, 1 / cellRows) * 0.62;
    const lineSegs = (cityData.waterLines ?? []).flatMap((wl) => {
      const r = Math.max(
        minCell,
        wl.tier === 'river' ? 0.0085 : wl.tier === 'canal' ? 0.0065 : 0.005
      );
      const rSq = r * r;
      const out: Array<{
        ax: number;
        ay: number;
        bx: number;
        by: number;
        minX: number;
        maxX: number;
        minY: number;
        maxY: number;
        r: number;
        rSq: number;
      }> = [];
      for (let i = 0; i < wl.points.length - 1; i++) {
        const a = wl.points[i];
        const b = wl.points[i + 1];
        out.push({
          ax: a.x,
          ay: a.y,
          bx: b.x,
          by: b.y,
          minX: Math.min(a.x, b.x) - r,
          maxX: Math.max(a.x, b.x) + r,
          minY: Math.min(a.y, b.y) - r,
          maxY: Math.max(a.y, b.y) + r,
          r,
          rSq,
        });
      }
      return out;
    });

    if (waterBoxes.length > 0 || lineSegs.length > 0) {
      const inWater = new Uint8Array(cols * rows);
      for (let r = 0; r < rows; r++) {
        const ny = r / cellRows;
        for (let c = 0; c < cols; c++) {
          const nx = c / cellCols;
          const idx = r * cols + c;
          let hit = false;
          for (let i = 0; i < waterBoxes.length; i++) {
            const wb = waterBoxes[i];
            if (pointInPolyBBox(nx, ny, wb.outer)) {
              let inHole = false;
              for (let h = 0; h < wb.holes.length; h++) {
                if (pointInPolyBBox(nx, ny, wb.holes[h])) {
                  inHole = true;
                  break;
                }
              }
              if (!inHole) {
                hit = true;
                break;
              }
            }
          }
          if (!hit) {
            for (let i = 0; i < lineSegs.length; i++) {
              const s = lineSegs[i];
              if (
                nx >= s.minX &&
                nx <= s.maxX &&
                ny >= s.minY &&
                ny <= s.maxY &&
                distToSegSq(nx, ny, s.ax, s.ay, s.bx, s.by) <= s.rSq
              ) {
                hit = true;
                break;
              }
            }
          }
          if (hit) {
            inWater[idx] = 1;
            normalizedHeights[idx] = 0;
          }
        }
      }

      const isBoundaryVert = new Uint8Array(cols * rows);
      for (let r = 0; r < cellRows; r++) {
        for (let c = 0; c < cellCols; c++) {
          const tl = r * cols + c;
          const tr = tl + 1;
          const bl = tl + cols;
          const br = bl + 1;
          const sum = inWater[tl] + inWater[tr] + inWater[bl] + inWater[br];
          if (sum !== 0 && sum !== 4) {
            isBoundaryVert[tl] = 1;
            isBoundaryVert[tr] = 1;
            isBoundaryVert[bl] = 1;
            isBoundaryVert[br] = 1;
          }
        }
      }

      // Dilate by 1 ring so exact SDF & outward shoreline gradients remain smooth 2–3 cells from shore
      const isNearShore = new Uint8Array(isBoundaryVert);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          if (!isBoundaryVert[idx]) continue;
          if (r > 0) isNearShore[idx - cols] = 1;
          if (r + 1 < rows) isNearShore[idx + cols] = 1;
          if (c > 0) isNearShore[idx - 1] = 1;
          if (c + 1 < cols) isNearShore[idx + 1] = 1;
        }
      }

      const searchPad = 3.0 * Math.max(1 / cellCols, 1 / cellRows);
      for (let r = 0; r < rows; r++) {
        const ny = r / cellRows;
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          if (!isNearShore[idx]) {
            waterVertSdf[idx] = inWater[idx] ? -searchPad : searchPad;
            continue;
          }
          const nx = c / cellCols;
          if (inWater[idx] === 1) {
            let minSdf = Infinity;
            for (let i = 0; i < waterBoxes.length; i++) {
              const wb = waterBoxes[i];
              if (!pointInPolyBBox(nx, ny, wb.outer)) continue;
              let inHole = false;
              for (let h = 0; h < wb.holes.length; h++) {
                if (pointInPolyBBox(nx, ny, wb.holes[h])) {
                  inHole = true;
                  break;
                }
              }
              if (inHole) continue;
              let dSq = minDistSqToRing(nx, ny, wb.outer.poly);
              for (let h = 0; h < wb.holes.length; h++) {
                const hdSq = minDistSqToRing(nx, ny, wb.holes[h].poly);
                if (hdSq < dSq) dSq = hdSq;
              }
              const sdf = -Math.sqrt(dSq);
              if (sdf < minSdf) minSdf = sdf;
            }
            for (let i = 0; i < lineSegs.length; i++) {
              const s = lineSegs[i];
              if (nx < s.minX || nx > s.maxX || ny < s.minY || ny > s.maxY) continue;
              const dSq = distToSegSq(nx, ny, s.ax, s.ay, s.bx, s.by);
              if (dSq <= s.rSq) {
                const sdf = Math.sqrt(dSq) - s.r;
                if (sdf < minSdf) minSdf = sdf;
              }
            }
            waterVertSdf[idx] = Number.isFinite(minSdf) ? Math.min(-1e-5, minSdf) : -1e-5;
          } else {
            let minSdf = searchPad;
            for (let i = 0; i < waterBoxes.length; i++) {
              const wb = waterBoxes[i];
              if (
                nx < wb.outer.minX - searchPad ||
                nx > wb.outer.maxX + searchPad ||
                ny < wb.outer.minY - searchPad ||
                ny > wb.outer.maxY + searchPad
              ) {
                continue;
              }
              let dSq = minDistSqToRing(nx, ny, wb.outer.poly);
              for (let h = 0; h < wb.holes.length; h++) {
                const hdSq = minDistSqToRing(nx, ny, wb.holes[h].poly);
                if (hdSq < dSq) dSq = hdSq;
              }
              const sdf = Math.sqrt(dSq);
              if (sdf < minSdf) minSdf = sdf;
            }
            for (let i = 0; i < lineSegs.length; i++) {
              const s = lineSegs[i];
              if (
                nx < s.minX - searchPad ||
                nx > s.maxX + searchPad ||
                ny < s.minY - searchPad ||
                ny > s.maxY + searchPad
              ) {
                continue;
              }
              const dSq = distToSegSq(nx, ny, s.ax, s.ay, s.bx, s.by);
              const sdf = Math.sqrt(dSq) - s.r;
              if (sdf < minSdf) minSdf = sdf;
            }
            waterVertSdf[idx] = Math.max(1e-5, minSdf);
          }
        }
      }
    }
  }

  const sampleWaterSdf = (nx: number, ny: number): number => {
    const cx = Math.max(0, Math.min(1, nx)) * cellCols;
    const cy = Math.max(0, Math.min(1, ny)) * cellRows;
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(cellCols, x0 + 1);
    const y1 = Math.min(cellRows, y0 + 1);
    const fx = cx - x0;
    const fy = cy - y0;
    const s00 = waterVertSdf[y0 * cols + x0];
    const s10 = waterVertSdf[y0 * cols + x1];
    const s01 = waterVertSdf[y1 * cols + x0];
    const s11 = waterVertSdf[y1 * cols + x1];
    return (
      s00 * (1 - fx) * (1 - fy) +
      s10 * fx * (1 - fy) +
      s01 * (1 - fx) * fy +
      s11 * fx * fy
    );
  };

  const sampleWaterGrad = (
    nx: number,
    ny: number
  ): { gx: number; gy: number; mag: number } => {
    const h = 0.5 / Math.max(cellCols, cellRows);
    const dx = sampleWaterSdf(nx + h, ny) - sampleWaterSdf(nx - h, ny);
    const dy = sampleWaterSdf(nx, ny + h) - sampleWaterSdf(nx, ny - h);
    const mag = Math.hypot(dx, dy);
    if (mag < 1e-8) return { gx: 0, gy: 0, mag: 0 };
    return { gx: dx / mag, gy: dy / mag, mag };
  };

  /**
   * Option A: keeps roads 100% continuous without chopping.
   * - Short bank-to-bank crossings (opposite bank normals) stay straight as implicit bridges.
   * - Riverside segments hugging one bank are nudged smoothly onto dry land along ∇waterVertSdf.
   */
  const resolveRoadOverWater = (
    points: NormalizedPoint[],
    landMargin: number
  ): NormalizedPoint[] => {
    if (points.length < 2) return points;
    const maxStep = 0.5 / Math.max(cellCols, cellRows);

    let touchesWater = false;
    for (let i = 0; i < points.length - 1 && !touchesWater; i++) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(p1.x - p0.x, p1.y - p0.y) / maxStep));
      for (let k = 0; k <= n; k++) {
        const u = k / n;
        if (
          sampleWaterSdf(
            p0.x + (p1.x - p0.x) * u,
            p0.y + (p1.y - p0.y) * u
          ) < landMargin
        ) {
          touchesWater = true;
          break;
        }
      }
    }
    if (!touchesWater) return points;

    // Subdivide only segments that touch water so dry portions stay lightweight
    const pts: NormalizedPoint[] = [{ x: points[0].x, y: points[0].y }];
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i];
      const p1 = points[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(p1.x - p0.x, p1.y - p0.y) / maxStep));
      let segWet = false;
      for (let k = 0; k <= n; k++) {
        const u = k / n;
        if (
          sampleWaterSdf(
            p0.x + (p1.x - p0.x) * u,
            p0.y + (p1.y - p0.y) * u
          ) < landMargin
        ) {
          segWet = true;
          break;
        }
      }
      if (!segWet) {
        pts.push({ x: p1.x, y: p1.y });
      } else {
        for (let k = 1; k <= n; k++) {
          const u = k / n;
          pts.push({
            x: p0.x + (p1.x - p0.x) * u,
            y: p0.y + (p1.y - p0.y) * u,
          });
        }
      }
    }

    // Identify maximal contiguous wet runs and resolve each independently
    let idx = 0;
    while (idx < pts.length) {
      if (sampleWaterSdf(pts[idx].x, pts[idx].y) >= landMargin) {
        idx++;
        continue;
      }
      const startIdx = idx;
      while (idx + 1 < pts.length && sampleWaterSdf(pts[idx + 1].x, pts[idx + 1].y) < landMargin) {
        idx++;
      }
      const endIdx = idx;
      idx++;

      const hasEntryBank = startIdx > 0;
      const hasExitBank = endIdx < pts.length - 1;
      const entryGrad = sampleWaterGrad(pts[startIdx].x, pts[startIdx].y);
      const exitGrad = sampleWaterGrad(pts[endIdx].x, pts[endIdx].y);

      const pathStart = Math.max(0, startIdx - 1);
      const pathEnd = Math.min(pts.length - 1, endIdx + 1);
      let wetPathLen = 0;
      for (let k = pathStart; k < pathEnd; k++) {
        wetPathLen += Math.hypot(pts[k + 1].x - pts[k].x, pts[k + 1].y - pts[k].y);
      }
      const chordLen = Math.hypot(
        pts[pathEnd].x - pts[pathStart].x,
        pts[pathEnd].y - pts[pathStart].y
      );

      // Implicit bridge: short straight crossing between two opposite riverbanks
      const isOppositeBanks =
        hasEntryBank &&
        hasExitBank &&
        entryGrad.mag > 1e-5 &&
        exitGrad.mag > 1e-5 &&
        entryGrad.gx * exitGrad.gx + entryGrad.gy * exitGrad.gy < -0.15;
      if (
        isOppositeBanks &&
        wetPathLen <= 0.18 &&
        chordLen / Math.max(1e-6, wetPathLen) >= 0.7
      ) {
        continue;
      }

      // Bank-hugger snap along outward SDF gradient (keeps consistent bank side)
      let pushDir: { x: number; y: number } | null = null;
      if (hasEntryBank && entryGrad.mag > 1e-5) {
        pushDir = { x: entryGrad.gx, y: entryGrad.gy };
      } else if (hasExitBank && exitGrad.mag > 1e-5) {
        pushDir = { x: exitGrad.gx, y: exitGrad.gy };
      }

      const projectOntoLand = (pt: NormalizedPoint, maxIters: number): NormalizedPoint => {
        let x = pt.x;
        let y = pt.y;
        for (let iter = 0; iter < maxIters; iter++) {
          const sdf = sampleWaterSdf(x, y);
          if (sdf >= landMargin) break;
          const g = sampleWaterGrad(x, y);
          if (
            g.mag > 1e-5 &&
            (!pushDir || g.gx * pushDir.x + g.gy * pushDir.y >= -0.35)
          ) {
            if (!pushDir) {
              pushDir = { x: g.gx, y: g.gy };
            } else {
              const bx = 0.35 * pushDir.x + 0.65 * g.gx;
              const by = 0.35 * pushDir.y + 0.65 * g.gy;
              const bLen = Math.hypot(bx, by);
              if (bLen > 1e-6) {
                pushDir = { x: bx / bLen, y: by / bLen };
              }
            }
          }
          if (!pushDir) break;
          const step = Math.min(maxStep * 1.6, Math.max(0.0008, landMargin - sdf + 0.0004));
          x = Math.max(0.002, Math.min(0.998, x + pushDir.x * step));
          y = Math.max(0.002, Math.min(0.998, y + pushDir.y * step));
        }
        return { x, y };
      };

      for (let k = startIdx; k <= endIdx; k++) {
        pts[k] = projectOntoLand(pts[k], 6);
      }

      // 2 gentle Laplacian smoothing passes across the snapped shoreline arc
      const sLo = Math.max(1, startIdx - 1);
      const sHi = Math.min(pts.length - 2, endIdx + 1);
      for (let pass = 0; pass < 2; pass++) {
        const snapshot = pts.slice(sLo - 1, sHi + 2);
        for (let k = sLo; k <= sHi; k++) {
          const prev = snapshot[k - sLo];
          const curr = snapshot[k - sLo + 1];
          const next = snapshot[k - sLo + 2];
          pts[k] = {
            x: 0.25 * prev.x + 0.5 * curr.x + 0.25 * next.x,
            y: 0.25 * prev.y + 0.5 * curr.y + 0.25 * next.y,
          };
        }
      }
      for (let k = sLo; k <= sHi; k++) {
        if (sampleWaterSdf(pts[k].x, pts[k].y) < landMargin) {
          pts[k] = projectOntoLand(pts[k], 2);
        }
      }
    }

    return pts;
  };

  const greenVertMask = new Uint8Array(cols * rows);
  if (settings.layers.greenery && cityData && cityData.parks.length > 0) {
    const parkBoxes = cityData.parks.map((p) => toPolyBBox(p.polygon));
    for (let r = 0; r < rows; r++) {
      const ny = r / (rows - 1);
      for (let c = 0; c < cols; c++) {
        const nx = c / (cols - 1);
        for (let i = 0; i < parkBoxes.length; i++) {
          if (pointInPolyBBox(nx, ny, parkBoxes[i])) {
            greenVertMask[r * cols + c] = 1;
            break;
          }
        }
      }
    }
  }

  const vertColorsR = new Float32Array(cols * rows);
  const vertColorsG = new Float32Array(cols * rows);
  const vertColorsB = new Float32Array(cols * rows);
  const tmpColor = new THREE.Color();
  // Scale hypsometric elevation color stop range by real altitude relief so flat towns
  // (e.g. Bela Crkva / Belgrade with ~20–80m span) never render alpine brown rock or snow-white peaks.
  // Only genuine mountains (elevSpanM >= 550–650m) reach rocky/snowy stops.
  const alpineScale = Math.min(1, Math.max(0.14, elevSpanM / 650));
  const urbanBlend =
    hasElevation && settings.layers.buildings && elevSpanM < 180
      ? 1 - elevSpanM / 180
      : 0;

  for (let i = 0; i < cols * rows; i++) {
    if (greenVertMask[i] === 1) {
      tmpColor.copy(COLOR_GREENERY);
    } else if (hasElevation) {
      sampleHypsometricColor(normalizedHeights[i] * alpineScale, tmpColor);
      if (urbanBlend > 0) {
        tmpColor.lerp(COLOR_URBAN_BASE, urbanBlend * 0.82);
      }
    } else {
      tmpColor.copy(COLOR_URBAN_BASE);
    }
    vertColorsR[i] = tmpColor.r;
    vertColorsG[i] = tmpColor.g;
    vertColorsB[i] = tmpColor.b;
  }

  const getX = (c: number) => (c / cellCols - 0.5) * widthMm;
  const getY = (r: number) => (0.5 - r / cellRows) * heightMm;

  const posOut: number[] = [];
  const colOut: number[] = [];
  const sideColor = new THREE.Color('#cfc9bc');
  const previewWaterLipZ = Math.max(0.3, baseMm * 0.12);

  const pushTriC = (
    ax: number,
    ay: number,
    az: number,
    ar: number,
    ag: number,
    ab: number,
    bx: number,
    by: number,
    bz: number,
    br: number,
    bg: number,
    bb: number,
    cx: number,
    cy: number,
    cz: number,
    cr: number,
    cg: number,
    cb: number
  ) => {
    posOut.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    colOut.push(ar, ag, ab, br, bg, bb, cr, cg, cb);
  };

  interface CellVert {
    x: number;
    y: number;
    z: number;
    r: number;
    g: number;
    b: number;
  }

  const makeVert = (idx: number, x: number, y: number): CellVert => ({
    x,
    y,
    z: heightsZ[idx],
    r: vertColorsR[idx],
    g: vertColorsG[idx],
    b: vertColorsB[idx],
  });

  const lerpVert = (a: CellVert, b: CellVert, sA: number, sB: number): CellVert => {
    const denom = sA - sB;
    const rawT = Math.abs(denom) > 1e-12 ? sA / denom : 0.5;
    const t = Math.max(0.03, Math.min(0.97, rawT));
    return {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
      r: a.r + (b.r - a.r) * t,
      g: a.g + (b.g - a.g) * t,
      b: a.b + (b.b - a.b) * t,
    };
  };

  const emitWall = (a: CellVert, b: CellVert, zFloor: number) => {
    pushTriC(
      a.x, a.y, a.z, sideColor.r, sideColor.g, sideColor.b,
      a.x, a.y, zFloor, sideColor.r, sideColor.g, sideColor.b,
      b.x, b.y, zFloor, sideColor.r, sideColor.g, sideColor.b
    );
    pushTriC(
      a.x, a.y, a.z, sideColor.r, sideColor.g, sideColor.b,
      b.x, b.y, zFloor, sideColor.r, sideColor.g, sideColor.b,
      b.x, b.y, b.z, sideColor.r, sideColor.g, sideColor.b
    );
  };

  const emitLandPoly = (verts: CellVert[], shoreEdges: Array<[CellVert, CellVert]>) => {
    if (verts.length < 3) return;
    const vStart = verts[0];
    for (let k = 1; k < verts.length - 1; k++) {
      const vb = verts[k];
      const vc = verts[k + 1];
      pushTriC(
        vStart.x, vStart.y, vStart.z, vStart.r, vStart.g, vStart.b,
        vb.x, vb.y, vb.z, vb.r, vb.g, vb.b,
        vc.x, vc.y, vc.z, vc.r, vc.g, vc.b
      );
      if (!openShell) {
        pushTriC(
          vStart.x, vStart.y, 0, sideColor.r, sideColor.g, sideColor.b,
          vc.x, vc.y, 0, sideColor.r, sideColor.g, sideColor.b,
          vb.x, vb.y, 0, sideColor.r, sideColor.g, sideColor.b
        );
      }
    }
    const wallFloor = openShell ? previewWaterLipZ : 0;
    for (let i = 0; i < shoreEdges.length; i++) {
      emitWall(shoreEdges[i][0], shoreEdges[i][1], wallFloor);
    }
  };

  // Prepare negative glue-in pin sockets (STL export only, default markerMount === 'socket')
  const markerMount = settings.markerMount ?? 'socket';
  const socketSpec = getMarkerSocketSpec(frame);
  const socketRadiusMm = socketSpec.holeDiameterMm / 2;
  interface MarkerSocketPlan {
    cx: number;
    cy: number;
    nx: number;
    ny: number;
    radiusMm: number;
    box?: { cMin: number; cMax: number; rMin: number; rMax: number };
  }
  const markerSockets: MarkerSocketPlan[] = [];
  const socketCellSkip = new Uint8Array(cellCols * cellRows);
  const usedSocketBoxes: Array<{ cMin: number; cMax: number; rMin: number; rMax: number }> = [];

  if (!openShell && markerMount === 'socket' && bounds && settings.markers && settings.markers.length > 0) {
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    if (lonSpan > 0 && latSpan > 0) {
      const cellW = widthMm / cellCols;
      const cellH = heightMm / cellRows;
      for (const m of settings.markers) {
        const nx = (m.lng - bounds.west) / lonSpan;
        const ny = (bounds.north - m.lat) / latSpan;
        if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
        if (
          settings.layers.water &&
          settings.waterCutout &&
          sampleWaterSdf(nx, ny) < 0
        ) {
          continue;
        }
        const cx = (nx - 0.5) * widthMm;
        const cy = (0.5 - ny) * heightMm;
        const padMm = socketRadiusMm + 0.6;
        const cMin = Math.max(1, Math.min(cellCols - 2, Math.floor((cx - padMm + widthMm / 2) / cellW)));
        const cMax = Math.max(cMin + 1, Math.min(cellCols - 1, Math.ceil((cx + padMm + widthMm / 2) / cellW)));
        const rMin = Math.max(1, Math.min(cellRows - 2, Math.floor((heightMm / 2 - (cy + padMm)) / cellH)));
        const rMax = Math.max(rMin + 1, Math.min(cellRows - 1, Math.ceil((heightMm / 2 - (cy - padMm)) / cellH)));

        let overlapsBox = false;
        for (const ub of usedSocketBoxes) {
          if (cMin <= ub.cMax && cMax >= ub.cMin && rMin <= ub.rMax && rMax >= ub.rMin) {
            overlapsBox = true;
            break;
          }
        }
        let touchesWater = false;
        for (let r = rMin; r <= rMax && !touchesWater; r++) {
          for (let c = cMin; c <= cMax; c++) {
            if (waterVertSdf[r * cols + c] < 0) {
              touchesWater = true;
              break;
            }
          }
        }

        if (!overlapsBox && !touchesWater) {
          const box = { cMin, cMax, rMin, rMax };
          usedSocketBoxes.push(box);
          for (let r = rMin; r < rMax; r++) {
            for (let c = cMin; c < cMax; c++) {
              socketCellSkip[r * cellCols + c] = 1;
            }
          }
          markerSockets.push({ cx, cy, nx, ny, radiusMm: socketRadiusMm, box });
        } else {
          // Near shoreline or overlapping box: subtract circular SDF hole into waterVertSdf for Marching Squares
          const rNormX = socketRadiusMm / widthMm;
          const rNormY = socketRadiusMm / heightMm;
          for (let r = Math.max(0, rMin - 1); r <= Math.min(cellRows, rMax + 1); r++) {
            const vy = r / cellRows;
            for (let c = Math.max(0, cMin - 1); c <= Math.min(cellCols, cMax + 1); c++) {
              const vx = c / cellCols;
              const dMm = Math.hypot((vx - nx) * widthMm, (vy - ny) * heightMm);
              const holeSdf = (dMm - socketRadiusMm) / Math.max(widthMm, heightMm);
              const idx = r * cols + c;
              if (holeSdf < waterVertSdf[idx]) {
                waterVertSdf[idx] = holeSdf;
              }
            }
          }
          void rNormX;
          void rNormY;
          markerSockets.push({ cx, cy, nx, ny, radiusMm: socketRadiusMm });
        }
      }
    }
  }

  for (let r = 0; r < cellRows; r++) {
    const y0 = getY(r);
    const y1 = getY(r + 1);
    for (let c = 0; c < cellCols; c++) {
      if (socketCellSkip[r * cellCols + c] === 1) {
        continue;
      }
      const tl = r * cols + c;
      const tr = tl + 1;
      const bl = tl + cols;
      const br = bl + 1;

      const s0 = waterVertSdf[tl];
      const s1 = waterVertSdf[bl];
      const s2 = waterVertSdf[br];
      const s3 = waterVertSdf[tr];

      const l0 = s0 >= 0;
      const l1 = s1 >= 0;
      const l2 = s2 >= 0;
      const l3 = s3 >= 0;
      const mask = (l0 ? 1 : 0) | (l1 ? 2 : 0) | (l2 ? 4 : 0) | (l3 ? 8 : 0);

      if (mask === 0) {
        waterCutoutCells++;
        continue;
      }

      const x0 = getX(c);
      const x1 = getX(c + 1);
      const v0 = makeVert(tl, x0, y0);
      const v1 = makeVert(bl, x0, y1);
      const v2 = makeVert(br, x1, y1);
      const v3 = makeVert(tr, x1, y0);

      if (mask === 15) {
        pushTriC(
          v0.x, v0.y, v0.z, v0.r, v0.g, v0.b,
          v1.x, v1.y, v1.z, v1.r, v1.g, v1.b,
          v3.x, v3.y, v3.z, v3.r, v3.g, v3.b
        );
        pushTriC(
          v3.x, v3.y, v3.z, v3.r, v3.g, v3.b,
          v1.x, v1.y, v1.z, v1.r, v1.g, v1.b,
          v2.x, v2.y, v2.z, v2.r, v2.g, v2.b
        );
        if (!openShell) {
          pushTriC(
            v0.x, v0.y, 0, sideColor.r, sideColor.g, sideColor.b,
            v3.x, v3.y, 0, sideColor.r, sideColor.g, sideColor.b,
            v1.x, v1.y, 0, sideColor.r, sideColor.g, sideColor.b
          );
          pushTriC(
            v3.x, v3.y, 0, sideColor.r, sideColor.g, sideColor.b,
            v2.x, v2.y, 0, sideColor.r, sideColor.g, sideColor.b,
            v1.x, v1.y, 0, sideColor.r, sideColor.g, sideColor.b
          );
          if (c === 0) emitWall(v0, v1, 0);
          if (r === cellRows - 1) emitWall(v1, v2, 0);
          if (c === cellCols - 1) emitWall(v2, v3, 0);
          if (r === 0) emitWall(v3, v0, 0);
        }
        continue;
      }

      // Mixed shoreline cell (Marching Squares sub-cell clipping)
      waterCutoutCells++;
      const corners = [v0, v1, v2, v3];
      const sdfs = [s0, s1, s2, s3];
      const lands = [l0, l1, l2, l3];
      const edgeCache: Array<CellVert | null> = [null, null, null, null];
      const getEdgeCross = (edgeIdx: number): CellVert => {
        const cached = edgeCache[edgeIdx];
        if (cached) return cached;
        const nextIdx = (edgeIdx + 1) % 4;
        const cross = lerpVert(corners[edgeIdx], corners[nextIdx], sdfs[edgeIdx], sdfs[nextIdx]);
        edgeCache[edgeIdx] = cross;
        return cross;
      };

      if (mask === 5) {
        const sCenter = 0.25 * (s0 + s1 + s2 + s3);
        const e0 = getEdgeCross(0);
        const e1 = getEdgeCross(1);
        const e2 = getEdgeCross(2);
        const e3 = getEdgeCross(3);
        if (sCenter < 0) {
          emitLandPoly([v0, e0, e3], [[e0, e3]]);
          emitLandPoly([v2, e2, e1], [[e2, e1]]);
        } else {
          emitLandPoly(
            [v0, e0, e1, v2, e2, e3],
            [
              [e0, e1],
              [e2, e3],
            ]
          );
        }
      } else if (mask === 10) {
        const sCenter = 0.25 * (s0 + s1 + s2 + s3);
        const e0 = getEdgeCross(0);
        const e1 = getEdgeCross(1);
        const e2 = getEdgeCross(2);
        const e3 = getEdgeCross(3);
        if (sCenter < 0) {
          emitLandPoly([v1, e1, e0], [[e1, e0]]);
          emitLandPoly([v3, e3, e2], [[e3, e2]]);
        } else {
          emitLandPoly(
            [v1, e1, e2, v3, e3, e0],
            [
              [e1, e2],
              [e3, e0],
            ]
          );
        }
      } else {
        const poly: CellVert[] = [];
        let shoreStart: CellVert | null = null;
        let shoreEnd: CellVert | null = null;
        for (let i = 0; i < 4; i++) {
          const next = (i + 1) % 4;
          if (lands[i]) {
            poly.push(corners[i]);
          }
          if (lands[i] !== lands[next]) {
            const p = getEdgeCross(i);
            poly.push(p);
            if (lands[i]) {
              shoreStart = p;
            } else {
              shoreEnd = p;
            }
          }
        }
        emitLandPoly(poly, shoreStart && shoreEnd ? [[shoreStart, shoreEnd]] : []);
      }

      if (!openShell) {
        const emitOuterEdge = (edgeIdx: number) => {
          const nextIdx = (edgeIdx + 1) % 4;
          if (lands[edgeIdx] && lands[nextIdx]) {
            emitWall(corners[edgeIdx], corners[nextIdx], 0);
          } else if (lands[edgeIdx]) {
            emitWall(corners[edgeIdx], getEdgeCross(edgeIdx), 0);
          } else if (lands[nextIdx]) {
            emitWall(getEdgeCross(edgeIdx), corners[nextIdx], 0);
          }
        };
        if (c === 0) emitOuterEdge(0);
        if (r === cellRows - 1) emitOuterEdge(1);
        if (c === cellCols - 1) emitOuterEdge(2);
        if (r === 0) emitOuterEdge(3);
      }
    }
  }

  // Stitch exact 16-sided cylindrical pin sockets into skipped terrain grid boxes
  const SOCKET_SEGMENTS = 16;
  for (const sock of markerSockets) {
    if (!sock.box) continue;
    const { cMin, cMax, rMin, rMax } = sock.box;
    const perimeter: CellVert[] = [];
    // CCW outer box perimeter: bottom (L->R), right (B->T), top (R->L), left (T->B)
    for (let c = cMin; c < cMax; c++) perimeter.push(makeVert(rMax * cols + c, getX(c), getY(rMax)));
    for (let r = rMax; r > rMin; r--) perimeter.push(makeVert(r * cols + cMax, getX(cMax), getY(r)));
    for (let c = cMax; c > cMin; c--) perimeter.push(makeVert(rMin * cols + c, getX(c), getY(rMin)));
    for (let r = rMin; r < rMax; r++) perimeter.push(makeVert(r * cols + cMin, getX(cMin), getY(r)));

    const M = perimeter.length;
    if (M < 4) continue;

    const startAng = Math.atan2(perimeter[0].y - sock.cy, perimeter[0].x - sock.cx);
    const circle: CellVert[] = [];
    const centerC = Math.max(0, Math.min(cellCols, Math.round(sock.nx * cellCols)));
    const centerR = Math.max(0, Math.min(cellRows, Math.round(sock.ny * cellRows)));
    const cIdxCol = centerR * cols + centerC;
    const cr = vertColorsR[cIdxCol];
    const cg = vertColorsG[cIdxCol];
    const cb = vertColorsB[cIdxCol];

    for (let j = 0; j < SOCKET_SEGMENTS; j++) {
      const ang = startAng + (j / SOCKET_SEGMENTS) * Math.PI * 2;
      const cx = sock.cx + Math.cos(ang) * sock.radiusMm;
      const cy = sock.cy + Math.sin(ang) * sock.radiusMm;
      const vnx = cx / widthMm + 0.5;
      const vny = 0.5 - cy / heightMm;
      circle.push({
        x: cx,
        y: cy,
        z: sampleZ(vnx, vny),
        r: cr,
        g: cg,
        b: cb,
      });
    }

    // Use earcut via THREE.ShapeUtils so off-center holes in rectangular grid boxes never invert winding
    const holeVerts = [...circle].reverse();
    const allVerts = [...perimeter, ...holeVerts];
    const outer2d = perimeter.map((p) => new THREE.Vector2(p.x, p.y));
    const hole2d = holeVerts.map((p) => new THREE.Vector2(p.x, p.y));
    const faces = THREE.ShapeUtils.triangulateShape(outer2d, [hole2d]);

    for (const [i0, i1, i2] of faces) {
      let a = allVerts[i0];
      let b = allVerts[i1];
      let c = allVerts[i2];
      const cross2d = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (cross2d < 0) {
        const tmp = b;
        b = c;
        c = tmp;
      }
      pushTriC(
        a.x, a.y, a.z, a.r, a.g, a.b,
        b.x, b.y, b.z, b.r, b.g, b.b,
        c.x, c.y, c.z, c.r, c.g, c.b
      );
      pushTriC(
        a.x, a.y, 0, sideColor.r, sideColor.g, sideColor.b,
        c.x, c.y, 0, sideColor.r, sideColor.g, sideColor.b,
        b.x, b.y, 0, sideColor.r, sideColor.g, sideColor.b
      );
    }

    // 16 inward-facing vertical socket walls down to Z=0
    for (let j = 0; j < SOCKET_SEGMENTS; j++) {
      emitWall(circle[(j + 1) % SOCKET_SEGMENTS], circle[j], 0);
    }
  }

  const baseGeometry = new THREE.BufferGeometry();
  baseGeometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(posOut), 3)
  );
  baseGeometry.setAttribute(
    'color',
    new THREE.BufferAttribute(new Float32Array(colOut), 3)
  );
  baseGeometry.computeVertexNormals();

  const hasCutout = Boolean(
    settings.layers.water && settings.waterCutout && waterCutoutCells > 0
  );

  const isCentroidInWater = (polygon: NormalizedPoint[]): boolean => {
    if (!hasCutout || polygon.length === 0) return false;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < polygon.length; i++) {
      cx += polygon[i].x;
      cy += polygon[i].y;
    }
    cx /= polygon.length;
    cy /= polygon.length;
    return sampleWaterSdf(cx, cy) < 0;
  };

  const isPolygonNearSocket = (polygon: NormalizedPoint[]): boolean => {
    if (markerSockets.length === 0 || polygon.length === 0) return false;
    const box = toPolyBBox(polygon);
    for (const sock of markerSockets) {
      const clearMm = sock.radiusMm + 0.3;
      const padX = clearMm / widthMm;
      const padY = clearMm / heightMm;
      if (
        sock.nx < box.minX - padX ||
        sock.nx > box.maxX + padX ||
        sock.ny < box.minY - padY ||
        sock.ny > box.maxY + padY
      ) {
        continue;
      }
      if (pointInPolyBBox(sock.nx, sock.ny, box)) return true;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const ax = (polygon[j].x - 0.5) * widthMm;
        const ay = (0.5 - polygon[j].y) * heightMm;
        const bx = (polygon[i].x - 0.5) * widthMm;
        const by = (0.5 - polygon[i].y) * heightMm;
        if (distToSegSq(sock.cx, sock.cy, ax, ay, bx, by) <= clearMm * clearMm) {
          return true;
        }
      }
    }
    return false;
  };

  const terrainRibbonSubdivideMm = hasElevation ? (openShell ? 3.5 : 2.5) : 0;
  const terrainPolyMaxEdgeMm = openShell ? 5.0 : 3.5;
  const terrainPolyMaxTris = openShell ? 500 : 1000;
  const parkBotZFn = openShell
    ? (nx: number, ny: number) => Math.max(0.05, sampleZ(nx, ny) - 0.3)
    : multiPartMode
      ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
      : () => 0;

  const parkParts: THREE.BufferGeometry[] = [];
  if (
    settings.layers.greenery &&
    cityData &&
    (!hasElevation || elevSpanM < 60 || settings.layers.buildings)
  ) {
    for (const p of cityData.parks) {
      if (isCentroidInWater(p.polygon)) continue;
      if (isPolygonNearSocket(p.polygon)) continue;
      let g: THREE.BufferGeometry | null = null;
      if (hasElevation) {
        g = buildTerrainConformingPrism(
          p.polygon,
          widthMm,
          heightMm,
          sampleZ,
          0.35,
          parkBotZFn,
          p.holes,
          terrainPolyMaxEdgeMm,
          terrainPolyMaxTris
        );
      }
      if (!g) {
        let minZ = baseMm;
        let maxZ = baseMm;
        if (hasElevation) {
          minZ = Infinity;
          maxZ = -Infinity;
          for (const pt of p.polygon) {
            const z = sampleZ(pt.x, pt.y);
            if (z < minZ) minZ = z;
            if (z > maxZ) maxZ = z;
          }
        }
        const zBottom = openShell
          ? Math.max(0.05, minZ - 0.3)
          : multiPartMode
            ? Math.max(0.3, minZ - 0.5)
            : 0;
        const topZ = (hasElevation ? maxZ * 0.65 + minZ * 0.35 : baseMm) + 0.35;
        const depth = Math.max(0.35, topZ - zBottom);
        g = createPolygonPrism(p.polygon, widthMm, heightMm, zBottom, depth, p.holes);
      }
      if (g) parkParts.push(g);
    }
    const greenLineBotZ = openShell
      ? undefined
      : multiPartMode
        ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
        : () => 0;
    for (const gl of cityData.greeneryLines ?? []) {
      const resolved = hasCutout ? resolveRoadOverWater(gl.points, 0.003) : gl.points;
      const g = createSlopedRoadRibbon(
        resolved,
        widthMm,
        heightMm,
        0.9,
        sampleZ,
        0.85,
        0.5,
        greenLineBotZ,
        undefined,
        terrainRibbonSubdivideMm
      );
      if (g) parkParts.push(g);
    }
  }
  const parksGeometry = mergeNonIndexedGeometries(parkParts);
  parkParts.forEach((g) => g.dispose());

  // Details layer: beaches (+0.25), parking (+0.40), plazas (+0.45), pitches (+0.55),
  // running tracks (+0.60), runways (+0.65), piers/quays/marinas (+0.75, grounded to 0 over water!), stadiums (+0.95)
  const detailItems: Array<{ geom: THREE.BufferGeometry; colorHex: string }> = [];
  if (cityData) {
    for (const d of cityData.details ?? []) {
      const isPier = d.kind === 'pier';
      if (!isPier && isCentroidInWater(d.polygon)) continue;
      if (isPolygonNearSocket(d.polygon)) continue;
      const hAbove = DETAIL_HEIGHT_MM[d.kind];
      let g: THREE.BufferGeometry | null = null;
      if (hasElevation && !isPier) {
        g = buildTerrainConformingPrism(
          d.polygon,
          widthMm,
          heightMm,
          sampleZ,
          hAbove,
          parkBotZFn,
          d.holes,
          terrainPolyMaxEdgeMm,
          terrainPolyMaxTris
        );
      }
      if (!g) {
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const p of d.polygon) {
          const z = sampleZ(p.x, p.y);
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
        }
        const zBottom = openShell
          ? Math.max(0.05, minZ - 0.3)
          : isPier
            ? 0
            : multiPartMode
              ? Math.max(0.3, minZ - 0.5)
              : 0;
        const topZ = (isPier ? Math.max(baseMm, minZ) : hasElevation ? maxZ : baseMm) + hAbove;
        g = createPolygonPrism(
          d.polygon,
          widthMm,
          heightMm,
          zBottom,
          Math.max(0.25, topZ - zBottom),
          d.holes
        );
      }
      if (g) detailItems.push({ geom: g, colorHex: DETAIL_COLOR_HEX[d.kind] });
    }

    for (const dl of cityData.detailLines ?? []) {
      const isPier = dl.kind === 'pier';
      const lineW = dl.kind === 'runway' ? 3.2 : dl.kind === 'pier' ? 1.4 : 1.1;
      const hAbove = dl.kind === 'pier' ? 0.75 : dl.kind === 'runway' ? 0.65 : 0.6;
      const colorHex =
        dl.kind === 'track' ? '#c87448' : dl.kind === 'pier' ? '#a8987e' : '#696f77';
      const botFn = openShell
        ? undefined
        : isPier
          ? () => 0
          : multiPartMode
            ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
            : () => 0;
      const g = createSlopedRoadRibbon(
        dl.points,
        widthMm,
        heightMm,
        lineW,
        sampleZ,
        hAbove,
        0.5,
        botFn,
        undefined,
        isPier ? 0 : terrainRibbonSubdivideMm
      );
      if (g) detailItems.push({ geom: g, colorHex });
    }
  }
  const detailsGeometry = mergeColoredGeometries(detailItems);
  detailItems.forEach((it) => it.geom.dispose());

  const waterParts: THREE.BufferGeometry[] = [];
  if (settings.layers.water && !settings.waterCutout && cityData) {
    for (const w of cityData.water) {
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of w.polygon) {
        const z = sampleZ(p.x, p.y);
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const zBottom = openShell
        ? Math.max(0.05, minZ - 0.5)
        : multiPartMode
          ? Math.max(0.3, minZ - 0.5)
          : 0;
      const topZ = (hasElevation ? maxZ * 0.15 + minZ * 0.85 : baseMm) + 0.72;
      const g = createPolygonPrism(
        w.polygon,
        widthMm,
        heightMm,
        zBottom,
        Math.max(0.25, topZ - zBottom),
        w.holes
      );
      if (g) waterParts.push(g);
    }
    const waterLineBotZ = openShell
      ? undefined
      : multiPartMode
        ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
        : () => 0;
    for (const wl of cityData.waterLines ?? []) {
      const wlW = wl.tier === 'river' ? 3.2 : wl.tier === 'canal' ? 2.2 : 1.4;
      const g = createSlopedRoadRibbon(
        wl.points,
        widthMm,
        heightMm,
        wlW,
        sampleZ,
        0.72,
        0.55,
        waterLineBotZ
      );
      if (g) waterParts.push(g);
    }
  }
  const waterGeometry = mergeNonIndexedGeometries(waterParts);
  waterParts.forEach((g) => g.dispose());

  // Pre-index active building footprints into a 32x32 spatial hash grid so non-bridge roads
  // are cleanly clipped outside building interiors (preventing overlap/under-building artifacts).
  const activeBuildingBoxes: PolyBBox[] = [];
  const BLDG_GRID_N = 32;
  const bldgGrid: number[][] = [];
  if (settings.layers.buildings && cityData && cityData.buildings.length > 0) {
    for (let i = 0; i < BLDG_GRID_N * BLDG_GRID_N; i++) bldgGrid.push([]);
    for (const b of cityData.buildings) {
      if ((b.minHeightMeters ?? 0) >= 3.5) continue;
      if (isCentroidInWater(b.polygon)) continue;
      if (isPolygonNearSocket(b.polygon)) continue;
      if (b.polygon.length < 3) continue;
      const box = toPolyBBox(b.polygon);
      const idx = activeBuildingBoxes.length;
      activeBuildingBoxes.push(box);
      const gx0 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(box.minX * BLDG_GRID_N)));
      const gx1 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(box.maxX * BLDG_GRID_N)));
      const gy0 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(box.minY * BLDG_GRID_N)));
      const gy1 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(box.maxY * BLDG_GRID_N)));
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          bldgGrid[gy * BLDG_GRID_N + gx].push(idx);
        }
      }
    }
  }

  const clipPolylineOutsideBuildings = (pts: NormalizedPoint[]): NormalizedPoint[][] => {
    if (activeBuildingBoxes.length === 0 || pts.length < 2) return [pts];

    const stepNorm = Math.max(0.0005, 0.35 / Math.max(widthMm, heightMm));
    const results: NormalizedPoint[][] = [];
    let current: NormalizedPoint[] = [];

    const collectCandidates = (minX: number, maxX: number, minY: number, maxY: number): number[] => {
      const gx0 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(minX * BLDG_GRID_N)));
      const gx1 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(maxX * BLDG_GRID_N)));
      const gy0 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(minY * BLDG_GRID_N)));
      const gy1 = Math.max(0, Math.min(BLDG_GRID_N - 1, Math.floor(maxY * BLDG_GRID_N)));
      const seen = new Set<number>();
      const out: number[] = [];
      for (let gy = gy0; gy <= gy1; gy++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const cell = bldgGrid[gy * BLDG_GRID_N + gx];
          for (let i = 0; i < cell.length; i++) {
            const bi = cell[i];
            if (seen.has(bi)) continue;
            seen.add(bi);
            const bb = activeBuildingBoxes[bi];
            if (bb.maxX >= minX && bb.minX <= maxX && bb.maxY >= minY && bb.minY <= maxY) {
              out.push(bi);
            }
          }
        }
      }
      return out;
    };

    const isInsideAny = (x: number, y: number, cands: number[]): boolean => {
      for (let i = 0; i < cands.length; i++) {
        if (pointInPolyBBox(x, y, activeBuildingBoxes[cands[i]])) return true;
      }
      return false;
    };

    const flushCurrent = () => {
      if (current.length >= 2) {
        let lenMm = 0;
        for (let i = 0; i < current.length - 1; i++) {
          lenMm += Math.hypot(
            (current[i + 1].x - current[i].x) * widthMm,
            (current[i + 1].y - current[i].y) * heightMm
          );
        }
        if (lenMm >= 0.25) {
          results.push(current);
        }
      }
      current = [];
    };

    const startCandidates = collectCandidates(pts[0].x, pts[0].x, pts[0].y, pts[0].y);
    let prevInside = startCandidates.length > 0 && isInsideAny(pts[0].x, pts[0].y, startCandidates);
    if (!prevInside) {
      current.push(pts[0]);
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const segMinX = Math.min(a.x, b.x);
      const segMaxX = Math.max(a.x, b.x);
      const segMinY = Math.min(a.y, b.y);
      const segMaxY = Math.max(a.y, b.y);
      const cands = collectCandidates(segMinX, segMaxX, segMinY, segMaxY);

      if (cands.length === 0) {
        if (prevInside) {
          current.push(a);
          prevInside = false;
        }
        current.push(b);
        continue;
      }

      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.min(64, Math.ceil(segLen / stepNorm)));
      let prevT = 0;

      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        const curInside = isInsideAny(x, y, cands);

        if (curInside !== prevInside) {
          let lo = prevT;
          let hi = t;
          for (let it = 0; it < 4; it++) {
            const m = (lo + hi) * 0.5;
            const mx = a.x + (b.x - a.x) * m;
            const my = a.y + (b.y - a.y) * m;
            if (isInsideAny(mx, my, cands) === prevInside) {
              lo = m;
            } else {
              hi = m;
            }
          }
          const ct = (lo + hi) * 0.5;
          const hitPt = {
            x: a.x + (b.x - a.x) * ct,
            y: a.y + (b.y - a.y) * ct,
          };
          if (!prevInside && curInside) {
            current.push(hitPt);
            flushCurrent();
          } else {
            current = [hitPt];
          }
          prevInside = curInside;
        }
        prevT = t;
      }

      if (!prevInside) {
        current.push(b);
      }
    }

    flushCurrent();
    return results;
  };

  const roadItems: Array<{ geom: THREE.BufferGeometry; colorHex: string }> = [];
  if (settings.layers.roads && cityData) {
    const seenRoadSegs = new Set<string>();
    const markAndCheckDupRoadSeg = (ax: number, ay: number, bx: number, by: number): boolean => {
      const ka = `${Math.round(ax * 20)},${Math.round(ay * 20)}`;
      const kb = `${Math.round(bx * 20)},${Math.round(by * 20)}`;
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seenRoadSegs.has(key)) return true;
      seenRoadSegs.add(key);
      return false;
    };
    const groundBotZ = openShell
      ? undefined
      : multiPartMode
        ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
        : () => 0;
    const bridgeSampleBotZ = openShell
      ? undefined
      : !hasCutout
        ? () => 0
        : (nx: number, ny: number) =>
            sampleWaterSdf(nx, ny) < 0 ? Math.max(0.25, sampleZ(nx, ny) - 0.45) : 0;

    const splitAtWaterCrossings = (pts: NormalizedPoint[]): NormalizedPoint[] => {
      if (!hasCutout || openShell || pts.length < 2) return pts;
      const out: NormalizedPoint[] = [pts[0]];
      const maxStep = 0.5 / Math.max(cellCols, cellRows);
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const n = Math.max(1, Math.ceil(len / maxStep));
        let prevT = 0;
        let prevIn = sampleWaterSdf(a.x, a.y) < 0;
        for (let k = 1; k <= n; k++) {
          const t = k / n;
          const x = a.x + (b.x - a.x) * t;
          const y = a.y + (b.y - a.y) * t;
          const curIn = sampleWaterSdf(x, y) < 0;
          if (curIn !== prevIn) {
            let lo = prevT;
            let hi = t;
            for (let it = 0; it < 4; it++) {
              const m = (lo + hi) * 0.5;
              const mx = a.x + (b.x - a.x) * m;
              const my = a.y + (b.y - a.y) * m;
              if ((sampleWaterSdf(mx, my) < 0) === prevIn) {
                lo = m;
              } else {
                hi = m;
              }
            }
            const ct = (lo + hi) * 0.5;
            out.push({
              x: a.x + (b.x - a.x) * ct,
              y: a.y + (b.y - a.y) * ct,
            });
          }
          prevT = t;
          prevIn = curIn;
        }
        out.push(b);
      }
      return out;
    };

    for (const road of cityData.roads) {
      const roadW =
        road.tier === 'motorway'
          ? 2.8
          : road.tier === 'primary'
            ? 2.1
            : road.tier === 'secondary'
              ? 1.5
              : road.tier === 'rail'
                ? 0.8
                : road.tier === 'service'
                  ? 0.85
                  : road.tier === 'footway'
                    ? 0.65
                    : 1.0;
      const roadH =
        road.tier === 'motorway'
          ? 1.65
          : road.tier === 'primary'
            ? 1.45
            : road.tier === 'secondary'
              ? 1.25
              : road.tier === 'rail'
                ? 1.15
                : road.tier === 'service'
                  ? 0.9
                  : road.tier === 'footway'
                    ? 0.75
                    : 1.05;
      const roadColorHex =
        road.tier === 'rail'
          ? '#3b4148'
          : road.tier === 'service'
            ? '#6f757d'
            : road.tier === 'footway'
              ? '#8a8f96'
              : '#5e646c';
      const makeSkipRoadSeg = (ax: number, ay: number, bx: number, by: number): boolean => {
        if (!road.isBridge && markAndCheckDupRoadSeg(ax, ay, bx, by)) return true;
        if (markerSockets.length > 0) {
          const clearR = socketRadiusMm + roadW * 0.35;
          const clearRSq = clearR * clearR;
          for (const sock of markerSockets) {
            if (distToSegSq(sock.cx, sock.cy, ax, ay, bx, by) < clearRSq) {
              return true;
            }
          }
        }
        return false;
      };
      if (hasCutout && !road.isBridge) {
        const landMargin = Math.min(
          0.0045,
          (roadW * 0.55) / Math.min(widthMm, heightMm)
        );
        const resolvedPts = resolveRoadOverWater(road.points, landMargin);
        const clippedPolys = clipPolylineOutsideBuildings(resolvedPts);
        for (const subPts of clippedPolys) {
          const g = createSlopedRoadRibbon(
            subPts,
            widthMm,
            heightMm,
            roadW,
            sampleZ,
            roadH,
            0.5,
            groundBotZ,
            makeSkipRoadSeg,
            terrainRibbonSubdivideMm
          );
          if (g) roadItems.push({ geom: g, colorHex: roadColorHex });
        }
      } else if (road.isBridge) {
        const g = createSlopedRoadRibbon(
          splitAtWaterCrossings(road.points),
          widthMm,
          heightMm,
          roadW,
          sampleZ,
          roadH,
          0.5,
          bridgeSampleBotZ,
          makeSkipRoadSeg,
          0
        );
        if (g) roadItems.push({ geom: g, colorHex: roadColorHex });
      } else {
        const clippedPolys = clipPolylineOutsideBuildings(road.points);
        for (const subPts of clippedPolys) {
          const g = createSlopedRoadRibbon(
            subPts,
            widthMm,
            heightMm,
            roadW,
            sampleZ,
            roadH,
            0.5,
            groundBotZ,
            makeSkipRoadSeg,
            terrainRibbonSubdivideMm
          );
          if (g) roadItems.push({ geom: g, colorHex: roadColorHex });
        }
      }
    }
    for (const br of cityData.bridges ?? []) {
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of br.polygon) {
        const z = sampleZ(p.x, p.y);
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const zBottom =
        !openShell && !hasCutout
          ? multiPartMode
            ? Math.max(0.3, minZ - 0.5)
            : 0
          : Math.max(0.25, minZ - 0.3);
      const topZ = maxZ + 1.55;
      const g = createPolygonPrism(
        br.polygon,
        widthMm,
        heightMm,
        zBottom,
        Math.max(0.4, topZ - zBottom),
        br.holes
      );
      if (g) roadItems.push({ geom: g, colorHex: '#5e646c' });
    }
  }
  const roadsGeometry = mergeColoredGeometries(roadItems);
  roadItems.forEach((it) => it.geom.dispose());

  const buildingItems: Array<{ geom: THREE.BufferGeometry; colorHex: string }> = [];
  if (settings.layers.buildings && cityData) {
    let maxBuildingH = 12;
    for (const b of cityData.buildings) {
      if (b.heightMeters > maxBuildingH) maxBuildingH = b.heightMeters;
    }
    const isLandmarkSkyline = maxBuildingH > 80;
    const targetPeakMm = isLandmarkSkyline
      ? Math.min(32, Math.max(4, settings.maxReliefHeightMm * 1.55 * settings.buildingScale))
      : settings.maxReliefHeightMm * 1.15;
    const scaleFactor = isLandmarkSkyline
      ? targetPeakMm / maxBuildingH
      : (settings.maxReliefHeightMm / Math.max(15, maxBuildingH)) * settings.buildingScale;

    for (const b of cityData.buildings) {
      if (isCentroidInWater(b.polygon)) continue;
      if (isPolygonNearSocket(b.polygon)) continue;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of b.polygon) {
        const z = sampleZ(p.x, p.y);
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const zGround = openShell
        ? Math.max(0.05, minZ - 0.6)
        : multiPartMode
          ? Math.max(0.3, minZ - 0.5)
          : 0;
      let zBottom: number;
      let topZ: number;
      if (b.isPart) {
        const topAboveMm = Math.max(0.45, Math.min(targetPeakMm, b.heightMeters * scaleFactor));
        const minAboveMm =
          b.minHeightMeters && b.minHeightMeters > 0
            ? Math.min(topAboveMm - 0.35, b.minHeightMeters * scaleFactor)
            : 0;
        zBottom = minAboveMm > 0.15 ? Math.max(zGround, maxZ + minAboveMm - 0.25) : zGround;
        topZ = Math.max(zBottom + 0.4, maxZ + topAboveMm);
      } else {
        const minStandaloneMm = isLandmarkSkyline ? 1.35 : 2.0;
        const hMm = Math.min(targetPeakMm, Math.max(minStandaloneMm, b.heightMeters * scaleFactor));
        zBottom = zGround;
        topZ = maxZ + hMm;
      }
      const roofHeightMm =
        b.roofHeightMeters && b.roofHeightMeters > 0
          ? b.roofHeightMeters * scaleFactor
          : undefined;
      const g = createPolygonPrism(
        b.polygon,
        widthMm,
        heightMm,
        zBottom,
        topZ - zBottom,
        b.holes,
        b.roofShape,
        roofHeightMm,
        b.roofDirectionDeg
      );
      if (g) {
        buildingItems.push({ geom: g, colorHex: '#9ea4ac' });
        const pos = g.getAttribute('position') as THREE.BufferAttribute | undefined;
        if (pos) {
          for (let vi = 0; vi < pos.count; vi++) {
            const vz = pos.getZ(vi);
            if (vz > actualMaxZ) actualMaxZ = vz;
          }
        } else if (topZ > actualMaxZ) {
          actualMaxZ = topZ;
        }
      }
    }

    // Historic fortress walls, retaining walls, stone walls & cliffs/escarpments
    const wallBotZ = openShell
      ? undefined
      : multiPartMode
        ? (nx: number, ny: number) => Math.max(0.3, sampleZ(nx, ny) - 0.5)
        : () => 0;
    for (const w of cityData.walls ?? []) {
      const wWidth =
        w.kind === 'city_wall'
          ? 1.3
          : w.kind === 'cliff'
            ? 1.1
            : w.kind === 'retaining_wall'
              ? 0.9
              : 0.7;
      const wHeight =
        w.kind === 'city_wall'
          ? 2.4
          : w.kind === 'cliff'
            ? 1.8
            : w.kind === 'retaining_wall'
              ? 1.5
              : 1.2;
      const wColor = w.kind === 'cliff' ? '#8b8175' : '#b5aa98';
      const resolved = hasCutout ? resolveRoadOverWater(w.points, 0.003) : w.points;
      const clipped = clipPolylineOutsideBuildings(resolved);
      for (const subPts of clipped) {
        const g = createSlopedRoadRibbon(
          subPts,
          widthMm,
          heightMm,
          wWidth,
          sampleZ,
          wHeight,
          0.5,
          wallBotZ,
          undefined,
          terrainRibbonSubdivideMm
        );
        if (g) buildingItems.push({ geom: g, colorHex: wColor });
      }
    }
  }
  const buildingsGeometry = mergeColoredGeometries(buildingItems);
  buildingItems.forEach((it) => it.geom.dispose());

  // 3D-printable POI icon markers anchored cleanly onto sampleZ(nx, ny) (SIG-007)
  // Preview (openShell === true) always renders colored raised markers;
  // STL exports omit markersGeometry when markerMount === 'socket' (sockets cut in base, pins exported via pins-stl).
  const markerPositions: number[] = [];
  const markerColors: number[] = [];
  const markerShellIds: number[] = [];
  let nextMarkerShell = 0;
  if (
    (openShell || markerMount === 'raised') &&
    bounds &&
    settings.markers &&
    settings.markers.length > 0
  ) {
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    if (lonSpan > 0 && latSpan > 0) {
      for (const m of settings.markers) {
        const nx = (m.lng - bounds.west) / lonSpan;
        const ny = (bounds.north - m.lat) / latSpan;
        if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;

        const cx = (nx - 0.5) * widthMm;
        const cy = (0.5 - ny) * heightMm;
        const outline = getMarkerIconOutline(m.icon);
        const pts = outline.map(
          (p) => new THREE.Vector2(cx + p.x * m.sizeMm, cy + p.y * m.sizeMm)
        );
        if (pts.length < 3) continue;

        const surfaceZ = sampleZ(nx, ny);
        const zBottom = openShell
          ? Math.max(0.25, surfaceZ - 0.6)
          : multiPartMode
            ? Math.max(0.3, surfaceZ - 0.5)
            : 0;
        const topZ = surfaceZ + m.heightMm + 1.5;
        const shape = new THREE.Shape(pts);
        const extruded = new THREE.ExtrudeGeometry(shape, {
          depth: Math.max(1.2, topZ - zBottom),
          bevelEnabled: false,
          curveSegments: 1,
        });
        extruded.translate(0, 0, zBottom);
        const nonIdx = extruded.index ? extruded.toNonIndexed() : extruded;
        const pos = nonIdx.getAttribute('position') as THREE.BufferAttribute;
        const col = new THREE.Color(/^#[0-9a-fA-F]{6}$/.test(m.color) ? m.color : '#c83e37');
        const sid = nextMarkerShell++;
        for (let i = 0; i < pos.count; i++) {
          markerPositions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
          markerColors.push(col.r, col.g, col.b);
          markerShellIds.push(sid);
        }
        if (topZ > actualMaxZ) actualMaxZ = topZ;
        if (nonIdx !== extruded) nonIdx.dispose();
        extruded.dispose();
      }
    }
  }
  const markersGeometry = new THREE.BufferGeometry();
  markersGeometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(markerPositions), 3)
  );
  markersGeometry.setAttribute(
    'color',
    new THREE.BufferAttribute(new Float32Array(markerColors), 3)
  );
  if (markerPositions.length > 0) {
    markersGeometry.setAttribute(
      'shellId',
      new THREE.BufferAttribute(new Uint32Array(markerShellIds), 1)
    );
    markersGeometry.computeVertexNormals();
  }

  const allExportGeometries = [
    baseGeometry,
    waterGeometry,
    parksGeometry,
    detailsGeometry,
    roadsGeometry,
    buildingsGeometry,
    markersGeometry,
  ];

  let triangles = 0;
  for (const g of allExportGeometries) {
    const pos = g.getAttribute('position');
    if (pos) triangles += Math.floor(pos.count / 3);
  }

  return {
    baseGeometry,
    waterGeometry,
    parksGeometry,
    detailsGeometry,
    roadsGeometry,
    buildingsGeometry,
    markersGeometry,
    allExportGeometries,
    normalizedHeights,
    width: cols,
    height: rows,
    triangles,
    totalThicknessMm: actualMaxZ,
    waterCutoutCells,
  };
}

/**
 * Builds support-free upside-down icon caps with vertical cylindrical glue-in pegs (flat at Z = 0).
 */
export function buildMarkerPinsGeometries(
  frame: FrameSize,
  settings: FabricationSettings
): THREE.BufferGeometry[] {
  const markers = settings.markers ?? [];
  if (markers.length === 0) return [];
  const spec = getMarkerSocketSpec(frame);
  const pegR = spec.pegDiameterMm / 2;
  const pegLen = spec.pegLengthMm;
  const out: THREE.BufferGeometry[] = [];
  let cursorX = 0;

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    const capH = Math.max(2.2, Math.min(4.5, m.heightMm * 0.65));
    const centerX = cursorX + m.sizeMm / 2;
    cursorX += m.sizeMm + 6;

    // Mirror X so flipping the pin upside-down onto the map preserves icon orientation
    const rawOutline = getMarkerIconOutline(m.icon);
    const pts = rawOutline.map(
      (p) => new THREE.Vector2(-p.x * m.sizeMm, p.y * m.sizeMm)
    );
    pts.reverse();
    if (pts.length < 3) continue;

    const shape = new THREE.Shape(pts);
    const capGeom = new THREE.ExtrudeGeometry(shape, {
      depth: capH,
      bevelEnabled: false,
      curveSegments: 1,
    });
    capGeom.translate(centerX, 0, 0);
    out.push(capGeom);

    const pegTotalH = capH + pegLen;
    const pegGeom = new THREE.CylinderGeometry(pegR, pegR, pegTotalH, 24);
    pegGeom.rotateX(Math.PI / 2);
    pegGeom.translate(centerX, 0, pegTotalH / 2);
    out.push(pegGeom);
  }

  return out;
}

/**
 * Full-resolution watertight manifold builder reserved for ADMIN / OPERATOR fabrication exports.
 */
export function buildUnifiedMapMeshes(
  terrainGrid: TerrainGrid | null,
  cityData: CityData | null,
  frame: FrameSize,
  settings: FabricationSettings,
  bounds?: GeoBounds,
  multiPartMode = false
): UnifiedBuildResult {
  return buildUnifiedInternal(terrainGrid, cityData, frame, settings, false, bounds, multiPartMode);
}

/**
 * Strips downward-facing bottom triangles (normal.z < -0.9) so preview overlays are open shells.
 * Preserves optional per-vertex color attribute.
 */
function stripBottomFaces(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || pos.count < 3) return geom;
  const col = geom.getAttribute('color') as THREE.BufferAttribute | undefined;

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const normal = new THREE.Vector3();

  const kept: number[] = [];
  const keptCol: number[] = [];
  for (let i = 0; i + 2 < pos.count; i += 3) {
    vA.fromBufferAttribute(pos, i);
    vB.fromBufferAttribute(pos, i + 1);
    vC.fromBufferAttribute(pos, i + 2);
    ab.subVectors(vB, vA);
    ac.subVectors(vC, vA);
    normal.crossVectors(ab, ac).normalize();
    if (normal.z < -0.9) continue;
    kept.push(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z);
    if (col && col.count === pos.count) {
      keptCol.push(
        col.getX(i), col.getY(i), col.getZ(i),
        col.getX(i + 1), col.getY(i + 1), col.getZ(i + 1),
        col.getX(i + 2), col.getY(i + 2), col.getZ(i + 2)
      );
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(new Float32Array(kept), 3));
  if (keptCol.length === kept.length && keptCol.length > 0) {
    out.setAttribute('color', new THREE.BufferAttribute(new Float32Array(keptCol), 3));
  }
  return out;
}

function quantizeAndEncodeFloat32(arr: Float32Array): string {
  const quantized = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    quantized[i] = Math.round(arr[i] * 10000) / 10000;
  }
  return Buffer.from(
    quantized.buffer,
    quantized.byteOffset,
    quantized.byteLength
  ).toString('base64');
}

function encodeNormalizedLayer(
  geom: THREE.BufferGeometry,
  scaleDivisor: number,
  includeColors: boolean
): Tier1PreviewLayer {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || pos.count === 0) {
    return { vertexCount: 0, positionsBase64: '' };
  }

  const scaledPos = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count * 3; i++) {
    scaledPos[i] = pos.array[i] / scaleDivisor;
  }

  const layer: Tier1PreviewLayer = {
    vertexCount: pos.count,
    positionsBase64: quantizeAndEncodeFloat32(scaledPos),
  };

  if (includeColors) {
    const col = geom.getAttribute('color') as THREE.BufferAttribute | undefined;
    if (col && col.count === pos.count) {
      layer.colorsBase64 = quantizeAndEncodeFloat32(col.array as Float32Array);
    }
  }

  return layer;
}

/**
 * Tier 1 Protected Preview Builder:
 * - Decimated grid (<= 84 cells on longest side)
 * - Open-shell, non-manifold geometry (base omits bottom cap & side walls; overlays strip bottom faces)
 * - Normalized unit coordinates (X, Y inside [-0.5, +0.5]; no physical mm leaked)
 */
export function buildTier1Preview(
  terrainGrid: TerrainGrid | null,
  cityData: CityData | null,
  frame: FrameSize,
  settings: FabricationSettings,
  bounds?: GeoBounds
): Tier1PreviewResponse {
  const built = buildUnifiedInternal(terrainGrid, cityData, frame, settings, true, bounds);
  const longestMm = Math.max(frame.innerWidthMm, frame.innerHeightMm);

  const waterOpen = stripBottomFaces(built.waterGeometry);
  const parksOpen = stripBottomFaces(built.parksGeometry);
  const detailsOpen = stripBottomFaces(built.detailsGeometry);
  const roadsOpen = stripBottomFaces(built.roadsGeometry);
  const buildingsOpen = stripBottomFaces(built.buildingsGeometry);
  const markersOpen = stripBottomFaces(built.markersGeometry);

  const layers = {
    base: encodeNormalizedLayer(built.baseGeometry, longestMm, true),
    water: encodeNormalizedLayer(waterOpen, longestMm, false),
    parks: encodeNormalizedLayer(parksOpen, longestMm, false),
    details: encodeNormalizedLayer(detailsOpen, longestMm, true),
    roads: encodeNormalizedLayer(roadsOpen, longestMm, true),
    buildings: encodeNormalizedLayer(buildingsOpen, longestMm, true),
    markers: encodeNormalizedLayer(markersOpen, longestMm, true),
  };

  const previewTriangles = Math.floor(
    (layers.base.vertexCount +
      layers.water.vertexCount +
      layers.parks.vertexCount +
      layers.details.vertexCount +
      layers.roads.vertexCount +
      layers.buildings.vertexCount +
      layers.markers.vertexCount) /
      3
  );

  // Clean up Three.js geometries after serialization
  built.allExportGeometries.forEach((g) => g.dispose());
  waterOpen.dispose();
  parksOpen.dispose();
  detailsOpen.dispose();
  roadsOpen.dispose();
  buildingsOpen.dispose();
  markersOpen.dispose();

  const wood = findWoodFinish(settings.woodFinishId);
  const material = findReliefMaterial(settings.reliefMaterialId);
  const resolvedFrame = frame;
  const estimatedPriceRsd =
    wood && material ? calculatePriceRsd(resolvedFrame, wood, material) : resolvedFrame.priceRsd;

  const isFallback =
    (settings.layers.elevation && terrainGrid?.source === 'procedural-fallback') ||
    (settings.layers.buildings && cityData?.source === 'procedural-fallback');

  const sourceParts: string[] = [];
  if (settings.layers.elevation && terrainGrid) {
    sourceParts.push(terrainGrid.source === 'aws-terrarium' ? 'DEM' : 'Demo DEM');
  }
  if (cityData && (settings.layers.water || settings.layers.greenery || settings.layers.roads || settings.layers.buildings)) {
    sourceParts.push(
      cityData.source === 'overture-osm-hybrid'
        ? 'Overture + OSM'
        : cityData.source === 'overture-pmtiles'
          ? 'Overture'
          : cityData.source === 'osm-overpass'
            ? 'OSM'
            : 'Demo OSM'
    );
  }

  return {
    tier: 1,
    openShell: true,
    unitBounds: {
      width: Number((frame.innerWidthMm / longestMm).toFixed(4)),
      height: Number((frame.innerHeightMm / longestMm).toFixed(4)),
      maxZ: Number((built.totalThicknessMm / longestMm).toFixed(4)),
    },
    hasWaterCutout: Boolean(settings.layers.water && settings.waterCutout),
    waterCutoutCells: built.waterCutoutCells,
    isFallback,
    estimatedPriceRsd,
    stats: {
      previewTriangles,
      gridWidth: built.width,
      gridHeight: built.height,
      sourceLabel: sourceParts.join(' + ') || 'Preview',
      buildingCount: cityData?.buildings.length ?? 0,
      roadCount: cityData?.roads.length ?? 0,
      minElevM: terrainGrid ? Math.round(terrainGrid.minElevation) : undefined,
      maxElevM: terrainGrid ? Math.round(terrainGrid.maxElevation) : undefined,
    },
    layers,
  };
}

/**
 * Watertight flat backing plate for water cutouts (drops directly behind the
 * map insert inside the wooden frame rabbet with 0.4 mm total clearance).
 */
export function buildWaterBackingPlateGeometry(
  innerWidthMm: number,
  innerHeightMm: number,
  thicknessMm = 1.0
): THREE.BufferGeometry {
  const w = Math.max(10, innerWidthMm - 0.4);
  const h = Math.max(10, innerHeightMm - 0.4);
  const t = Math.max(0.6, thicknessMm);
  const box = new THREE.BoxGeometry(w, h, t);
  box.translate(0, 0, t / 2);
  const nonIndexed = box.toNonIndexed();
  box.dispose();
  nonIndexed.deleteAttribute('uv');
  nonIndexed.deleteAttribute('normal');
  return nonIndexed;
}
