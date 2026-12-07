# maker mark stamp

Your maker's mark as a PNG or JPEG in, a printable clay stamp out. It runs entirely in the browser.

Drop in the mark, set your clay's shrinkage and how big the mark should be on the fired pot, and get:

- `stamp.stl`: one piece, with a handle, a back that flares out to the face, and the mark in relief. Print it handle-down; the flare is 45 degrees, so it needs no supports.
- `mark.svg`: the mark as it will read on the fired pot, in fired mm
- a preview of the impression in clay (bisque and underglaze-wash), the stamp face, and a 3D picture of the printed stamp
- a 3D viewer, and a zip of everything with a report

The stamp is made larger by the clay's shrinkage and mirrored, so the impression comes out the right size and the right way round. A notch on the handle marks the top of the mark.

## options

- **the mark is pressed in / left standing proud.** Pressed in raises the mark on the stamp. Standing proud raises the background instead.
- **stamp face** follows the mark's outline, or is round, or a rectangle.
- **margin** is how far the face extends past the mark.

## run it

```
npm install
npm run dev      # http://localhost:5173
npm test
npm run build    # static site in dist/
```

Try it with `examples/sample_mark.png`. A stamp takes about half a second.

## clay rules it enforces (fired sizes, adjustable)

- any line, dot or dash under 0.6 mm gets thickened to 0.6 mm, each by just what it lacks. Nothing is thrown away; if details run together at a small size you get a warning
- specks too small to be anything but scan noise get dropped
- the relief tapers like a cutter blade: the tip is the mark's true size and the base is 0.5 mm wider per side, so fine lines don't snap off and the stamp lets go of the clay

"warn only" turns the first two off and reports thin detail instead.

## how it's put together

It runs entirely in the browser: the mark is never uploaded, and there's no server.

- `src/engine/` is the stamp maker, with no DOM in it, so it runs the same in a Web Worker and in the tests. `raster.ts`, `trace.ts`, `geom.ts` and `mesh.ts` are shared with ornament-forge: ink mask from pixels, outlines, 2D offsets and booleans (Clipper2, through the `manifold-3d` WASM build), and a mesher that builds the solid straight from the layer outlines, checks it is closed and the expected volume, and falls back to a boolean union if not. `stamp.ts` is the face shape, the handle, the 45 degree flare and the relief. `shade.ts` draws the impression.
- `src/worker.ts` runs the job off the main thread.
- `src/main.ts`, `preview.ts`, `viewer.ts`, `zip.ts`: the page, the preview PNG (canvas), the 3D viewer (three.js, loaded when first opened), and the zip (built when you click).

## deploy

The build is a static folder (`dist/`), deployed as a Cloudflare Worker with static assets only, which the free plan covers. `wrangler.jsonc` points the Worker at `dist/` and runs `npm run build` itself, so a Cloudflare Git build only needs the deploy command `npx wrangler deploy`.

## the Python CLI

The original command-line version is in `tools/`. It makes the same stamp:

```
pip install -r tools/requirements.txt
python3 tools/maker_mark_stamp.py mark.png --shrink 0.12 --size 20
```
