import { X2D_TILE_MM, getMarkerSocketSpec } from './catalog.js';
import { computeBoundsDimensionsKm } from './geocoder.js';
import type {
  FabricationSettings,
  FrameSize,
  GeoBounds,
  ReliefMaterial,
  WoodFinish,
} from './types.js';

export function buildWorkshopJobSpec(params: {
  bounds: GeoBounds;
  frame: FrameSize;
  wood: WoodFinish;
  material: ReliefMaterial;
  settings: FabricationSettings;
  priceRsd: number;
}): string {
  const { bounds, frame, wood, material, settings, priceRsd } = params;
  const dimsKm = computeBoundsDimensionsKm(bounds);
  const mapScale = Math.round((dimsKm.widthKm * 1_000_000) / frame.innerWidthMm);

  const spec = {
    workshop: 'žmi_radionica (zhmy)',
    generatedAt: new Date().toISOString(),
    productType: 'framed-3d-map',
    mode: settings.mode,
    layers: settings.layers,
    colorStyle: settings.colorStyle,
    printerProfile: settings.printerProfile ?? 'p3c',
    filamentColors: {
      style: settings.colorStyle,
      count: settings.colorStyle === 'natural' ? 'natural' : (settings.filamentColorCount ?? 6),
      baseHex: settings.baseColorHex ?? material.hex,
      waterHex: settings.waterColorHex ?? (settings.colorStyle === 'natural' ? '#2a7ab8' : '#1767a3'),
      roadHex: settings.roadColorHex ?? material.roadHex,
      buildingHex: settings.buildingColorHex ?? '#9ea4ac',
      greeneryHex: settings.greeneryColorHex ?? material.parkHex,
      detailsHex: settings.detailsColorHex ?? '#9ca49b',
    },
    waterCutout: settings.waterCutout,
    waterBackingNote:
      settings.waterCutout && settings.layers.water
        ? `Water features are cut completely through to Z=0. Place a backing plate/sheet in ${settings.waterColorHex ?? '#1767a3'} matching innerInsertWidthMm x innerInsertHeightMm beneath the relief (included as 01-water-backing.3mf in X2D grouped export).`
        : null,
    plaque: {
      title: settings.plaqueTitle,
      subtitle: settings.plaqueSubtitle,
    },
    geography: {
      bounds,
      center: { lat: dimsKm.centerLat, lng: dimsKm.centerLng },
      realWorldSizeKm: {
        width: Number(dimsKm.widthKm.toFixed(3)),
        height: Number(dimsKm.heightKm.toFixed(3)),
      },
      approximateScale: `1:${mapScale.toLocaleString('en-US')}`,
    },
    woodFrameCutListMm: {
      species: wood.nameEn,
      speciesSr: wood.nameSr,
      outerWidthMm: frame.outerWidthMm,
      outerHeightMm: frame.outerHeightMm,
      innerInsertWidthMm: frame.innerWidthMm,
      innerInsertHeightMm: frame.innerHeightMm,
      rabbetClearanceMm: 0.5,
      moldingWidthMm: frame.borderMm,
      frameDepthMm: frame.depthMm,
    },
    fabricationInsertMm: {
      material: material.nameEn,
      process: material.process,
      insertWidthMm: frame.innerWidthMm,
      insertHeightMm: frame.innerHeightMm,
      baseThicknessMm: settings.baseThicknessMm,
      maxReliefHeightMm: settings.maxReliefHeightMm,
      totalMaxThicknessMm: Number(
        (settings.baseThicknessMm + settings.maxReliefHeightMm).toFixed(2)
      ),
      exaggeration: settings.exaggeration,
      smoothingPasses: settings.smoothing,
      meshResolution: settings.resolution,
      svgContourLayers: settings.contourLayers,
      buildingScale: settings.buildingScale,
    },
    pricing: {
      estimatedPriceRsd: priceRsd,
      estimatedPriceEur: Math.round(priceRsd / 117.2),
    },
    plates: {
      cols: frame.platesX ?? 1,
      rows: frame.platesY ?? 1,
      tileMm: X2D_TILE_MM,
    },
    markerMount: settings.markerMount ?? 'socket',
    markerSocketSpec: getMarkerSocketSpec(frame),
    markers: (settings.markers ?? [])
      .map((m) => {
        const lonSpan = bounds.east - bounds.west;
        const latSpan = bounds.north - bounds.south;
        const nx = lonSpan > 0 ? (m.lng - bounds.west) / lonSpan : -1;
        const ny = latSpan > 0 ? (bounds.north - m.lat) / latSpan : -1;
        return {
          id: m.id,
          icon: m.icon,
          lat: m.lat,
          lng: m.lng,
          xMm: Number((nx * frame.innerWidthMm).toFixed(2)),
          yMm: Number((ny * frame.innerHeightMm).toFixed(2)),
          sizeMm: m.sizeMm,
          heightMm: m.heightMm,
          color: m.color,
          label: m.label ?? '',
          insideBounds: nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1,
        };
      }),
  };

  return JSON.stringify(spec, null, 2);
}

export function slugifyFilename(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return ascii || 'zmi-radionica-map';
}
