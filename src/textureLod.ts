// 2048 copies of the big textures first, the originals only once they can be seen.
//
// A weapon's own maps and a custom finish's normal map are 4096² lossless WebP:
// 12-20MB each to download and 85MB each on the GPU with their mips. MEASURED on
// the Galil AR | Control, three of them were 45MB of the bytes its 3D view
// waited for. At the size a weapon opens at, none of that detail reaches the
// screen: the GPU samples a 4096 map at its 2048 mip or smaller wherever one of
// the map's texels covers less than half a pixel.
//
// So the extraction writes that mip as a file (scripts/lighten-assets.mjs,
// `texture-sidecars`: `<root>/lod2k/<same path>`, listed in
// `<root>/lod2k/manifest.json`), and this module is the client half:
//
//   1. SIDECARS. `sidecarUrl` turns a texture's URL into its copy's when the
//      manifest lists one. With no manifest — an older mount, or a paints tree
//      rebuilt since — it answers null and every loader does what it always
//      did. Card bakes never ask (see GltfVariant.full): a card must be the
//      picture it always was.
//
//   2. DETAIL ON DEMAND. A texture loaded from a copy is registered with the
//      URL of its original. A viewer watches how large a texel of the copy is
//      on screen (`watchLod`) and, past FULL_AT pixels, asks for the originals:
//      they are fetched and decoded off the main thread and swapped in one per
//      frame. The swap is in place — the same Texture object gets the original
//      as its Source — so every material that holds it follows without being
//      touched, shared parse materials and a viewer's painted clones alike.
//      When the viewer goes, the copies come back and the originals are closed.
//
// WHY THE SWAP IS QUIET. The copy IS the original's mip 1 (same box filter,
// within 2 levels), so until a texel of the copy is a pixel wide the two
// render the same picture — measured, see FULL_AT — and that is where the swap
// happens: the only thing the original can add there is the first trace of
// its top mip.
//
// LITE COPIES: AGENTS AND GLOVES (LCrew fork, 2026-12-11). Their maps are 2048
// and smaller, so lod2k never had a copy of one, and an agent's first open
// downloaded ~30 MB of lossless pictures (the Professional: 33 MB with its
// GLB). The same step writes `models/lite/<same path>`, listed in
// `models/lite/manifest.json`, for every texture an agent's or a glove's GLB
// names: its colour maps at full size, lossy at q95; its normal and ORM maps
// at HALF size (`scale: 2` in the manifest), near-lossless. A lite copy is
// asked for only where lod2k has none. Unlike a lod2k copy, a half-size lite
// copy is NOT the picture at the size an agent opens at: measured (Chromium,
// 1728x1000 at 2x, the Professional, Motion off), the originals and the lite
// copies differ by more than 2 levels on 0.5% of the pane (57.6 dB), where
// full-size copies of everything differ on 0.4% (59.4 dB) and half-size
// colour maps on 1.2% (51.3 dB) — so colour stays full size. The original's
// swap point is that of its OWN texel (registerLod's `scale`), as for a
// full-size copy: a half-size map's texel is then two pixels wide.
//
// No imports, three's included: the asset origin is handed in (setSidecarOrigin,
// by viewer3d.ts) and three's namespace is passed where it is needed, so
// tools/texture-lod-check.ts can run this file as it is.

type Texture = import("three").Texture;
type Source = Texture["source"];
type Three = typeof import("three");
type Renderer = import("three").WebGLRenderer;

// ---- Sidecars ---------------------------------------------------------------

/** Where the mount is served from — api.ts's getAssetOrigin, which is only
 *  known once the catalog has landed, so it is asked for on every use. */
let getAssetOrigin: () => string = () => "";
export function setSidecarOrigin(origin: () => string): void {
  getAssetOrigin = origin;
}

const LOD_DIR = "lod2k";
export type SidecarRoot = "models" | "paints";

