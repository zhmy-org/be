import * as THREE from 'three';
import type { ThreeMfPart } from './threeMfExporter.js';
import type { FrameSize } from './types.js';

export interface SplitPlateTile {
  col: number;
  row: number;
  cols: number;
  rows: number;
  parts: ThreeMfPart[];
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface CutSegment {
  start: Vec3;
  end: Vec3;
}

function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  };
}

function intersectEdgePlane(a: Vec3, b: Vec3, sa: number, sb: number): Vec3 {
  const denom = sa - sb;
  const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, sa / denom)) : 0.5;
  return lerpVec3(a, b, t);
}

function quantKey2D(u: number, v: number): string {
  return `${Math.round(u * 10000)},${Math.round(v * 10000)}`;
}

function signedArea2D(pts: THREE.Vector2[]): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 * 0.5;
}

function pointInLoop2D(pt: THREE.Vector2, loop: THREE.Vector2[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const xi = loop[i].x;
    const yi = loop[i].y;
    const xj = loop[j].x;
    const yj = loop[j].y;
    const hit = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function simplifyLoopWithEdgeChains(rawPts: THREE.Vector2[]): {
  pts: THREE.Vector2[];
  edgeChains: Map<string, THREE.Vector2[]>;
} {
  const edgeChains = new Map<string, THREE.Vector2[]>();
  const cleaned: THREE.Vector2[] = [];
  for (const p of rawPts) {
    const prev = cleaned[cleaned.length - 1];
    if (!prev || p.distanceTo(prev) > 1e-4) {
      cleaned.push(p);
    }
  }
  if (cleaned.length >= 2 && cleaned[0].distanceTo(cleaned[cleaned.length - 1]) <= 1e-4) {
    cleaned.pop();
  }
  if (cleaned.length < 3) {
    return { pts: [], edgeChains };
  }

  const n = cleaned.length;
  const isCorner = new Uint8Array(n);
  let firstCorner = -1;
  let cornerCount = 0;

  for (let i = 0; i < n; i++) {
    const a = cleaned[(i + n - 1) % n];
    const b = cleaned[i];
    const c = cleaned[(i + 1) % n];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const lenAB = Math.hypot(abx, aby);
    const lenBC = Math.hypot(bcx, bcy);
    const cross = Math.abs(abx * bcy - aby * bcx);
    if (lenAB > 1e-5 && lenBC > 1e-5 && cross > 1e-4 * lenAB * lenBC) {
      isCorner[i] = 1;
      if (firstCorner === -1) firstCorner = i;
      cornerCount++;
    }
  }

  if (cornerCount < 3 || firstCorner === -1) {
    return { pts: [], edgeChains };
  }

  const simplified: THREE.Vector2[] = [];
  let prevCornerPt = cleaned[firstCorner];
  simplified.push(prevCornerPt);
  let midRun: THREE.Vector2[] = [];

  for (let step = 1; step <= n; step++) {
    const idx = (firstCorner + step) % n;
    const pt = cleaned[idx];
    if (isCorner[idx] === 1) {
      if (midRun.length > 0) {
        const key = `${quantKey2D(prevCornerPt.x, prevCornerPt.y)}->${quantKey2D(pt.x, pt.y)}`;
        edgeChains.set(key, midRun);
        midRun = [];
      }
      if (step < n) {
        simplified.push(pt);
        prevCornerPt = pt;
      }
    } else {
      midRun.push(pt);
    }
  }

  return { pts: simplified, edgeChains };
}

function makeEmptyGeometry(): THREE.BufferGeometry {
  const empty = new THREE.BufferGeometry();
  empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  return empty;
}

/**
 * Clips a closed (or mostly closed) 3D mesh against the half-space:
 *   nx * x + ny * y + nz * z <= d
 * Shell-aware: when a `shellId` attribute is present, each solid shell is clipped and
 * capped independently so touching row-houses / road segments never tangle cap loops.
 */
export function clipGeometryByPlane(
  rawGeom: THREE.BufferGeometry,
  nx: number,
  ny: number,
  nz: number,
  d: number
): THREE.BufferGeometry {
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-12) {
    return rawGeom.clone();
  }
  const unx = nx / len;
  const uny = ny / len;
  const unz = nz / len;
  const ud = d / len;

  const nonIdx = rawGeom.index ? rawGeom.toNonIndexed() : rawGeom;
  try {
    const pos = nonIdx.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos || pos.count < 3) {
      return makeEmptyGeometry();
    }

    const shellAttr = nonIdx.getAttribute('shellId') as THREE.BufferAttribute | undefined;
    const hasShellAttr = Boolean(shellAttr);
    const arr = pos.array as ArrayLike<number>;
    const triCount = Math.floor(pos.count / 3);

    // Group triangle indices by shellId (single group 0 when shellId attribute is absent)
    const shellTris = new Map<number, number[]>();
    for (let t = 0; t < triCount; t++) {
      const sid = shellAttr ? Math.round(shellAttr.getX(t * 3)) : 0;
      let list = shellTris.get(sid);
      if (!list) {
        list = [];
        shellTris.set(sid, list);
      }
      list.push(t);
    }

    // Orthonormal basis (t1, t2) on cut plane with t1 x t2 = +un
    const refX = Math.abs(unz) < 0.9 ? 0 : 1;
    const refY = 0;
    const refZ = Math.abs(unz) < 0.9 ? 1 : 0;
    const rawT1x = refY * unz - refZ * uny;
    const rawT1y = refZ * unx - refX * unz;
    const rawT1z = refX * uny - refY * unx;
    const t1Len = Math.hypot(rawT1x, rawT1y, rawT1z);
    const t1x = t1Len > 1e-9 ? rawT1x / t1Len : 1;
    const t1y = t1Len > 1e-9 ? rawT1y / t1Len : 0;
    const t1z = t1Len > 1e-9 ? rawT1z / t1Len : 0;
    const t2x = uny * t1z - unz * t1y;
    const t2y = unz * t1x - unx * t1z;
    const t2z = unx * t1y - uny * t1x;
    const ox = unx * ud;
    const oy = uny * ud;
    const oz = unz * ud;

    const project = (p: Vec3): THREE.Vector2 => {
      const dx = p.x - ox;
      const dy = p.y - oy;
      const dz = p.z - oz;
      return new THREE.Vector2(
        dx * t1x + dy * t1y + dz * t1z,
        dx * t2x + dy * t2y + dz * t2z
      );
    };

    const unproject = (u: number, v: number): Vec3 => ({
      x: ox + t1x * u + t2x * v,
      y: oy + t1y * u + t2y * v,
      z: oz + t1z * u + t2z * v,
    });

    const outPositions: number[] = [];
    const outShellIds: number[] = [];
    const signedDist = (p: Vec3): number => unx * p.x + uny * p.y + unz * p.z - ud;

    const pushTri = (a: Vec3, b: Vec3, c: Vec3, sid: number) => {
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const abz = b.z - a.z;
      const acx = c.x - a.x;
      const acy = c.y - a.y;
      const acz = c.z - a.z;
      const bcx = c.x - b.x;
      const bcy = c.y - b.y;
      const bcz = c.z - b.z;
      const abLenSq = abx * abx + aby * aby + abz * abz;
      const acLenSq = acx * acx + acy * acy + acz * acz;
      const bcLenSq = bcx * bcx + bcy * bcy + bcz * bcz;
      if (abLenSq < 1e-12 || acLenSq < 1e-12 || bcLenSq < 1e-12) return;
      outPositions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      if (hasShellAttr) {
        outShellIds.push(sid, sid, sid);
      }
    };

    for (const [sid, triIndices] of shellTris) {
      let anyIn = false;
      let anyOut = false;

      // Fast classify entire shell
      for (let idx = 0; idx < triIndices.length; idx++) {
        const i = triIndices[idx] * 9;
        for (let vOff = 0; vOff < 9; vOff += 3) {
          const s = unx * arr[i + vOff] + uny * arr[i + vOff + 1] + unz * arr[i + vOff + 2] - ud;
          if (s <= 0) anyIn = true;
          else anyOut = true;
        }
        if (anyIn && anyOut) break;
      }

      if (!anyIn) continue;
      if (!anyOut) {
        for (let idx = 0; idx < triIndices.length; idx++) {
          const i = triIndices[idx] * 9;
          pushTri(
            { x: arr[i], y: arr[i + 1], z: arr[i + 2] },
            { x: arr[i + 3], y: arr[i + 4], z: arr[i + 5] },
            { x: arr[i + 6], y: arr[i + 7], z: arr[i + 8] },
            sid
          );
        }
        continue;
      }

      const cutSegments: CutSegment[] = [];
      let shellStartLen = outPositions.length;

      for (let idx = 0; idx < triIndices.length; idx++) {
        const i = triIndices[idx] * 9;
        const v: [Vec3, Vec3, Vec3] = [
          { x: arr[i], y: arr[i + 1], z: arr[i + 2] },
          { x: arr[i + 3], y: arr[i + 4], z: arr[i + 5] },
          { x: arr[i + 6], y: arr[i + 7], z: arr[i + 8] },
        ];
        const s: [number, number, number] = [signedDist(v[0]), signedDist(v[1]), signedDist(v[2])];
        const inside: [boolean, boolean, boolean] = [s[0] <= 0, s[1] <= 0, s[2] <= 0];
        const inCount = (inside[0] ? 1 : 0) + (inside[1] ? 1 : 0) + (inside[2] ? 1 : 0);

        if (inCount === 0) continue;
        if (inCount === 3) {
          pushTri(v[0], v[1], v[2], sid);
          continue;
        }

        const poly: Vec3[] = [];
        let entryPt: Vec3 | null = null;
        let exitPt: Vec3 | null = null;

        for (let e = 0; e < 3; e++) {
          const next = (e + 1) % 3;
          const a = v[e];
          const b = v[next];
          const sa = s[e];
          const sb = s[next];
          const inA = inside[e];
          const inB = inside[next];

          if (inA) poly.push(a);
          if (inA !== inB) {
            const hit = intersectEdgePlane(a, b, sa, sb);
            poly.push(hit);
            if (inA) exitPt = hit;
            else entryPt = hit;
          }
        }

        if (poly.length >= 3) {
          for (let k = 1; k < poly.length - 1; k++) {
            pushTri(poly[0], poly[k], poly[k + 1], sid);
          }
        }

        if (entryPt && exitPt) {
          const segLen = Math.hypot(
            exitPt.x - entryPt.x,
            exitPt.y - entryPt.y,
            exitPt.z - entryPt.z
          );
          if (segLen > 1e-5) {
            cutSegments.push({ start: entryPt, end: exitPt });
          }
        }
      }

      if (cutSegments.length >= 3 && outPositions.length > shellStartLen && t1Len > 1e-9) {
        interface Edge2D {
          a: THREE.Vector2;
          b: THREE.Vector2;
          startKey: string;
          endKey: string;
          used: boolean;
        }

        const edges: Edge2D[] = [];
        const adj = new Map<string, Edge2D[]>();

        for (const seg of cutSegments) {
          const a = project(seg.start);
          const b = project(seg.end);
          const sk = quantKey2D(a.x, a.y);
          const ek = quantKey2D(b.x, b.y);
          if (sk === ek) continue;
          const edge: Edge2D = { a, b, startKey: sk, endKey: ek, used: false };
          edges.push(edge);
          let list = adj.get(sk);
          if (!list) {
            list = [];
            adj.set(sk, list);
          }
          list.push(edge);
        }

        const closedLoops: Array<{
          pts: THREE.Vector2[];
          area: number;
          edgeChains: Map<string, THREE.Vector2[]>;
        }> = [];
        for (const seed of edges) {
          if (seed.used) continue;
          seed.used = true;
          const rawLoop: THREE.Vector2[] = [seed.a];
          let curKey = seed.endKey;
          let curPt = seed.b;
          let closed = false;
          let guard = 0;

          while (guard++ <= edges.length) {
            if (curKey === seed.startKey) {
              closed = true;
              break;
            }
            const nextList = adj.get(curKey);
            let nextEdge: Edge2D | undefined;
            if (nextList) {
              for (const candidate of nextList) {
                if (!candidate.used) {
                  nextEdge = candidate;
                  break;
                }
              }
            }
            if (!nextEdge) break;
            nextEdge.used = true;
            rawLoop.push(curPt);
            curKey = nextEdge.endKey;
            curPt = nextEdge.b;
          }

          if (closed && rawLoop.length >= 3) {
            const { pts: simplified, edgeChains } = simplifyLoopWithEdgeChains(rawLoop);
            if (simplified.length >= 3) {
              const area = signedArea2D(simplified);
              if (Math.abs(area) > 1e-9) {
                closedLoops.push({ pts: simplified, area, edgeChains });
              }
            }
          }
        }

        if (closedLoops.length > 0) {
          const outers: Array<{
            pts: THREE.Vector2[];
            area: number;
            edgeChains: Map<string, THREE.Vector2[]>;
            holes: Array<{ pts: THREE.Vector2[]; edgeChains: Map<string, THREE.Vector2[]> }>;
          }> = [];
          const holes: Array<{
            pts: THREE.Vector2[];
            area: number;
            edgeChains: Map<string, THREE.Vector2[]>;
          }> = [];

          for (const l of closedLoops) {
            if (l.area > 0) {
              outers.push({ pts: l.pts, area: l.area, edgeChains: l.edgeChains, holes: [] });
            } else {
              holes.push(l);
            }
          }

          for (const hole of holes) {
            const probe = hole.pts[0];
            let bestOuter: (typeof outers)[number] | null = null;
            for (const outer of outers) {
              if (outer.area <= Math.abs(hole.area)) continue;
              if (pointInLoop2D(probe, outer.pts)) {
                if (!bestOuter || outer.area < bestOuter.area) {
                  bestOuter = outer;
                }
              }
            }
            if (bestOuter) {
              bestOuter.holes.push({ pts: hole.pts, edgeChains: hole.edgeChains });
            }
          }

          for (const outer of outers) {
            try {
              const mergedChains = new Map<string, THREE.Vector2[]>(outer.edgeChains);
              const holePtsList: THREE.Vector2[][] = [];
              for (const h of outer.holes) {
                holePtsList.push(h.pts);
                for (const [k, v] of h.edgeChains) mergedChains.set(k, v);
              }

              const getMidPoints = (a: THREE.Vector2, b: THREE.Vector2): THREE.Vector2[] | null => {
                const ka = quantKey2D(a.x, a.y);
                const kb = quantKey2D(b.x, b.y);
                const fwd = mergedChains.get(`${ka}->${kb}`);
                if (fwd && fwd.length > 0) return fwd;
                const rev = mergedChains.get(`${kb}->${ka}`);
                if (rev && rev.length > 0) return rev.slice().reverse();
                return null;
              };

              const emitSubdividedCapTri = (
                a: THREE.Vector2,
                b: THREE.Vector2,
                c: THREE.Vector2,
                depth = 0
              ) => {
                if (depth < 3) {
                  const midAB = getMidPoints(a, b);
                  if (midAB) {
                    let prev = a;
                    for (const mp of midAB) {
                      emitSubdividedCapTri(prev, mp, c, depth + 1);
                      prev = mp;
                    }
                    emitSubdividedCapTri(prev, b, c, depth + 1);
                    return;
                  }
                  const midBC = getMidPoints(b, c);
                  if (midBC) {
                    let prev = b;
                    for (const mp of midBC) {
                      emitSubdividedCapTri(a, prev, mp, depth + 1);
                      prev = mp;
                    }
                    emitSubdividedCapTri(a, prev, c, depth + 1);
                    return;
                  }
                  const midCA = getMidPoints(c, a);
                  if (midCA) {
                    let prev = c;
                    for (const mp of midCA) {
                      emitSubdividedCapTri(prev, mp, b, depth + 1);
                      prev = mp;
                    }
                    emitSubdividedCapTri(prev, a, b, depth + 1);
                    return;
                  }
                }
                const p0 = unproject(a.x, a.y);
                const p1 = unproject(b.x, b.y);
                const p2 = unproject(c.x, c.y);
                pushTri(p0, p1, p2, sid);
              };

              const faces = THREE.ShapeUtils.triangulateShape(outer.pts, holePtsList);
              const allPts: THREE.Vector2[] = [...outer.pts];
              for (const hPts of holePtsList) allPts.push(...hPts);
              for (const [i0, i1, i2] of faces) {
                const a = allPts[i0];
                let b = allPts[i1];
                let c = allPts[i2];
                // t1 x t2 = +un, so CCW in (t1, t2) faces +un directly
                const cross2d = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
                if (cross2d < 0) {
                  const tmp = b;
                  b = c;
                  c = tmp;
                }
                emitSubdividedCapTri(a, b, c, 0);
              }
            } catch {
              // Skip degenerate self-intersecting loops from noisy OSM/Overture polygons
            }
          }
        }
      }
    }

    if (outPositions.length < 9) {
      return makeEmptyGeometry();
    }

    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.BufferAttribute(new Float32Array(outPositions), 3));
    if (hasShellAttr) {
      out.setAttribute('shellId', new THREE.BufferAttribute(new Uint32Array(outShellIds), 1));
    }
    out.computeVertexNormals();
    return out;
  } finally {
    if (nonIdx !== rawGeom) nonIdx.dispose();
  }
}

