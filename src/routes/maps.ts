import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, requireRole } from '../auth/middleware.js';
import {
  calculatePriceRsd,
  findFrameSize,
  findReliefMaterial,
  findWoodFinish,
} from '../map-engine/catalog.js';
import { fetchTerrainGrid } from '../map-engine/elevation.js';
import { computeBoundsDimensionsKm } from '../map-engine/geocoder.js';
import { encode16BitGrayscalePng } from '../map-engine/heightmapExporter.js';
import {
  MAX_PREVIEW_GRID,
  buildTier1Preview,
  buildUnifiedMapMeshes,
} from '../map-engine/meshBuilder.js';
import { fetchMapFeatures } from '../map-engine/overpass.js';
import { buildWorkshopJobSpec, slugifyFilename } from '../map-engine/specExporter.js';
import { buildBinaryStl } from '../map-engine/stlExporter.js';
import { buildUnifiedSvg } from '../map-engine/svgExporter.js';
import type { CityData, FabricationSettings, GeoBounds, TerrainGrid } from '../map-engine/types.js';

const mapLayersSchema = z.object({
  elevation: z.boolean().default(true),
  water: z.boolean().default(true),
  greenery: z.boolean().default(true),
  roads: z.boolean().default(true),
  buildings: z.boolean().default(false),
});

const mapRequestSchema = z.object({
  bounds: z
    .object({
      north: z.number().min(-85).max(85),
      south: z.number().min(-85).max(85),
      east: z.number().min(-180).max(180),
      west: z.number().min(-180).max(180),
    })
    .refine((b) => b.north > b.south, { message: 'north must be greater than south' })
    .refine((b) => b.east > b.west, { message: 'east must be greater than west' }),
  mode: z.enum(['terrain', 'city']).default('terrain'),
  frameSizeId: z.string().min(1).default('30x30'),
  woodFinishId: z.string().min(1).default('oak'),
  reliefMaterialId: z.string().min(1).default('pla-ivory'),
  baseThicknessMm: z.number().min(2).max(10).default(3.5),
  maxReliefHeightMm: z.number().min(4).max(30).default(14),
  exaggeration: z.number().min(0.5).max(4).default(1.4),
  smoothing: z.number().int().min(0).max(4).default(1),
  resolution: z.number().int().min(40).max(200).default(120),
  contourLayers: z.number().int().min(3).max(24).default(10),
  buildingScale: z.number().min(0.3).max(2.5).default(1.0),
  plaqueTitle: z.string().max(80).default('ŽMI RADIONICA'),
  plaqueSubtitle: z.string().max(120).default(''),
  layers: mapLayersSchema.default({
    elevation: true,
    water: true,
    greenery: true,
    roads: true,
    buildings: false,
  }),
  colorStyle: z.enum(['material', 'natural']).default('natural'),
  waterCutout: z.boolean().default(false),
});

const exportRequestSchema = mapRequestSchema.extend({
  format: z.enum(['stl', 'png', 'svg', 'json']),
});

export interface MapRoutesOptions {
  previewRateLimitMax: number;
  offlineMapFallback: boolean;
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
      ? fetchMapFeatures(bounds, {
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
          details: parsed.error.flatten(),
        });
      }

      const data = parsed.data;
      const frame = findFrameSize(data.frameSizeId);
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
      };

      const aspectRatio = frame.innerWidthMm / frame.innerHeightMm;
      const targetLongest = Math.min(MAX_PREVIEW_GRID, settings.resolution);
      const { terrainGrid, cityData } = await fetchMapInputs(
        data.bounds,
        settings,
        targetLongest,
        aspectRatio,
        opts.offlineMapFallback
      );

      const preview = buildTier1Preview(terrainGrid, cityData, frame, settings);
      return reply.code(200).send(preview);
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
          details: parsed.error.flatten(),
        });
      }

      const data = parsed.data;
      const frame = findFrameSize(data.frameSizeId);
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
      };

      const slug = slugifyFilename(settings.plaqueTitle || 'zmi-map');
      const priceRsd = calculatePriceRsd(frame, wood, material);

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

      const built = buildUnifiedMapMeshes(terrainGrid, cityData, frame, settings);
      try {
        if (data.format === 'stl') {
          const stlBuffer = buildBinaryStl(
            built.allExportGeometries,
            `zmi_radionica ${slug} (${frame.innerWidthMm}x${frame.innerHeightMm}mm)`
          );
          return reply
            .header('Content-Disposition', `attachment; filename="${slug}.stl"`)
            .type('application/octet-stream')
            .send(stlBuffer);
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