/** `?fulltex=1` (sticky; the Developer tab's "Full-size textures"): never load
 *  a copy. For comparing against the originals. */
export const FULL_TEXTURES = (() => {
  try {
    const key = "viewer3d.fulltex";
    const q = new URLSearchParams(location.search).get("fulltex");
    if (q === "1") localStorage.setItem(key, "1");
    if (q === "0") localStorage.removeItem(key);
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
})();

/** Console trace of every swap — `?lodlog=1`, sticky. */
const LOD_LOG = (() => {
  try {
    const key = "viewer3d.lodlog";
    const q = new URLSearchParams(location.search).get("lodlog");
    if (q === "1") localStorage.setItem(key, "1");
    if (q === "0") localStorage.removeItem(key);
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
})();
const llog = (...a: unknown[]) => {
  if (LOD_LOG) console.log("[lod]", ...a);
};

/** Relative path -> the token its copy's URL carries. */
type Listing = Record<string, string>;
const listings = new Map<string, Listing | null>();
/** models/lite: the copies, and how many times smaller each one's edge is
 *  than its original's (absent: the same size). */
const LITE_DIR = "lite";
interface LiteListing {
  files: Listing;
  scale: Record<string, number>;
}
const lites = new Map<string, LiteListing | null>();
const pending = new Map<string, Promise<void>>();
/** Copies that failed to load this session: their originals are used instead. */
const broken = new Set<string>();

const own = <T>(o: Record<string, T> | null | undefined, k: string): T | null =>
  o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : null;

/** A version-1 manifest's parsed body, or null — a 404, a host page's SPA
 *  fallback (its index, as HTML), a network error, another version. */
async function readManifest(url: string): Promise<{ files: Listing; scale?: unknown } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok || (res.headers.get("content-type") ?? "").includes("text/html")) return null;
    const doc = (await res.json()) as { version?: number; files?: Listing; scale?: unknown };
    return doc?.version === 1 && doc.files && typeof doc.files === "object" ? { files: doc.files, scale: doc.scale } : null;
  } catch {
    return null;
  }
}

/**
 * Read `root`'s manifest, once per page (and for models, the lite copies'
 * beside it). Resolves either way; a mount without one simply lists nothing.
 *
 * NOT version-stamped, so it revalidates instead of being cached for a year:
 * the step that writes it can run on its own, without the extraction stamp
 * moving. The copies themselves are stamped, and carry a token from the
 * manifest that changes whenever a copy is rebuilt from a changed original.
 */
export function loadSidecars(root: SidecarRoot): Promise<void> {
  const origin = getAssetOrigin();
  const key = `${origin}/${root}`;
  let p = pending.get(key);
  if (!p) {
    p = (async () => {
      if (FULL_TEXTURES || typeof fetch === "undefined") {
        lites.set(key, null);
        return void listings.set(key, null);
      }
      const [doc, lite] = await Promise.all([
        readManifest(`${key}/${LOD_DIR}/manifest.json`),
        root === "models" ? readManifest(`${key}/${LITE_DIR}/manifest.json`) : null,
      ]);
      const scale: Record<string, number> = {};
      if (lite?.scale && typeof lite.scale === "object") {
        for (const [rel, n] of Object.entries(lite.scale as Record<string, unknown>)) {
          if (typeof n === "number" && n >= 1 && n <= 16) scale[rel] = n;
        }
      }
      lites.set(key, lite ? { files: lite.files, scale } : null);
      listings.set(key, doc?.files ?? null);
    })();
    pending.set(key, p);
  }
  return p;
}

/** Whether `root` has any copies: undefined until its manifest has been read. */
export function sidecarsListed(root: SidecarRoot): boolean | undefined {
  const key = `${getAssetOrigin()}/${root}`;
  const listing = listings.get(key);
  return listing === undefined ? undefined : !!listing || !!lites.get(key);
}

/** Both manifests. Cheap to call again; started early so neither is waited for
 *  in front of a texture. */
