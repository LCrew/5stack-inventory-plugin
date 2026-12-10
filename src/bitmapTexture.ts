// Image file -> three Texture, decoded OFF the main thread.
//
// three's TextureLoader hands WebGL an <img>. The browser has not decoded it
// for WebGL's purposes at that point: three uploads with premultiplication and
// colour conversion off, and for that both Chromium and WebKit decode the file
// again, synchronously, inside texSubImage2D. For the textures this app loads
// that way that is the freeze when a model opens — measured in headless Chrome
// on an M3 Pro, one 4096² file is 170-460ms inside that one call (a stored
// composite pair, a paint's normal map, a glove's masks), a 2048² one 40-90ms.
//
// createImageBitmap decodes on a worker thread and the upload of the result is
// a copy: the same 4096² texture is ~20-50ms. GLTFLoader has always loaded the
// models' own textures this way; this does the same for the rest.
//
// ONLY WHERE IT IS THE SAME PIXELS. A bitmap ignores the two pixel-store flags
// three sets (UNPACK_FLIP_Y, UNPACK_PREMULTIPLY_ALPHA) — orientation and alpha
// handling are fixed when the bitmap is created — and engines differ in what
// they then do: WebKit keeps a bitmap premultiplied whatever is asked, which
// destroys the RGB of any texture whose alpha is data (rawPng.ts measured it:
// an ao.png read back 7,8,0,8 for 129,191,0,8). So this asks the browser, once,
// with a two-pixel image, and uses the bitmap path only for what came back
// exact:
//   - `opaque`: orientation and an opaque texel survive. Enough for a file
//     with no alpha channel, which is read off its header before decoding.
//   - `alpha`: a half-transparent and a fully transparent texel survive too.
//     Needed for everything else.
// Anything the probe does not vouch for goes through TextureLoader, as it
// always did. Checked beyond the probe on the 61 files four items load (stored
// composites, model textures, weapon and glove inputs), every byte of the
// uploaded texture compared between the two paths: in Chromium all 61 equal;
// in WebKit the 39 with no texel under alpha 255 equal and the other 22 not —
// which is the split the probe reports, and the header check errs inside it.
import { decodePictureOffThread, exactAlphaOffThread, type Decoded } from "./pixelDecode";

/** 1x2 RGB PNG (no alpha channel), base64. Top texel (255,128,0), bottom (10,200,100). */
const OPAQUE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAIAAAAW4yFwAAAAEElEQVR4nGP438DAwHUiBQAMEwK2vlGbdAAAAABJRU5ErkJggg==";
/** 1x2 RGBA PNG, base64. Top texel (255,128,0,0), bottom texel (10,200,100,128). */
const ALPHA_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR4nGP438DAwMB1IqUBABDJAzYvbyl7AAAAAElFTkSuQmCC";

/** What three's loaders ask createImageBitmap for, plus the flip an <img>
 *  upload gets from UNPACK_FLIP_Y. */
const bitmapOptions = (flipY: boolean): ImageBitmapOptions => ({
  imageOrientation: flipY ? "flipY" : "none",
  premultiplyAlpha: "none",
  colorSpaceConversion: "none",
});

/**
 * A picture's width and height from its first bytes (WebP, PNG), or null.
 * Enough to ask the decoder for a smaller picture before decoding: see
 * DECODED SMALL in loadTextureOffThread.
 */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length >= 30 && tag(0) === "RIFF" && tag(8) === "WEBP") {
    const kind = tag(12);
    if (kind === "VP8 ") return { w: (b[26] | (b[27] << 8)) & 0x3fff, h: (b[28] | (b[29] << 8)) & 0x3fff };
    if (kind === "VP8L" && b[20] === 0x2f) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8X") return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
    return null;
  }
  if (b.length >= 24 && b[0] === 0x89 && tag(12) === "IHDR") {
    const be = (o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    return { w: be(16), h: be(20) };
  }
  return null;
}

/** Bitmaps decoded at the size they are to be drawn at (`maxSide`): nothing
 *  halves them again (vanityScene.ts shrinkSceneTextures). */
export const decodedSmall = new WeakSet<object>();

