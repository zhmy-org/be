import type * as THREE from 'three';
import type { UnifiedBuildResult } from './meshBuilder.js';

export interface PrintabilityReport {
  isSupportFreeNonBridge: boolean;
  totalTriangles: number;
  minZMm: number;
  maxZMm: number;
  nonBridgeOverhangTriangles: number;
  bridgeOverhangTriangles: number;
  hasBridgeSpansOverCutout: boolean;
  warnings: string[];
}

interface LayerScanStats {
  triangles: number;
  overhangs: number;
  minZ: number;
  maxZ: number;
}

function scanGeometryOverhangs(
  geom: THREE.BufferGeometry,
  minZThreshold: number,
  maxZThreshold: number
): LayerScanStats {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos || pos.count < 3) {
    return { triangles: 0, overhangs: 0, minZ: Infinity, maxZ: -Infinity };
  }

  const arr = pos.array as ArrayLike<number>;
  const triCount = Math.floor(pos.count / 3);
  let overhangs = 0;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let t = 0; t < triCount; t++) {
    const i = t * 9;
    const ax = arr[i];
    const ay = arr[i + 1];
    const az = arr[i + 2];
    const bx = arr[i + 3];
    const by = arr[i + 4];
    const bz = arr[i + 5];
    const cx = arr[i + 6];
    const cy = arr[i + 7];
    const cz = arr[i + 8];

    const triMinZ = Math.min(az, bz, cz);
    const triMaxZ = Math.max(az, bz, cz);
    if (triMinZ < minZ) minZ = triMinZ;
    if (triMaxZ > maxZ) maxZ = triMaxZ;

    // Cross product (b - a) x (c - a)
    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    // Ignore degenerate/collinear triangles (< 5e-5 mm^2) whose float32 cross product can flip sign
    if (len < 1e-4) continue;

    if (nz / len < -0.5 && triMinZ > minZThreshold && triMaxZ > maxZThreshold) {
      overhangs++;
    }
  }

  return { triangles: triCount, overhangs, minZ, maxZ };
}

/**
 * Inspects full watertight STL geometry for downward-facing overhangs floating above the Z=0 build plate.
 * Bridges (in roadsGeometry over water cutouts) are reported separately since supports under bridges are acceptable.
 */
export function analyzePrintability(built: UnifiedBuildResult): PrintabilityReport {
  const nonBridgeLayers = [
    built.baseGeometry,
    built.parksGeometry,
    built.detailsGeometry,
    built.waterGeometry,
    built.buildingsGeometry,
    built.markersGeometry,
  ];

  let totalTriangles = 0;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let nonBridgeOverhangTriangles = 0;

  for (const geom of nonBridgeLayers) {
    const s = scanGeometryOverhangs(geom, 0.15, 0.25);
    totalTriangles += s.triangles;
    nonBridgeOverhangTriangles += s.overhangs;
    if (s.minZ < minZ) minZ = s.minZ;
    if (s.maxZ > maxZ) maxZ = s.maxZ;
  }

  const roadStats = scanGeometryOverhangs(built.roadsGeometry, 0.15, 0.15);
  totalTriangles += roadStats.triangles;
  if (roadStats.minZ < minZ) minZ = roadStats.minZ;
  if (roadStats.maxZ > maxZ) maxZ = roadStats.maxZ;

  const bridgeOverhangTriangles = roadStats.overhangs;
  const hasBridgeSpansOverCutout = bridgeOverhangTriangles > 0;
  const isSupportFreeNonBridge = nonBridgeOverhangTriangles === 0;
  const minZMm = Number.isFinite(minZ) ? Math.round(minZ * 100) / 100 : 0;
  const maxZMm = Number.isFinite(maxZ) ? Math.round(maxZ * 100) / 100 : 0;

  const warnings: string[] = [];
  if (minZMm > 0.15) {
    warnings.push(
      `Model minimum Z is ${minZMm.toFixed(2)} mm (not seated flat on Z = 0 build plate).`
    );
  }
  if (nonBridgeOverhangTriangles > 0) {
    warnings.push(
      `${nonBridgeOverhangTriangles} non-bridge overhang triangle(s) detected above the build plate.`
    );
  }
  if (bridgeOverhangTriangles > 0) {
    warnings.push(
      `Supports needed under bridges only (${bridgeOverhangTriangles} bridge span triangle(s) over water cutout).`
    );
  }

  return {
    isSupportFreeNonBridge,
    totalTriangles,
    minZMm,
    maxZMm,
    nonBridgeOverhangTriangles,
    bridgeOverhangTriangles,
    hasBridgeSpansOverCutout,
    warnings,
  };
}
