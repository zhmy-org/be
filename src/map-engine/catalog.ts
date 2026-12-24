import type { FrameSize, ReliefMaterial, WoodFinish } from './types.js';

export const FRAME_SIZES: FrameSize[] = [
  {
    id: '20x20',
    labelSr: '20 × 20 cm (Kvadrat S)',
    labelEn: '20 × 20 cm (Square S)',
    outerWidthMm: 220,
    outerHeightMm: 220,
    innerWidthMm: 180,
    innerHeightMm: 180,
    borderMm: 20,
    depthMm: 26,
    priceRsd: 4900,
  },
  {
    id: '30x30',
    labelSr: '30 × 30 cm (Kvadrat M)',
    labelEn: '30 × 30 cm (Square M)',
    outerWidthMm: 320,
    outerHeightMm: 320,
    innerWidthMm: 270,
    innerHeightMm: 270,
    borderMm: 25,
    depthMm: 30,
    priceRsd: 7900,
  },
  {
    id: '30x40',
    labelSr: '30 × 40 cm (Panorama)',
    labelEn: '30 × 40 cm (Landscape)',
    outerWidthMm: 420,
    outerHeightMm: 320,
    innerWidthMm: 370,
    innerHeightMm: 270,
    borderMm: 25,
    depthMm: 30,
    priceRsd: 9800,
  },
  {
    id: '40x50',
    labelSr: '40 × 50 cm (Galerija L)',
    labelEn: '40 × 50 cm (Gallery L)',
    outerWidthMm: 520,
    outerHeightMm: 420,
    innerWidthMm: 460,
    innerHeightMm: 360,
    borderMm: 30,
    depthMm: 34,
    priceRsd: 13900,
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

export function findFrameSize(id: string): FrameSize | undefined {
  return FRAME_SIZES.find((f) => f.id === id);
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