export const loadAllSidecars = (): Promise<void> => Promise.all([loadSidecars("models"), loadSidecars("paints")]).then(() => {});

/** Which copy `url` loads from, if any: its lod2k copy where there is one,
 *  otherwise (models only) its lite copy. */
function copyOf(url: string): { url: string; scale: number } | null {
  const origin = getAssetOrigin();
  if (!url.startsWith(`${origin}/`) || broken.has(url)) return null;
  const rest = url.slice(origin.length + 1);
  const slash = rest.indexOf("/");
  const root = rest.slice(0, slash);
  if (root !== "models" && root !== "paints") return null;
  const key = `${origin}/${root}`;
  const [path, query = ""] = rest.slice(slash + 1).split("?");
  let rel = path;
  try {
    rel = decodeURIComponent(path);
  } catch {
    /* as spelled */
  }
  const at = (dir: string, token: string) => `${origin}/${root}/${dir}/${path}?${query ? `${query}&` : ""}s=${encodeURIComponent(token)}`;
  const token = own(listings.get(key), rel);
  if (typeof token === "string") return { url: at(LOD_DIR, token), scale: 1 };
  const lite = lites.get(key);
  const liteToken = own(lite?.files, rel);
  if (typeof liteToken === "string") return { url: at(LITE_DIR, liteToken), scale: own(lite?.scale, rel) ?? 1 };
  return null;
}

/**
 * The URL of `url`'s copy (2048, or lite), or null when it has none (or its
 * manifest has not been read: await loadSidecars first). `url` is a full
 * asset URL as the loaders spell it, version stamp included.
 */
export function sidecarUrl(url: string): string | null {
  return copyOf(url)?.url ?? null;
}

/** A copy that would not load: use its original for the rest of the session. */
export function sidecarFailed(originalUrl: string): void {
  broken.add(originalUrl);
}

// ---- Detail on demand -------------------------------------------------------

interface Lod {
  fullUrl: string;
  /** How many times larger the original's edge is than the copy's, where
   *  the swap is judged by the ORIGINAL's texel (a lite copy's `scale`); 1
   *  for a lod2k copy, judged by its own. See watchLod. */
  scale: number;
  /** Every texture that shares the copy's Source (GLTFLoader clones a texture
   *  per sampler; they share one image and one GPU copy). */
  textures: Set<Texture>;
  low: Source;
  high: Source | null;
  loadFull: () => Promise<Source>;
  /** Who wants the original: one token per viewer. */
  wanted: Set<object>;
  loading: Promise<void> | null;
  /** When fetching the original last failed, or 0. */
  failedAt: number;
}
const lods = new WeakMap<Texture, Lod>();
/** For the debug readout only; weak, so it keeps nothing alive. */
const live = new Set<WeakRef<Lod>>();
/** Watches not yet disposed. */
const watches = new Set<LodWatch>();

/**
 * Declare that `textures` (which share one Source) were loaded from a 2048
 * copy of `fullUrl`. `loadFull` must produce the original the way the copy was
 * produced — same decoder path, same bitmap options — so the swap changes
 * resolution and nothing else.
 */
export function registerLod(textures: Texture[], fullUrl: string, loadFull: () => Promise<Source>): void {
  if (!textures.length) return;
  const lod: Lod = {
    fullUrl,
    scale: copyOf(fullUrl)?.scale ?? 1,
    textures: new Set(textures),
    low: textures[0].source,
    high: null,
    loadFull,
    wanted: new Set(),
    loading: null,
    failedAt: 0,
  };
  for (const t of textures) lods.set(t, lod);
  if (typeof WeakRef !== "undefined") live.add(new WeakRef(lod));
}

/** Point every texture of `lod` at `source`. The GPU copy of what they showed
 *  is freed here (three drops it with the last texture that used it); the next
 *  draw uploads `source`. */
