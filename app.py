"""
maker mark stamp web: upload a maker's mark PNG or JPEG -> clay stamp STL.

    pip install -r requirements.txt
    uvicorn app:app --reload          # http://localhost:8000

Jobs run in a small thread pool; the page polls /api/jobs/{id}.
Job folders live under $STAMP_DATA (default ./jobs) and are deleted after
$STAMP_TTL_HOURS (default 24).

Built to sit behind a container that sleeps (Cloudflare Containers): the server
answers as soon as it's up and loads the geometry stack in the background, the
page pings /api/health to wake it early, and the zip is only built if someone
asks for it.
"""
import asyncio, gzip, json, os, shutil, threading, time, uuid, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

DATA = Path(os.environ.get("STAMP_DATA", "jobs")).resolve()
TTL = float(os.environ.get("STAMP_TTL_HOURS", 24)) * 3600
MAX_UPLOAD = 15 * 1024 * 1024
DATA.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="maker mark stamp")
pool = ThreadPoolExecutor(max_workers=int(os.environ.get("STAMP_WORKERS", 2)))
jobs: dict[str, dict] = {}
lock = threading.Lock()
zip_lock = threading.Lock()


def load_stamp():
    """cv2, shapely and manifold take most of a second to import: off the startup path."""
    import maker_mark_stamp
    return maker_mark_stamp


warm = pool.submit(load_stamp)                                   # ready by the time the first upload lands

# form field -> (argparse dest, type, min, max) or (argparse dest, allowed values) or (argparse dest, bool)
PARAMS = {
    "shrink": ("shrink", float, 0.0, 0.3),
    "size": ("size", float, 5, 100),
    "fit": ("fit", ("max", "width", "height")),
    "mode": ("mode", ("raised", "recessed")),
    "shape": ("shape", ("outline", "round", "rect")),
    "margin": ("margin", float, 0, 10),
    "relief_depth": ("relief_depth", float, 0.3, 5),
    "min_line": ("min_line", float, 0.2, 3),
    "handle": ("handle", float, 6, 40),
    "handle_height": ("handle_height", float, 5, 60),
    "no_mirror": ("no_mirror", bool),
    "no_autofix": ("no_autofix", bool),
    "threshold": ("threshold", int, 1, 254),
}


def cleanup():
    now = time.time()
    for d in DATA.iterdir():
        if d.is_dir() and now - d.stat().st_mtime > TTL:
            shutil.rmtree(d, ignore_errors=True)
            jobs.pop(d.name, None)


def set_job(jid, **kw):
    with lock:
        jobs[jid].update(kw)


def work(jid, a):
    jdir = DATA / jid
    try:
        def progress(done, total, name):
            set_job(jid, done=done, total=total, current=name)
        results = warm.result().run(a, progress)
        out = []
        for r in results:
            if "error" in r:
                out.append({"name": r["name"], "error": r["error"]})
                continue
            rel = Path(r["outdir"]).relative_to(jdir)
            n = r["name"]
            out.append({k: r[k] for k in ("name", "fired_mm", "green_mm", "stamp_mm", "fixes", "warnings")} | {
                "files": {kind: f"/api/jobs/{jid}/files/{rel}/{n}_{kind}"
                          for kind in ("preview.png", "stamp.stl", "mark.svg", "report.txt")}})
        set_job(jid, status="done", results=out, zip=f"/api/jobs/{jid}/files/stamp.zip")
        with lock:                                               # survives a server restart if the disk does
            (jdir / "job.json").write_text(json.dumps(jobs[jid]))
    except SystemExit as e:
        set_job(jid, status="error", error=str(e))
    except Exception as e:
        set_job(jid, status="error", error=f"{type(e).__name__}: {e}")


