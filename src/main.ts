// The page: pick a mark, set the options, hand the pixels to a worker, show the stamp.
// Nothing is uploaded anywhere; the files exist only as blobs in this tab.

import "./style.css";
import { DEFAULTS, type Options } from "./engine/stamp";
import { preview, toCanvas } from "./preview";
import type { Job, Reply, Result } from "./protocol";
import { type Viewer, snapshot, view } from "./viewer";
import { zip } from "./zip";

/** The finished stamp with its downloads. */
interface Made { r: Result; preview: Blob; urls: { preview: string; stamp: string; mark: string } }

const $ = <T extends HTMLElement = HTMLElement>(s: string): T => document.querySelector<T>(s)!;
const form = $<HTMLFormElement>("#form"), fileIn = $<HTMLInputElement>("#file"), drop = $("#drop"), go = $<HTMLButtonElement>("#go");
const grid = $("#grid"), modal = $("#modal"), stage = $("#mStage");

/** Longest side handed to the stamp maker. Bigger scans gain nothing and cost time. */
const MAX_SIDE = 2000;

let file: File | null = null;
let thumb = "";
let worker: Worker | null = null;
let made: Made | null = null;
let urls: string[] = [];

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function status(msg: string, kind?: "err" | "ok"): void {
  const s = $("#status");
  s.innerHTML = msg;
  s.style.color = kind === "err" ? "var(--err)" : kind === "ok" ? "var(--ok)" : "";
}
const bar = (f: number): void => { $("#bar div").style.width = `${Math.round(f * 100)}%`; };
function fail(m: string): void {
  status(`something broke: ${esc(m)}`, "err");
  go.disabled = !file;
  $("#bar").hidden = true;
  worker?.terminate();
  worker = null;
}
const url = (b: Blob): string => { const u = URL.createObjectURL(b); urls.push(u); return u; };

// ---------- choosing a mark
drop.onclick = () => fileIn.click();
fileIn.onchange = () => pick(fileIn.files?.[0]);
for (const e of ["dragenter", "dragover"]) drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add("over"); });
for (const e of ["dragleave", "drop"]) drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove("over"); });
drop.addEventListener("drop", (ev) => pick(ev.dataTransfer?.files[0]));
document.addEventListener("paste", (ev) => {
  const f = [...(ev.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/"));
  if (f) pick(f);
});

function pick(f: File | undefined): void {
  if (!f || !(/image\/(png|jpe?g)/.test(f.type) || /\.(png|jpe?g)$/i.test(f.name))) { status("that's not a PNG or JPEG.", "err"); return; }
  file = f;
  if (thumb) URL.revokeObjectURL(thumb);
  thumb = URL.createObjectURL(f);
  $("#dropMsg").innerHTML = `<img src="${thumb}" alt=""><small>${esc(f.name)} · click to change</small>`;
  go.disabled = false;
  status("");
}

/** The picture's pixels, turned the way the camera meant and no bigger than MAX_SIDE. */
async function pixels(f: File): Promise<{ rgba: ArrayBuffer; width: number; height: number }> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(f, { imageOrientation: "from-image" }); }
  catch { throw new Error("couldn't read that image. is it really a PNG or JPEG?"); }
  const s = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const width = Math.max(1, Math.round(bmp.width * s)), height = Math.max(1, Math.round(bmp.height * s));
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, width, height);
  bmp.close();
  return { rgba: ctx.getImageData(0, 0, width, height).data.buffer as ArrayBuffer, width, height };
}

function options(): { a: Options; threshold: number } {
  const v = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const num = (k: string): number => {
    const x = parseFloat(v[k]);
    if (!Number.isFinite(x)) throw new Error(`${k.replace(/_/g, " ")} needs a number`);
    return x;
  };
  const a: Options = {
    ...DEFAULTS,
    shrink: num("shrink_pct") / 100, size: num("size"), fit: v.fit as Options["fit"],
    mode: v.mode as Options["mode"], shape: v.shape as Options["shape"], margin: num("margin"),
    reliefDepth: num("relief_depth"), taper: num("taper"), minLine: num("min_line"), handle: num("handle"), handleHeight: num("handle_height"),
    noMirror: v.no_mirror !== undefined, noAutofix: v.no_autofix !== undefined,
  };
  return { a, threshold: num("threshold") };
}