function swap(lod: Lod, source: Source, resident = false) {
  // Plain pixels (a loadFull that decoded off the main thread) go up as a
  // data texture's array; the copy's bitmap as the image it is.
  const pixels = isPlainPixels(source.data);
  for (const t of lod.textures) {
    if (t.source === source) continue;
    t.dispose();
    t.source = source;
    (t as { isDataTexture?: boolean }).isDataTexture = pixels;
    // Already on the GPU (stripUpload): the next bind takes that storage.
    // needsUpdate would move the source's version on and upload it again.
    if (!resident) t.needsUpdate = true;
  }
}

/** `{ data: Uint8Array, width, height }` — what pixelDecode hands back. */
function isPlainPixels(img: unknown): boolean {
  const p = img as { data?: unknown; width?: unknown } | null;
  return !!p && p.data instanceof Uint8Array && typeof p.width === "number";
}

function closeSource(source: Source | null) {
  const img = source?.data as { close?: () => void } | null | undefined;
  if (!source || !img) return;
  source.data = null;
  try {
    img.close?.();
  } catch {
    /* not a bitmap, or already closed */
  }
}

const RETRY_AFTER_MS = 60_000;

/** What one frame uploads of an original that came as pixels: a 4096² map in
 *  sixteen strips. */
const STRIP_BYTES = 4 << 20;
/** three's RGBAFormat and UnsignedByteType (no import of three here). */
const RGBA_FORMAT = 1023;
const UNSIGNED_BYTE = 1009;

/**
 * AN ORIGINAL UP TO THE GPU A STRIP A FRAME, before anything draws with it.
 *
 * Uploaded whole, a 4096² map is one long frame wherever it lands: measured
 * (2026-12-10, Mac), its sRGB colour map held the main thread 95-135 ms in
 * Chromium on Metal whether it came as a bitmap or as pixels (a linear one
 * 8-17), and in WebKit a bitmap took 63-80 ms of main thread and the GPU
 * process as long again; as pixels in strips WebKit spends ~1 ms a strip and
 * Chromium 16-28.
 *
 * Into storage of its own, made by three — a texture with `like`'s sampling
 * (so three's cache key is `like`'s) over `source`, allocated with
 * Source.dataReady off, so every mip level exists and nothing is copied —
 * then filled here a strip at a time and its mips built once at the end. The
 * textures it is swapped into then bind that storage (same source, same
 * key) instead of uploading. Null where the original did not come as plain
 * RGBA pixels, or `live` went false meanwhile: the caller uploads whole.
 */
async function stripUpload(renderer: Renderer, like: Texture, source: Source, live: () => boolean): Promise<Texture | null> {
  const px = source.data as { data: Uint8Array; width: number; height: number } | null;
  if (!isPlainPixels(px) || !px || like.flipY || like.premultiplyAlpha || like.format !== RGBA_FORMAT || like.type !== UNSIGNED_BYTE || like.unpackAlignment !== 4) return null;
  const staged = new (like.constructor as new () => Texture)();
  staged.source = source;
  const keyed = ["mapping", "channel", "wrapS", "wrapT", "magFilter", "minFilter", "anisotropy", "format", "internalFormat", "type", "generateMipmaps", "premultiplyAlpha", "flipY", "unpackAlignment", "colorSpace"] as const;
  for (const k of keyed) (staged as unknown as Record<string, unknown>)[k] = (like as unknown as Record<string, unknown>)[k];
  (staged as { isDataTexture?: boolean }).isDataTexture = true;
  staged.needsUpdate = true;
  source.dataReady = false;
  try {
    renderer.initTexture(staged);
  } catch {
    staged.dispose();
    return null;
  } finally {
    source.dataReady = true;
  }
  const tex = (renderer.properties.get(staged) as { __webglTexture?: WebGLTexture }).__webglTexture;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (!tex || typeof gl.texStorage2D !== "function") {
    staged.dispose();
    return null;
  }
  const { width: w, height: h, data } = px;
  const rows = Math.max(1, Math.floor(STRIP_BYTES / (w * 4)));
  const st = renderer.state;
  for (let y = 0; y < h; y += rows) {
    await nextFrame();
    if (!live()) {
      staged.dispose();
      return null;
    }
    const n = Math.min(rows, h - y);
    st.bindTexture(gl.TEXTURE_2D, tex);
    st.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    st.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    st.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    st.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    st.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    st.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    st.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, w, n, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(y * w * 4, (y + n) * w * 4));
    st.unbindTexture();
  }
  await nextFrame();
  if (!live()) {
    staged.dispose();
    return null;
  }
  if (staged.generateMipmaps) {
    st.bindTexture(gl.TEXTURE_2D, tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    st.unbindTexture();
  }
  return staged;
}

