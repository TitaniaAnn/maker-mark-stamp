// The stamp maker, off the main thread. One worker per job: it loads Manifold, builds the
// stamp, posts it back, and is thrown away afterwards.

import Module from "manifold-3d";
import wasmUrl from "manifold-3d/manifold.wasm?url";
import { useManifold } from "./engine/geom";
import { toStl } from "./engine/mesh";
import { inkFromRgba } from "./engine/raster";
import { makeStamp, toSvg } from "./engine/stamp";
import type { Job, Reply } from "./protocol";

// Set by the page when it had to start this worker from a blob (see spawn.ts).
const base = (self as { WORKER_BASE?: string }).WORKER_BASE ?? import.meta.url;

const post = (m: Reply, transfer: Transferable[] = []): void => (self as unknown as Worker).postMessage(m, transfer);

self.onmessage = async (ev: MessageEvent<Job>) => {
  const job = ev.data;
  try {
    const wasm = await Module({ locateFile: () => new URL(wasmUrl, base).href });
    wasm.setup();
    useManifold(wasm);
    const ink = inkFromRgba(new Uint8ClampedArray(job.rgba), job.width, job.height, job.threshold);
    const s = makeStamp(ink, job.name, job.options), stampStl = toStl(s.stamp);
    post({
      type: "result",
      result: {
        name: s.name, firedMm: s.firedMm, greenMm: s.greenMm, stampMm: s.stamp.size,
        fixes: s.fixes, warnings: s.warnings, report: s.report, markSvg: toSvg(s.mark),
        stampStl, renders: s.renders, parts: s.parts,
      },
    }, [stampStl, s.renders[0].rgba.buffer, s.renders[1].rgba.buffer]);
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
