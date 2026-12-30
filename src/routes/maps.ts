import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requireRole } from '../auth/middleware.js';
import { TtlCache } from '../map-engine/cache.js';
import {
  calculatePriceRsd,
  findReliefMaterial,
  findWoodFinish,
  resolveFrameSize,
} from '../map-engine/catalog.js';
import { fetchTerrainGrid } from '../map-engine/elevation.js';
import { computeBoundsDimensionsKm } from '../map-engine/geocoder.js';
import { encode16BitGrayscalePng } from '../map-engine/heightmapExporter.js';
import {
  MAX_PREVIEW_GRID,
  buildMarkerPinsGeometries,
  buildTier1Preview,
  buildUnifiedMapMeshes,
  buildWaterBackingPlateGeometry,
} from '../map-engine/meshBuilder.js';
import { fetchHybridMapFeatures } from '../map-engine/hybridProvider.js';
import { fetchMapFeatures } from '../map-engine/overpass.js';
import { fetchOvertureMapFeatures } from '../map-engine/overtureProvider.js';
import { analyzePrintability } from '../map-engine/printabilityCheck.js';
import { buildWorkshopJobSpec, slugifyFilename } from '../map-engine/specExporter.js';
import { buildBinaryStl } from '../map-engine/stlExporter.js';
import { buildUnifiedSvg } from '../map-engine/svgExporter.js';
import { buildMultiPart3mf, buildZipBuffer, type ThreeMfPart } from '../map-engine/threeMfExporter.js';
import { buildPlatesReadme, splitNamedPartsIntoTiles } from '../map-engine/tileSplitter.js';
import type {
  CityData,
  FabricationSettings,
  GeoBounds,
  TerrainGrid,
  Tier1PreviewResponse,
} from '../map-engine/types.js';

export const MAX_BBOX_SPAN_DEG = 3.0;
export const MAX_BBOX_SPAN_KM = 250;
const NOMINATIM_USER_AGENT = 'zmi-radionica-be/0.1 (+https://zhmy.org)';

export interface SearchPlaceResult {
  displayName: string;
  shortName: string;
  lat: number;
  lng: number;
  boundingBox?: [number, number, number, number];
}

const previewCache = new TtlCache<Tier1PreviewResponse>(10 * 60 * 1000, 64);
const searchCache = new TtlCache<SearchPlaceResult[]>(30 * 60 * 1000, 128);

const mapLayersSchema = z.object({
  elevation: z.boolean().default(true),
  water: z.boolean().default(true),
  greenery: z.boolean().default(true),
  roads: z.boolean().default(true),
  buildings: z.boolean().default(true),
});

const boundsSchema = z
  .object({
    north: z.number().finite().min(-85).max(85),
    south: z.number().finite().min(-85).max(85),
    east: z.number().finite().min(-180).max(180),
    west: z.number().finite().min(-180).max(180),
  })
  .refine((b) => b.north > b.south, { message: 'north must be greater than south' })
  .refine((b) => b.east > b.west, { message: 'east must be greater than west' })
  .refine(
    (b) => b.north - b.south <= MAX_BBOX_SPAN_DEG && b.east - b.west <= MAX_BBOX_SPAN_DEG,
    { message: `Bounding box exceeds maximum span of ${MAX_BBOX_SPAN_DEG} degrees` }
  )
  .refine(
    (b) => {
      const dims = computeBoundsDimensionsKm(b);
      return Math.max(dims.widthKm, dims.heightKm) <= MAX_BBOX_SPAN_KM;
    },
    { message: `Bounding box exceeds maximum span of ${MAX_BBOX_SPAN_KM} km` }
  );

const markerSchema = z.object({
  id: z.string().min(1).max(64),
  icon: z.enum(['pin', 'home', 'heart', 'star', 'flag', 'anchor']),
  lat: z.number().finite().min(-85).max(85),
  lng: z.number().finite().min(-180).max(180),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#c83e37'),
  sizeMm: z.number().finite().min(6).max(32).default(14),
  heightMm: z.number().finite().min(2).max(14).default(4.5),
  label: z.string().max(40).optional(),
});

