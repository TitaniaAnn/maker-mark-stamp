#!/usr/bin/env python3
"""
maker mark stamp: logo / line-art PNG or JPEG -> clay stamp.

    python3 maker_mark_stamp.py mark.png --shrink 0.12 --size 20

Writes to ./<name>/ :
  <name>_stamp.stl     one piece: handle, flared back, face plate, relief. Print handle-down, no supports.
  <name>_mark.svg      the mark as it will read on the fired pot (fired mm)
  <name>_preview.png   the impression in clay (bisque + underglaze-wash) and the stamp face
  <name>_report.txt    sizes and every auto-fix that was applied

Input: a dark mark on white (or transparent). Any resolution; ~600 px across works well.

--size is the mark's size on the FIRED pot. The stamp is made larger by the clay's
shrinkage and mirrored, so the impression reads the right way round.

  --mode raised     the mark stands up on the stamp and is pressed INTO the clay (default)
  --mode recessed   the background stands up instead, so the mark is left standing proud
  --shape outline   stamp face follows the mark (default); round and rect also available

The handle has a notch on the side that is the top of the mark.

deps: pip install opencv-python-headless numpy shapely manifold3d pillow
"""
import argparse, math, os, sys, textwrap
import cv2
import numpy as np
import shapely
from shapely.geometry import Polygon, Point, box
from shapely.ops import unary_union
from shapely import affinity as A, contains_xy
import manifold3d as m3d

J = dict(join_style=1)                                           # round joins everywhere


# ======================================================================= raster
def disk(r):
    r = max(1, int(round(r)))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))


def load_ink(path, threshold):
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)                 # keeps transparency, ignores EXIF rotation
    if img is None:
        sys.exit(f"can't read {path} (PNG and JPEG both work)")
    if img.ndim == 2 or img.shape[2] != 4:                       # nothing transparent to keep: read it again upright,
        img = cv2.imread(path, cv2.IMREAD_ANYCOLOR | cv2.IMREAD_ANYDEPTH)   # the way a phone photo was meant to be seen
    if img.dtype != np.uint8:                                    # 16-bit PNG
        img = cv2.convertScaleAbs(img, alpha=255.0 / np.iinfo(img.dtype).max)
    alpha = None
    if img.ndim == 3 and img.shape[2] == 4:
        alpha = img[:, :, 3].astype(np.uint16)
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
    elif img.ndim == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    if alpha is not None:                                        # transparent -> white
        img = ((img * alpha + 255 * (255 - alpha) + 127) // 255).astype(np.uint8)
    ink = (img < threshold).astype(np.uint8)
    ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(1))         # drop scan noise
    if not cv2.countNonZero(ink):
        sys.exit("no dark pixels found; check --threshold")
    pad = 4
    return cv2.copyMakeBorder(ink, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)


def stroke_width_px(ink):
    d = cv2.distanceTransform(ink, cv2.DIST_L2, 5)
    ridge = d[(d > 1) & (d >= cv2.dilate(d, np.ones((3, 3))) - 1e-6)]
    return 2 * float(np.median(ridge)) if ridge.size else 2.0


def drop_specks(ink, min_area, min_span):
    """Drop blobs too small to be anything but scan noise. Returns (mask, how many went)."""
    n, lab, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    gone = np.zeros(n, bool)
    gone[1:] = (stats[1:, cv2.CC_STAT_AREA] < min_area) | (np.maximum(stats[1:, cv2.CC_STAT_WIDTH], stats[1:, cv2.CC_STAT_HEIGHT]) < min_span)
    return (ink & ~gone[lab]).astype(np.uint8), int(gone.sum())


