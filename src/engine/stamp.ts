// A dark mark on white -> a clay stamp: handle, flared back, face plate, relief, in one piece.
//
// `size` is the mark's size on the FIRED pot. The stamp is made larger by the clay's
// shrinkage and mirrored, so the impression reads the right way round. The handle has a
// notch on the side that is the top of the mark.

import * as G from "./geom";
import type { Geom } from "./geom";
import { type Layer, type Part, stack } from "./mesh";
import * as R from "./raster";
import type { Mask } from "./raster";
import { type Picture, renderImpression } from "./shade";
import { maskToRings } from "./trace";

export interface Options {
  /** total shrinkage, wet to final fire, e.g. 0.12 */
  shrink: number;
  /** size of the mark on the fired pot, mm, on the `fit` axis */
  size: number;
  fit: "max" | "width" | "height";
  /** raised: the mark is pressed into the clay. recessed: the mark is left standing proud */
  mode: "raised" | "recessed";
  /** shape of the stamp face */
  shape: "outline" | "round" | "rect";
  /** stamp face beyond the mark, fired mm */
  margin: number;
  /** don't mirror (the impression will read backwards) */
  noMirror: boolean;
  // clay rules, fired mm
  /** thinner lines get thickened; finer detail fills with clay */
  minLine: number;
  /** only warn, change nothing */
  noAutofix: boolean;
  // stamp, green mm
  reliefDepth: number;
  /** how much wider the relief is at the plate than at its tip, per side. The tip is the mark's true size. */
  taper: number;
  /** thickness of the face plate */
  plate: number;
  /** handle diameter (shrinks to fit a small face) */
  handle: number;
  handleHeight: number;
}

export const DEFAULTS: Options = {
  shrink: 0.12, size: 20, fit: "max", mode: "raised", shape: "outline", margin: 1.5, noMirror: false,
  minLine: 0.6, noAutofix: false,
  reliefDepth: 1.5, taper: 0.5, plate: 2, handle: 14, handleHeight: 25,
};

/** A shape for the stamp-face drawing in the preview. */
export interface Swatch { shape: Geom; fill?: string; edge?: string }

export interface Stamp {
  name: string;
  /** the mark as it will read on the fired pot, fired mm */
  mark: Geom;
  stamp: Part;
  firedMm: [number, number];
  greenMm: [number, number];
  lineMm: number;
  fixes: string[];
  warnings: string[];
  report: string;
  /** the impression: [bisque, glazed] */
  renders: [Picture, Picture];
  /** the stamp face as printed, back to front */
  parts: Swatch[];
}

const f1 = (x: number): string => x.toFixed(1);
const f2 = (x: number): string => x.toFixed(2);
const g = (x: number): string => String(+x.toPrecision(6));

/** The outline of the stamp face around the mark (same units as the mark): one piece, no holes. */
export function faceShape(mark: Geom, shape: Options["shape"], margin: number): Geom {
  if (shape === "round") {
    const c = G.boundingCircle(mark);
    return G.circle(c.x, c.y, c.r + margin, 192);
  }
  const [minx, miny, maxx, maxy] = G.bounds(mark);
  if (shape === "rect") return G.buffer(G.box(minx, miny, maxx, maxy), margin);
  const close = 0.2 * Math.max(maxx - minx, maxy - miny);          // bridge gaps between letters and loose parts
  const face = G.solid(G.buffer(G.buffer(G.solid(mark), margin + close), -close));
  return G.pieces(face).length === 1 ? face : G.buffer(G.hull(mark), margin);   // still in pieces: wrap the lot
}

/** Fired-size mark and face -> the stamp (green size, mirrored), handle end at z = 0. */
export function buildStamp(markF: Geom, faceF: Geom, a: Options): { stamp: Part; face: Geom; relief: Geom; handle: Geom } {
  const k = 1 / (1 - a.shrink), sx = a.noMirror ? k : -k;
  const S = (s: Geom): Geom => G.simplify(G.scale(s, sx, k), 0.03);
  const mark = S(markF), face = S(faceF);
  const relief = a.mode === "raised" ? mark : G.difference(face, mark);

  // handle where the face is widest, as fat as asked or as the face allows
  const c = G.inscribedCircle(face), rh = Math.min(a.handle / 2, 0.85 * c.r);
  let handle = G.circle(c.x, c.y, rh, 192);
  if (rh >= 3) handle = G.difference(handle, G.circle(c.x, c.y + rh, 0.22 * rh, 64));   // notch = top of the mark

  // the back flares from the handle out to the face at 45 degrees, so it prints handle-down without supports
  const depth = Math.max(0, c.r - rh - 0.4), n = Math.ceil(depth / 0.25);
  const layers: Layer[] = [{ shape: handle, z0: 0, z1: a.handleHeight }];
  let z = a.handleHeight;
  for (let j = 0; j < n; j++) {
    const inset = G.pieces(G.buffer(face, -depth * (1 - j / n), 64)).find((p) => G.contains(p, c.x, c.y));
    if (inset) layers.push({ shape: inset, z0: z, z1: z + depth / n });
    z += depth / n;
  }
  layers.push({ shape: face, z0: z, z1: z + a.plate });
  z += a.plate;
  // The relief tapers like a cutter blade: widest where it meets the plate, the mark's true size at the
  // tip. A wide base keeps fine lines from snapping off and lets the stamp pull out of the clay cleanly.
  // It stays just inside the face edge, a little more at each step, so no two outlines share an edge.
  const m = Math.max(4, Math.ceil(a.reliefDepth / 0.15));
  for (let i = 0; i < m; i++) {
    const t = (i + 0.5) / m;                                       // 0 at the plate, 1 at the tip
    const layer = G.intersection(G.buffer(relief, a.taper * (1 - t)), G.buffer(face, -0.1 - 0.2 * t));
    if (!layer.length) break;
    layers.push({ shape: layer, z0: z, z1: z + a.reliefDepth / m });
    z += a.reliefDepth / m;
  }
  return { stamp: stack(layers), face, relief, handle };
}