const mapRequestSchema = z.object({
  bounds: boundsSchema,
  mode: z.enum(['terrain', 'city']).default('city'),
  frameSizeId: z.string().min(1).default('25x25'),
  woodFinishId: z.string().min(1).default('oak'),
  reliefMaterialId: z.string().min(1).default('pla-ivory'),
  baseThicknessMm: z.number().finite().min(1.2).max(10).default(1.8),
  maxReliefHeightMm: z.number().finite().min(4).max(30).default(14),
  exaggeration: z.number().finite().min(0.5).max(4).default(1.4),
  smoothing: z.number().int().min(0).max(4).default(1),
  resolution: z.number().int().min(40).max(200).default(120),
  contourLayers: z.number().int().min(3).max(24).default(10),
  buildingScale: z.number().finite().min(0.3).max(2.5).default(1.0),
  plaqueTitle: z.string().max(80).default('ŽMI RADIONICA'),
  plaqueSubtitle: z.string().max(120).default(''),
  layers: mapLayersSchema.default({
    elevation: true,
    water: true,
    greenery: true,
    roads: true,
    buildings: true,
  }),
  colorStyle: z.enum(['material', 'natural']).default('natural'),
  waterCutout: z.boolean().default(true),
  markers: z.array(markerSchema).max(5).default([]),
  customPlatesX: z.number().int().min(1).max(8).optional(),
  customPlatesY: z.number().int().min(1).max(8).optional(),
  markerMount: z.enum(['socket', 'raised']).default('socket'),
  mapProvider: z.enum(['hybrid', 'overpass', 'overture']).default('hybrid'),
  filamentColorCount: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7)]).default(6),
  printerProfile: z.enum(['x2d', 'p3c']).default('p3c'),
  baseColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  waterColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  roadColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  buildingColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  greeneryColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  detailsColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});

const exportRequestSchema = mapRequestSchema.extend({
  format: z.enum(['3mf', 'x2d-layers', 'stl', 'pins-stl', 'png', 'svg', 'json']),
});

const searchQuerySchema = z.object({
  q: z.string().trim().min(2).max(120),
});

export interface MapRoutesOptions {
  previewRateLimitMax: number;
  searchRateLimitMax: number;
  offlineMapFallback: boolean;
}

function quantizeBoundsKey(bounds: GeoBounds): string {
  const q = (v: number) => (Math.round(v / 0.0025) * 0.0025).toFixed(4);
  return `${q(bounds.south)},${q(bounds.west)},${q(bounds.north)},${q(bounds.east)}`;
}

function buildPreviewCacheKey(
  bounds: GeoBounds,
  settings: FabricationSettings,
  offline: boolean
): string {
  return [
    offline ? 'off' : 'live',
    quantizeBoundsKey(bounds),
    settings.frameSizeId,
    settings.customPlatesX ?? '',
    settings.customPlatesY ?? '',
    settings.markerMount ?? 'socket',
    settings.mapProvider ?? 'hybrid',
    settings.woodFinishId,
    settings.reliefMaterialId,
    settings.baseThicknessMm,
    settings.maxReliefHeightMm,
    settings.exaggeration,
    settings.smoothing,
    settings.buildingScale,
    settings.waterCutout ? 1 : 0,
    settings.layers.elevation ? 1 : 0,
    settings.layers.water ? 1 : 0,
    settings.layers.greenery ? 1 : 0,
    settings.layers.roads ? 1 : 0,
    settings.layers.buildings ? 1 : 0,
    (settings.markers ?? [])
      .map(
        (m) =>
          `${m.icon}:${m.lat.toFixed(5)}:${m.lng.toFixed(5)}:${m.color}:${m.sizeMm}:${m.heightMm}`
      )
      .join(','),
  ].join('|');
}

