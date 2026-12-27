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

function makeEmptyGeometry(): THREE.BufferGeometry {
  const empty = new THREE.BufferGeometry();
  empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
  return empty;
}

/**
 * Clips a closed (or mostly closed) 3D mesh against the half-space:
 *   nx * x + ny * y + nz * z <= d
 * and stitches closed cross-section loops with watertight earcut caps facing +n.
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

    const arr = pos.array as ArrayLike<number>;
    const triCount = Math.floor(pos.count / 3);
    const outPositions: number[] = [];
    const cutSegments: CutSegment[] = [];

    const pushTri = (a: Vec3, b: Vec3, c: Vec3) => {
      outPositions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    };

    const signedDist = (p: Vec3): number => unx * p.x + uny * p.y + unz * p.z - ud;

    for (let t = 0; t < triCount; t++) {
      const i = t * 9;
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
        pushTri(v[0], v[1], v[2]);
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

        if (inA) {
          poly.push(a);
        }
        if (inA !== inB) {
          const hit = intersectEdgePlane(a, b, sa, sb);
          poly.push(hit);
          if (inA) {
            exitPt = hit;
          } else {
            entryPt = hit;
          }
        }
      }

      if (poly.length >= 3) {
        for (let k = 1; k < poly.length - 1; k++) {
          pushTri(poly[0], poly[k], poly[k + 1]);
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

    // Build orthonormal basis (t1, t2) on the cut plane with t1 x t2 = +un
    if (cutSegments.length >= 3 && outPositions.length > 0) {
      const refX = Math.abs(unz) < 0.9 ? 0 : 1;
      const refY = 0;
      const refZ = Math.abs(unz) < 0.9 ? 1 : 0;
      const rawT1x = refY * unz - refZ * uny;
      const rawT1y = refZ * unx - refX * unz;
      const rawT1z = refX * uny - refY * unx;
      const t1Len = Math.hypot(rawT1x, rawT1y, rawT1z);

      if (t1Len > 1e-9) {
        const t1x = rawT1x / t1Len;
        const t1y = rawT1y / t1Len;
        const t1z = rawT1z / t1Len;
        // t2 = un x t1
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

        const closedLoops: Array<{ pts: THREE.Vector2[]; area: number }> = [];
        for (const seed of edges) {
          if (seed.used) continue;
          seed.used = true;
          const loop: THREE.Vector2[] = [seed.a];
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
            loop.push(curPt);
            curKey = nextEdge.endKey;
            curPt = nextEdge.b;
          }

          if (closed && loop.length >= 3) {
            const area = signedArea2D(loop);
            if (Math.abs(area) > 1e-4) {
              closedLoops.push({ pts: loop, area });
            }
          }
        }

        if (closedLoops.length > 0) {
          const outers: Array<{ pts: THREE.Vector2[]; area: number; holes: THREE.Vector2[][] }> =
            [];
          const holes: Array<{ pts: THREE.Vector2[]; area: number }> = [];

          for (const l of closedLoops) {
            if (l.area > 0) {
              outers.push({ pts: l.pts, area: l.area, holes: [] });
            } else {
              holes.push(l);
            }
          }

          // Assign each hole to the smallest-area outer loop containing it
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
              bestOuter.holes.push(hole.pts);
            }
          }

          for (const outer of outers) {
            try {
              const faces = THREE.ShapeUtils.triangulateShape(outer.pts, outer.holes);
              const allPts: THREE.Vector2[] = [...outer.pts];
              for (const h of outer.holes) {
                allPts.push(...h);
              }
              for (const [i0, i1, i2] of faces) {
                const p0 = unproject(allPts[i0].x, allPts[i0].y);
                let p1 = unproject(allPts[i1].x, allPts[i1].y);
                let p2 = unproject(allPts[i2].x, allPts[i2].y);

                const abx = p1.x - p0.x;
                const aby = p1.y - p0.y;
                const abz = p1.z - p0.z;
                const acx = p2.x - p0.x;
                const acy = p2.y - p0.y;
                const acz = p2.z - p0.z;
                const cx = aby * acz - abz * acy;
                const cy = abz * acx - abx * acz;
                const cz = abx * acy - aby * acx;
                if (cx * unx + cy * uny + cz * unz < 0) {
                  const tmp = p1;
                  p1 = p2;
                  p2 = tmp;
                }
                pushTri(p0, p1, p2);
              }
            } catch {
              // Gracefully skip degenerate self-intersecting loops from noisy OSM/Overture polygons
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

        // Left interior seam: keep x - z >= xLeft  =>  -x + z <= -xLeft
        if (col > 0) applyClip(-1, 0, 1, -xLeft);
        // Right interior seam: keep x - z <= xRight =>  x - z <= xRight
        if (col < cols - 1) applyClip(1, 0, -1, xRight);
        // Top interior seam: keep y - z <= yTop     =>  y - z <= yTop
        if (row > 0) applyClip(0, 1, -1, yTop);
        // Bottom interior seam: keep y - z >= yBottom => -y + z <= -yBottom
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
