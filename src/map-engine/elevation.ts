import { PNG } from 'pngjs';
import { TtlCache } from './cache.js';
import type { GeoBounds, TerrainGrid } from './types.js';

const TILE_SIZE = 256;
const USER_AGENT = 'zmi-radionica-be/0.1 (+https://github.com/zhmy-workshop)';

const tileCache = new TtlCache<PNG>(60 * 60 * 1000, 256);
const gridCache = new TtlCache<TerrainGrid>(15 * 60 * 1000, 64);

export const MAX_ELEVATION_TILES = 16;

function quantizeCoord(value: number, step = 0.005): string {
  return (Math.round(value / step) * step).toFixed(3);
}

function lngToTileX(lng: number, zoom: number): number {
  return ((lng + 180) / 360) * Math.pow(2, zoom);
}

function latToTileY(lat: number, zoom: number): number {
  const rad = (lat * Math.PI) / 180;
  return (
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) *
    Math.pow(2, zoom)
  );
}

export function computeTileSpan(bounds: GeoBounds, zoom: number): {
  minTileX: number;
  maxTileX: number;
  minTileY: number;
  maxTileY: number;
  tileCount: number;
} {
  const minTileX = Math.floor(lngToTileX(bounds.west, zoom));
  const maxTileX = Math.floor(lngToTileX(bounds.east, zoom));
  const minTileY = Math.floor(latToTileY(bounds.north, zoom));
  const maxTileY = Math.floor(latToTileY(bounds.south, zoom));
  const tileCount = (maxTileX - minTileX + 1) * (maxTileY - minTileY + 1);
  return { minTileX, maxTileX, minTileY, maxTileY, tileCount };
}

/**
 * Chooses the highest zoom that stays strictly within MAX_ELEVATION_TILES (16).
 * Scans down to z=0 so wide bboxes can never explode back up to z=8 (SIG-035).
 */
export function chooseOptimalZoom(bounds: GeoBounds, targetCols: number): number {
  for (let z = 14; z >= 0; z--) {
    const { minTileX, maxTileX, tileCount } = computeTileSpan(bounds, z);
    const tilesX = maxTileX - minTileX + 1;
    if (tileCount <= 12 && tilesX * TILE_SIZE >= targetCols * 0.7) {
      return z;
    }
    if (tileCount <= 9) {
      return z;
    }
  }
  return 0;
}

async function fetchTerrariumTile(z: number, x: number, y: number): Promise<PNG> {
  const cacheKey = `${z}/${x}/${y}`;
  const cached = tileCache.get(cacheKey);
  if (cached) return cached;

  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Failed tile ${cacheKey} (${res.status})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const png = PNG.sync.read(buf);
    tileCache.set(cacheKey, png);
    return png;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

function decodeTerrarium(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function smoothGrid(
  source: Float32Array,
  width: number,
  height: number,
  passes: number
): Float32Array {
  let current = new Float32Array(source);
  let next = new Float32Array(source.length);

  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let weight = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = Math.min(height - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const nx = Math.min(width - 1, Math.max(0, x + dx));
            const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
            sum += current[ny * width + nx] * w;
            weight += w;
          }
        }
        next[y * width + x] = sum / weight;
      }
    }
    const tmp = current;
    current = next;
    next = tmp;
  }

  return current;
}

export function generateProceduralTerrain(
  bounds: GeoBounds,
  cols: number,
  rows: number
): TerrainGrid {
  const seed =
    Math.abs(Math.sin(bounds.north * 12.9898 + bounds.west * 78.233)) * 1000;
  const elevations = new Float32Array(cols * rows);
  let minElevation = Infinity;
  let maxElevation = -Infinity;

  const hash = (x: number, y: number) => {
    const h = Math.sin(x * 127.1 + y * 311.7 + seed) * 43758.5453;
    return h - Math.floor(h);
  };

  const valueNoise = (x: number, y: number) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash(ix, iy);
    const b = hash(ix + 1, iy);
    const c = hash(ix, iy + 1);
    const d = hash(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };

  for (let r = 0; r < rows; r++) {
    const v = r / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const u = c / (cols - 1);
      let h = 0;
      let amp = 520;
      let freq = 2.6;
      for (let oct = 0; oct < 5; oct++) {
        const n = valueNoise(u * freq + oct * 3.1, v * freq + oct * 1.7);
        const ridge = 1 - Math.abs(n * 2 - 1);
        h += ridge * ridge * amp;
        amp *= 0.48;
        freq *= 2.08;
      }
      const riverCenter = 0.5 + 0.14 * Math.sin(u * Math.PI * 2.2 + 0.6);
      const dist = Math.abs(v - riverCenter);
      const canyon = Math.exp(-Math.pow(dist / 0.085, 2)) * 280;
      const elev = Math.max(120, 340 + h - canyon);
      elevations[r * cols + c] = elev;
      if (elev < minElevation) minElevation = elev;
      if (elev > maxElevation) maxElevation = elev;
    }
  }

  return {
    width: cols,
    height: rows,
    elevations,
    minElevation,
    maxElevation,
    bounds,
    source: 'procedural-fallback',
  };
}