def thicken_fine(ink, min_px):
    """Grow every stroke, dot and dash narrower than min_px up to about min_px, each by just what it
    lacks, and leave the rest alone. Returns (mask, how many details grew)."""
    opened = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(min_px / 2 * 0.9))
    thin = ink & (1 - opened)
    _, whole = cv2.connectedComponents(ink, connectivity=8)
    n, parts, stats, _ = cv2.connectedComponentsWithStats(thin, connectivity=8)
    d = cv2.distanceTransform(ink, cv2.DIST_L2, 5)
    thick = np.zeros(whole.max() + 1, bool); thick[whole[opened > 0]] = True
    loose = np.zeros(n, bool); loose[parts[(thin > 0) & ~thick[whole]]] = True   # a whole shape the opening erased
    half = np.zeros(n); np.maximum.at(half, parts.ravel(), d.ravel())
    steps, grow = 4, np.zeros(n, np.uint8)
    for p in range(1, n):
        a, w, h = stats[p, cv2.CC_STAT_AREA], stats[p, cv2.CC_STAT_WIDTH], stats[p, cv2.CC_STAT_HEIGHT]
        if not (loose[p] or (a > 0.35 * min_px ** 2 and max(w, h) > 0.9 * min_px)):
            continue                                             # a corner trimmed by the opening, not a line
        lacks = (min_px - (2 * half[p] - 1)) / 2
        if lacks >= 0.5:
            grow[p] = min(steps, max(1, math.ceil(lacks / (min_px / 2) * steps)))
    out = ink.copy()
    for step in range(1, steps + 1):
        pick = (grow[parts] == step).astype(np.uint8)
        if pick.any():
            out |= cv2.dilate(pick, disk(max(1, min_px / 2 * step / steps)))
    return out, int((grow > 0).sum())