// ---------- making the stamp
form.onsubmit = async (ev) => {
  ev.preventDefault();
  if (!file || worker) return;
  go.disabled = true;
  bar(0.15);
  $("#bar").hidden = false;
  status("reading the mark…");
  try {
    const { a, threshold } = options();
    const img = await pixels(file);
    const name = file.name.replace(/\.[^.]*$/, "").replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "") || "mark";
    reset();
    const job: Job = { ...img, name, threshold, options: a };
    worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    worker.onerror = (e) => fail(e.message || "the stamp maker couldn't start");
    worker.onmessage = (m: MessageEvent<Reply>) => {
      const msg = m.data;
      if (msg.type === "error") { fail(msg.message); return; }
      worker?.terminate();
      worker = null;
      bar(0.9);
      void show(msg.result, a).then(() => {
        bar(1);
        go.disabled = false;
        status("your stamp is ready.", "ok");
      }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    };
    bar(0.4);
    status(`making ${esc(name)}…`);
    worker.postMessage(job, [job.rgba]);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
};

function reset(): void {
  closeModal();
  for (const u of urls) URL.revokeObjectURL(u);
  urls = []; made = null;
  grid.innerHTML = "";
  $("#toolbar").hidden = true;
}

// ---------- the result
async function show(r: Result, a: Options): Promise<void> {
  const shot = await snapshot([{ stl: r.stampStl, colour: 0x8fa9bf }], 800, 1100);
  const pv = await preview(r, r.renders.map(toCanvas), a, shot);
  const m: Made = {
    r, preview: pv,
    urls: {
      preview: url(pv), stamp: url(new Blob([r.stampStl], { type: "model/stl" })),
      mark: url(new Blob([r.markSvg], { type: "image/svg+xml" })),
    },
  };
  made = m;
  $("#toolbar").hidden = false;
  $("#count").textContent = "your stamp";
  const inch = (mm: number): string => (mm / 25.4).toFixed(2), f1 = (x: number): string => x.toFixed(1);
  const notes = r.fixes.map((f) => `<li class="fix">${esc(f)}</li>`).join("") + r.warnings.map((w) => `<li class="warn">${esc(w)}</li>`).join("");
  const n = esc(r.name), c = document.createElement("div");
  c.className = "card";
  c.innerHTML = `
    <img class="pv" decoding="async" width="1700" height="750" src="${m.urls.preview}" alt="preview of ${n}">
    <div class="body">
      <h3>${n}${r.warnings.length ? '<span class="tag">check</span>' : ""}</h3>
      <div class="meta">
        mark fired <b>${f1(r.firedMm[0])} × ${f1(r.firedMm[1])} mm</b> (${inch(r.firedMm[0])} × ${inch(r.firedMm[1])} in)
        · on the stamp ${f1(r.greenMm[0])} × ${f1(r.greenMm[1])} mm<br>
        stamp ${r.stampMm.map(f1).join(" × ")} mm · print handle-down, no supports
      </div>
      ${notes ? `<ul class="notes">${notes}</ul>` : ""}
      <div class="btns">
        <button class="ghost" type="button" data-act="3d">view 3D</button>
        <a class="ghost" href="${m.urls.stamp}" download="${n}_stamp.stl">stamp.stl</a>
        <a class="ghost" href="${m.urls.mark}" download="${n}_mark.svg">mark.svg</a>
      </div>
    </div>`;
  c.querySelector<HTMLElement>('[data-act="3d"]')!.onclick = () => void open3d(m);
  c.querySelector<HTMLElement>("img.pv")!.onclick = () => openImg(m);
  grid.append(c);
}

// ---------- everything, zipped
const zipBtn = $<HTMLButtonElement>("#zip");
zipBtn.onclick = async () => {
  if (!made) return;
  const label = zipBtn.textContent, { r, preview: pv } = made;
  zipBtn.disabled = true;
  zipBtn.textContent = "zipping…";
  try {
    const enc = new TextEncoder(), p = `${r.name}/${r.name}_`;
    const blob = await zip([
      { name: `${p}stamp.stl`, data: new Uint8Array(r.stampStl) },
      { name: `${p}mark.svg`, data: enc.encode(r.markSvg) },
      { name: `${p}preview.png`, data: new Uint8Array(await pv.arrayBuffer()), store: true },
      { name: `${p}report.txt`, data: enc.encode(r.report) },
    ]);
    const u = URL.createObjectURL(blob), link = document.createElement("a");
    link.href = u;
    link.download = `${r.name}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60_000);
  } catch (e) {
    status(`couldn't build the zip: ${esc(e instanceof Error ? e.message : e)}`, "err");
  } finally {
    zipBtn.disabled = false;
    zipBtn.textContent = label;
  }
};

// ---------- modal: preview picture + 3D viewer
let viewer: Viewer | null = null;
let opened = 0;
$("#mClose").onclick = closeModal;
modal.onclick = (e) => { if (e.target === modal) closeModal(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

function closeModal(): void {
  opened++;
  modal.classList.remove("open");
  viewer?.close();
  viewer = null;
  stage.querySelectorAll("canvas,img").forEach((n) => n.remove());
}

function tabs(m: Made, active: "preview" | "stamp"): void {
  const s = $("#mSeg");
  s.innerHTML = "";
  for (const k of ["preview", "stamp"] as const) {
    const b = document.createElement("button");
    b.textContent = k;
    b.type = "button";
    if (k === active) b.className = "on";
    b.onclick = () => (k === "preview" ? openImg(m) : void open3d(m));
    s.append(b);
  }
}

function openImg(m: Made): void {
  closeModal();
  modal.classList.add("open");
  $("#mTitle").textContent = m.r.name;
  tabs(m, "preview");
  $("#mHint").textContent = "";
  const img = new Image();
  img.src = m.urls.preview;
  stage.append(img);
}

async function open3d(m: Made): Promise<void> {
  closeModal();
  const mine = opened;
  modal.classList.add("open");
  $("#mTitle").textContent = m.r.name;
  tabs(m, "stamp");
  $("#mHint").textContent = "drag to orbit · scroll to zoom · shown face up; print it the other way, handle on the bed";
  try {
    const v = await view(stage, [{ stl: m.r.stampStl, colour: 0x8fa9bf }], () => mine === opened);
    if (mine === opened) viewer = v; else v?.close();
  } catch {
    if (mine === opened) $("#mHint").textContent = "the 3D viewer couldn't start here (it needs WebGL). the STL downloads still work.";
  }
}