/**
 * Splits multi-plate map parts along complementary 45-degree beveled scarf planes:
 *   - Vertical interior seams:   x - z = xCut
 *   - Horizontal interior seams: y - z = yCut
 * Every resulting plate is translated to sit centered at (0, 0) with Z = 0 untouched.
 */
export function splitNamedPartsIntoTiles(
  parts: ThreeMfPart[],
  frame: FrameSize
): SplitPlateTile[] {
  const cols = frame.platesX ?? 1;
  const rows = frame.platesY ?? 1;
  const widthMm = frame.innerWidthMm;
  const heightMm = frame.innerHeightMm;
  const tileW = widthMm / cols;
  const tileH = heightMm / rows;

  const tiles: SplitPlateTile[] = [];

  for (let row = 0; row < rows; row++) {
    const yTop = heightMm / 2 - row * tileH;
    const yBottom = heightMm / 2 - (row + 1) * tileH;
    const centerY = (yTop + yBottom) * 0.5;

    for (let col = 0; col < cols; col++) {
      const xLeft = -widthMm / 2 + col * tileW;
      const xRight = -widthMm / 2 + (col + 1) * tileW;
      const centerX = (xLeft + xRight) * 0.5;

      const tileParts: ThreeMfPart[] = [];

      for (const part of parts) {
        const pos = part.geometry.getAttribute('position');
        if (!pos || pos.count < 3) continue;

        let current: THREE.BufferGeometry = part.geometry;
        let ownsCurrent = false;

        const applyClip = (nx: number, ny: number, nz: number, d: number) => {
          const next = clipGeometryByPlane(current, nx, ny, nz, d);
          if (ownsCurrent) current.dispose();
          current = next;
          ownsCurrent = true;
        };

        if (col > 0) applyClip(-1, 0, 1, -xLeft);
        if (col < cols - 1) applyClip(1, 0, -1, xRight);
        if (row > 0) applyClip(0, 1, -1, yTop);
        if (row < rows - 1) applyClip(0, -1, 1, -yBottom);

        const outPos = current.getAttribute('position');
        if (!outPos || outPos.count < 3) {
          if (ownsCurrent) current.dispose();
          continue;
        }

        if (!ownsCurrent) {
          current = current.clone();
          ownsCurrent = true;
        }

        current.translate(-centerX, -centerY, 0);
        current.computeVertexNormals();
        tileParts.push({
          name: part.name,
          geometry: current,
          colorHex: part.colorHex,
        });
      }

      tiles.push({ col, row, cols, rows, parts: tileParts });
    }
  }

  return tiles;
}