export interface TerrainFetchOptions {
  offlineFallbackOnly?: boolean;
}

export async function fetchTerrainGrid(
  bounds: GeoBounds,
  targetLongestSide: number,
  aspectRatio: number,
  options: TerrainFetchOptions = {}
): Promise<TerrainGrid> {
  const cols =
    aspectRatio >= 1
      ? targetLongestSide
      : Math.max(32, Math.round(targetLongestSide * aspectRatio));
  const rows =
    aspectRatio >= 1
      ? Math.max(32, Math.round(targetLongestSide / aspectRatio))
      : targetLongestSide;

  if (options.offlineFallbackOnly) {
    return generateProceduralTerrain(bounds, cols, rows);
  }

  const cacheKey = `${quantizeCoord(bounds.south)},${quantizeCoord(bounds.west)},${quantizeCoord(bounds.north)},${quantizeCoord(bounds.east)}|${cols}x${rows}`;
  const cached = gridCache.get(cacheKey);
  if (cached) return cached;

  try {
    const zoom = chooseOptimalZoom(bounds, Math.max(cols, rows));
    const { minTileX, maxTileX, minTileY, maxTileY, tileCount } = computeTileSpan(bounds, zoom);
    if (tileCount > MAX_ELEVATION_TILES) {
      return generateProceduralTerrain(bounds, cols, rows);
    }

    const tilesWide = maxTileX - minTileX + 1;
    const tilesHigh = maxTileY - minTileY + 1;
    const mosaicWidth = tilesWide * TILE_SIZE;
    const mosaicHeight = tilesHigh * TILE_SIZE;

    const tileMap = new Map<string, PNG>();
    const tilePromises: Promise<void>[] = [];
    for (let ty = minTileY; ty <= maxTileY; ty++) {
      for (let tx = minTileX; tx <= maxTileX; tx++) {
        tilePromises.push(
          fetchTerrariumTile(zoom, tx, ty).then((png) => {
            tileMap.set(`${tx}:${ty}`, png);
          })
        );
      }
    }
    await Promise.all(tilePromises);

    const pixelAt = (ix: number, iy: number): number => {
      const cx = Math.min(mosaicWidth - 1, Math.max(0, ix));
      const cy = Math.min(mosaicHeight - 1, Math.max(0, iy));
      const txOffset = Math.floor(cx / TILE_SIZE);
      const tyOffset = Math.floor(cy / TILE_SIZE);
      const px = cx - txOffset * TILE_SIZE;
      const py = cy - tyOffset * TILE_SIZE;
      const tile = tileMap.get(`${minTileX + txOffset}:${minTileY + tyOffset}`);
      if (!tile) return 0;
      const idx = (py * tile.width + px) * 4;
      return decodeTerrarium(tile.data[idx], tile.data[idx + 1], tile.data[idx + 2]);
    };

    const sampleElevation = (px: number, py: number): number => {
      const cx = Math.min(mosaicWidth - 1, Math.max(0, px));
      const cy = Math.min(mosaicHeight - 1, Math.max(0, py));
      const x0 = Math.floor(cx);
      const y0 = Math.floor(cy);
      const x1 = Math.min(mosaicWidth - 1, x0 + 1);
      const y1 = Math.min(mosaicHeight - 1, y0 + 1);
      const fx = cx - x0;
      const fy = cy - y0;

      const v00 = pixelAt(x0, y0);
      const v10 = pixelAt(x1, y0);
      const v01 = pixelAt(x0, y1);
      const v11 = pixelAt(x1, y1);

      const top = v00 + (v10 - v00) * fx;
      const bottom = v01 + (v11 - v01) * fx;
      return top + (bottom - top) * fy;
    };

    const elevations = new Float32Array(cols * rows);
    let minElevation = Infinity;
    let maxElevation = -Infinity;

    for (let r = 0; r < rows; r++) {
      const lat = bounds.north - (r / (rows - 1)) * (bounds.north - bounds.south);
      const py = (latToTileY(lat, zoom) - minTileY) * TILE_SIZE;

      for (let c = 0; c < cols; c++) {
        const lng = bounds.west + (c / (cols - 1)) * (bounds.east - bounds.west);
        const px = (lngToTileX(lng, zoom) - minTileX) * TILE_SIZE;
        const elev = sampleElevation(px, py);
        elevations[r * cols + c] = elev;
        if (elev < minElevation) minElevation = elev;
        if (elev > maxElevation) maxElevation = elev;
      }
    }

    const result: TerrainGrid = {
      width: cols,
      height: rows,
      elevations,
      minElevation,
      maxElevation,
      bounds,
      source: 'aws-terrarium',
    };
    gridCache.set(cacheKey, result);
    return result;
  } catch {
    return generateProceduralTerrain(bounds, cols, rows);
  }
}