/** One mark (dark pixels on an empty margin) -> everything for one stamp. */
export function makeStamp(inkIn: Mask, name: string, a: Options): Stamp {
  const fixes: string[] = [], warnings: string[] = [];

  // ---- raster stage: scale so the mark hits `size` on the `fit` axis
  const box = R.bbox(inkIn);
  if (!box) throw new Error("no dark pixels found; check the ink threshold");
  const inkW = box.x1 - box.x0 + 1, inkH = box.y1 - box.y0 + 1;
  const mmPerPx = a.size / (a.fit === "width" ? inkW : a.fit === "height" ? inkH : Math.max(inkW, inkH));
  const px = (mm: number): number => mm / mmPerPx;
  let ink = R.pad(R.crop(inkIn, box.x0, box.y0, inkW, inkH), Math.ceil(px(a.minLine)) + 6);   // room for lines to grow

  // Fine detail is kept and grown to a width that prints and stamps, never thrown away.
  // Only blobs too small to be anything but scan noise are dropped.
  if (!a.noAutofix) {
    const specks = R.dropSpecks(ink, 12, px(a.minLine * 0.2));
    ink = specks.mask;
    if (specks.count) fixes.push(`${specks.count} speck(s) removed`);
    const fine = R.thickenFine(ink, px(a.minLine));
    ink = fine.mask;
    if (fine.count) {
      fixes.push(`${fine.count} fine detail(s) thickened to ~${g(a.minLine)} mm`);
      if (R.components(fine.mask).blobs.length < R.components(specks.mask).blobs.length) {
        warnings.push("some fine details ran together at this size; a bigger mark keeps them apart");
      }
    }
  } else {
    const fine = R.thickenFine(ink, px(a.minLine)).count;
    if (fine) warnings.push(`${fine} detail(s) are thinner than ${g(a.minLine)} mm fired and may not stamp`);
  }
  if (!R.count(ink)) throw new Error("only specks found; check the ink threshold");
  const lineMm = R.strokeWidth(ink) * mmPerPx;

  // ---- vector stage (fired mm, origin at the mark's lower-left)
  let mark = G.clean(maskToRings(ink, mmPerPx));
  if (!mark.length) throw new Error(`nothing left of the mark at ${g(a.size)} mm; make it bigger or lower the min line width`);
  const [ox, oy] = G.bounds(mark);
  mark = G.translate(mark, -ox, -oy);
  const faceF = G.simplify(faceShape(mark, a.shape, Math.max(0.4, a.margin)), 0.02);

  // ---- 3D
  const { stamp, face, relief, handle } = buildStamp(mark, faceF, a);
  if (!stamp.watertight) warnings.push("the mesh is not watertight; run it through your slicer's repair");

  const pressed = a.mode === "raised" ? mark : G.difference(faceF, mark);
  const renders = renderImpression(pressed, faceF, a.reliefDepth * (1 - a.shrink));
  const parts: Swatch[] = [
    { shape: face, fill: "#c9d3dc", edge: "#4a5d70" },
    { shape: relief, fill: "#5b6f83" },
    { shape: handle, edge: "#c0563b" },
  ];

  const [, , fw, fh] = G.bounds(mark), k = 1 / (1 - a.shrink), e = stamp.size;
  const lines = [
    name,
    `mark       ${f1(fw)} x ${f1(fh)} mm fired   (${f2(fw / 25.4)} x ${f2(fh / 25.4)} in)`,
    `on stamp   ${f1(fw * k)} x ${f1(fh * k)} mm   (shrink ${(a.shrink * 100).toFixed(1)}%, ${a.noMirror ? "not mirrored" : "mirrored"})`,
    `lines      ${f2(lineMm)} mm fired`,
    `mode       ${a.mode}, ${a.shape} face, relief ${g(a.reliefDepth)} mm`,
    `stamp      ${f1(e[0])} x ${f1(e[1])} x ${f1(e[2])} mm  watertight=${stamp.watertight ? "yes" : "no"}`,
    "print      handle end on the bed, no supports; the handle notch is the top of the mark",
    ...fixes.map((f) => `fix        ${f}`), ...warnings.map((w) => `WARNING    ${w}`),
  ];
  return {
    name, mark, stamp, firedMm: [fw, fh], greenMm: [fw * k, fh * k], lineMm, fixes, warnings,
    report: lines.join("\n") + "\n", renders, parts,
  };
}

/** A shape as a standalone SVG, sized in millimetres. */
export function toSvg(shape: Geom): string {
  const [, , maxx, maxy] = shape.length ? G.bounds(shape) : [0, 0, 0, 0];
  const W = maxx + 1, H = maxy + 1;
  const d = shape.map((r) => "M" + r.map(([x, y]) => `${x.toFixed(3)},${(H - y).toFixed(3)}`).join(" L") + " Z").join(" ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" ` +
    `viewBox="0 0 ${W.toFixed(3)} ${H.toFixed(3)}"><path fill="black" fill-rule="evenodd" d="${d}"/></svg>\n`;
}
