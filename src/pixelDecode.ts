/**
 * A 3D SCENE'S PICTURES, FETCHED AND DECODED IN A WORKER — and an opaque one
 * handed back as plain pixels.
 *
 * Uploading a decoded ImageBitmap is main-thread work in WebKit: 4-7 ms a
 * 1024² picture on an idle page, 30-75 ms each while a scene loads behind the
 * wireframe (iPhone emulation, 2026-12-09) — ~280 of them for Inferno, over
 * ~1.5 s of frames. The same picture as a typed array goes up in about a
 * millisecond (the browser copies it and the GPU process does the rest). So a
 * worker fetches the file, reads its size and whether it has alpha from its
 * header, decodes it (at half size where `maxSide` asks — see halfIfOver), and
 * for an OPAQUE picture draws it onto an OffscreenCanvas and returns its
 * pixels. A picture with alpha comes back as the ImageBitmap it always was: a
 * 2D canvas keeps premultiplied colour, which would round the colour of
 * see-through texels and lose it where alpha is 0 (a leaf's filtered edge).
 *
 * Built from this file's function text, as rawPng.ts builds its PNG worker
 * (this plugin runs in its host page from another origin, where a worker
 * script URL is refused and a blob: one is not), and trusted only once it has
 * decoded a known 2x2 lossless WebP to exactly its bytes: anything short of
 * that — no OffscreenCanvas 2D in workers, a canvas that colour-manages, a
 * page whose CSP refuses blob: workers — leaves every picture on the path it
 * took before.
 */

export interface Pixels {
  width: number;
  height: number;
  data: Uint8Array;
}

/** What the worker hands back: plain pixels for an opaque picture, the bitmap
 *  otherwise. `sized`: its size was read from the header (and, over
 *  `maxSide`, it was decoded at half). */
export type Decoded = { pixels: Pixels; sized: boolean } | { bitmap: ImageBitmap; sized: boolean };

/** Width, height and whether a WebP (or PNG) says it has alpha — null where
 *  it cannot tell (`alpha` null: may have). Self-contained: it runs in the
 *  worker as text. */
function pictureInfo(b: Uint8Array): { w: number; h: number; alpha: boolean | null } | null {
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length >= 30 && tag(0) === "RIFF" && tag(8) === "WEBP") {
    const kind = tag(12);
    // Simple lossy: no alpha (lossy with alpha is always VP8X + ALPH).
    if (kind === "VP8 ") return { w: (b[26] | (b[27] << 8)) & 0x3fff, h: (b[28] | (b[29] << 8)) & 0x3fff, alpha: false };
    if (kind === "VP8L" && b[20] === 0x2f) {
      const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1, alpha: ((bits >>> 28) & 1) === 1 };
    }
    if (kind === "VP8X") return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)), alpha: (b[20] & 0x10) !== 0 };
    return null;
  }
  if (b.length >= 24 && b[0] === 0x89 && tag(12) === "IHDR") {
    const be = (o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    // A PNG may carry its transparency in a tRNS chunk further on: may have.
    return { w: be(16), h: be(20), alpha: null };
  }
  return null;
}

/** The worker's whole body. Self-contained but for pictureInfo, prepended as
 *  text. */
function workerMain() {
  type Ask = { id: number; url?: string; bytes?: ArrayBuffer; init?: RequestInit; maxSide?: number };
  const info = (globalThis as unknown as { pictureInfo: typeof pictureInfo }).pictureInfo;
  onmessage = async (e: MessageEvent<Ask>) => {
    const { id, url, bytes, init, maxSide } = e.data;
    try {
      let blob: Blob;
      if (bytes) blob = new Blob([bytes]);
      else {
        const res = await fetch(url!, init);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        blob = await res.blob();
      }
      const head = info(new Uint8Array(await blob.slice(0, 32).arrayBuffer()));
      const opts: ImageBitmapOptions = { premultiplyAlpha: "none", colorSpaceConversion: "none" };
      if (head && maxSide && Math.max(head.w, head.h) > maxSide) {
        opts.resizeWidth = Math.max(1, head.w >> 1);
        opts.resizeHeight = Math.max(1, head.h >> 1);
        opts.resizeQuality = "high";
      }
      const bitmap = await createImageBitmap(blob, opts);
      if (head && head.alpha === false) {
        const cv = new OffscreenCanvas(bitmap.width, bitmap.height);
        const cx = cv.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
        if (cx) {
          cx.drawImage(bitmap, 0, 0);
          const px = cx.getImageData(0, 0, bitmap.width, bitmap.height).data;
          const w = bitmap.width;
          const h = bitmap.height;
          bitmap.close();
          postMessage({ id, w, h, px: px.buffer, sized: true }, { transfer: [px.buffer] });
          return;
        }
      }
      postMessage({ id, bitmap, sized: !!head }, { transfer: [bitmap] });
    } catch (err) {
      postMessage({ id, error: String(err) });
    }
  };
}