/** createImageBitmap's resize for a picture of `size` whose longest side is
 *  over `maxSide`: half of it, once (as the scene's phone textures were
 *  halved after decoding). Nothing when it is not over. */
export function halfIfOver(size: { w: number; h: number } | null, maxSide: number | undefined): ImageBitmapOptions {
  if (!size || !maxSide || Math.max(size.w, size.h) <= maxSide) return {};
  return { resizeWidth: Math.max(1, size.w >> 1), resizeHeight: Math.max(1, size.h >> 1), resizeQuality: "high" };
}

interface Exactness {
  opaque: boolean;
  alpha: boolean;
}
let probe: Promise<Exactness> | null = null;

/**
 * Whether a bitmap made with `bitmapOptions` uploads the bytes an <img> would.
 * Asked once per page, on a throwaway context: binding anything on three's own
 * context would desync its state cache.
 */
export function bitmapExactness(): Promise<Exactness> {
  return (probe ??= probeExactness(OPAQUE_PNG, ALPHA_PNG, "image/png"));
}

/** The same two texels as OPAQUE_PNG / ALPHA_PNG, as lossless WebP made with
 *  `cwebp -lossless -exact` (the composite inputs' WebP copies are made the
 *  same way: scripts/lighten-assets.mjs inputs-webp). */
const OPAQUE_WEBP = "UklGRhwAAABXRUJQVlA4TA8AAAAvAEAAADgg8hX+h6z/oQIA";
const ALPHA_WEBP = "UklGRhwAAABXRUJQVlA4TA8AAAAvAEAAEDgg8hX+h2wAQxoA";
let webpProbe: Promise<Exactness> | null = null;
/**
 * bitmapExactness for WebP: whether a lossless WebP comes through the bitmap
 * path with its bytes — orientation and an opaque texel (`opaque`), and a
 * half- and a fully transparent texel's RGB too (`alpha`). PNG's answer does
 * not carry over: it is a different decoder. Measured 2026-12-08: Chromium
 * opaque+alpha for both; WebKit opaque only, for both (it premultiplies a WebP
 * with alpha as it does a PNG).
 */
export function webpExactness(): Promise<Exactness> {
  return (webpProbe ??= probeExactness(OPAQUE_WEBP, ALPHA_WEBP, "image/webp"));
}

function probeExactness(opaqueB64: string, alphaB64: string, type: string): Promise<Exactness> {
  return (async () => {
    const no = { opaque: false, alpha: false };
    let gl: WebGL2RenderingContext | null = null;
    try {
      if (typeof createImageBitmap === "undefined") return no;
      gl = document.createElement("canvas").getContext("webgl2");
      if (!gl) return no;
      const g = gl;
      g.bindFramebuffer(g.FRAMEBUFFER, g.createFramebuffer());
      g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      g.pixelStorei(g.UNPACK_COLORSPACE_CONVERSION_WEBGL, g.NONE);
      // What three sets for a bitmap texture made here (flipY false). The flip
      // is in the bitmap; a browser that also honoured the flag would fail.
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      /** The two texels as uploaded, GL row 0 (the first row sent) first. */
      const read = async (b64: string, flipY: boolean) => {
        // A Blob built here rather than fetch()ed from a data: URL, which a
        // host page's connect-src may not allow.
        const blob = new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type });
        const bmp = await createImageBitmap(blob, bitmapOptions(flipY));
        try {
          const tex = g.createTexture();
          g.bindTexture(g.TEXTURE_2D, tex);
          g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, bmp);
          g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
          const px = new Uint8Array(8);
          g.readPixels(0, 0, 1, 2, g.RGBA, g.UNSIGNED_BYTE, px);
          return px.join(",");
        } finally {
          bmp.close?.();
        }
      };
      // Unflipped, the file's top row is sent first; flipped, its bottom row.
      const opaque =
        (await read(opaqueB64, false)) === "255,128,0,255,10,200,100,255" &&
        (await read(opaqueB64, true)) === "10,200,100,255,255,128,0,255";
      const alpha =
        opaque &&
        (await read(alphaB64, false)) === "255,128,0,0,10,200,100,128" &&
        (await read(alphaB64, true)) === "10,200,100,128,255,128,0,0";
      return { opaque, alpha };
    } catch {
      return no;
    } finally {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    }
  })();
}

