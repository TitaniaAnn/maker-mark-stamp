# maker mark stamp

Your maker's mark as a PNG or JPEG in, a printable clay stamp out.

Drop in the mark, set your clay's shrinkage and how big the mark should be on the fired pot, and get:

- `stamp.stl`: one piece, with a handle, a back that flares out to the face, and the mark in relief. Print it handle-down; the flare is 45 degrees, so it needs no supports.
- `mark.svg`: the mark as it will read on the fired pot, in fired mm
- a preview of the impression in clay (bisque and underglaze-wash) plus the stamp face
- a 3D viewer in the browser, and a zip of everything

The stamp is made larger by the clay's shrinkage and mirrored, so the impression comes out the right size and the right way round. A notch on the handle marks the top of the mark.

## options

- **the mark is pressed in / left standing proud.** Pressed in (`--mode raised`) raises the mark on the stamp. Standing proud (`--mode recessed`) raises the background instead.
- **stamp face** follows the mark's outline, or is round, or a rectangle.
- **margin** is how far the face extends past the mark.

## run it

```
pip install -r requirements.txt
uvicorn app:app --reload
# http://localhost:8000
```

or

```
docker build -t maker-mark-stamp .
docker run -p 8000:8000 -v stamp-data:/data maker-mark-stamp
```

Try it with `examples/sample_mark.png`.

The CLI works on its own: `python3 maker_mark_stamp.py mark.png --shrink 0.12 --size 20`.

## clay rules it enforces (fired sizes, adjustable)

- lines under 0.6 mm get thickened; finer detail than that fills with clay
- specks and slivers too small to stamp get dropped
- the relief narrows towards its tip (draft), so the stamp lets go of the clay

"warn only" turns the first two off and reports problems instead.

## config

| env | default | |
|---|---|---|
| `STAMP_DATA` | `./jobs` | where job folders go |
| `STAMP_TTL_HOURS` | `24` | job folders older than this get deleted on the next upload |
| `STAMP_WORKERS` | `2` | uploads processed at the same time |

A stamp takes well under a second and about 150 MB. Running jobs live in memory, so restarting the server forgets them; finished jobs are read back from disk until the TTL.

The 3D viewer loads three.js from cdn.jsdelivr.net when you open it. Everything else works offline.

## how it stays fast

Same approach as ornament-forge. The stamp is a stack of flat layers, so the mesh is built straight from the 2D outlines: one wall per outline, one triangulated ledge wherever the outline changes, no 3D booleans. Every mesh is checked to be a closed solid of the expected volume, with a boolean union as the fallback. The zip is built the first time someone downloads it, and the STL goes to the 3D viewer gzipped.

## deploy

**Cloudflare Containers** (Workers Paid plan): from the repo root, `npm i `cd cloudflare && npm i && npx wrangler deploy``cd cloudflare && npm i && npx wrangler deploy` npx wrangler deploy`.

- The page (`static/`) is served from Cloudflare's edge as Worker static assets, so it opens instantly even when the container is asleep. Only `/api/*` reaches the container.
- The page pings `/api/health` as it loads, which starts the container while you're still picking a file.
- Uses the `durable_object` scheduling policy (public beta; the old default policy is deprecated). The image is named in `wrangler.jsonc`, and the Durable Object in `cloudflare/src/index.ts` starts the container on `standard-1`, waits for `/api/health` and sets the 30 minute sleep timeout.
- Container disk resets when it sleeps, so finished files don't persist past that.

The config passes `wrangler deploy --dry-run`, but it hasn't been deployed yet. A scheduling policy can't be changed after the first deploy.

**Fly.io**: `fly launch --no-deploy`, `fly volumes create stamp_data --size 1 --region ord`, `fly deploy`, `fly scale count 1`. Config is in `fly.toml`.

**Cloudflare Tunnel** (free, runs on your own machine): `uvicorn app:app` then `cloudflared tunnel --url http://localhost:8000`.

Keep it at one instance on every host: job status lives in memory.

Before sharing the URL publicly, add auth. Anyone with the link can currently upload and use your CPU.