/** One upload a frame: a 4096² texture with its mips is tens of milliseconds. */
let uploads: Promise<void> = Promise.resolve();
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(finish);
    setTimeout(finish, 50);
  });

function raise(lod: Lod, renderer: Renderer | null): Promise<void> {
  // A failed fetch is left alone for a minute, then a later viewer may try again.
  if (lod.high || (lod.failedAt && Date.now() - lod.failedAt < RETRY_AFTER_MS)) return Promise.resolve();
  return (lod.loading ??= (async () => {
    const t0 = typeof performance !== "undefined" ? performance.now() : 0;
    try {
      const source = await lod.loadFull();
      // Nobody is waiting any more, or the parse was freed meanwhile (its
      // images are closed and unhooked — see gltfCache free()).
      if (!lod.wanted.size || !lod.low.data) return closeSource(source);
      // .catch first: one upload that threw must not stop every later one.
      await (uploads = uploads.catch(() => {}).then(async () => {
        if (!lod.wanted.size || !lod.low.data) return closeSource(source);
        const first = lod.textures.values().next().value;
        const live = () => !!lod.wanted.size && !!lod.low.data;
        const staged = first && renderer ? await stripUpload(renderer, first, source, live).catch(() => null) : null;
        if (!live()) {
          staged?.dispose();
          return closeSource(source);
        }
        lod.high = source;
        swap(lod, source, !!staged);
        // Upload now, in a frame of its own, not inside the next draw — or,
        // staged, take the storage the strips went into before the staging
        // texture lets go of it.
        try {
          if (first && renderer) renderer.initTexture(first);
        } catch {
          /* the draw will upload it */
        }
        staged?.dispose();
        llog("full", lod.fullUrl.split("/").pop()?.split("?")[0], `${Math.round(performance.now() - t0)}ms`);
        await nextFrame();
      }));
    } catch (e) {
      // The copy stays, which is a complete picture.
      lod.failedAt = Date.now();
      llog("full failed", lod.fullUrl, e);
    } finally {
      lod.loading = null;
    }
  })());
}

function lower(lod: Lod) {
  const high = lod.high;
  if (!high) return;
  lod.high = null;
  // Freed while it was raised: nothing left to point back at.
  if (lod.low.data) swap(lod, lod.low);
  closeSource(high);
  llog("2048", lod.fullUrl.split("/").pop()?.split("?")[0]);
}