async function fetchMapInputs(
  bounds: GeoBounds,
  settings: FabricationSettings,
  targetLongestSide: number,
  aspectRatio: number,
  offlineFallbackOnly: boolean
): Promise<{ terrainGrid: TerrainGrid | null; cityData: CityData | null }> {
  const needsOsm =
    settings.layers.water ||
    settings.layers.greenery ||
    settings.layers.roads ||
    settings.layers.buildings;

  const dimsKm = computeBoundsDimensionsKm(bounds);
  const maxSpanKm = Math.max(dimsKm.widthKm, dimsKm.heightKm);
  const includeBuildings = settings.layers.buildings && maxSpanKm <= 5.0;
  const includeMinorRoads = includeBuildings || maxSpanKm <= 5.5;

  const [terrainGrid, cityData] = await Promise.all([
    settings.layers.elevation
      ? fetchTerrainGrid(bounds, targetLongestSide, aspectRatio, {
          offlineFallbackOnly,
        })
      : Promise.resolve(null),
    needsOsm
      ? (settings.mapProvider ?? 'hybrid') === 'hybrid'
        ? fetchHybridMapFeatures(bounds, {
            includeBuildings,
            includeMinorRoads,
            offlineFallbackOnly,
          })
        : settings.mapProvider === 'overture'
          ? fetchOvertureMapFeatures(bounds, {
              includeBuildings,
              includeMinorRoads,
              offlineFallbackOnly,
            })
          : fetchMapFeatures(bounds, {
              includeBuildings,
              includeMinorRoads,
              offlineFallbackOnly,
            })
      : Promise.resolve(null),
  ]);

  return { terrainGrid, cityData };
}