/**
 * True when the file's own header says it has no alpha channel: a PNG of
 * colour type grey or RGB with no tRNS chunk, a lossy WebP, a lossless or
 * extended WebP whose alpha flag is clear, a JPEG. False when it has one or
 * when the format is not recognised.
 */
export function headerSaysOpaque(b: Uint8Array): boolean {
  if (b.length < 32) return false;
  // PNG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const type = b[25];
    if (type !== 0 && type !== 2) return false;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    // tRNS, if present, sits before the first IDAT.
    for (let p = 8; p + 12 <= b.length; ) {
      const len = dv.getUint32(p);
      const name = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (name === "tRNS") return false;
      if (name === "IDAT" || name === "IEND") return true;
      p += 12 + len;
    }
    return false; // header only partly read: do not guess
  }
  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8) return true;
  // WebP: RIFF....WEBP then the first chunk.
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === "VP8 ") return true;
    // VP8L: signature byte, 14 bits width, 14 bits height, then alpha_is_used.
    if (chunk === "VP8L") return b[20] === 0x2f && (b[24] & 0x10) === 0;
    // VP8X: flags byte, alpha is 0x10.
    if (chunk === "VP8X") return (b[20] & 0x10) === 0;
  }
  return false;
}

/**
 * The texture `new TextureLoader().loadAsync(src)` resolves to — same pixels,
 * same orientation, same default filtering — decoded off the main thread where
 * this browser gives the same pixels that way for this file (see the header),
 * and by TextureLoader itself where it does not.
 *
 * `flipY` is what the caller leaves or sets on a TextureLoader texture (three's
 * default is true). A bitmap texture comes back with flipY false and the flip
 * already in its pixels; an <img> texture comes back as TextureLoader made it,
 * for the caller to set as it always did.
 *
 * Rejects as TextureLoader does: on a response that is not ok, or a file no
 * decoder takes.
 */