/**
 * How many screen pixels one texel of a 2048 copy may cover before its
 * original is fetched. In RENDER pixels (the renderer's pixel ratio, which
 * this viewer keeps at 1.5x CSS pixels or more), against the model's MEDIAN
 * texel — see uvPerWorld.
 *
 * At 1.0 the original's top mip starts to be sampled at all (it is weighted in
 * from there, to full weight at 2.0); under it the GPU reads the original at
 * mip 1 or smaller, which is what the copy is. MEASURED (Chromium on Metal,
 * 1240x796 pane, the same view rendered from the originals and from the copies
 * with the swap off, screenshots compared; rendering twice from the originals
 * differs on a handful of pixels, mean 0.000):
 *
 *   px per median texel   Galil AR | Control        USP-S | PC-GRN
 *   as opened             0.59  68.4dB  max 5       0.71  66.7dB  max 14
 *   0.85                  0.90  64.2dB  p99.9 1     0.85  64.3dB  p99.9 1
 *   1.0                   1.02  61.3dB  p99.9 2     1.09  60.3dB  p99.9 2
 *   1.2                   1.16  55.2dB  p99.9 6     1.23  55.6dB  p99.9 5
 *   1.8                   1.89  41.3dB  p99.9 38    1.78  48.0dB  p99.9 15
 *
 * (PSNR over the whole pane; p99.9 and max in levels of 255.) The picture is
 * the same to within two levels up to 1.0 and comes apart quickly past it, on
 * both, at a pixel ratio of 1.5 and of 2 alike, and in WebKit as in Chromium.
 * So the swap is at 1.0: before the copy can show, and where swapping changes
 * nothing anyone can see. An UNPAINTED weapon also reads its base colour from
 * a copy, which is lossy (q95): the default USP-S is 61.1dB as opened and
 * 57.5dB at 0.96, p99.9 3.
 */
export const FULL_AT = (() => {
  // `?lodat=<n>` for one page load, to find the number: 99 never swaps.
  try {
    const q = Number(new URLSearchParams(location.search).get("lodat") ?? NaN);
    if (Number.isFinite(q) && q > 0) return q;
  } catch {
    /* no location */
  }
  return 1.0;
})();

export interface LodWatch {
  /** Call when the view's scale may have changed. `pxPerWorld`: render pixels
   *  per world unit at the model. */
  check(pxPerWorld: number): void;
  /** Ask for the originals whatever the scale (a first-person view). */
  raise(): void;
  /** Give the originals back. Idempotent. */
  dispose(): void;
  /** For tests and the debug readout. */
  state(): { textures: number; full: number; loading: number; texelsPerWorld: number; pxPerTexel: number; density?: number[] };
}

/**
 * UV distance per world distance over `meshes`: the MEDIAN by surface area,
 * so half of what is on screen has texels this size or smaller.
 *
 * The median, not a low percentile, because that is what the measurements
 * under FULL_AT line up on. A weapon's unwrap is not uniform — a third of the
 * USP-S is unwrapped at two thirds of the density of the rest — and judged by
 * its 20th percentile the USP-S's copies "showed" at a zoom where the picture
 * was still within a level of the originals; judged by the median, the Galil
 * and the USP-S come apart at the same number.
 */