def mask_to_geom(mask, px_mm, H):
    """Binary mask -> shapely (mm, y up), holes preserved."""
    cs, hier = cv2.findContours(mask.astype(np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    if hier is None:
        return Polygon()
    hier = hier[0]
    polys = []
    def conv(c):
        c = cv2.approxPolyDP(c, 0.6, True)[:, 0, :].astype(float)
        return np.c_[c[:, 0] * px_mm, (H - c[:, 1]) * px_mm]
    for i, c in enumerate(cs):
        if hier[i][3] != -1 or len(c) < 3:
            continue
        holes = []
        j = hier[i][2]
        while j != -1:
            if len(cs[j]) >= 3:
                holes.append(conv(cs[j]))
            j = hier[j][0]
        ext = conv(c)
        if len(ext) >= 3:
            polys.append(Polygon(ext, [h for h in holes if len(h) >= 3]).buffer(0))
    return unary_union(polys)


# ======================================================================= geometry
def polys(g):
    if g.is_empty:
        return []
    return [p for p in getattr(g, "geoms", [g]) if isinstance(p, Polygon) and not p.is_empty]


def opening(g, r):
    return g.buffer(-r, **J).buffer(r, **J)


# ----------------------------------------------------------------------- meshes
class Part:
    """A finished triangle mesh: float32 vertices, int faces."""
    def __init__(self, v, f, watertight=True):
        self.v, self.f, self.is_watertight = v, f, watertight
        self.bounds = np.array([v.min(axis=0), v.max(axis=0)])
        self.extents = self.bounds[1] - self.bounds[0]

    def export(self, path):
        """Binary STL."""
        tri = self.v[self.f]
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
        rec = np.zeros(len(tri), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
        rec["n"], rec["v"] = n, tri
        with open(path, "wb") as fh:
            fh.write(b"ornament forge".ljust(80, b" ")); fh.write(np.uint32(len(tri)).tobytes()); fh.write(rec.tobytes())


def rings(g):
    """Rings of g as (N,2) arrays with the solid on the left (shells CCW, holes CW), each
    starting at its lowest-left vertex so the same ring always gives the same bytes."""
    out = []
    for p in polys(g):
        for j, ring in enumerate([p.exterior, *p.interiors]):
            c = np.round(np.asarray(ring.coords)[:-1, :2], 6)
            if len(c) < 3:
                continue
            x, y = c[:, 0], c[:, 1]
            if (np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)) > 0) != (j == 0):
                c = c[::-1]
            out.append(np.ascontiguousarray(np.roll(c, -np.lexsort((c[:, 1], c[:, 0]))[0], axis=0)))
    return out


def stack_direct(layers):
    """Mesh a stack of prisms [(shape, z0, z1), ...] (bottom to top, each starting where the
    last one ended) without any 3D booleans. A ring that repeats from one layer to the next
    becomes one tall wall; rings that start or stop at a level outline the ledges and
    overhangs there, which get triangulated flat. Only right when neighbouring outlines are
    identical or don't touch, so the result is checked: returns None unless it is a closed
    solid of the expected volume."""
    V, T, blocks, nv = [], [], {}, 0
    def block(key, r, z):                                        # index of ring r's vertices at height z
        nonlocal nv
        if (key, z) not in blocks:
            blocks[key, z] = nv; V.append(np.c_[r, np.full(len(r), z)]); nv += len(r)
        return blocks[key, z]
    def flat(parts, z, up):                                      # parts: [(key, ring, reversed)]
        if parts:
            t = np.asarray(m3d.triangulate([r[::-1] if rev else r for _, r, rev in parts]), dtype=np.int64)
            t = np.concatenate([block(k, r, z) + (np.arange(len(r))[::-1] if rev else np.arange(len(r)))
                                for k, r, rev in parts])[t]
            T.append(t if up else t[:, ::-1])
    def wall(key, r, za, zb):
        i = np.arange(len(r)); j = (i + 1) % len(r)
        lo, hi = block(key, r, za), block(key, r, zb)
        T.append(np.r_[np.c_[lo + i, lo + j, hi + j], np.c_[lo + i, hi + j, hi + i]])
    def inside(g, items):                                        # is each ring inside shape g?
        if g.is_empty or not items:
            return [False] * len(items)
        return contains_xy(g, [r[0, 0] for _, r in items], [r[0, 1] for _, r in items])

    walls, prev, vol = {}, Polygon(), 0.0                        # walls: ring key -> (ring, z it started at)
    for g, z0, z1 in [*layers, (Polygon(), layers[-1][2], layers[-1][2])]:
        cur = {r.tobytes(): r for r in rings(g)}
        gone = [(k, r) for k, (r, _) in walls.items() if k not in cur]
        new = [(k, r) for k, r in cur.items() if k not in walls]
        up, down = [], []
        for (k, r), swallowed in zip(gone, inside(g, gone)):     # the old ring edges a ledge, or an overhang covers it
            (down if swallowed else up).append((k, r, swallowed))
        for (k, r), on_top in zip(new, inside(prev, new)):       # the new ring stands on the old shape, or overhangs it
            (up if on_top else down).append((k, r, on_top))
        flat(up, z0, True); flat(down, z0, False)
        for k, r in gone:
            wall(k, r, walls.pop(k)[1], z0)
        for k, r in new:
            walls[k] = (r, z0)
        prev = g; vol += g.area * (z1 - z0)
    v, f = np.concatenate(V).astype(np.float32), np.concatenate(T).astype(np.uint32)
    man = m3d.Manifold(m3d.Mesh(vert_properties=v, tri_verts=f))
    if man.status() != m3d.Error.NoError or man.is_empty() or abs(man.volume() - vol) > 2e-3 * vol:
        return None
    return Part(v, f)


def to_cs(g):
    return m3d.CrossSection([r.tolist() for r in rings(g)], m3d.FillRule.Positive)


def stack_csg(layers):
    """Same stack as stack_direct, as a 3D union of overlapping extrusions. Slow, takes anything."""
    top = layers[-1][2]
    man = m3d.Manifold.batch_boolean(
        [m3d.Manifold.extrude(to_cs(g), z1 - z0 + (1e-3 if z1 < top else 0)).translate((0, 0, z0))
         for g, z0, z1 in layers], m3d.OpType.Add)
    bodies = man.decompose()
    if len(bodies) > 1:                                          # drop boolean crumbs
        man = m3d.Manifold.compose([b for b in bodies if b.num_tri() > 50])
    mesh = man.to_mesh()
    v, inv = np.unique(np.asarray(mesh.vert_properties)[:, :3].astype(np.float32), axis=0, return_inverse=True)
    f = inv.reshape(-1)[np.asarray(mesh.tri_verts)]              # weld, then drop what collapsed in float32:
    f = f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2])]          # zero-length edges
    _, back, n = np.unique(np.sort(f, axis=1), axis=0, return_inverse=True, return_counts=True)
    f = f[n[back.reshape(-1)] == 1]                                                    # back-to-back fins
    return Part(v, f, man.status() == m3d.Error.NoError)


