// The preview picture: the impression in clay, twice, and the stamp face. Drawn on a canvas, saved as PNG.

import type { Options, Swatch } from "./engine/stamp";
import type { Picture } from "./engine/shade";

import type { Result } from "./protocol";

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

function blank(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  return [c, ctx];
}

export function toCanvas(p: Picture): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = p.w; c.height = p.h;
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(p.rgba), p.w, p.h), 0, 0);
  return c;
}

/** Draw `img` as large as fits in w x h, centred on (cx, cy). */
function paste(ctx: CanvasRenderingContext2D, img: HTMLCanvasElement, w: number, h: number, cx: number, cy: number): void {
  const s = Math.min(w / img.width, h / img.height), dw = img.width * s, dh = img.height * s;
  ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
}

/** Centred lines of text, top at y. */
function label(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, size: number, colour: string): void {
  ctx.font = `${size}px ${FONT}`; ctx.fillStyle = colour; ctx.textAlign = "center"; ctx.textBaseline = "top";
  text.split("\n").forEach((line, i) => ctx.fillText(line, x, y + i * (size + 6)));
}

export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

function drawParts(ctx: CanvasRenderingContext2D, parts: Swatch[], x0: number, x1: number, top: number, bot: number): void {
  let bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of parts[0].shape) {
    for (const [x, y] of ring) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
  }
  bb = [bb[0] - 3, bb[1] - 3, bb[2] + 3, bb[3] + 3];
  const s = Math.min((x1 - x0) / (bb[2] - bb[0]), (bot - top) / (bb[3] - bb[1]));
  const ox = (x0 + x1) / 2 - ((bb[0] + bb[2]) / 2) * s, oy = (top + bot) / 2 + ((bb[1] + bb[3]) / 2) * s;
  for (const part of parts) {
    ctx.beginPath();
    for (const ring of part.shape) {
      ring.forEach(([x, y], i) => (i ? ctx.lineTo(ox + x * s, oy - y * s) : ctx.moveTo(ox + x * s, oy - y * s)));
      ctx.closePath();
    }
    if (part.fill) { ctx.fillStyle = part.fill; ctx.fill("evenodd"); }
    if (part.edge) { ctx.strokeStyle = part.edge; ctx.lineWidth = part.fill ? 1 : 2; ctx.stroke(); }
  }
}

const png = (c: HTMLCanvasElement): Promise<Blob> =>
  new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("couldn't encode the preview"))), "image/png"));

/** `shot` is a 3D picture of the finished stamp; without one the page has three panels instead of four. */
export function preview(r: Result, renders: HTMLCanvasElement[], a: Options, shot: HTMLCanvasElement | null): Promise<Blob> {
  const W = 1700, H = 750, top = 78, bot = 672, pad = 20, n = shot ? 4 : 3, size = shot ? 15 : 17;
  const [c, ctx] = blank(W, H);
  const xs = Array.from({ length: n + 1 }, (_, t) => pad + ((W - 2 * pad) * t) / n);
  const mid = xs.slice(0, n).map((x, i) => (x + xs[i + 1]) / 2);
  const [fw, fh] = r.firedMm, e = r.stampMm;
  ["bisque", "underglaze wash + clear"].forEach((title, i) => {
    paste(ctx, renders[i], xs[i + 1] - xs[i] - pad, bot - top, mid[i], (top + bot) / 2);
    label(ctx, mid[i], 16, `impression, fired, ${title}\nmark ${fw.toFixed(1)} x ${fh.toFixed(1)} mm (${(fw / 25.4).toFixed(2)} x ${(fh / 25.4).toFixed(2)} in)`, size, "#000");
  });
  drawParts(ctx, r.parts, xs[2] + pad / 2, xs[3] - pad / 2, top, bot);
  label(ctx, mid[2], 16, `stamp face as printed (${a.noMirror ? "not " : ""}mirrored)\nhandle behind in red`, size, "#000");
  if (shot) {
    paste(ctx, shot, xs[4] - xs[3] - pad, bot - top, mid[3], (top + bot) / 2);
    label(ctx, mid[3], 16, `the printed stamp, face up\n${e[0].toFixed(1)} x ${e[1].toFixed(1)} mm, ${e[2].toFixed(1)} mm tall`, size, "#000");
  } else {
    label(ctx, mid[2], bot - 6, `${e[0].toFixed(1)} x ${e[1].toFixed(1)} mm, ${e[2].toFixed(1)} mm tall`, 14, "#444");
  }
  let note = `${r.name}  |  ${a.mode}  |  shrink ${Math.round(a.shrink * 100)}%  |  relief ${a.reliefDepth} mm  |  notch on the handle = top of the mark`;
  if (r.fixes.length) note += "\n" + wrap("auto-fixes: " + r.fixes.join("; "), 190).join("\n");
  label(ctx, W / 2, bot + 16, note, 14, "#444");
  return png(c);
}
