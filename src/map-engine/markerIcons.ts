import type { MarkerIconId } from './types.js';

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Clean, 3D-printable / CNC-friendly CCW 2D outlines normalized inside [-0.5, +0.5].
 * Positive Y points north (up in Z-up 3D map coordinates).
 */
export function getMarkerIconOutline(icon: MarkerIconId): Point2D[] {
  switch (icon) {
    case 'pin':
      return [
        { x: 0.0, y: -0.5 },
        { x: 0.24, y: -0.14 },
        { x: 0.34, y: 0.08 },
        { x: 0.32, y: 0.28 },
        { x: 0.2, y: 0.44 },
        { x: 0.0, y: 0.5 },
        { x: -0.2, y: 0.44 },
        { x: -0.32, y: 0.28 },
        { x: -0.34, y: 0.08 },
        { x: -0.24, y: -0.14 },
      ];
    case 'home':
      return [
        { x: -0.38, y: -0.45 },
        { x: 0.38, y: -0.45 },
        { x: 0.38, y: 0.04 },
        { x: 0.5, y: 0.04 },
        { x: 0.0, y: 0.5 },
        { x: -0.5, y: 0.04 },
        { x: -0.38, y: 0.04 },
      ];
    case 'heart': {
      const pts: Point2D[] = [];
      const steps = 20;
      for (let i = 0; i < steps; i++) {
        const t = (i / steps) * Math.PI * 2;
        const hx = 16 * Math.pow(Math.sin(t), 3);
        const hy =
          13 * Math.cos(t) -
          5 * Math.cos(2 * t) -
          2 * Math.cos(3 * t) -
          Math.cos(4 * t);
        pts.push({
          x: hx / 34,
          y: (hy + 2.0) / 31,
        });
      }
      // Ensure CCW ordering
      let area2 = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        area2 += a.x * b.y - b.x * a.y;
      }
      return area2 < 0 ? pts.reverse() : pts;
    }
    case 'star': {
      const pts: Point2D[] = [];
      const spikes = 5;
      const outerR = 0.5;
      const innerR = 0.22;
      for (let i = 0; i < spikes * 2; i++) {
        const angle = Math.PI / 2 + (i * Math.PI) / spikes;
        const r = i % 2 === 0 ? outerR : innerR;
        pts.push({
          x: Math.cos(angle) * r,
          y: Math.sin(angle) * r,
        });
      }
      return pts;
    }
    case 'flag':
      return [
        { x: -0.32, y: -0.5 },
        { x: -0.14, y: -0.5 },
        { x: -0.14, y: -0.02 },
        { x: 0.44, y: 0.24 },
        { x: -0.14, y: 0.5 },
        { x: -0.32, y: 0.5 },
      ];
    case 'anchor':
      return [
        { x: 0.0, y: -0.5 },
        { x: 0.42, y: -0.18 },
        { x: 0.3, y: -0.04 },
        { x: 0.1, y: -0.22 },
        { x: 0.1, y: 0.14 },
        { x: 0.28, y: 0.14 },
        { x: 0.28, y: 0.28 },
        { x: 0.1, y: 0.28 },
        { x: 0.1, y: 0.48 },
        { x: -0.1, y: 0.48 },
        { x: -0.1, y: 0.28 },
        { x: -0.28, y: 0.28 },
        { x: -0.28, y: 0.14 },
        { x: -0.1, y: 0.14 },
        { x: -0.1, y: -0.22 },
        { x: -0.3, y: -0.04 },
        { x: -0.42, y: -0.18 },
      ];
  }
}
