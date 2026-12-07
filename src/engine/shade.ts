// The "what will it leave in the clay" pictures: a height map lit from the upper left.

import { type Bounds, type Geom, bounds } from "./geom";
import { type Field, type Mask, blur, mask, toField } from "./raster";

export interface Picture { w: number; h: number; rgba: Uint8ClampedArray }

const LIGHT = ((v: number[]) => v.map((x) => x / Math.hypot(...v)))([-0.45, 0.55, 0.7]);
const BISQUE = [0.86, 0.79, 0.69], WASH = [0.18, 0.13, 0.11];

/** Fill a shape into a mask at `res` pixels per mm. Row 0 is the top of the box. */
export function rasterize(g: Geom, res: number, b: Bounds, h: number): Mask {
  const w = Math.floor((b[2] - b[0]) * res) + 1, out = mask(w, h);
  const rows: number[][] = Array.from({ length: h }, () => []);
  for (const r of g) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      let x0 = (r[j][0] - b[0]) * res, y0 = h - 1 - (r[j][1] - b[1]) * res;
      let x1 = (r[i][0] - b[0]) * res, y1 = h - 1 - (r[i][1] - b[1]) * res;
      if (y0 === y1) continue;
      if (y0 > y1) [x0, y0, x1, y1] = [x1, y1, x0, y0];
      const slope = (x1 - x0) / (y1 - y0);
      for (let y = Math.max(0, Math.ceil(y0)); y < y1 && y < h; y++) rows[y].push(x0 + (y - y0) * slope);
    }
  }
  for (let y = 0; y < h; y++) {
    const xs = rows[y].sort((a, c) => a - c);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const from = Math.max(0, Math.ceil(xs[k])), to = Math.min(w - 1, Math.floor(xs[k + 1]));
      for (let x = from; x <= to; x++) out.data[y * w + x] = 1;
    }
  }
  return out;
}

function shadeFrom(height: Field, res: number): Float32Array {
  const { w, h, data } = height, out = new Float32Array(w * h);
  const at = (x: number, y: number): number => data[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))] * res;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = (at(x + 1, y) - at(x - 1, y)) / 2, gy = (at(x, y + 1) - at(x, y - 1)) / 2;
      const s = (-LIGHT[0] * gx + LIGHT[1] * gy + LIGHT[2]) / Math.sqrt(gx * gx + gy * gy + 1);
      out[y * w + x] = Math.min(1, Math.max(0, s));
    }
  }
  return out;
}

/** What the stamp leaves in a clay slab, fired, from above: [bisque, underglaze wash under clear glaze].
 *  `pressed` and `face` are fired-size shapes, reading the right way round; `depth` is fired mm. */
export function renderImpression(pressed: Geom, face: Geom, depth: number, maxRes = 24): [Picture, Picture] {
  const fb = bounds(face), span = Math.max(fb[2] - fb[0], fb[3] - fb[1]), pad = Math.max(5, 0.35 * span);
  const b: Bounds = [fb[0] - pad, fb[1] - pad, fb[2] + pad, fb[3] + pad];
  const res = Math.min(maxRes, 1500 / (span + 2 * pad));           // big marks don't need 24 px per mm
  const h = Math.floor((b[3] - b[1]) * res) + 1;
  const down = blur(toField(rasterize(pressed, res, b, h)), res * 0.07), w = down.w;
  const height = new Float32Array(w * h);
  for (let i = 0; i < height.length; i++) height[i] = -depth * down.data[i];
  const shade = shadeFrom(blur({ w, h, data: height }, res * 0.04), res);

  const look = (glazed: boolean): Picture => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const s = shade[i], lit = 0.35 + 0.75 * s, g = Math.min(1, Math.max(0, down.data[i] * 1.2));
      for (let c = 0; c < 3; c++) {
        let col = BISQUE[c] * lit;
        if (glazed) col = (col * (1 - g) + WASH[c] * (0.6 + 0.5 * s) * g) * 0.92 + 0.06 * s ** 8;
        rgba[4 * i + c] = Math.min(1, Math.max(0, col)) * 255 + 0.5;
      }
      rgba[4 * i + 3] = 255;
    }
    return { w, h, rgba };
  };
  return [look(false), look(true)];
}
