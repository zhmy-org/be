import { getMarkerSocketSpec } from './catalog.js';
import { getMarkerIconOutline } from './markerIcons.js';
import type { CityData, FabricationSettings, FrameSize, GeoBounds } from './types.js';

interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function extractContours(
  values: Float32Array,
  cols: number,
  rows: number,
  threshold: number,
  widthMm: number,
  heightMm: number
): Segment[] {
  const segs: Segment[] = [];
  const dx = widthMm / (cols - 1);
  const dy = heightMm / (rows - 1);

  const interp = (a: number, b: number) => {
    const denom = b - a;
    if (Math.abs(denom) < 1e-6) return 0.5;
    return Math.max(0, Math.min(1, (threshold - a) / denom));
  };

  for (let r = 0; r < rows - 1; r++) {
    const y0 = r * dy;
    const y1 = (r + 1) * dy;
    for (let c = 0; c < cols - 1; c++) {
      const x0 = c * dx;
      const x1 = (c + 1) * dx;

      const tl = values[r * cols + c];
      const tr = values[r * cols + (c + 1)];
      const br = values[(r + 1) * cols + (c + 1)];
      const bl = values[(r + 1) * cols + c];

      const idx =
        (tl >= threshold ? 8 : 0) |
        (tr >= threshold ? 4 : 0) |
        (br >= threshold ? 2 : 0) |
        (bl >= threshold ? 1 : 0);

      if (idx === 0 || idx === 15) continue;

      const top = { x: x0 + interp(tl, tr) * dx, y: y0 };
      const right = { x: x1, y: y0 + interp(tr, br) * dy };
      const bottom = { x: x0 + interp(bl, br) * dx, y: y1 };
      const left = { x: x0, y: y0 + interp(tl, bl) * dy };

      const add = (p1: { x: number; y: number }, p2: { x: number; y: number }) =>
        segs.push({ x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y });

      switch (idx) {
        case 1:
        case 14:
          add(left, bottom);
          break;
        case 2:
        case 13:
          add(bottom, right);
          break;
        case 3:
        case 12:
          add(left, right);
          break;
        case 4:
        case 11:
          add(top, right);
          break;
        case 5:
          add(left, top);
          add(bottom, right);
          break;
        case 6:
        case 9:
          add(top, bottom);
          break;
        case 7:
        case 8:
          add(left, top);
          break;
        case 10:
          add(top, right);
          add(left, bottom);
          break;
      }
    }
  }
  return segs;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildUnifiedSvg(params: {
  normalizedHeights: Float32Array;
  cols: number;
  rows: number;
  cityData: CityData | null;
  frame: FrameSize;
  settings: FabricationSettings;
  bounds?: GeoBounds;
}): string {
  const { normalizedHeights, cols, rows, cityData, frame, settings, bounds } = params;
  const w = frame.innerWidthMm;
  const h = frame.innerHeightMm;
  const groups: string[] = [];

  if (settings.layers.elevation) {
    const layers = Math.max(3, Math.min(24, settings.contourLayers));
    for (let i = 1; i <= layers; i++) {
      const threshold = i / (layers + 1);
      const segs = extractContours(normalizedHeights, cols, rows, threshold, w, h);
      if (segs.length === 0) continue;
      const hue = Math.round(140 - (i / layers) * 115);
      const pathData = segs
        .map(
          (s) =>
            `M${s.x1.toFixed(2)},${s.y1.toFixed(2)}L${s.x2.toFixed(2)},${s.y2.toFixed(2)}`
        )
        .join('');
      groups.push(
        `  <g id="contour-layer-${String(i).padStart(2, '0')}" data-elevation-pct="${Math.round(threshold * 100)}" stroke="hsl(${hue}, 48%, 35%)" stroke-width="0.35" fill="none">\n    <path d="${pathData}" />\n  </g>`
      );
    }
  }

  const polyToPoints = (pts: Array<{ x: number; y: number }>) =>
    pts.map((p) => `${(p.x * w).toFixed(2)},${(p.y * h).toFixed(2)}`).join(' ');

  if (cityData) {
    if (settings.layers.greenery && cityData.parks.length > 0) {
      const parksSvg = cityData.parks
        .map((p) => `    <polygon points="${polyToPoints(p.polygon)}" />`)
        .join('\n');
      groups.push(
        `  <g id="layer-parks" fill="#5a8f54" fill-opacity="0.28" stroke="#3c5e3a" stroke-width="0.25">\n${parksSvg}\n  </g>`
      );
    }

    if (
      settings.layers.water &&
      (cityData.water.length > 0 || (cityData.waterLines?.length ?? 0) > 0)
    ) {
      const waterPolySvg = cityData.water
        .map((p) => `    <polygon points="${polyToPoints(p.polygon)}" />`)
        .join('\n');
      const waterLineSvg = (cityData.waterLines ?? [])
        .map((wl) => {
          const sw = wl.tier === 'river' ? '3.2' : wl.tier === 'canal' ? '2.2' : '1.4';
          return `    <polyline points="${polyToPoints(wl.points)}" fill="none" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />`;
        })
        .join('\n');

      if (settings.waterCutout) {
        groups.push(
          `  <g id="water-cutout" fill="none" stroke="#0066cc" stroke-width="0.45">\n${waterPolySvg}\n${waterLineSvg}\n  </g>`
        );
      } else {
        groups.push(
          `  <g id="layer-water" fill="#2a7ab8" fill-opacity="0.4" stroke="#1b5785" stroke-width="0.3">\n${waterPolySvg}\n${waterLineSvg}\n  </g>`
        );
      }
    }

    if (settings.layers.roads && cityData.roads.length > 0) {
      const primaryRoadsSvg = cityData.roads
        .filter((r) => r.tier === 'motorway' || r.tier === 'primary')
        .map((r) => `    <polyline points="${polyToPoints(r.points)}" />`)
        .join('\n');
      const secondaryRoadsSvg = cityData.roads
        .filter((r) => r.tier === 'secondary' || r.tier === 'residential')
        .map((r) => `    <polyline points="${polyToPoints(r.points)}" />`)
        .join('\n');
      if (secondaryRoadsSvg) {
        groups.push(
          `  <g id="layer-roads-secondary" fill="none" stroke="#5e646c" stroke-width="0.55" stroke-linecap="round" stroke-linejoin="round">\n${secondaryRoadsSvg}\n  </g>`
        );
      }
      if (primaryRoadsSvg) {
        groups.push(
          `  <g id="layer-roads-primary" fill="none" stroke="#1f2328" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">\n${primaryRoadsSvg}\n  </g>`
        );
      }
    }

    if (settings.layers.buildings && cityData.buildings.length > 0) {
      const buildingsSvg = cityData.buildings
        .map((b) => `    <polygon points="${polyToPoints(b.polygon)}" />`)
        .join('\n');
      groups.push(
        `  <g id="layer-buildings" fill="#9ea4ac" stroke="#2f363d" stroke-width="0.22">\n${buildingsSvg}\n  </g>`
      );
    }
  }

  if (bounds && settings.markers && settings.markers.length > 0) {
    const lonSpan = bounds.east - bounds.west;
    const latSpan = bounds.north - bounds.south;
    const socketSpec = getMarkerSocketSpec(frame);
    const isSocketMode = (settings.markerMount ?? 'socket') === 'socket';
    if (lonSpan > 0 && latSpan > 0) {
      const markerPolys: string[] = [];
      for (const m of settings.markers) {
        const nx = (m.lng - bounds.west) / lonSpan;
        const ny = (bounds.north - m.lat) / latSpan;
        if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
        const cx = nx * w;
        const cy = ny * h;
        const outline = getMarkerIconOutline(m.icon);
        const pts = outline
          .map((p) => `${(cx + p.x * m.sizeMm).toFixed(2)},${(cy - p.y * m.sizeMm).toFixed(2)}`)
          .join(' ');
        const safeColor = /^#[0-9a-fA-F]{6}$/.test(m.color) ? m.color : '#c83e37';
        markerPolys.push(
          `    <polygon data-marker-id="${escapeXml(m.id)}" data-icon="${m.icon}" fill="${safeColor}" points="${pts}" />`
        );
        if (isSocketMode) {
          markerPolys.push(
            `    <circle data-marker-socket="${escapeXml(m.id)}" cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${(socketSpec.holeDiameterMm / 2).toFixed(2)}" fill="none" stroke="#111" stroke-width="0.25" />`
          );
        }
      }
      if (markerPolys.length > 0) {
        groups.push(
          `  <g id="layer-markers" fill="#c83e37" fill-opacity="0.88" stroke="#4a1613" stroke-width="0.28">\n${markerPolys.join('\n')}\n  </g>`
        );
      }
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
  <title>zmi_radionica — ${escapeXml(settings.plaqueTitle || 'Unified 3D Map')} (${w}x${h}mm)</title>
  <desc>Generated by žmi_radionica backend service. Unified millimeter layers${settings.waterCutout ? ' with dedicated #water-cutout path for glossy backing sheet' : ''}.</desc>
  <g id="frame-cut-outline" stroke="#cc0000" stroke-width="0.4" fill="none">
    <rect x="0.2" y="0.2" width="${(w - 0.4).toFixed(2)}" height="${(h - 0.4).toFixed(2)}" />
  </g>
${groups.join('\n')}
  <g id="plaque-engraving" fill="#1a1a1a" font-family="sans-serif" text-anchor="middle">
    <text x="${(w / 2).toFixed(1)}" y="${(h - 11).toFixed(1)}" font-size="6.5" letter-spacing="1.4" font-weight="600">${escapeXml(settings.plaqueTitle || 'ŽMI RADIONICA')}</text>
    <text x="${(w / 2).toFixed(1)}" y="${(h - 5).toFixed(1)}" font-size="3.6" letter-spacing="0.8">${escapeXml(settings.plaqueSubtitle || '')}</text>
  </g>
</svg>`;
}