def stack(layers):
    layers = [(g, z0, z1) for g, z0, z1 in layers if z1 > z0 and not g.is_empty]
    try:
        part = stack_direct(layers)
    except Exception:
        part = None
    return part or stack_csg(layers)


def write_svg(g, path):
    minx, miny, maxx, maxy = g.bounds
    W, H = maxx + 1, maxy + 1
    d = []
    for p in polys(g):
        for ring in [p.exterior, *p.interiors]:
            pts = np.asarray(ring.coords)
            d.append("M" + " L".join(f"{x:.3f},{H - y:.3f}" for x, y in pts) + " Z")
    with open(path, "w") as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="{W:.2f}mm" height="{H:.2f}mm" '
                f'viewBox="0 0 {W:.3f} {H:.3f}"><path fill="black" fill-rule="evenodd" '
                f'd="{" ".join(d)}"/></svg>\n')


# ======================================================================= stamp
def face_shape(mark, shape, margin):
    """The outline of the stamp face around the mark (same units as mark), one piece, no holes."""
    if shape == "round":
        return shapely.minimum_bounding_circle(mark).buffer(margin, 48)
    if shape == "rect":
        return box(*mark.bounds).buffer(margin, **J)
    minx, miny, maxx, maxy = mark.bounds
    close = 0.2 * max(maxx - minx, maxy - miny)                  # bridge gaps between letters and loose parts
    solid = unary_union([Polygon(p.exterior) for p in polys(mark)])
    g = solid.buffer(margin + close, **J).buffer(-close, **J)
    g = unary_union([Polygon(p.exterior) for p in polys(g)])
    if len(polys(g)) != 1:                                       # still in pieces: wrap the lot
        g = mark.convex_hull.buffer(margin, **J)
    return g


def build_stamp(mark_f, face_f, a):
    """Fired-size mark and face -> the stamp mesh (green size, mirrored), handle end at z = 0."""
    k = 1.0 / (1.0 - a.shrink)
    sx = k if a.no_mirror else -k
    S = lambda g: A.scale(g, sx, k, origin=(0, 0)).simplify(0.03)
    mark, face = S(mark_f), S(face_f)
    relief = mark if a.mode == "raised" else face.difference(mark)

    # handle where the face is widest, as fat as asked or as the face allows
    spoke = shapely.maximum_inscribed_circle(face)
    c, inradius = Point(spoke.coords[0]), spoke.length
    rh = min(a.handle / 2, 0.85 * inradius)
    handle = c.buffer(rh, 48)
    if rh >= 3:                                                  # notch = top of the mark
        handle = handle.difference(Point(c.x, c.y + rh).buffer(0.22 * rh, 16))

    # the back flares from the handle out to the face at 45 degrees, so it prints handle-down without supports
    depth = max(0.0, inradius - rh - 0.4)
    n = math.ceil(depth / 0.25)
    layers, z = [(handle, 0.0, a.handle_height)], a.handle_height
    for j in range(n):
        inset = [p for p in polys(face.buffer(-depth * (1 - j / n), **J)) if p.contains(c)]
        if inset:
            layers.append((inset[0], z, z + depth / n))
        z += depth / n
    layers.append((face, z, z + a.plate)); z += a.plate
    # the relief tapers like a cutter blade: widest at the plate, the mark's true size at the tip
    m = max(4, math.ceil(a.relief_depth / 0.15))
    for i in range(m):
        t = (i + 0.5) / m                                        # 0 at the plate, 1 at the tip
        layer = relief.buffer(a.taper * (1 - t), **J).intersection(face.buffer(-0.1 - 0.2 * t, **J))
        if layer.is_empty:
            break
        layers.append((layer, z, z + a.relief_depth / m)); z += a.relief_depth / m
    return stack(layers), mark, face, relief, handle