export function buildPlatesReadme(
  slug: string,
  cols: number,
  rows: number,
  tileW: number,
  tileH: number,
  ext: '3mf' | 'stl'
): string {
  const lines = [
    `zmi_radionica — Multi-Plate Export (${cols}x${rows} grid)`,
    `Model: ${slug}`,
    `Nominal tile size: ${tileW} x ${tileH} mm (full plate footprint)`,
    `Format: .${ext.toUpperCase()} (all plates centered at X=0, Y=0, Z=0 on bed)`,
    ``,
    `Grid layout (West -> East = c1..c${cols}, North -> South = r1..r${rows}):`,
  ];

  for (let r = 1; r <= rows; r++) {
    const rowCells: string[] = [];
    for (let c = 1; c <= cols; c++) {
      rowCells.push(`${slug}-plate-c${c}-r${r}.${ext}`);
    }
    lines.push(`  Row ${r}: ${rowCells.join('  |  ')}`);
  }

  lines.push(
    ``,
    `45-degree beveled glue seams:`,
    `- Vertical seams (c <-> c+1) follow plane x - z = seamX (left plate overhangs at top, right plate tucks underneath).`,
    `- Horizontal seams (r <-> r+1) follow plane y - z = seamY (bottom plate overhangs at top, top plate tucks underneath).`,
    `- Dry-fit on a flat surface before gluing; CA glue or 2-part epoxy works well along the 45° scarf face.`
  );

  return `${lines.join('\n')}\n`;
}