export async function registerMapRoutes(
  app: FastifyInstance,
  opts: MapRoutesOptions
): Promise<void> {
  // Proxied, cached, rate-limited Nominatim place search (SIG-030)
  app.get(
    '/api/v1/maps/search',
    {
      config: {
        rateLimit: {
          max: opts.searchRateLimitMax,
          timeWindow: '1 minute',
          keyGenerator: (req) => req.authUser?.id ?? req.ip,
        },
      },
    },
    async (request, reply) => {
      const parsed = searchQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid search query',
          details: z.flattenError(parsed.error),
        });
      }

      const query = parsed.data.q;
      const cacheKey = query.toLowerCase();
      const cached = searchCache.get(cacheKey);
      if (cached) {
        return reply.code(200).send({ results: cached, cached: true });
      }

      if (opts.offlineMapFallback) {
        const mock: SearchPlaceResult[] = [
          {
            displayName: `${query}, Serbia`,
            shortName: query,
            lat: 44.8176,
            lng: 20.4569,
            boundingBox: [44.75, 44.88, 20.38, 20.53],
          },
        ];
        searchCache.set(cacheKey, mock);
        return reply.code(200).send({ results: mock, cached: false });
      }

      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(query)}`;
      const controller = new AbortController();
      const timer = globalThis.setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(url, {
          headers: {
            Accept: 'application/json',
            'User-Agent': NOMINATIM_USER_AGENT,
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          return reply.code(502).send({ error: `Upstream geocoder error (${res.status})` });
        }
        const data = (await res.json()) as Array<{
          display_name: string;
          lat: string;
          lon: string;
          boundingbox?: [string, string, string, string];
        }>;

        const results: SearchPlaceResult[] = data.map((item) => {
          const parts = item.display_name.split(',').map((p) => p.trim());
          return {
            displayName: item.display_name,
            shortName: parts.slice(0, 2).join(', '),
            lat: parseFloat(item.lat),
            lng: parseFloat(item.lon),
            boundingBox: item.boundingbox
              ? [
                  parseFloat(item.boundingbox[0]),
                  parseFloat(item.boundingbox[1]),
                  parseFloat(item.boundingbox[2]),
                  parseFloat(item.boundingbox[3]),
                ]
              : undefined,
          };
        });
        searchCache.set(cacheKey, results);
        return reply.code(200).send({ results, cached: false });
      } catch {
        return reply.code(504).send({ error: 'Geocoder request timed out or failed' });
      } finally {
        globalThis.clearTimeout(timer);
      }
    }
  );

  app.post(
    '/api/v1/maps/preview',
    {
      preHandler: [requireAuth],
      config: {
        rateLimit: {
          max: opts.previewRateLimitMax,
          timeWindow: '1 minute',
          keyGenerator: (req) => req.authUser?.id ?? req.ip,
        },
      },
    },
    async (request, reply) => {
      const parsed = mapRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid map preview payload',
          details: z.flattenError(parsed.error),
        });
      }

      const data = parsed.data;
      const frame = resolveFrameSize(
        data.frameSizeId,
        data.customPlatesX,
        data.customPlatesY
      );
      const wood = findWoodFinish(data.woodFinishId);
      const material = findReliefMaterial(data.reliefMaterialId);
      if (!frame || !wood || !material) {
        return reply.code(400).send({ error: 'Unknown frameSizeId, woodFinishId, or reliefMaterialId' });
      }

      const settings: FabricationSettings = {
        mode: data.mode,
        frameSizeId: data.frameSizeId,
        woodFinishId: data.woodFinishId,
        reliefMaterialId: data.reliefMaterialId,
        baseThicknessMm: data.baseThicknessMm,
        maxReliefHeightMm: data.maxReliefHeightMm,
        exaggeration: data.exaggeration,
        smoothing: data.smoothing,
        resolution: Math.min(data.resolution, MAX_PREVIEW_GRID),
        contourLayers: data.contourLayers,
        buildingScale: data.buildingScale,
        plaqueTitle: data.plaqueTitle,
        plaqueSubtitle: data.plaqueSubtitle,
        layers: data.layers,
        colorStyle: data.colorStyle,
        waterCutout: data.waterCutout,
        markers: data.markers,
        customPlatesX: data.customPlatesX,
        customPlatesY: data.customPlatesY,
        markerMount: data.markerMount,
        mapProvider: data.mapProvider,
        filamentColorCount: data.filamentColorCount,
        printerProfile: data.printerProfile,
        baseColorHex: data.baseColorHex,
        waterColorHex: data.waterColorHex,
        roadColorHex: data.roadColorHex,
        buildingColorHex: data.buildingColorHex,
        greeneryColorHex: data.greeneryColorHex,
        detailsColorHex: data.detailsColorHex,
      };

      const previewKey = buildPreviewCacheKey(data.bounds, settings, opts.offlineMapFallback);
      const cachedPreview = previewCache.get(previewKey);
      if (cachedPreview) {
        return reply.code(200).send(cachedPreview);
      }

      const aspectRatio = frame.innerWidthMm / frame.innerHeightMm;
      const targetLongest = Math.min(MAX_PREVIEW_GRID, settings.resolution);
      const { terrainGrid, cityData } = await fetchMapInputs(
        data.bounds,
        settings,
        targetLongest,
        aspectRatio,
        opts.offlineMapFallback
      );

      const preview = buildTier1Preview(terrainGrid, cityData, frame, settings, data.bounds);
      previewCache.set(previewKey, preview);
      return reply.code(200).send(preview);
    }
  );

  app.post(
    '/api/v1/admin/maps/printability',
    {
      preHandler: [requireRole(['ADMIN', 'OPERATOR'])],
    },
    async (request, reply) => {
      const parsed = mapRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid printability payload',
          details: z.flattenError(parsed.error),
        });
      }

      const data = parsed.data;
      const frame = resolveFrameSize(
        data.frameSizeId,
        data.customPlatesX,
        data.customPlatesY
      );
      const wood = findWoodFinish(data.woodFinishId);
      const material = findReliefMaterial(data.reliefMaterialId);
      if (!frame || !wood || !material) {
        return reply
          .code(400)
          .send({ error: 'Unknown frameSizeId, woodFinishId, or reliefMaterialId' });
      }

      const settings: FabricationSettings = {
        mode: data.mode,
        frameSizeId: data.frameSizeId,
        woodFinishId: data.woodFinishId,
        reliefMaterialId: data.reliefMaterialId,
        baseThicknessMm: data.baseThicknessMm,
        maxReliefHeightMm: data.maxReliefHeightMm,
        exaggeration: data.exaggeration,
        smoothing: data.smoothing,
        resolution: data.resolution,
        contourLayers: data.contourLayers,
        buildingScale: data.buildingScale,
        plaqueTitle: data.plaqueTitle,
        plaqueSubtitle: data.plaqueSubtitle,
        layers: data.layers,
        colorStyle: data.colorStyle,
        waterCutout: data.waterCutout,
        markers: data.markers,
        customPlatesX: data.customPlatesX,
        customPlatesY: data.customPlatesY,
        markerMount: data.markerMount,
        mapProvider: data.mapProvider,
        filamentColorCount: data.filamentColorCount,
        printerProfile: data.printerProfile,
        baseColorHex: data.baseColorHex,
        waterColorHex: data.waterColorHex,
        roadColorHex: data.roadColorHex,
        buildingColorHex: data.buildingColorHex,
        greeneryColorHex: data.greeneryColorHex,
        detailsColorHex: data.detailsColorHex,
      };

      const aspectRatio = frame.innerWidthMm / frame.innerHeightMm;
      const { terrainGrid, cityData } = await fetchMapInputs(
        data.bounds,
        settings,
        settings.resolution,
        aspectRatio,
        opts.offlineMapFallback
      );

      const built = buildUnifiedMapMeshes(terrainGrid, cityData, frame, settings, data.bounds);
      try {
        const printability = analyzePrintability(built);
        return reply.code(200).send({ printability });
      } finally {
        built.allExportGeometries.forEach((g) => g.dispose());
      }
    }
  );

  app.post(
    '/api/v1/admin/maps/export',
    {
      preHandler: [requireRole(['ADMIN', 'OPERATOR'])],
    },
    async (request, reply) => {
      const parsed = exportRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'Invalid export payload',
          details: z.flattenError(parsed.error),
        });
      }

      const data = parsed.data;
      const frame = resolveFrameSize(
        data.frameSizeId,
        data.customPlatesX,
        data.customPlatesY
      );
      const wood = findWoodFinish(data.woodFinishId);
      const material = findReliefMaterial(data.reliefMaterialId);
      if (!frame || !wood || !material) {
        return reply.code(400).send({ error: 'Unknown frameSizeId, woodFinishId, or reliefMaterialId' });
      }

      const settings: FabricationSettings = {
        mode: data.mode,
        frameSizeId: data.frameSizeId,
        woodFinishId: data.woodFinishId,
        reliefMaterialId: data.reliefMaterialId,
        baseThicknessMm: data.baseThicknessMm,
        maxReliefHeightMm: data.maxReliefHeightMm,
        exaggeration: data.exaggeration,
        smoothing: data.smoothing,
        resolution: data.resolution,
        contourLayers: data.contourLayers,
        buildingScale: data.buildingScale,
        plaqueTitle: data.plaqueTitle,
        plaqueSubtitle: data.plaqueSubtitle,
        layers: data.layers,
        colorStyle: data.colorStyle,
        waterCutout: data.waterCutout,
        markers: data.markers,
        customPlatesX: data.customPlatesX,
        customPlatesY: data.customPlatesY,
        markerMount: data.markerMount,
        mapProvider: data.mapProvider,
        filamentColorCount: data.filamentColorCount,
        printerProfile: data.printerProfile,
        baseColorHex: data.baseColorHex,
        waterColorHex: data.waterColorHex,
        roadColorHex: data.roadColorHex,
        buildingColorHex: data.buildingColorHex,
        greeneryColorHex: data.greeneryColorHex,
        detailsColorHex: data.detailsColorHex,
      };

      const slug = slugifyFilename(settings.plaqueTitle || 'zmi-map');
      const priceRsd = calculatePriceRsd(frame, wood, material);

      if (data.format === 'pins-stl') {
        if (!settings.markers || settings.markers.length === 0) {
          return reply.code(400).send({ error: 'No markers placed to export pins STL' });
        }
        const pinGeoms = buildMarkerPinsGeometries(frame, settings);
        try {
          const pinsStl = buildBinaryStl(
            pinGeoms,
            `zmi_radionica ${slug} pins (${frame.innerWidthMm}x${frame.innerHeightMm}mm)`
          );
          return reply
            .header('Content-Disposition', `attachment; filename="${slug}-pins.stl"`)
            .type('application/octet-stream')
            .send(pinsStl);
        } finally {
          pinGeoms.forEach((g) => g.dispose());
        }
      }

      if (data.format === 'json') {
        const jsonSpec = buildWorkshopJobSpec({
          bounds: data.bounds,
          frame,
          wood,
          material,
          settings,
          priceRsd,
        });
        return reply
          .header('Content-Disposition', `attachment; filename="${slug}-job-spec.json"`)
          .type('application/json; charset=utf-8')
          .send(jsonSpec);
      }

      const aspectRatio = frame.innerWidthMm / frame.innerHeightMm;
      const { terrainGrid, cityData } = await fetchMapInputs(
        data.bounds,
        settings,
        settings.resolution,
        aspectRatio,
        opts.offlineMapFallback
      );

      const cols = frame.platesX ?? 1;
      const rows = frame.platesY ?? 1;
      const isMultiPlate = cols > 1 || rows > 1;
      const tileW = frame.innerWidthMm / cols;
      const tileH = frame.innerHeightMm / rows;

      const built = buildUnifiedMapMeshes(
        terrainGrid,
        cityData,
        frame,
        settings,
        data.bounds,
        data.format === '3mf' || data.format === 'x2d-layers'
      );
      try {
        const isNat = settings.colorStyle === 'natural';
        const baseHex = settings.baseColorHex ?? material.hex;
        const waterHex = settings.waterColorHex ?? (isNat ? '#2a7ab8' : '#1767a3');
        const parkHex = isNat ? '#5a8f54' : (settings.greeneryColorHex ?? '#5a8f54');
        const roadHex = isNat ? '#5e646c' : (settings.roadColorHex ?? '#5e646c');
        const bldgHex = isNat ? '#9ea4ac' : (settings.buildingColorHex ?? '#9ea4ac');
        const detailHex = isNat ? '#9ca49b' : (settings.detailsColorHex ?? '#9ca49b');
        const markerHex = settings.markers?.[0]?.color ?? '#c83e37';

        if (data.format === '3mf') {
          const parts: ThreeMfPart[] = [
            { name: 'Base', geometry: built.baseGeometry, colorHex: baseHex },
            { name: 'Water', geometry: built.waterGeometry, colorHex: waterHex },
            { name: 'Parks', geometry: built.parksGeometry, colorHex: parkHex },
            { name: 'Details', geometry: built.detailsGeometry, colorHex: detailHex },
            { name: 'Roads', geometry: built.roadsGeometry, colorHex: roadHex },
            { name: 'Buildings', geometry: built.buildingsGeometry, colorHex: bldgHex },
            { name: 'Markers', geometry: built.markersGeometry, colorHex: markerHex },
          ];

          if (!isMultiPlate) {
            const threeMfBuffer = buildMultiPart3mf(parts, `zmi_radionica-${slug}`);
            return reply
              .header('Content-Disposition', `attachment; filename="${slug}-p3c.3mf"`)
              .type('model/3mf')
              .send(threeMfBuffer);
          }

          const tiles = splitNamedPartsIntoTiles(parts, frame);
          try {
            const zipEntries = tiles.map((tile) => ({
              name: `${slug}-plate-c${tile.col + 1}-r${tile.row + 1}.3mf`,
              data: buildMultiPart3mf(
                tile.parts,
                `zmi_radionica-${slug}-c${tile.col + 1}-r${tile.row + 1}`
              ),
            }));
            zipEntries.push({
              name: 'README-plates.txt',
              data: Buffer.from(
                buildPlatesReadme(slug, cols, rows, tileW, tileH, '3mf'),
                'utf8'
              ),
            });
            const zipBuffer = buildZipBuffer(zipEntries);
            return reply
              .header(
                'Content-Disposition',
                `attachment; filename="${slug}-p3c-plates-${cols}x${rows}-3mf.zip"`
              )
              .type('application/zip')
              .send(zipBuffer);
          } finally {
            for (const tile of tiles) {
              for (const tp of tile.parts) tp.geometry.dispose();
            }
          }
        }

        if (data.format === 'x2d-layers') {
          // X2D grouped-plate export: separates easy drop-in sheets (Water backing + Pins)
          // while keeping registered city/terrain features grouped together so tiny buildings
          // and park patches never have to be hand-aligned one by one.
          const zipEntries: Array<{ name: string; data: Buffer }> = [];

          // 1. Water backing plate (when water cutout is enabled — full insert rectangle, zero alignment)
          if (settings.layers.water && settings.waterCutout) {
            const backingGeom = buildWaterBackingPlateGeometry(
              frame.innerWidthMm,
              frame.innerHeightMm,
              1.0
            );
            try {
              const backingParts: ThreeMfPart[] = [
                { name: 'Water_Backing', geometry: backingGeom, colorHex: waterHex },
              ];
              if (!isMultiPlate) {
                zipEntries.push({
                  name: `01-water-backing.3mf`,
                  data: buildMultiPart3mf(backingParts, `zmi_radionica-${slug}-water-backing`),
                });
              } else {
                const backingTiles = splitNamedPartsIntoTiles(backingParts, frame);
                try {
                  for (const tile of backingTiles) {
                    zipEntries.push({
                      name: `01-water-backing-c${tile.col + 1}-r${tile.row + 1}.3mf`,
                      data: buildMultiPart3mf(
                        tile.parts,
                        `zmi_radionica-${slug}-water-backing-c${tile.col + 1}-r${tile.row + 1}`
                      ),
                    });
                  }
                } finally {
                  for (const tile of backingTiles) {
                    for (const tp of tile.parts) tp.geometry.dispose();
                  }
                }
              }
            } finally {
              backingGeom.dispose();
            }
          }

          // 2. Main registered map relief (Base, Parks, Roads, Buildings + Details grouped to avoid tiny loose parts)
          const mainParts: ThreeMfPart[] = [
            { name: 'Base', geometry: built.baseGeometry, colorHex: baseHex },
            ...(!settings.waterCutout
              ? [{ name: 'Water', geometry: built.waterGeometry, colorHex: waterHex }]
              : []),
            { name: 'Parks', geometry: built.parksGeometry, colorHex: parkHex },
            { name: 'Roads', geometry: built.roadsGeometry, colorHex: roadHex },
            { name: 'Buildings', geometry: built.buildingsGeometry, colorHex: bldgHex },
            // Group Details into Buildings color slot by default on X2D to save filament swaps
            { name: 'Details', geometry: built.detailsGeometry, colorHex: bldgHex },
            ...((settings.markerMount ?? 'socket') === 'raised'
              ? [{ name: 'Markers', geometry: built.markersGeometry, colorHex: markerHex }]
              : []),
          ];

          if (!isMultiPlate) {
            zipEntries.push({
              name: `02-map-relief.3mf`,
              data: buildMultiPart3mf(mainParts, `zmi_radionica-${slug}-x2d`),
            });
          } else {
            const mainTiles = splitNamedPartsIntoTiles(mainParts, frame);
            try {
              for (const tile of mainTiles) {
                zipEntries.push({
                  name: `02-map-relief-c${tile.col + 1}-r${tile.row + 1}.3mf`,
                  data: buildMultiPart3mf(
                    tile.parts,
                    `zmi_radionica-${slug}-x2d-c${tile.col + 1}-r${tile.row + 1}`
                  ),
                });
              }
            } finally {
              for (const tile of mainTiles) {
                for (const tp of tile.parts) tp.geometry.dispose();
              }
            }
          }

          // 3. Separate upside-down Pins STL (zero purge tower, drop into pin holes)
          if (settings.markers && settings.markers.length > 0) {
            const pinGeoms = buildMarkerPinsGeometries(frame, settings);
            try {
              zipEntries.push({
                name: `03-pins.stl`,
                data: buildBinaryStl(
                  pinGeoms,
                  `zmi_radionica ${slug} pins (${frame.innerWidthMm}x${frame.innerHeightMm}mm)`
                ),
              });
            } finally {
              pinGeoms.forEach((g) => g.dispose());
            }
          }

          const readme = [
            `zhmy / zmi_radionica — X2D Grouped Layer Export`,
            `Map: ${settings.plaqueTitle || slug}`,
            `Insert size: ${frame.innerWidthMm} x ${frame.innerHeightMm} mm (${cols}x${rows} plates)`,
            ``,
            `Assigned Colors:`,
            `  Base:       ${baseHex}`,
            `  Water:      ${waterHex} (${settings.waterCutout ? 'Cutout backing sheet — 01-water-backing.3mf' : 'Printed solid on main plate'})`,
            `  Parks:      ${parkHex}`,
            `  Roads:      ${roadHex}`,
            `  Buildings:  ${bldgHex} (Details grouped into Buildings slot to minimize swaps)`,
            `  Markers:    ${markerHex} (${settings.markers?.length ?? 0} placed — 03-pins.stl printed upside-down)`,
            ``,
            `Assembly (Zero Alignment Hassle):`,
            `  1. Drop 01-water-backing.3mf into the wooden frame first (if water cutout is ON).`,
            `  2. Print 02-map-relief.3mf (all tiny buildings, parks & roads stay registered on one body).`,
            `  3. Glue 03-pins.stl into the recessed pin sockets on the map.`,
          ].join('\n');

          zipEntries.push({
            name: 'README-x2d-assembly.txt',
            data: Buffer.from(readme, 'utf8'),
          });

          const zipBuffer = buildZipBuffer(zipEntries);
          return reply
            .header(
              'Content-Disposition',
              `attachment; filename="${slug}-x2d-layers.zip"`
            )
            .type('application/zip')
            .send(zipBuffer);
        }

        if (data.format === 'stl') {
          if (!isMultiPlate) {
            const stlBuffer = buildBinaryStl(
              built.allExportGeometries,
              `zmi_radionica ${slug} (${frame.innerWidthMm}x${frame.innerHeightMm}mm)`
            );
            return reply
              .header('Content-Disposition', `attachment; filename="${slug}.stl"`)
              .type('application/octet-stream')
              .send(stlBuffer);
          }

          const parts: ThreeMfPart[] = [
            { name: 'Base', geometry: built.baseGeometry },
            { name: 'Water', geometry: built.waterGeometry },
            { name: 'Parks', geometry: built.parksGeometry },
            { name: 'Details', geometry: built.detailsGeometry },
            { name: 'Roads', geometry: built.roadsGeometry },
            { name: 'Buildings', geometry: built.buildingsGeometry },
            { name: 'Markers', geometry: built.markersGeometry },
          ];
          const tiles = splitNamedPartsIntoTiles(parts, frame);
          try {
            const zipEntries = tiles.map((tile) => ({
              name: `${slug}-plate-c${tile.col + 1}-r${tile.row + 1}.stl`,
              data: buildBinaryStl(
                tile.parts.map((tp) => tp.geometry),
                `zmi_radionica ${slug} plate c${tile.col + 1}-r${tile.row + 1} (${tileW}x${tileH}mm)`
              ),
            }));
            zipEntries.push({
              name: 'README-plates.txt',
              data: Buffer.from(
                buildPlatesReadme(slug, cols, rows, tileW, tileH, 'stl'),
                'utf8'
              ),
            });
            const zipBuffer = buildZipBuffer(zipEntries);
            return reply
              .header(
                'Content-Disposition',
                `attachment; filename="${slug}-plates-${cols}x${rows}-stl.zip"`
              )
              .type('application/zip')
              .send(zipBuffer);
          } finally {
            for (const tile of tiles) {
              for (const tp of tile.parts) tp.geometry.dispose();
            }
          }
        }

        if (data.format === 'png') {
          const pngBuffer = encode16BitGrayscalePng(
            built.normalizedHeights,
            built.width,
            built.height
          );
          return reply
            .header('Content-Disposition', `attachment; filename="${slug}-heightmap-16bit.png"`)
            .type('image/png')
            .send(pngBuffer);
        }

        const svg = buildUnifiedSvg({
          normalizedHeights: built.normalizedHeights,
          cols: built.width,
          rows: built.height,
          cityData,
          frame,
          settings,
          bounds: data.bounds,
        });
        return reply
          .header('Content-Disposition', `attachment; filename="${slug}.svg"`)
          .type('image/svg+xml; charset=utf-8')
          .send(svg);
      } finally {
        built.allExportGeometries.forEach((g) => g.dispose());
      }
    }
  );
}