# ======================================================================= preview
LIGHT = tuple(float(x) for x in np.array([-0.45, 0.55, 0.7]) / np.linalg.norm([-0.45, 0.55, 0.7]))
rgb = lambda h: tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def raster(g, res, bounds, H):
    minx, miny = bounds[0], bounds[1]
    img = np.zeros((H, int((bounds[2] - minx) * res) + 1), np.uint8)
    def pts(ring):
        c = np.asarray(ring.coords)
        return np.round(np.c_[(c[:, 0] - minx) * res, H - 1 - (c[:, 1] - miny) * res]).astype(np.int32)
    for p in polys(g):                      # one even-odd fill per polygon: holes stay open without erasing other shapes
        cv2.fillPoly(img, [pts(r) for r in (p.exterior, *p.interiors)], 1)
    return img


def fit(img, w, h):
    s = min(w / img.shape[1], h / img.shape[0])
    size = max(1, round(img.shape[1] * s)), max(1, round(img.shape[0] * s))
    return cv2.resize(img, size, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC)


def paste(canvas, img, cx, cy):
    y, x = int(cy - img.shape[0] / 2), int(cx - img.shape[1] / 2)
    canvas[y:y + img.shape[0], x:x + img.shape[1]] = img


def save_png(canvas, path, labels):
    """labels: [(x_centre, y_top, text, size, colour)]. Pillow's built-in font, so no font files needed."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.fromarray(canvas)
    d = ImageDraw.Draw(im)
    for x, y, text, size, colour in labels:
        d.multiline_text((x, y), text, font=ImageFont.load_default(size), fill=colour, anchor="ma", align="center", spacing=6)
    im.save(path, compress_level=3)


def render_impression(pressed, face, a, res=24):
    """What the stamp leaves in a clay slab, fired, from above: (bisque, underglaze-wash) uint8 RGB.
    pressed and face are fired-size shapes, reading the right way round."""
    b = face.buffer(max(5.0, 0.35 * max(face.bounds[2] - face.bounds[0], face.bounds[3] - face.bounds[1]))).bounds
    H = int((b[3] - b[1]) * res) + 1
    down = cv2.GaussianBlur(raster(pressed, res, b, H).astype(np.float32), (0, 0), res * 0.07)
    depth = a.relief_depth * (1 - a.shrink)
    gy, gx = np.gradient(cv2.GaussianBlur(-depth * down, (0, 0), res * 0.04) * res)
    shade = np.clip((-LIGHT[0] * gx + LIGHT[1] * gy + LIGHT[2]) / np.sqrt(gx * gx + gy * gy + 1), 0, 1)[..., None]
    bisque = np.float32([0.86, 0.79, 0.69]) * (0.35 + 0.75 * shade)
    g = np.clip(down * 1.2, 0, 1)[..., None]
    glazed = bisque * (1 - g) + np.float32([0.18, 0.13, 0.11]) * (0.6 + 0.5 * shade) * g
    glazed = glazed * 0.92 + 0.06 * shade ** 8                   # clear-glaze sheen
    done = lambda col: (np.clip(col, 0, 1) * 255 + 0.5).astype(np.uint8)
    return done(bisque), done(glazed)


def make_preview(path, name, mark_f, stamp, face, relief, handle, a, fixes, renders):
    W, H, top, bot, pad = 1700, 750, 78, 672, 20
    canvas = np.full((H, W, 3), 255, np.uint8)
    xs = pad + (W - 2 * pad) * np.arange(4) / 3                  # panel edges
    mid = (xs[:-1] + xs[1:]) / 2
    fw, fh = mark_f.bounds[2] - mark_f.bounds[0], mark_f.bounds[3] - mark_f.bounds[1]
    labels = []
    for i, title in enumerate(["bisque", "underglaze wash + clear"]):
        paste(canvas, fit(renders[i], xs[i + 1] - xs[i] - pad, bot - top), mid[i], (top + bot) / 2)
        labels.append((mid[i], 16, f"impression, fired, {title}\nmark {fw:.1f} x {fh:.1f} mm ({fw/25.4:.2f} x {fh/25.4:.2f} in)", 17, "#000"))

    # the stamp face as printed: mirrored, green size
    bb = face.buffer(3).bounds
    s = min((xs[3] - xs[2] - pad) / (bb[2] - bb[0]), (bot - top) / (bb[3] - bb[1]))
    ox, oy = mid[2] - (bb[0] + bb[2]) / 2 * s, (top + bot) / 2 + (bb[1] + bb[3]) / 2 * s
    def draw(geom, fill=None, edge=None):
        for p in polys(geom):
            rs = [np.round(np.c_[ox + np.asarray(r.coords)[:, 0] * s, oy - np.asarray(r.coords)[:, 1] * s] * 16).astype(np.int32)
                  for r in (p.exterior, *p.interiors)]
            if fill:
                cv2.fillPoly(canvas, rs, rgb(fill), cv2.LINE_AA, 4)
            if edge:
                cv2.polylines(canvas, rs, True, rgb(edge), 1, cv2.LINE_AA, 4)
    draw(face, "#c9d3dc", "#4a5d70")
    draw(relief, "#5b6f83")
    draw(handle, None, "#c0563b")
    e = stamp.extents
    labels.append((mid[2], 16, f"stamp face as printed ({'not ' if a.no_mirror else ''}mirrored), handle behind in red\n"
                               f"{e[0]:.1f} x {e[1]:.1f} mm, {e[2]:.1f} mm tall", 17, "#000"))
    note = (f"{name}  |  {a.mode}  |  shrink {a.shrink:.0%}  |  relief {a.relief_depth} mm  |  "
            f"notch on the handle = top of the mark")
    if fixes:
        note += "\n" + "\n".join(textwrap.wrap("auto-fixes: " + "; ".join(fixes), 190))
    labels.append((W / 2, bot + 16, note, 14, "#444"))
    save_png(canvas, path, labels)


# ======================================================================= main
def build_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("image", help="PNG or JPEG")
    ap.add_argument("--name", help="output name (default: image filename)")
    ap.add_argument("--out", default=".", help="parent output folder")
    ap.add_argument("--shrink", type=float, required=True, help="total shrinkage, e.g. 0.12")
    ap.add_argument("--size", type=float, default=20, help="size of the mark on the fired pot, mm, on the --fit axis")
    ap.add_argument("--fit", choices=["max", "width", "height"], default="max",
                    help="which dimension --size sets (max = longest side)")
    ap.add_argument("--mode", choices=["raised", "recessed"], default="raised",
                    help="raised: the mark is pressed into the clay. recessed: the mark is left standing proud")
    ap.add_argument("--shape", choices=["outline", "round", "rect"], default="outline", help="shape of the stamp face")
    ap.add_argument("--margin", type=float, default=1.5, help="stamp face beyond the mark, fired mm")
    ap.add_argument("--no-mirror", action="store_true", help="don't mirror (the impression will read backwards)")
    ap.add_argument("--threshold", type=int, default=128)
    g = ap.add_argument_group("clay rules (fired mm)")
    g.add_argument("--min-line", type=float, default=0.6, help="thinner lines, dots and dashes get thickened to this")
    g.add_argument("--no-autofix", action="store_true", help="only warn, change nothing")
    g = ap.add_argument_group("stamp (green mm)")
    g.add_argument("--relief-depth", type=float, default=1.5)
    g.add_argument("--taper", type=float, default=0.5, help="how much wider the relief is at the plate than at its tip, per side")
    g.add_argument("--plate", type=float, default=2.0, help="thickness of the face plate")
    g.add_argument("--handle", type=float, default=14.0, help="handle diameter (shrinks to fit a small face)")
    g.add_argument("--handle-height", type=float, default=25.0)
    return ap


def run(a, progress=None):
    """Process a.image per the options. Returns a list with one result dict (a list, so a
    sheet of several marks can be added later without changing callers)."""
    name = a.name or os.path.splitext(os.path.basename(a.image))[0]
    ink = load_ink(a.image, a.threshold)
    if progress:
        progress(0, 1, name)
    try:
        results = [process(ink, name, a)]
    except Exception as e:
        print(f"{name}: FAILED ({e})\n")
        results = [{"name": name, "error": str(e)}]
    if progress:
        progress(1, 1, None)
    return results


def main():
    run(build_parser().parse_args())


def process(ink, name, a):
    outdir = os.path.join(a.out, name); os.makedirs(outdir, exist_ok=True)
    P = lambda s: os.path.join(outdir, f"{name}_{s}")
    fixes, warns = [], []

    # ---- raster stage: scale so the mark hits --size on the --fit axis
    ys, xs = np.nonzero(ink)
    ink_w, ink_h = xs.max() - xs.min() + 1, ys.max() - ys.min() + 1
    mm_per_px = a.size / {"width": ink_w, "height": ink_h, "max": max(ink_w, ink_h)}[a.fit]
    # fine detail is kept and grown to a width that prints and stamps; only scan noise is dropped
    min_px = a.min_line / mm_per_px
    pad = int(math.ceil(min_px)) + 6
    ink = cv2.copyMakeBorder(ink, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)
    if not a.no_autofix:
        ink, n = drop_specks(ink, 12, 0.2 * min_px)
        if n:
            fixes.append(f"{n} speck(s) removed")
        before = cv2.connectedComponents(ink, connectivity=8)[0]
        ink, n = thicken_fine(ink, min_px)
        if n:
            fixes.append(f"{n} fine detail(s) thickened to ~{a.min_line:g} mm")
            if cv2.connectedComponents(ink, connectivity=8)[0] < before:
                warns.append("some fine details ran together at this size; a bigger mark keeps them apart")
    else:
        n = thicken_fine(ink, min_px)[1]
        if n:
            warns.append(f"{n} detail(s) are thinner than {a.min_line:g} mm fired and may not stamp")
    if not cv2.countNonZero(ink):
        raise ValueError("only specks found; check --threshold")
    sw_mm = stroke_width_px(ink) * mm_per_px

    # ---- vector stage (fired mm, origin at the mark's lower-left)
    mark = mask_to_geom(ink, mm_per_px, ink.shape[0])
    if mark.is_empty:
        raise ValueError(f"nothing left of the mark at {a.size:g} mm; make it bigger or lower --min-line")
    mark = A.translate(mark, -mark.bounds[0], -mark.bounds[1])
    face = face_shape(mark, a.shape, max(0.4, a.margin)).simplify(0.02)

    # ---- 3D
    stamp, mark_g, face_g, relief_g, handle = build_stamp(mark, face, a)
    stamp.export(P("stamp.stl"))
    if not stamp.is_watertight:
        warns.append("the mesh is not watertight; run it through your slicer's repair")
    write_svg(mark, P("mark.svg"))

    pressed = mark if a.mode == "raised" else face.difference(mark)
    renders = render_impression(pressed, face, a)
    make_preview(P("preview.png"), name, mark, stamp, face_g, relief_g, handle, a, fixes, renders)

    fw, fh = mark.bounds[2], mark.bounds[3]
    k = 1 / (1 - a.shrink)
    e = stamp.extents
    lines = [name,
             f"mark       {fw:.1f} x {fh:.1f} mm fired   ({fw/25.4:.2f} x {fh/25.4:.2f} in)",
             f"on stamp   {fw*k:.1f} x {fh*k:.1f} mm   (shrink {a.shrink:.1%}, {'not mirrored' if a.no_mirror else 'mirrored'})",
             f"lines      {sw_mm:.2f} mm fired",
             f"mode       {a.mode}, {a.shape} face, relief {a.relief_depth:g} mm",
             f"stamp      {e[0]:.1f} x {e[1]:.1f} x {e[2]:.1f} mm  watertight={stamp.is_watertight}",
             "print      handle end on the bed, no supports; the handle notch is the top of the mark"]
    lines += [f"fix        {f}" for f in fixes] + [f"WARNING    {w}" for w in warns]
    with open(P("report.txt"), "w") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines) + f"\n-> {outdir}/\n")
    return {"name": name, "outdir": outdir,
            "fired_mm": [round(fw, 1), round(fh, 1)], "green_mm": [round(fw * k, 1), round(fh * k, 1)],
            "stamp_mm": [round(float(x), 1) for x in e], "fixes": fixes, "warnings": warns}


if __name__ == "__main__":
    main()
