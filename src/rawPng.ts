// PNG -> exact RGBA bytes, for the textures whose ALPHA is data rather than
// coverage.
//
// WebKit (Safari, and every browser on iOS) uploads a FULLY transparent image
// to WebGL as all zeros, RGB included, even with UNPACK_PREMULTIPLY_ALPHA off.
// One opaque texel anywhere and the same file comes through intact; it is only
// the all-transparent case that is emptied. MEASURED in WebKit 26 against
// Chromium on the same files (mean R,G,B,A read back from the texture):
//
//   bayonet masks.png  (alpha 0 everywhere)  webkit 0,0,0,0       chromium 91,102,62,0
//   bayonet ao.png     (alpha 0 on 97%)      webkit 129,191,0,8   chromium 129,191,0,8
//
// The weapon composite inputs are packed exactly like that. masks.png carries
// the paint-by-number regions in RGB with an unused alpha the extractor leaves
// at 0, and ao.png's alpha is noPaint, which is 0 on any weapon with no bare
// hardware. On the Bayonet, Butterfly and Navaja the whole mask is transparent,
// so in Safari masks.r -- the anodized paint region -- read 0 everywhere and every
// Doppler, Gamma Doppler and Marble Fade on them composited to the bare knife.
// The Flip Knife's mask has a handful of opaque texels and was fine, which is
// why it looked model-specific.
//
// createImageBitmap(premultiplyAlpha: "none") is no way round it: WebKit loses
// even MORE through that path (the ao.png above reads back 7,8,0,8). So on a
// browser that has the bug, these PNGs are inflated and unfiltered here and
// uploaded as a DataTexture. Elsewhere the browser's own decoder is kept, since
// it runs off the main thread.
import { prefetchedFetch } from "./prefetchStore";

/** 1x1 PNG, RGBA (255, 128, 0, 0). */
const PROBE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP438DAAAAFgQGAX/d3agAAAABJRU5ErkJggg==";

let probe: Promise<boolean> | null = null;

/**
 * Whether this browser empties fully transparent images on their way to WebGL.
 * Asked once per page, on a throwaway context: binding anything on three's own
 * context would desync its state cache.
 */
export function imagesLoseTransparentRgb(): Promise<boolean> {
  return (probe ??= (async () => {
    let gl: WebGL2RenderingContext | null = null;
    try {
      const img = new Image();
      img.src = PROBE_PNG;
      await img.decode();
      gl = document.createElement("canvas").getContext("webgl2");
      if (!gl) return false;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const px = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px[0] < 128;
    } catch {
      return false;
    } finally {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    }
  })());
}

export interface RawImage {
  width: number;
  height: number;
  /** RGBA8, top row first: the same orientation an <img> uploads in with flipY off. */
  data: Uint8Array<ArrayBuffer>;
}

/**
 * Decode an 8-bit, non-interlaced grey/grey+alpha/RGB/RGBA PNG. Null for
 * anything else (palette, 16-bit, Adam7) or when DecompressionStream is
 * missing, so the caller can fall back to the browser's decoder; the extractor
 * only writes 8-bit RGBA.
 *
 * SELF-CONTAINED ON PURPOSE: it names nothing outside its own body but
 * platform globals, because decodePngOffThread below runs this function's
 * source text in a worker.
 */
export async function decodePng(buf: ArrayBuffer): Promise<RawImage | null> {
  const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  if (typeof DecompressionStream === "undefined") return null;
  const b = new Uint8Array(buf);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (b.length < 33 || sig.some((v, i) => b[i] !== v)) return null;
  const dv = new DataView(buf);
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = -1;
  let interlace = 0;
  const idat: Uint8Array<ArrayBuffer>[] = [];
  for (let p = 8; p + 12 <= b.length; ) {
    const len = dv.getUint32(p);
    const name = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
    if (name === "IHDR") {
      width = dv.getUint32(p + 8);
      height = dv.getUint32(p + 12);
      depth = b[p + 16];
      type = b[p + 17];
      interlace = b[p + 20];
    } else if (name === "IDAT") idat.push(b.subarray(p + 8, p + 8 + len));
    else if (name === "IEND") break;
    p += 12 + len;
  }
  const ch = CHANNELS[type];
  if (!ch || depth !== 8 || interlace !== 0 || !width || !height || !idat.length) return null;
  const stride = width * ch;
  const raw = new Uint8Array(
    await new Response(new Blob(idat).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer(),
  );
  if (raw.length < (stride + 1) * height) return null;

  // Unfilter in place into `px` (the packed, filter-byte-free rows).
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const s = y * (stride + 1) + 1;
    const d = y * stride;
    const u = d - stride; // row above; only read when y > 0
    if (f === 0 || (f === 2 && y === 0)) {
      px.set(raw.subarray(s, s + stride), d);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) px[d + i] = raw[s + i] + (i >= ch ? px[d + i - ch] : 0);
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) px[d + i] = raw[s + i] + px[u + i];
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= ch ? px[d + i - ch] : 0;
        const up = y ? px[u + i] : 0;
        px[d + i] = raw[s + i] + ((left + up) >> 1);
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? px[d + i - ch] : 0;
        const bb = y ? px[u + i] : 0;
        const c = y && i >= ch ? px[u + i - ch] : 0;
        const pa = Math.abs(bb - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + bb - 2 * c);
        px[d + i] = raw[s + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? bb : c);
      }
    } else {
      return null;
    }
  }
  if (ch === 4) return { width, height, data: px };

  const out = new Uint8Array(width * height * 4);
  for (let i = 0, o = 0; i < px.length; i += ch, o += 4) {
    if (ch === 3) {
      out[o] = px[i];
      out[o + 1] = px[i + 1];
      out[o + 2] = px[i + 2];
      out[o + 3] = 255;
    } else {
      out[o] = out[o + 1] = out[o + 2] = px[i];
      out[o + 3] = ch === 2 ? px[i + 1] : 255;
    }
  }
  return { width, height, data: out };
}

