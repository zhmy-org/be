import type { FrameSize, MarkerSocketSpec, ReliefMaterial, WoodFinish } from './types.js';

export const X2D_TILE_MM = 190;

const LEGACY_FRAME_ALIASES: Record<string, string> = {
  '20x20': '24x14',
  '24x15': '24x14',
  '30x30': '25x25',
  '30x40': '44x25',
  '54x30': '44x25',
  '40x50': '44x44',
  '54x54': '44x44',
};

export const FRAME_SIZES: FrameSize[] = [
  {
    id: '14x14',
    labelSr: '14.5 × 14.5 cm (Mini Sto XS)',
    labelEn: '14.5 × 14.5 cm (Mini Desk XS)',
    outerWidthMm: 145,
    outerHeightMm: 145,
    innerWidthMm: 95,
    innerHeightMm: 95,
    borderMm: 25,
    depthMm: 24,
    priceRsd: 2600,
    platesX: 1,
    platesY: 1,
  },
  {
    id: '24x14',
    labelSr: '24 × 14.5 cm (Sto S)',
    labelEn: '24 × 14.5 cm (Desk S)',
    outerWidthMm: 240,
    outerHeightMm: 145,
    innerWidthMm: 190,
    innerHeightMm: 95,
    borderMm: 25,
    depthMm: 26,
    priceRsd: 3900,
    platesX: 1,
    platesY: 1,
  },
  {
    id: '25x25',
    labelSr: '25 × 25 cm (X2D M)',
    labelEn: '25 × 25 cm (X2D M)',
    outerWidthMm: 250,
    outerHeightMm: 250,
    innerWidthMm: 190,
    innerHeightMm: 190,
    borderMm: 30,
    depthMm: 30,
    priceRsd: 7500,
    platesX: 1,
    platesY: 1,
  },
  {
    id: '44x25',
    labelSr: '44 × 25 cm (Panorama · 2 ploče)',
    labelEn: '44 × 25 cm (Panorama · 2 plates)',
    outerWidthMm: 440,
    outerHeightMm: 250,
    innerWidthMm: 380,
    innerHeightMm: 190,
    borderMm: 30,
    depthMm: 32,
    priceRsd: 13500,
    platesX: 2,
    platesY: 1,
  },
  {
    id: '44x44',
    labelSr: '44 × 44 cm (Galerija · 4 ploče)',
    labelEn: '44 × 44 cm (Gallery · 4 plates)',
    outerWidthMm: 440,
    outerHeightMm: 440,
    innerWidthMm: 380,
    innerHeightMm: 380,
    borderMm: 30,
    depthMm: 34,
    priceRsd: 24500,
    platesX: 2,
    platesY: 2,
  },
  {
    id: 'custom',
    labelSr: 'Prilagođeno (3×2 ploče)',
    labelEn: 'Custom (3×2 plates)',
    outerWidthMm: 630,
    outerHeightMm: 440,
    innerWidthMm: 570,
    innerHeightMm: 380,
    borderMm: 30,
    depthMm: 34,
    priceRsd: 39000,
    platesX: 3,
    platesY: 2,
    isCustom: true,
  },
];

export const WOOD_FINISHES: WoodFinish[] = [
  {
    id: 'oak',
    nameSr: 'Prirodni Hrast',
    nameEn: 'Natural Oak',
    hex: '#b98d5c',
    grainHex: '#946b3e',
    priceDeltaRsd: 0,
  },
  {
    id: 'walnut',
    nameSr: 'Tamni Orah',
    nameEn: 'Dark Walnut',
    hex: '#5d3e28',
    grainHex: '#3f2818',
    priceDeltaRsd: 1200,
  },
  {
    id: 'ash',
    nameSr: 'Svetli Jasen',
    nameEn: 'Nordic Ash',
    hex: '#d9c09c',
    grainHex: '#bca079',
    priceDeltaRsd: 400,
  },
  {
    id: 'charcoal',
    nameSr: 'Crni Paljeni Jasen',
    nameEn: 'Charcoal Stained Ash',
    hex: '#2b2a29',
    grainHex: '#1b1a19',
    priceDeltaRsd: 900,
  },
];