@app.post("/api/process")
async def process(
    file: UploadFile = File(...),
    shrink: float = Form(...), size: float = Form(20), fit: str = Form("max"),
    mode: str = Form("raised"), shape: str = Form("outline"), margin: float = Form(1.5),
    relief_depth: float = Form(1.5), min_line: float = Form(0.6),
    handle: float = Form(14.0), handle_height: float = Form(25.0),
    no_mirror: bool = Form(False), no_autofix: bool = Form(False), threshold: int = Form(128),
):
    cleanup()
    data = await file.read()
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "image over 15 MB")
    if not data[:8].startswith(b"\x89PNG") and not data[:3] == b"\xff\xd8\xff":
        raise HTTPException(415, "upload a PNG or JPEG")
    given = locals()
    for field, (_, kind, *limits) in PARAMS.items():
        v = given[field]
        if isinstance(kind, tuple) and v not in kind:
            raise HTTPException(422, f"{field} must be one of: {', '.join(kind)}")
        if limits and not (limits[0] <= v <= limits[1]):
            raise HTTPException(422, f"{field} must be between {limits[0]} and {limits[1]}")

    jid = uuid.uuid4().hex[:12]
    jdir = DATA / jid
    (jdir / "out").mkdir(parents=True)
    stem = "".join(c for c in Path(file.filename or "mark").stem if c.isalnum() or c in "-_")[:40] or "mark"
    src = jdir / f"{stem}{'.png' if data[:4] == b'\x89PNG' else '.jpg'}"
    src.write_bytes(data)

    stamp = await asyncio.wrap_future(warm)
    a = stamp.build_parser().parse_args([str(src), "--shrink", str(shrink), "--out", str(jdir / "out")])
    for field, (dest, *_) in PARAMS.items():
        setattr(a, dest, given[field])

    with lock:
        jobs[jid] = {"id": jid, "status": "running", "done": 0, "total": None, "current": None}
    pool.submit(work, jid, a)
    return {"id": jid}


@app.get("/api/health")
def health():
    return {"ok": True, "ready": warm.done()}


@app.get("/api/jobs/{jid}")
def job_status(jid: str):
    with lock:
        j = jobs.get(jid)
    saved = DATA / jid / "job.json"
    if not j and jid.isalnum() and saved.is_file():
        j = json.loads(saved.read_text())
    if not j:
        raise HTTPException(404, "job not found (jobs expire after a day)")
    return JSONResponse(j, headers={"Cache-Control": "no-store"})


def build_zip(jdir):
    """Made on first download, not on every job. Binary STL deflates about 3:1 even at level 1."""
    zpath = jdir / "stamp.zip"
    with zip_lock:
        if not zpath.is_file() and (jdir / "job.json").is_file():
            tmp = jdir / "stamp.zip.part"
            with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
                for f in sorted((jdir / "out").rglob("*")):
                    if f.is_file():
                        z.write(f, f.relative_to(jdir / "out"), zipfile.ZIP_STORED if f.suffix == ".png" else None)
            tmp.replace(zpath)


@app.get("/api/jobs/{jid}/files/{path:path}")
def job_file(jid: str, path: str, request: Request):
    base = (DATA / jid).resolve()
    f = (base / path).resolve()
    if base not in f.parents:
        raise HTTPException(404)
    if path == "stamp.zip":
        build_zip(base)
    if not f.is_file():
        raise HTTPException(404)
    media = {".stl": "model/stl", ".svg": "image/svg+xml", ".png": "image/png",
             ".txt": "text/plain", ".zip": "application/zip"}.get(f.suffix, "application/octet-stream")
    inline = f.suffix in (".png", ".svg", ".txt")
    headers = {"Cache-Control": "private, max-age=3600"}         # finished files never change
    if f.suffix == ".stl" and "gzip" in request.headers.get("accept-encoding", ""):
        # the 3D viewer pulls these; a third of the bytes for a few ms of CPU
        headers |= {"Content-Encoding": "gzip", "Vary": "Accept-Encoding",
                    "Content-Disposition": f'attachment; filename="{f.name}"'}
        return Response(gzip.compress(f.read_bytes(), 1), media_type=media, headers=headers)
    return FileResponse(f, media_type=media, filename=None if inline else f.name, headers=headers)


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