const DENSITY_AT = 0.5;
export function uvPerWorld(meshes: import("three").Mesh[], at = DENSITY_AT): number {
  const ratios: number[] = [];
  const areas: number[] = [];
  let total = 0;
  for (const mesh of meshes) {
    const g = mesh.geometry;
    const pos = g?.attributes?.position;
    const uv = g?.attributes?.uv;
    if (!pos || !uv) continue;
    const idx = g.index;
    const tris = Math.floor((idx ? idx.count : pos.count) / 3);
    if (!tris) continue;
    // World scale of this mesh (the model is scaled uniformly to its pane).
    const e = mesh.matrixWorld.elements;
    const scale = Math.cbrt(Math.abs(e[0] * (e[5] * e[10] - e[6] * e[9]) - e[4] * (e[1] * e[10] - e[2] * e[9]) + e[8] * (e[1] * e[6] - e[2] * e[5])));
    if (!(scale > 0)) continue;
    // A SKINNED mesh is drawn where its bones put it, not where its vertices
    // sit: an agent's are stored at the size the bones scale down (Source
    // units), and read raw they made its texels ~37x smaller on screen than
    // they are — every original asked for on the first frame. Posed through
    // three's own getVertexPosition (the skinning the shader does, in the
    // mesh's space), on fewer triangles: it is four matrix products a vertex.
    const skin = mesh as unknown as {
      isSkinnedMesh?: boolean;
      position?: { constructor: new () => unknown };
      getVertexPosition?: (i: number, out: unknown) => { x: number; y: number; z: number };
    };
    const posed = skin.isSkinnedMesh && typeof skin.getVertexPosition === "function" && skin.position ? skin : null;
    // three's Vector3, without importing three: the mesh's own position is one.
    const va = posed ? (new posed.position!.constructor() as { x: number; y: number; z: number }) : null;
    const vb = posed ? (new posed.position!.constructor() as { x: number; y: number; z: number }) : null;
    const vc = posed ? (new posed.position!.constructor() as { x: number; y: number; z: number }) : null;
    // A few thousand triangles say as much as all of them.
    const step = Math.max(1, Math.floor(tris / (posed ? 600 : 4000)));
    for (let t = 0; t < tris; t += step) {
      const a = idx ? idx.getX(t * 3) : t * 3;
      const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      let ax: number, ay: number, az: number, ux: number, uy: number, uz: number, vx: number, vy: number, vz: number;
      if (posed) {
        const pa = posed.getVertexPosition!(a, va), pb = posed.getVertexPosition!(b, vb), pc = posed.getVertexPosition!(c, vc);
        ax = pa.x; ay = pa.y; az = pa.z;
        ux = pb.x - ax; uy = pb.y - ay; uz = pb.z - az;
        vx = pc.x - ax; vy = pc.y - ay; vz = pc.z - az;
      } else {
        ax = pos.getX(a); ay = pos.getY(a); az = pos.getZ(a);
        ux = pos.getX(b) - ax; uy = pos.getY(b) - ay; uz = pos.getZ(b) - az;
        vx = pos.getX(c) - ax; vy = pos.getY(c) - ay; vz = pos.getZ(c) - az;
      }
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      const world = 0.5 * Math.sqrt(cx * cx + cy * cy + cz * cz) * scale * scale;
      const au = uv.getX(a), av = uv.getY(a);
      const tex = 0.5 * Math.abs((uv.getX(b) - au) * (uv.getY(c) - av) - (uv.getX(c) - au) * (uv.getY(b) - av));
      if (!(world > 0) || !(tex > 0)) continue;
      ratios.push(Math.sqrt(tex / world));
      areas.push(world);
      total += world;
    }
  }
  if (!ratios.length) return 0;
  const order = ratios.map((_, i) => i).sort((i, j) => ratios[i] - ratios[j]);
  let acc = 0;
  for (const i of order) {
    acc += areas[i];
    if (acc >= total * at) return ratios[i];
  }
  return ratios[order[order.length - 1]];
}

/**
 * Watch the textures on `meshes` that were loaded from copies. Null when
 * there are none — every mount on a mount without copies — so the caller's
 * per-frame check costs nothing.
 *
 * Judged by the finest texel among them: a lod2k copy's own, a lite copy's
 * ORIGINAL's (its width times its `scale`). An agent's lite maps are 2048
 * colour and 1024 normal/ORM copies of 2048 originals: all of them swap where
 * a 2048 texel reaches FULL_AT pixels.
 */