export async function loadTextureOffThread(
  THREE: typeof import("three"),
  src: string,
  /** `maxSide`: DECODED SMALL — a picture whose longest side is over it is
   *  decoded at half size, in the decode, off the main thread. Halving the
   *  decoded bitmap after (createImageBitmap from a bitmap) is main-thread
   *  work in WebKit: ~48 ms a 2048², sixteen of them without a frame between
   *  (measured 2026-12-09); from the file it costs what the decode did. */
  opts: {
    flipY: boolean;
    maxSide?: number;
    /** A WebP may come back as PLAIN PIXELS (a DataTexture) — see
     *  pixelTexture. Only for a caller whose texture is sampled and nothing
     *  else: a canvas cannot draw it. Decoded ahead of a 3D scene's pictures
     *  (pixelDecode's `urgent`): what asks for it is what the view waits on. */
    pixels?: boolean;
  },
): Promise<import("three").Texture> {
  const exact = await bitmapExactness();
  if (!exact.opaque) return new THREE.TextureLoader().loadAsync(src);
  let blob: Blob;
  try {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`${res.status} ${src}`);
    blob = await res.blob();
  } catch (e) {
    // An answer from the server is the answer. A request that died on the way
    // is not: let the <img> ask again, as it would have asked first.
    if (e instanceof Error && /^\d{3} /.test(e.message)) throw e;
    return new THREE.TextureLoader().loadAsync(src);
  }
  const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  if (opts.pixels && !opts.flipY && !opts.maxSide && isWebp(head) && pixelsFit(imageSize(head))) {
    // With alpha, only where the bitmap below cannot carry it exactly
    // (WebKit), so it was an <img> decoded again inside its upload — 57-96 ms
    // of main thread a 2048² pattern sheet or grunge map — and only where the
    // workers can (pixelDecode.ts exactAlphaOffThread).
    const opaque = headerSaysOpaque(head);
    if (opaque || (!exact.alpha && String.fromCharCode(head[12], head[13], head[14], head[15]) === "VP8L" && (await exactAlphaOffThread()))) {
      const t = await pixelTexture(THREE, blob, !opaque);
      if (t) return t;
    }
  }
  const usable = exact.alpha || headerSaysOpaque(head);
  if (usable) {
    try {
      const size = opts.maxSide ? imageSize(head) : null;
      const bitmap = await createImageBitmap(blob, { ...bitmapOptions(opts.flipY), ...halfIfOver(size, opts.maxSide) });
      if (size) decodedSmall.add(bitmap);
      const t = new THREE.Texture(bitmap);
      // Ignored for a bitmap by a conforming browser; false so that one which
      // does honour it cannot flip a second time.
      t.flipY = false;
      t.needsUpdate = true;
      return t;
    } catch {
      /* a format this decoder refuses: the <img> below may still take it */
    }
  }
  // The <img> path, from the bytes already here: asking for `src` again would
  // download it a second time wherever fetch() and <img> do not share a cache
  // entry (Safari — see prefetchStore.ts).
  const url = URL.createObjectURL(blob);
  try {
    return await new THREE.TextureLoader().loadAsync(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * NOT OVER 2048 A SIDE ON A PHONE. A worker reading a picture back holds its
 * decode, a canvas the same size and the pixels at once — ~192 MB for a 4096²
 * one, ~256 when it has alpha (read twice) — on the device whose tab is
 * reloaded over memory. Such a picture takes the path it always did.
 */
const COARSE_POINTER = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const pixelsFit = (size: { w: number; h: number } | null) => !COARSE_POINTER || (!!size && Math.max(size.w, size.h) <= 2048);

/** A WebP by its RIFF header: the format pixelDecode's workers read the
 *  alpha flag of, and so hand back as pixels when it is clear. */
const isWebp = (b: Uint8Array) =>
  b.length >= 16 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;

/**
 * A WEBP AS PLAIN PIXELS: decoded in pixelDecode's workers and handed back as
 * RGBA bytes, which go up as a data texture. Or null — no worker that can be
 * trusted with it, a decode that failed there, or a bitmap back (one with
 * alpha the workers cannot read exactly) — and the caller decodes as it did
 * before.
 *
 * WHY. The bitmap this replaces is decoded off the main thread, but in WebKit
 * its UPLOAD is not: a 2048² ImageBitmap was 17-36 ms of main thread inside
 * texSubImage2D, one frame each, and an <img> (a picture with alpha) 57-96,
 * the decode inside it; the same bytes as a typed array go up in one or two
 * (measured 2026-12-10, a paint composite's inputs as the item view opened;
 * pixelDecode.ts has a scene's numbers). In Chromium the two cost the same.
 *
 * THE SAME TEXELS. Rows top first, which is what a bitmap made with flipY
 * false uploads (hence only for `flipY` false), no colour conversion, and the
 * workers are trusted only once they have returned known files byte for byte
 * (pixelDecode's self-tests: an opaque one, and one with colour under alpha 0
 * and 128 for `exactAlpha`). Not premultiplied, as three uploads it. Sampled
 * as TextureLoader leaves an <img> texture — linear, trilinear mips, RGBA8 or
 * SRGB8_ALPHA8 by the colour space the caller sets — which a DataTexture's own
 * defaults (nearest, no mips) are not.
 */
async function pixelTexture(THREE: typeof import("three"), blob: Blob, exactAlpha: boolean): Promise<import("three").Texture | null> {
  // The bytes are here already: the worker reads them back from a blob: URL
  // (a copy in memory) instead of asking the network a second time.
  const url = URL.createObjectURL(blob);
  let got: Decoded | null;
  try {
    got = await decodePictureOffThread(url, { exactAlpha, urgent: true }).catch(() => null);
  } finally {
    URL.revokeObjectURL(url);
  }
  if (!got) return null;
  if (!("pixels" in got)) {
    got.bitmap.close();
    return null;
  }
  const { width, height, data } = got.pixels;
  const t = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.unpackAlignment = 4;
  t.flipY = false;
  t.needsUpdate = true;
  return t;
}

/**
 * Dispose a texture that will never be drawn again, and its decoded pixels
 * with it. three keeps a texture's image so it can upload again after a
 * dispose; a bitmap kept for that is 64MB at 4096² and the collector is in no
 * hurry. ONLY for a texture whose users are counted and gone: the image is
 * unhooked first, so a stray draw would skip the upload with a warning rather
 * than throw on a closed bitmap, but it would draw black.
 */
export function disposeForGood(t: import("three").Texture | null | undefined): void {
  if (!t) return;
  t.dispose();
  const source = t.source as { data: unknown } | undefined;
  const img = source?.data as { close?: () => void } | null | undefined;
  if (!source || !img || typeof img.close !== "function") return;
  source.data = null;
  try {
    img.close();
  } catch {
    /* already closed */
  }
}

/** The next frame, or 32ms in a tab that is not being painted. */
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      resolve();
    };
    const raf = requestAnimationFrame(finish);
    const timer = setTimeout(finish, 32);
  });

