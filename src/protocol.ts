// What the page and the worker say to each other.

import type { Picture } from "./engine/shade";
import type { Options, Swatch } from "./engine/stamp";

export interface Job {
  /** the picture as a canvas reads it: RGBA, row by row */
  rgba: ArrayBuffer;
  width: number;
  height: number;
  /** output name, from the file name */
  name: string;
  /** 0-255: darker than this is ink */
  threshold: number;
  options: Options;
}

export interface Result {
  name: string;
  firedMm: [number, number]; greenMm: [number, number]; stampMm: [number, number, number];
  fixes: string[]; warnings: string[]; report: string;
  markSvg: string;
  stampStl: ArrayBuffer;
  renders: [Picture, Picture]; parts: Swatch[];
}

export type Reply = { type: "result"; result: Result } | { type: "error"; message: string };
