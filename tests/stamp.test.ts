import Module from "manifold-3d";
import { beforeAll, describe, expect, it } from "vitest";
import * as G from "../src/engine/geom";
import { toStl } from "../src/engine/mesh";
import * as R from "../src/engine/raster";
import { DEFAULTS, buildStamp, faceShape, makeStamp, toSvg } from "../src/engine/stamp";

beforeAll(async () => {
  const m = await Module();
  m.setup();
  G.useManifold(m);
});

/** Paint a round brush along a line. */
function stroke(m: R.Mask, x0: number, y0: number, x1: number, y1: number, r: number): void {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0)) + 1;
  for (let k = 0; k <= n; k++) {
    const cx = x0 + ((x1 - x0) * k) / n, cy = y0 + ((y1 - y0) * k) / n;
    for (let y = Math.floor(cy - r); y <= cy + r; y++) {
      for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        if (x >= 0 && y >= 0 && x < m.w && y < m.h && (x - cx) ** 2 + (y - cy) ** 2 <= r * r) m.data[y * m.w + x] = 1;
      }
    }
  }
}

/** A mark: a ring with a tick in it, and a loose dot to the right of the ring's top. */
function mark(size = 400, line = 9): R.Mask {
  const m = R.mask(size, size), c = size / 2, rad = size * 0.4;
  for (let i = 0; i < 360; i++) {
    const a = (i * Math.PI) / 180, b = ((i + 1) * Math.PI) / 180;
    stroke(m, c + rad * Math.cos(a), c + rad * Math.sin(a), c + rad * Math.cos(b), c + rad * Math.sin(b), line);
  }
  stroke(m, c - 60, c, c - 10, c + 50, line);
  stroke(m, c - 10, c + 50, c + 70, c - 60, line);
  return m;
}

function volume(p: { vertices: Float32Array; triangles: Uint32Array }): number {
  let v = 0;
  const { vertices: a, triangles: t } = p;
  for (let i = 0; i < t.length; i += 3) {
    const [p0, p1, p2] = [t[i] * 3, t[i + 1] * 3, t[i + 2] * 3];
    v += a[p0] * (a[p1 + 1] * a[p2 + 2] - a[p1 + 2] * a[p2 + 1])
       - a[p0 + 1] * (a[p1] * a[p2 + 2] - a[p1 + 2] * a[p2])
       + a[p0 + 2] * (a[p1] * a[p2 + 1] - a[p1 + 1] * a[p2]);
  }
  return v / 6;
}

describe("face shape", () => {
  const two = [...G.box(0, 0, 4, 10), ...G.box(8, 0, 12, 10)];      // two bars, like "I I"

  it("wraps loose parts into one piece without holes", () => {
    const face = faceShape(two, "outline", 1.5);
    expect(G.pieces(face)).toHaveLength(1);
    expect(face).toHaveLength(1);
    const [minx, miny, maxx, maxy] = G.bounds(face);
    expect([minx, miny, maxx, maxy].map((v) => +v.toFixed(1))).toEqual([-1.5, -1.5, 13.5, 11.5]);
  });

  it("makes a circle or a rounded box when asked", () => {
    const round = faceShape(two, "round", 1), r = Math.hypot(6, 5) + 1;
    expect(G.area(round)).toBeCloseTo(Math.PI * r * r, 0);
    const rect = faceShape(two, "rect", 1);
    expect(G.area(rect)).toBeCloseTo(12 * 10 + 2 * (12 + 10) + Math.PI, 1);
  });
});