/**
 * Upload textures now, a frame's worth at a time, instead of all at once
 * inside the first draw that samples them.
 *
 * A composite samples a dozen inputs, and three uploads a texture the first
 * time a draw binds it: the first pass of a cold composite was therefore every
 * upload back to back in one task (600ms for a projected finish, measured).
 * Each upload is still synchronous; this puts a frame between them once a
 * slice has run 8ms, so the page keeps painting. Textures already resident
 * cost a bind and no frame — a wear drag recomposites without waiting at all.
 */
export async function uploadAcrossFrames(
  renderer: import("three").WebGLRenderer,
  textures: Iterable<import("three").Texture | null | undefined>,
): Promise<void> {
  let slice = performance.now();
  for (const t of new Set(textures)) {
    if (!t || !t.isTexture || !t.image || (t as { isRenderTargetTexture?: boolean }).isRenderTargetTexture) continue;
    try {
      renderer.initTexture(t);
    } catch {
      /* the draw will upload it, or report it, as it always did */
    }
    if (performance.now() - slice > 8) {
      await nextFrame();
      slice = performance.now();
    }
  }
}

/**
 * Until every program created since `since` (a snapshot of renderer.info
 * .programs) has LINKED — KHR_parallel_shader_compile's completion flag,
 * polled without blocking; without the extension three reports them ready at
 * once — or `capMs` has passed.
 */
export async function programsReady(renderer: import("three").WebGLRenderer, since: ReadonlySet<unknown>, capMs = 4000): Promise<void> {
  type Program = { isReady?: () => boolean; getUniforms?: () => unknown; getAttributes?: () => unknown };
  const fresh = ((renderer.info.programs ?? []) as unknown as Program[]).filter((p) => !since.has(p));
  const t0 = performance.now();
  while (fresh.some((p) => p.isReady && !p.isReady()) && performance.now() - t0 < capMs) {
    await new Promise((r) => setTimeout(r, 16));
  }
  // THE FIRST USE NOW, while nothing is queued: three's first use of a
  // program reads its logs, uniforms and attributes back from the GPU process
  // — synchronous calls, which wait behind whatever that process is doing.
  // Left to the first draw, each one waited behind the pipeline the draw
  // before it was building (WebKit: 240-410 ms a warm-up, 2026-12-09).
  // A few to a frame: each uniform's location is its own round trip (~1 ms
  // in WebKit; a scene's twenty programs were 101 of them in one frame).
  let slice = performance.now();
  for (const p of fresh) {
    try {
      p.getUniforms?.();
      p.getAttributes?.();
    } catch {
      /* a program that failed to link: its first draw reports it, as before */
    }
    if (performance.now() - slice > 6) {
      await nextFrame();
      slice = performance.now();
    }
  }
}

/** Every texture a shader material's uniforms hold. */
export function uniformTextures(mat: import("three").Material | null | undefined): import("three").Texture[] {
  const u = (mat as import("three").ShaderMaterial | null | undefined)?.uniforms;
  const out: import("three").Texture[] = [];
  if (u) for (const k of Object.keys(u)) if ((u[k]?.value as import("three").Texture | null)?.isTexture) out.push(u[k].value);
  return out;
}