/** 2x2 lossless WebP: (255,128,0) (10,200,100) / (1,2,3) (250,251,252), opaque. */
const SELF_TEST_WEBP = "UklGRkAAAABXRUJQVlA4TDMAAAAvAUAAAB8gICHKOseM9kRp2wZMJ+r/x5YpbduAScep/Z+XzX/A/FfLDcgGKFOFWUT/4wMA";
const SELF_TEST_RGBA = "255,128,0,255,10,200,100,255,1,2,3,255,250,251,252,255";

type Reply = { id: number; w?: number; h?: number; px?: ArrayBuffer; bitmap?: ImageBitmap; sized?: boolean; error?: string };
type Ask = (msg: { url?: string; bytes?: ArrayBuffer; init?: RequestInit; maxSide?: number }) => Promise<Reply>;
let started: Promise<Ask | null> | null = null;

/** Workers decoding at once: the browser decoded a scene's ~280 pictures
 *  several at a time, and one worker doing them in turn made the scene's load
 *  a second longer (Inferno, WebKit iPhone emulation, 2026-12-09). */
const POOL = Math.max(1, Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4) - 1));

/** One worker, and how many answers it owes. */
function spawn(url: string): { ask: Ask; pending: () => number } {
  const worker = new Worker(url);
  const waiting = new Map<number, (r: Reply) => void>();
  let seq = 0;
  let dead = false;
  const fail = () => {
    dead = true;
    for (const [id, w] of waiting) w({ id, error: "worker died" });
    waiting.clear();
  };
  worker.onmessage = (e: MessageEvent<Reply>) => {
    const w = waiting.get(e.data.id);
    waiting.delete(e.data.id);
    w?.(e.data);
  };
  worker.onerror = fail;
  worker.onmessageerror = fail;
  const ask: Ask = (msg) =>
    new Promise((resolve) => {
      if (dead) return resolve({ id: 0, error: "worker died" });
      const id = ++seq;
      waiting.set(id, resolve);
      worker.postMessage({ id, ...msg });
    });
  return { ask, pending: () => (dead ? Infinity : waiting.size) };
}

function startWorker(): Promise<Ask | null> {
  return (started ??= (async () => {
    try {
      if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return null;
      const src = `const pictureInfo = ${pictureInfo.toString()};\nglobalThis.pictureInfo = pictureInfo;\n(${workerMain.toString()})();\n`;
      const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const first = spawn(url);
      const bytes = Uint8Array.from(atob(SELF_TEST_WEBP), (c) => c.charCodeAt(0)).buffer;
      const r = await Promise.race([first.ask({ bytes }), new Promise<Reply>((resolve) => setTimeout(() => resolve({ id: 0, error: "timeout" }), 3000))]);
      if (r.error || !r.px || r.w !== 2 || r.h !== 2 || Array.from(new Uint8Array(r.px)).join(",") !== SELF_TEST_RGBA) {
        URL.revokeObjectURL(url);
        return null;
      }
      // The same text: the rest need no test of their own.
      const pool = [first];
      for (let i = 1; i < POOL; i++) pool.push(spawn(url));
      // Not at once: a worker loads its script after it is made.
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      // To whichever owes the fewest answers.
      return (msg) => pool.reduce((a, b) => (b.pending() < a.pending() ? b : a)).ask(msg);
    } catch {
      return null;
    }
  })());
}

/**
 * The picture at `url`, fetched and decoded off the main thread — pixels if
 * it is opaque, the bitmap otherwise — or null when no worker can be trusted
 * with it (the caller then decodes as it did before). Rejects as a fetch or a
 * decode would.
 */
export async function decodePictureOffThread(url: string, opts: { maxSide?: number; init?: RequestInit } = {}): Promise<Decoded | null> {
  const ask = await startWorker();
  if (!ask) return null;
  const r = await ask({ url, init: opts.init, maxSide: opts.maxSide });
  if (r.error) throw new Error(r.error);
  if (r.px) return { pixels: { width: r.w!, height: r.h!, data: new Uint8Array(r.px) }, sized: !!r.sized };
  return { bitmap: r.bitmap!, sized: !!r.sized };
}

/** Whether a texture's image is plain pixels from decodePictureOffThread. */
export const isPixels = (img: unknown): img is Pixels => !!img && (img as Pixels).data instanceof Uint8Array && typeof (img as Pixels).width === "number";