describe("stamp", () => {
  it("builds one closed solid: handle, flare, plate, relief", () => {
    const m = G.box(0, 0, 20, 20), face = faceShape(m, "rect", 1.5);
    const { stamp, handle } = buildStamp(G.box(5, 5, 15, 15), face, DEFAULTS);
    expect(stamp.watertight).toBe(true);
    const k = 1 / 0.88, side = 23 * k, inradius = side / 2, depth = inradius - 7 - 0.4;
    expect(stamp.size[0]).toBeCloseTo(side, 1);
    expect(stamp.size[2]).toBeCloseTo(25 + depth + 2 + 1.5, 2);
    expect(G.area(handle)).toBeLessThan(Math.PI * 49);                 // the notch is cut out
    expect(volume(stamp)).toBeGreaterThan(Math.PI * 49 * 25 * 0.95 + side * side * 2 * 0.95);
  });

  it("tapers the relief: true size at the tip, wider at the plate", () => {
    const face = faceShape(G.box(0, 0, 20, 20), "rect", 1.5), bar = G.box(8, 4, 10, 16);    // a 2 mm line
    const widthAt = (taper: number, where: "tip" | "base"): number => {
      const { stamp } = buildStamp(bar, face, { ...DEFAULTS, taper });
      const top = stamp.max[2], z = where === "tip" ? top : top - DEFAULTS.reliefDepth + 0.01;
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < stamp.vertices.length; i += 3) {
        if (Math.abs(stamp.vertices[i + 2] - z) < 0.02) { lo = Math.min(lo, stamp.vertices[i]); hi = Math.max(hi, stamp.vertices[i]); }
      }
      return hi - lo;
    };
    const line = 2 / 0.88;
    expect(widthAt(0.5, "tip")).toBeGreaterThanOrEqual(line - 0.01);
    expect(widthAt(0.5, "tip")).toBeLessThan(line + 0.12);
    expect(widthAt(0.5, "base")).toBeGreaterThan(line + 0.85);
    expect(widthAt(0, "tip")).toBeCloseTo(line, 1);
    expect(buildStamp(bar, face, DEFAULTS).stamp.watertight).toBe(true);
  });

  it("mirrors the mark unless told not to", () => {
    const lop = G.box(0, 0, 4, 20), face = faceShape(G.box(0, 0, 20, 20), "rect", 1.5);   // a bar on the left
    const where = (noMirror: boolean): number => G.centroid(buildStamp(lop, face, { ...DEFAULTS, noMirror }).relief)[0];
    expect(where(false)).toBeLessThan(0);
    expect(where(true)).toBeGreaterThan(0);
  });

  it("shrinks the handle to fit a small face", () => {
    const tiny = G.box(0, 0, 5, 5);
    const { handle, stamp } = buildStamp(tiny, faceShape(tiny, "rect", 0.5), DEFAULTS);
    expect(G.bounds(handle)[2] - G.bounds(handle)[0]).toBeLessThan(6.9);
    expect(stamp.watertight).toBe(true);
  });
});

describe("makeStamp", () => {
  it("sizes the mark for the fired pot and scales the stamp up by the shrinkage", () => {
    const s = makeStamp(mark(), "mark", DEFAULTS);
    expect(Math.max(...s.firedMm)).toBeCloseTo(20, 0);
    expect(s.greenMm[0]).toBeCloseTo(s.firedMm[0] / 0.88, 6);
    expect(s.stamp.watertight).toBe(true);
    expect(s.stamp.size[0]).toBeCloseTo((s.firedMm[0] + 3) / 0.88, 0);
    expect(s.warnings).toEqual([]);
    expect(s.report).toContain("raised, outline face");
    expect(s.report).toContain("watertight=yes");
    expect(toSvg(s.mark)).toMatch(/^<svg[^>]*mm/);
    expect(toStl(s.stamp).byteLength).toBe(84 + 50 * (s.stamp.triangles.length / 3));
    expect(s.renders[1].rgba.length).toBe(s.renders[1].w * s.renders[1].h * 4);
  });

  it("leaves the mark standing proud in recessed mode", () => {
    const raised = makeStamp(mark(), "m", { ...DEFAULTS, shape: "round" });
    const recessed = makeStamp(mark(), "m", { ...DEFAULTS, shape: "round", mode: "recessed" });
    expect(recessed.stamp.watertight).toBe(true);
    expect(volume(recessed.stamp)).toBeGreaterThan(volume(raised.stamp));
  });

  it("keeps fine detail and thickens it, or only warns", () => {
    const m = mark();
    stroke(m, 150, 110, 250, 110, 1);                                 // a loose hairline, about 0.15 mm at this size
    /** height of the hairline's piece in fired mm, or 0 if it's gone */
    const hairline = (geom: G.Geom): number => {
      const bb = G.pieces(geom).map((p) => G.bounds(p)).find((q) => q[2] - q[0] < 8 && q[3] - q[1] < 2);
      return bb ? bb[3] - bb[1] : 0;
    };
    const fixed = makeStamp(m, "fine", DEFAULTS);
    expect(fixed.fixes.some((f) => f.includes("fine detail(s) thickened"))).toBe(true);
    expect(hairline(fixed.mark)).toBeGreaterThan(0.45);
    expect(hairline(fixed.mark)).toBeLessThan(0.8);
    const warned = makeStamp(m, "fine", { ...DEFAULTS, noAutofix: true });
    expect(warned.fixes).toEqual([]);
    expect(warned.warnings.some((w) => w.includes("thinner than"))).toBe(true);
    expect(hairline(warned.mark)).toBeGreaterThan(0);
    expect(hairline(warned.mark)).toBeLessThan(0.3);
  });

  it("drops specks", () => {
    const m = mark();
    m.data[5 * 400 + 5] = m.data[5 * 400 + 6] = m.data[6 * 400 + 5] = m.data[6 * 400 + 6] = 1;
    const s = makeStamp(m, "speck", DEFAULTS);
    expect(s.fixes.some((f) => f.includes("speck"))).toBe(true);
  });

  it("says so when there's nothing to stamp", () => {
    expect(() => makeStamp(R.mask(50, 50), "blank", DEFAULTS)).toThrow(/no dark pixels/);
  });
});
