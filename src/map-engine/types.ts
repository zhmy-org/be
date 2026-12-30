export type MapMode = 'terrain' | 'city';
export type MapProvider = 'hybrid' | 'overpass' | 'overture';
export type ColorStyle = 'material' | 'natural';
export type FilamentColorCount = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type PrinterProfile = 'x2d' | 'p3c';
export type MarkerIconId = 'pin' | 'home' | 'heart' | 'star' | 'flag' | 'anchor';
export type MarkerMount = 'socket' | 'raised';

export interface MarkerSocketSpec {
  tier: 'small' | 'large';
  pegDiameterMm: number;
  holeDiameterMm: number;
  pegLengthMm: number;
}

export interface MapMarker {
  id: string;
  icon: MarkerIconId;
  lat: number;
  lng: number;
  color: string;
  sizeMm: number;
  heightMm: number;
  label?: string;
}

export interface MapLayers {
  elevation: boolean;
  water: boolean;
  greenery: boolean;
  roads: boolean;
  buildings: boolean;
}

export interface GeoBounds {
  north: number;
  south: number;
  east: number;
  west: number;
}

export interface FrameSize {
  id: string;
  labelSr: string;
  labelEn: string;
  outerWidthMm: number;
  outerHeightMm: number;
  innerWidthMm: number;
  innerHeightMm: number;
  borderMm: number;
  depthMm: number;
  priceRsd: number;
  platesX?: number;
  platesY?: number;
  isCustom?: boolean;
}

export interface WoodFinish {
  id: string;
  nameSr: string;
  nameEn: string;
  hex: string;
  grainHex: string;
  priceDeltaRsd: number;
}

export interface ReliefMaterial {
  id: string;
  nameSr: string;
  nameEn: string;
  process: '3d-print' | 'cnc';
  hex: string;
  waterHex: string;
  roadHex: string;
  parkHex: string;
  roughness: number;
  priceDeltaRsd: number;
}

export interface FabricationSettings {
  mode: MapMode;
  frameSizeId: string;
  woodFinishId: string;
  reliefMaterialId: string;
  baseThicknessMm: number;
  maxReliefHeightMm: number;
  exaggeration: number;
  smoothing: number;
  resolution: number;
  contourLayers: number;
  buildingScale: number;
  plaqueTitle: string;
  plaqueSubtitle: string;
  layers: MapLayers;
  colorStyle: ColorStyle;
  waterCutout: boolean;
  markers?: MapMarker[];
  customPlatesX?: number;
  customPlatesY?: number;
  markerMount?: MarkerMount;
  mapProvider?: MapProvider;
  filamentColorCount?: FilamentColorCount;
  printerProfile?: PrinterProfile;
  baseColorHex?: string;
  waterColorHex?: string;
  roadColorHex?: string;
  buildingColorHex?: string;
  greeneryColorHex?: string;
  detailsColorHex?: string;
}

export interface TerrainGrid {
  width: number;
  height: number;
  elevations: Float32Array;
  minElevation: number;
  maxElevation: number;
  bounds: GeoBounds;
  source: 'aws-terrarium' | 'procedural-fallback';
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export type BuildingRoofShape =
  | 'flat'
  | 'gabled'
  | 'hipped'
  | 'half_hipped'
  | 'pyramidal'
  | 'dome'
  | 'mansard'
  | 'round'
  | 'onion'
  | 'conical'
  | 'saltbox'
  | 'skillion';

export interface CityBuilding {
  id: string;
  polygon: NormalizedPoint[];
  holes?: NormalizedPoint[][];
  heightMeters: number;
  minHeightMeters?: number;
  roofShape?: BuildingRoofShape;
  roofHeightMeters?: number;
  roofDirectionDeg?: number;
  isPart?: boolean;
}

export interface CityRoad {
  id: string;
  points: NormalizedPoint[];
  tier: 'motorway' | 'primary' | 'secondary' | 'residential' | 'rail' | 'service' | 'footway';
  isBridge?: boolean;
}

export interface CityPolygon {
  id: string;
  polygon: NormalizedPoint[];
  holes?: NormalizedPoint[][];
}

export type CityDetailKind =
  | 'beach'
  | 'pool'
  | 'cemetery'
  | 'parking'
  | 'plaza'
  | 'pitch'
  | 'platform'
  | 'stadium'
  | 'pier'
  | 'runway';

export interface CityDetailPolygon {
  id: string;
  polygon: NormalizedPoint[];
  holes?: NormalizedPoint[][];
  kind: CityDetailKind;
}

export interface CityDetailLine {
  id: string;
  points: NormalizedPoint[];
  kind: 'track' | 'pier' | 'runway';
}

export interface CityWall {
  id: string;
  points: NormalizedPoint[];
  kind: 'city_wall' | 'retaining_wall' | 'wall' | 'cliff';
}

export interface CityGreeneryLine {
  id: string;
  points: NormalizedPoint[];
  kind: 'tree_row' | 'hedge';
}

export interface CityWaterway {
  id: string;
  points: NormalizedPoint[];
  tier: 'river' | 'canal' | 'stream';
}

export interface CityData {
  bounds: GeoBounds;
  buildings: CityBuilding[];
  roads: CityRoad[];
  bridges?: CityPolygon[];
  water: CityPolygon[];
  waterLines?: CityWaterway[];
  parks: CityPolygon[];
  greeneryLines?: CityGreeneryLine[];
  details?: CityDetailPolygon[];
  detailLines?: CityDetailLine[];
  walls?: CityWall[];
  source: 'osm-overpass' | 'overture-pmtiles' | 'overture-osm-hybrid' | 'procedural-fallback';
}

/**
 * Tier 1 open-shell, non-manifold preview layer encoded in normalized unit coordinates.
 * Positions fit within [-0.5, +0.5] along the longest horizontal axis (no physical mm leaked).
 */
export interface Tier1PreviewLayer {
  vertexCount: number;
  positionsBase64: string;
  colorsBase64?: string;
}

export interface Tier1PreviewResponse {
  tier: 1;
  openShell: true;
  unitBounds: {
    width: number;
    height: number;
    maxZ: number;
  };
  hasWaterCutout: boolean;
  waterCutoutCells: number;
  isFallback: boolean;
  estimatedPriceRsd: number;
  stats: {
    previewTriangles: number;
    gridWidth: number;
    gridHeight: number;
    sourceLabel: string;
    buildingCount: number;
    roadCount: number;
    minElevM?: number;
    maxElevM?: number;
  };
  layers: {
    base: Tier1PreviewLayer;
    water: Tier1PreviewLayer;
    parks: Tier1PreviewLayer;
    details?: Tier1PreviewLayer;
    roads: Tier1PreviewLayer;
    buildings: Tier1PreviewLayer;
    markers: Tier1PreviewLayer;
  };
}