// ---- The same decode, off the main thread ----------------------------------------
// A 4096x4096 input is 64MB to inflate and unfilter, and a projected finish
// reads three or four of them: on the main thread that was most of a second of
// frozen page per cold composite in WebKit (the browsers this file exists for).
//
// The worker is built from decodePng's own source text rather than from a
// worker module: this plugin is loaded into its host page from another origin,
// where a worker script URL would be refused, and a blob: worker is not. That
// is only sound if the text still means the same after the bundler has had it,
// so the worker has to PROVE it first — it decodes a known two-texel PNG and
// the answer is compared — and anything short of that (a page whose CSP has no
// worker-src blob:, a build that lowered the function onto a helper, a browser
// without DecompressionStream in workers) leaves every decode on the main
// thread, exactly as before.

/** 1x2 RGBA PNG, base64: (255,128,0,0) over (10,200,100,128). */
const SELF_TEST_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGP438DAwMB1IqUBABDJAzYvbyl7AAAAAElFTkSuQmCC";
const SELF_TEST_RGBA = "255,128,0,0,10,200,100,128";

type WorkerDecode = (buf: ArrayBuffer) => Promise<RawImage | null>;
let pngWorker: Promise<WorkerDecode | null> | null = null;

function startPngWorker(): Promise<WorkerDecode | null> {
  return (pngWorker ??= (async () => {
    try {
      if (typeof Worker === "undefined") return null;
      const src =
        `const decodePng = ${decodePng.toString()};\n` +
        "onmessage = async (e) => {\n" +
        "  let r = null, failed = false;\n" +
        "  try { r = await decodePng(e.data.buf); } catch { failed = true; }\n" +
        "  postMessage({ id: e.data.id, r, failed }, r ? [r.data.buffer] : []);\n" +
        "};\n";
      const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const worker = new Worker(url);
      const waiting = new Map<number, (v: { r: RawImage | null; failed: boolean }) => void>();
      let seq = 0;
      let dead = false;
      const fail = () => {
        dead = true;
        for (const w of waiting.values()) w({ r: null, failed: true });
        waiting.clear();
      };
      worker.onmessage = (e: MessageEvent<{ id: number; r: RawImage | null; failed: boolean }>) => {
        const w = waiting.get(e.data.id);
        waiting.delete(e.data.id);
        w?.(e.data);
      };
      worker.onerror = fail;
      worker.onmessageerror = fail;
      const ask = (buf: ArrayBuffer) =>
        new Promise<{ r: RawImage | null; failed: boolean }>((resolve) => {
          if (dead) return resolve({ r: null, failed: true });
          const id = ++seq;
          waiting.set(id, resolve);
          // Copied, not transferred: these are the compressed bytes (a few MB),
          // and the caller needs them back if the worker lets it down.
          worker.postMessage({ id, buf });
        });
      const probe = Uint8Array.from(atob(SELF_TEST_PNG), (c) => c.charCodeAt(0)).buffer;
      const first = await Promise.race([
        ask(probe),
        new Promise<{ r: null; failed: true }>((resolve) => setTimeout(() => resolve({ r: null, failed: true }), 3000)),
      ]);
      URL.revokeObjectURL(url);
      if (first.failed || !first.r || first.r.width !== 1 || first.r.height !== 2 || Array.from(first.r.data).join(",") !== SELF_TEST_RGBA) {
        worker.terminate();
        return null;
      }
      return async (buf) => {
        const out = await ask(buf);
        // The worker threw or died: the main thread still has the bytes.
        return out.failed ? decodePng(buf) : out.r;
      };
    } catch {
      return null;
    }
  })());
}

/** decodePng, in a worker when one can be trusted with it (see above). */
export async function decodePngOffThread(buf: ArrayBuffer): Promise<RawImage | null> {
  const viaWorker = await startPngWorker();
  return viaWorker ? viaWorker(buf) : decodePng(buf);
}

/**
 * The texture TextureLoader would have produced for a PNG, with every byte as
 * stored -- or null when this browser does not need it (or cannot decode it
 * here), meaning: use TextureLoader. Filtering matches TextureLoader's
 * defaults, which a DataTexture does not share (it defaults to nearest, no
 * mipmaps).
 */
export async function loadRawPngTexture(
  THREE: typeof import("three"),
  url: string,
): Promise<import("three").Texture | null> {
  if (!/\.png(?:[?#]|$)/i.test(url) || !(await imagesLoseTransparentRgb())) return null;
  // The same bytes whether src/prefetch.ts fetched them first or not: the
  // decode below is what matters, and it is unchanged.
  const res = await prefetchedFetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const img = await decodePngOffThread(await res.arrayBuffer());
  if (!img) return null;
  const t = new THREE.DataTexture(img.data, img.width, img.height, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}