export const RELIEF_MATERIALS: ReliefMaterial[] = [
  {
    id: 'pla-ivory',
    nameSr: 'Mat Slonovača (3D PLA)',
    nameEn: 'Matte Ivory (3D PLA)',
    process: '3d-print',
    hex: '#efeae0',
    waterHex: '#7fa4b3',
    roadHex: '#d9d1c3',
    parkHex: '#9eb49a',
    roughness: 0.78,
    priceDeltaRsd: 0,
  },
  {
    id: 'pla-sand',
    nameSr: 'Topli Pesak (3D PLA)',
    nameEn: 'Warm Sand (3D PLA)',
    process: '3d-print',
    hex: '#dfd2bc',
    waterHex: '#6c95a6',
    roadHex: '#cbbba0',
    parkHex: '#8da685',
    roughness: 0.8,
    priceDeltaRsd: 0,
  },
  {
    id: 'pla-sage',
    nameSr: 'Šumska Žalfija (3D PLA)',
    nameEn: 'Forest Sage (3D PLA)',
    process: '3d-print',
    hex: '#4f6d5a',
    waterHex: '#2f4e5c',
    roadHex: '#6a8775',
    parkHex: '#3f5a49',
    roughness: 0.75,
    priceDeltaRsd: 300,
  },
  {
    id: 'pla-slate',
    nameSr: 'Antracit Kamen (3D PLA)',
    nameEn: 'Slate Charcoal (3D PLA)',
    process: '3d-print',
    hex: '#3b4046',
    waterHex: '#23303a',
    roadHex: '#525860',
    parkHex: '#35453d',
    roughness: 0.72,
    priceDeltaRsd: 300,
  },
  {
    id: 'cnc-beech',
    nameSr: 'CNC Rezbarena Bukva',
    nameEn: 'CNC Carved Beech Wood',
    process: 'cnc',
    hex: '#cfa87c',
    waterHex: '#5f8799',
    roadHex: '#bc9264',
    parkHex: '#8d9b72',
    roughness: 0.65,
    priceDeltaRsd: 2400,
  },
];

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function resolveFrameSize(
  id: string,
  customPlatesX?: number,
  customPlatesY?: number
): FrameSize | undefined {
  if (id === 'custom') {
    const cols = clampInt(customPlatesX ?? 3, 1, 8);
    const rows = clampInt(customPlatesY ?? 2, 1, 8);
    const innerWidthMm = cols * X2D_TILE_MM;
    const innerHeightMm = rows * X2D_TILE_MM;
    const plateCount = cols * rows;
    const borderMm = plateCount >= 9 ? 40 : 30;
    const outerWidthMm = innerWidthMm + borderMm * 2;
    const outerHeightMm = innerHeightMm + borderMm * 2;
    const depthMm = plateCount >= 9 ? 40 : 34;
    const priceRsd = plateCount * 6200 + 1800;
    const outerWcm = outerWidthMm / 10;
    const outerHcm = outerHeightMm / 10;
    return {
      id: 'custom',
      labelSr: `${outerWcm} × ${outerHcm} cm (${cols}×${rows} ploča)`,
      labelEn: `${outerWcm} × ${outerHcm} cm (${cols}×${rows} plates)`,
      outerWidthMm,
      outerHeightMm,
      innerWidthMm,
      innerHeightMm,
      borderMm,
      depthMm,
      priceRsd,
      platesX: cols,
      platesY: rows,
      isCustom: true,
    };
  }

  const normalizedId = LEGACY_FRAME_ALIASES[id] ?? id;
  return FRAME_SIZES.find((f) => f.id === normalizedId);
}

export function findFrameSize(id: string): FrameSize | undefined {
  return resolveFrameSize(id);
}

export function getMarkerSocketSpec(frame: FrameSize): MarkerSocketSpec {
  if (Math.max(frame.innerWidthMm, frame.innerHeightMm) >= 360) {
    return {
      tier: 'large',
      pegDiameterMm: 4.0,
      holeDiameterMm: 4.35,
      pegLengthMm: 4.5,
    };
  }
  return {
    tier: 'small',
    pegDiameterMm: 3.0,
    holeDiameterMm: 3.35,
    pegLengthMm: 3.5,
  };
}

export function findWoodFinish(id: string): WoodFinish | undefined {
  return WOOD_FINISHES.find((w) => w.id === id);
}

export function findReliefMaterial(id: string): ReliefMaterial | undefined {
  return RELIEF_MATERIALS.find((m) => m.id === id);
}

export function calculatePriceRsd(
  frame: FrameSize,
  wood: WoodFinish,
  material: ReliefMaterial
): number {
  return frame.priceRsd + wood.priceDeltaRsd + material.priceDeltaRsd;
}
