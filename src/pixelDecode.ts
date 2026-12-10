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
 * see-through texels and lose it where alpha is 0 (a leaf's filtered edge) —
 * unless the caller asks for `exactAlpha` and this engine passes its test
 * (exactAlphaOffThread: WebKit, for a paint composite's inputs).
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
  type Ask = { id: number; url?: string; bytes?: ArrayBuffer; init?: RequestInit; maxSide?: number; exactAlpha?: boolean };
  const info = (globalThis as unknown as { pictureInfo: typeof pictureInfo }).pictureInfo;
  // ONE CANVAS for every opaque picture this worker reads back, sized to each
  // in turn (the draw and the read are one synchronous stretch, so the two
  // pictures a worker may have in hand never share it at once). A canvas per
  // picture was a 2048² backing store apiece, waiting on the collector.
  let cv: OffscreenCanvas | null = null;
  let cx: OffscreenCanvasRenderingContext2D | null = null;
  /** A decoded picture's RGBA as the canvas holds it, the bitmap closed. */
  const readBack = (bitmap: ImageBitmap): Uint8ClampedArray | null => {
    const w = bitmap.width;
    const h = bitmap.height;
    if (!cv) {
      cv = new OffscreenCanvas(w, h);
      cx = cv.getContext("2d", { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | null;
    } else if (cv.width !== w || cv.height !== h) {
      // Resizing clears it, and resets the context's state.
      cv.width = w;
      cv.height = h;
    }
    if (!cx) return null;
    cx.globalCompositeOperation = "copy";
    cx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return cx.getImageData(0, 0, w, h).data;
  };
  onmessage = async (e: MessageEvent<Ask>) => {
    const { id, url, bytes, init, maxSide, exactAlpha } = e.data;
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
      // EXACT ALPHA (see decodePictureOffThread): a lossless WebP with alpha,
      // read twice — its colour from a copy whose header says it has none,
      // which this decoder then leaves unpremultiplied, and its alpha, which
      // premultiplying never changes, from the file as it is.
      const b = exactAlpha && head?.alpha && !opts.resizeWidth ? new Uint8Array(await blob.arrayBuffer()) : null;
      if (b && b[20] === 0x2f && String.fromCharCode(b[12], b[13], b[14], b[15]) === "VP8L") {
        const opaque = b.slice();
        opaque[24] &= ~0x10; // VP8L alpha_is_used
        const w = head!.w;
        const h = head!.h;
        // One after the other: started together they took as long (WebKit),
        // with two decoded pictures alive at once.
        const rgb = readBack(await createImageBitmap(new Blob([opaque]), opts));
        const a = rgb && readBack(await createImageBitmap(blob, opts));
        if (rgb && a && rgb.length === w * h * 4 && a.length === rgb.length) {
          for (let i = 3; i < rgb.length; i += 4) rgb[i] = a[i];
          postMessage({ id, w, h, px: rgb.buffer, sized: true }, { transfer: [rgb.buffer] });
          return;
        }
      }
      const bitmap = await createImageBitmap(blob, opts);
      if (head && head.alpha === false) {
        const w = bitmap.width;
        const h = bitmap.height;
        // Opaque, so drawn over whatever the last picture left (copy).
        const px = readBack(bitmap);
        if (px) {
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
/** 1x2 lossless WebP WITH alpha, made with `cwebp -lossless -exact` (the same
 *  file as bitmapTexture.ts ALPHA_WEBP): (255,128,0,0) over (10,200,100,128) —
 *  colour under alpha 0, and under a half. */
const ALPHA_TEST_WEBP = "UklGRhwAAABXRUJQVlA4TA8AAAAvAEAAEDgg8hX+h2wAQxoA";
const ALPHA_TEST_RGBA = "255,128,0,0,10,200,100,128";
/** Whether the workers' EXACT ALPHA read (decodePictureOffThread) gave the
 *  alpha test file back byte for byte; false until it has. */
let alphaExact = false;

type Reply = { id: number; w?: number; h?: number; px?: ArrayBuffer; bitmap?: ImageBitmap; sized?: boolean; error?: string };
type Msg = { url?: string; bytes?: ArrayBuffer; init?: RequestInit; maxSide?: number; exactAlpha?: boolean };
type Ask = (msg: Msg, stop?: () => boolean, urgent?: boolean) => Promise<Reply>;
let started: Promise<Ask | null> | null = null;

/** Workers decoding at once: the browser decoded a scene's ~280 pictures
 *  several at a time, and one worker doing them in turn made the scene's load
 *  a second longer (Inferno, WebKit iPhone emulation, 2026-12-09). */
const POOL = Math.max(1, Math.min(4, (typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4) - 1));
/**
 * PICTURES A WORKER HAS IN HAND AT ONCE; the rest wait their turn here, on the
 * main thread. A scene's ~280 used to be posted at once, and a worker's
 * handler awaits its fetch and its decode, so every one of them was fetched
 * and decoded together: on a phone, a scene's decoded pictures — and a
 * canvas apiece — alive in the workers at once, beside the scene going up.
 */
const PER_WORKER = 2;
/**
 * HOW LONG ONE PICTURE MAY TAKE in a worker, its fetch and its decode. A
 * worker that never answers would otherwise hold a scene's load for good:
 * past this it is ended — the other picture it has in hand failing with it —
 * and replaced, and what failed comes the way it did before there were
 * workers (the caller's own fetch and decode).
 */
const ASK_TIMEOUT_MS = 30_000;

/** One worker, and how many answers it owes (Infinity once it is gone). */
function spawn(url: string): { ask: (msg: Msg) => Promise<Reply>; pending: () => number; end: () => void } {
  const worker = new Worker(url);
  const waiting = new Map<number, (r: Reply) => void>();
  let seq = 0;
  let dead = false;
  const fail = (why: string) => {
    dead = true;
    for (const [id, w] of waiting) w({ id, error: why });
    waiting.clear();
  };
  const end = (why = "worker ended") => {
    worker.terminate();
    fail(why);
  };
  worker.onmessage = (e: MessageEvent<Reply>) => {
    const w = waiting.get(e.data.id);
    waiting.delete(e.data.id);
    w?.(e.data);
  };
  worker.onerror = () => end("worker died");
  worker.onmessageerror = () => end("worker died");
  const ask = (msg: Msg) =>
    new Promise<Reply>((resolve) => {
      if (dead) return resolve({ id: 0, error: "worker died" });
      const id = ++seq;
      const timer = setTimeout(() => end("timeout"), ASK_TIMEOUT_MS);
      waiting.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      worker.postMessage({ id, ...msg });
    });
  return { ask, pending: () => (dead ? Infinity : waiting.size), end: () => end() };
}

/** The worker's script, as a blob: URL (see the header) — revoked a while
 *  after, not at once: a worker loads its script after it is made. */
function workerUrl(): string {
  const src = `const pictureInfo = ${pictureInfo.toString()};\nglobalThis.pictureInfo = pictureInfo;\n(${workerMain.toString()})();\n`;
  const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return url;
}

function startWorker(): Promise<Ask | null> {
  return (started ??= (async () => {
    let first: ReturnType<typeof spawn> | null = null;
    try {
      if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return null;
      first = spawn(workerUrl());
      const bytes = Uint8Array.from(atob(SELF_TEST_WEBP), (c) => c.charCodeAt(0)).buffer;
      const r = await Promise.race([first.ask({ bytes }), new Promise<Reply>((resolve) => setTimeout(() => resolve({ id: 0, error: "timeout" }), 3000))]);
      if (r.error || !r.px || r.w !== 2 || r.h !== 2 || Array.from(new Uint8Array(r.px)).join(",") !== SELF_TEST_RGBA) {
        // Not trusted, and not kept: one that failed its test, or never
        // answered, used to stay alive for the life of the page.
        first.end();
        return null;
      }
      // EXACT ALPHA is the engine's decoder doing what it was never asked to
      // promise, so it is used only where it does it: the test file's colour
      // under alpha 0 and 128 must come back whole (WebKit, 2026-12-10: yes;
      // Chromium: no — its decoder keeps the alpha whatever the header says,
      // and its bitmaps are exact anyway, bitmapTexture.ts).
      const alphaBytes = Uint8Array.from(atob(ALPHA_TEST_WEBP), (c) => c.charCodeAt(0)).buffer;
      const ra = await Promise.race([first.ask({ bytes: alphaBytes, exactAlpha: true }), new Promise<Reply>((resolve) => setTimeout(() => resolve({ id: 0, error: "timeout" }), 3000))]);
      alphaExact = !ra.error && !!ra.px && ra.w === 1 && ra.h === 2 && Array.from(new Uint8Array(ra.px)).join(",") === ALPHA_TEST_RGBA;
      ra.bitmap?.close();
      // The same text: the rest need no test of their own.
      const pool = [first];
      for (let i = 1; i < POOL; i++) pool.push(spawn(workerUrl()));
      const queue: { msg: Msg; stop?: () => boolean; urgent?: boolean; resolve: (r: Reply) => void }[] = [];
      const pump = () => {
        while (queue.length) {
          // One ended (timed out, or died) is replaced as work comes.
          for (let i = 0; i < pool.length; i++) if (pool[i].pending() === Infinity) pool[i] = spawn(workerUrl());
          // To whichever owes the fewest answers, while one has room.
          const w = pool.reduce((a, b) => (b.pending() < a.pending() ? b : a));
          if (w.pending() >= PER_WORKER) return;
          const job = queue.shift()!;
          // Its scene was let go of while it waited (vanityScene.ts).
          if (job.stop?.()) {
            job.resolve({ id: 0, error: LET_GO });
            continue;
          }
          void w.ask(job.msg).then((answer) => {
            job.resolve(answer);
            pump();
          });
        }
      };
      return (msg, stop, urgent) =>
        new Promise<Reply>((resolve) => {
          // URGENT: ahead of every picture that is not, behind any that is.
          const at = urgent ? queue.findIndex((j) => !j.urgent) : -1;
          queue.splice(at < 0 ? queue.length : at, 0, { msg, stop, urgent, resolve });
          pump();
        });
    } catch {
      first?.end();
      return null;
    }
  })());
}

const LET_GO = "let go";

/** decodePictureOffThread's answer for a picture whose `stop` said so before
 *  a worker started on it. */
export class PictureLetGo extends Error {
  constructor() {
    super("let go before it was decoded");
  }
}

/**
 * The picture at `url`, fetched and decoded off the main thread — pixels if
 * it is opaque, the bitmap otherwise — or null when no worker can be trusted
 * with it (the caller then decodes as it did before). Rejects as a fetch or a
 * decode would, and with a PictureLetGo when `stop` answers true as its turn
 * comes (its scene let go of while it waited).
 *
 * `exactAlpha`: a lossless WebP WITH alpha comes back as pixels too, every
 * byte as stored (the colour under alpha 0 included), where this engine's
 * decoder allows it — see exactAlphaOffThread; elsewhere as the bitmap. Twice
 * the decode, all of it in the worker. Not with `maxSide`.
 *
 * `urgent`: ahead of every picture waiting that is not — what the item view
 * is waiting on (a paint composite's inputs), where a 3D scene's ~100-280
 * pictures, asked for with the weapon, would otherwise be decoded first.
 */
export async function decodePictureOffThread(
  url: string,
  opts: { maxSide?: number; init?: RequestInit; stop?: () => boolean; exactAlpha?: boolean; urgent?: boolean } = {},
): Promise<Decoded | null> {
  const ask = await startWorker();
  if (!ask) return null;
  const r = await ask({ url, init: opts.init, maxSide: opts.maxSide, exactAlpha: !!opts.exactAlpha && alphaExact }, opts.stop, opts.urgent);
  if (r.error === LET_GO) throw new PictureLetGo();
  if (r.error) throw new Error(r.error);
  if (r.px) return { pixels: { width: r.w!, height: r.h!, data: new Uint8Array(r.px) }, sized: !!r.sized };
  return { bitmap: r.bitmap!, sized: !!r.sized };
}

/**
 * Whether `exactAlpha` works here: the workers read a lossless WebP with alpha
 * back exactly. Where it does not (Chromium) such a picture comes back as the
 * bitmap.
 *
 * HOW. WebKit premultiplies a picture whose header says it has alpha, in a
 * bitmap and on a canvas alike (bitmapTexture.ts measured it), which rounds
 * the colour of see-through texels and loses it under alpha 0; it leaves the
 * colour of one whose header says it has none exactly as stored, and
 * premultiplying never changes alpha itself. So the worker decodes a copy with
 * the VP8L header's alpha_is_used bit cleared for the colour, and the file as
 * it is for the alpha. Measured 2026-12-10 against Chromium's exact bitmap read
 * back from WebGL: the AK-47 | Asiimov sheet, a grunge map, a glitter normal
 * map and the AK-47's colour input (alpha 0 on 30% of it) — every byte equal.
 */
export async function exactAlphaOffThread(): Promise<boolean> {
  return !!(await startWorker()) && alphaExact;
}

/** Whether a texture's image is plain pixels from decodePictureOffThread. */
export const isPixels = (img: unknown): img is Pixels => !!img && (img as Pixels).data instanceof Uint8Array && typeof (img as Pixels).width === "number";