export function watchLod(renderer: Renderer | null, meshes: import("three").Mesh[]): LodWatch | null {
  const found = new Set<Lod>();
  let width = 0;
  for (const mesh of meshes) {
    const mats = mesh.material;
    for (const m of Array.isArray(mats) ? mats : mats ? [mats] : []) {
      const rec = m as unknown as Record<string, unknown>;
      for (const k of Object.keys(rec)) {
        const lod = lods.get(rec[k] as Texture);
        if (!lod) continue;
        found.add(lod);
        const img = lod.low.data as { width?: number } | null;
        width = Math.max(width, (img?.width ?? 0) * lod.scale);
      }
    }
  }
  if (!found.size || !width) return null;
  const texelsPerWorld = uvPerWorld(meshes) * width;
  const who = {};
  let raised = false;
  let last = 0;
  const raiseAll = () => {
    if (raised) return;
    raised = true;
    llog("zoomed in", `${last.toFixed(2)}px per 2048 texel`, `${found.size} texture(s)`);
    for (const lod of found) {
      lod.wanted.add(who);
      void raise(lod, renderer);
    }
  };
  const watch: LodWatch = {
    check(pxPerWorld) {
      last = texelsPerWorld > 0 ? pxPerWorld / texelsPerWorld : 0;
      if (last > FULL_AT) raiseAll();
    },
    raise: raiseAll,
    dispose() {
      watches.delete(watch);
      for (const lod of found) {
        if (!lod.wanted.delete(who)) continue;
        if (!lod.wanted.size) lower(lod);
      }
      found.clear();
    },
    state() {
      let full = 0, loading = 0;
      for (const lod of found) {
        if (lod.high) full++;
        if (lod.loading) loading++;
      }
      return {
        textures: found.size,
        full,
        loading,
        texelsPerWorld,
        pxPerTexel: last,
        ...(LOD_LOG ? { density: [0.05, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95].map((q) => +(uvPerWorld(meshes, q) * width).toFixed(1)) } : {}),
      };
    },
  };
  watches.add(watch);
  return watch;
}

/** Every registered texture still alive and every watch, for `?lodlog=1` and
 *  the test rig (`__lodDebug()` in the console). */
export function lodDebug() {
  const textures: { url: string; full: boolean; loading: boolean; wanted: number }[] = [];
  for (const ref of live) {
    const lod = ref.deref();
    if (!lod) {
      live.delete(ref);
      continue;
    }
    textures.push({ url: lod.fullUrl, full: !!lod.high, loading: !!lod.loading, wanted: lod.wanted.size });
  }
  return { textures, watches: [...watches].map((w) => w.state()) };
}
if (LOD_LOG && typeof window !== "undefined") (window as unknown as { __lodDebug?: unknown }).__lodDebug = lodDebug;

/** A texture source for `image`. three renamed Source to TextureSource (r186)
 *  and warns about the old name. */
function makeSource(THREE: Three, image: unknown): Source {
  const ns = THREE as unknown as { TextureSource?: new (data: unknown) => Source; Source: new (data: unknown) => Source };
  return new (ns.TextureSource ?? ns.Source)(image);
}

/**
 * The original of a texture GLTFLoader made, decoded the way GLTFLoader decoded
 * the copy: a bitmap with its options where the copy is a bitmap, an <img>
 * where it is one (Safari before 17).
 */
export function gltfFullLoader(
  THREE: Three,
  low: Source,
  url: string,
  /** Fetch and decode `url` off the main thread, as the copy would have
   *  decoded (pixelDecode.ts: plain pixels where it is opaque, otherwise the
   *  bitmap) — null where that cannot be done, and this decodes as below. */
  offThread?: (url: string) => Promise<unknown | null>,
): () => Promise<Source> {
  return async () => {
    // A 4096² original decoded on the main thread held a frame for 150-500 ms
    // in WebKit, and its bitmap's upload another 65-80; as pixels it goes up
    // in a fraction of that (WebKit, 2026-12-10). A copy that itself came as
    // pixels (a parse decoded in the workers, GltfVariant.pixels) was a
    // bitmap's decode too.
    const isBitmap = (typeof ImageBitmap !== "undefined" && low.data instanceof ImageBitmap) || isPlainPixels(low.data);
    const off = offThread && isBitmap ? await offThread(url).catch(() => null) : null;
    if (off) return makeSource(THREE, off);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    const blob = await res.blob();
    if (isBitmap) {
      // ImageBitmapLoader's own options — see three's ImageBitmapLoader.load.
      return makeSource(THREE, await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" }));
    }
    const src = URL.createObjectURL(blob);
    try {
      return makeSource(THREE, await new THREE.ImageLoader().loadAsync(src));
    } finally {
      URL.revokeObjectURL(src);
    }
  };
}
