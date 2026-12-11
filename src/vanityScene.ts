/**
 * CS2's OWN INSPECT SCENE, in 3D, behind the item.
 *
 * Every CS2 map ships a `<map>_vanity` scene — the diorama the game shows
 * behind an inspected item — and the vanity-scenes extraction step exports it
 * (scripts/extract-models.sh), then cuts it down for the browser
 * (scripts/scene-lite.mjs → models/scenes/<map>.view.glb: geometry, small
 * colour/normal maps, and the entity lump parsed into scene extras).
 *
 * HOW IT IS SHOWN. The item viewer is ORTHOGRAPHIC; a room drawn through a
 * parallel projection reads as a flat painting. So the scene gets its own
 * PERSPECTIVE camera, rendered into a texture that a screen quad draws behind
 * the item — the same slot the photographed backdrops use (setBackdrop in
 * viewer3d.ts), so bloom and tone mapping treat it like any other backdrop.
 * That camera follows the item camera's orbit, about the scene's own item
 * marker (`csgo_item_previewmodel`), at the distance where its field of view
 * frames exactly what the orthographic frustum frames at the item: the weapon
 * and the room are to scale at the focal plane, and zoom dollies in.
 *
 * Everything between the camera and the item is clipped (the near plane sits
 * just in front of the item): the item is drawn over the scene regardless, and
 * an orbit that puts a wall behind the camera must not put the wall in front
 * of the weapon.
 *
 * DEPTH OF FIELD is the game camera's own (dof_far_crisp / dof_far_blurry, in
 * inches, measured from the camera) — re-based on the focus distance so it
 * holds when zoom moves the camera.
 *
 * CHEAP WHEN STILL: the scene is re-rendered only when the camera, the pane or
 * the scene changes; an idle frame draws one textured quad. The inspect turn
 * (applyInspect) rotates camera, lamps and reflections together about the
 * weapon, so the room holds still in the frame while it plays — the scene is
 * rendered from the UN-turned camera and is not redrawn for it.
 *
 * UNITS: the export is metres, Y-up, with Source's axes rotated — a Source
 * point (x, y, z) inches is three (y, z, x) × 0.0254 (see
 * scripts/extract-map-envs.mjs for how that was measured).
 *
 * ONE COPY for every viewer: the parsed scene and its reflection probe are
 * cached by map and refcounted (acquireVanity/releaseVanity), and given back
 * to the GPU when the last viewer lets go of it — switching to another preset
 * is a release.
 */
import type * as ThreeNS from "three";
import type { GLTFLoader as GLTFLoaderT } from "three/examples/jsm/loaders/GLTFLoader.js";
import { getAssetOrigin, withAssetVersion } from "./api";
import { sceneCutTag, withCutTag } from "./sceneIndex";
import { applySceneLighting, stationaryLights, type ComputedLook, type SceneLight } from "./vanityLight";
import { decodedSmall, disposeForGood, halfIfOver, imageSize, programsReady, uploadAcrossFrames } from "./bitmapTexture";
import { PictureLetGo, decodePictureOffThread, isPixels, type Pixels } from "./pixelDecode";
import { loadMark } from "./loadMarks";

type Three = typeof ThreeNS;

const INCH = 0.0254;

/** A Source position (inches, Z-up) in the export's metres. */
export const fromSource = (THREE: Three, p: number[]) => new THREE.Vector3(p[1] * INCH, p[2] * INCH, p[0] * INCH);

/** A Source entity's forward vector (pitch, yaw in degrees), in the export's axes. */
export function forwardOf(THREE: Three, angles: number[] | undefined) {
  const p = ((angles?.[0] ?? 0) * Math.PI) / 180;
  const y = ((angles?.[1] ?? 0) * Math.PI) / 180;
  const f = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
  return new THREE.Vector3(f[1], f[2], f[0]).normalize();
}

export type Entity = Record<string, unknown> & { classname: string; targetname?: string; origin?: number[]; angles?: number[] };
const num = (e: Entity, k: string, d: number) => (typeof e[k] === "number" ? (e[k] as number) : d);
const vec = (e: Entity, k: string) => (Array.isArray(e[k]) ? (e[k] as number[]) : undefined);

/**
 * Another spot in the scene than the weapon's (acquireVanity's `pick`): the
 * case opening stands at `[PR#]item6` under the `cam_case*` cameras. Omitted,
 * a viewer gets the weapon slot and the camera that looks at it most squarely.
 * Each pick is loaded and cached under its own key (vanityKey).
 */
export interface VanityPick {
  /** The csgo_item_previewmodel's targetname. Its item lights are
   *  `[PR#]light_<…>` by the same name; other slots' are left off. */
  marker: string;
  /** The point_camera_vertical_fov that sets toCamera, fov and dof. */
  camera?: string;
  /** Keep only the geometry one of these cameras can see (frustum widened by
   *  CULL_VIEW) or that lies within CULL_VIEW.near of the marker; the rest is
   *  dropped before it is uploaded. A vanity map is a whole level. */
  viewOnly?: string[];
  /** Metres above the marker the reflections are captured at (a case's
   *  marker is the floor under it). */
  probeLift?: number;
  /** The scene-lite cut to load: `<map>.<cut>.view.glb` (the step writes one
   *  per use — `case` for the case spot). Only that cut: a missing one is
   *  "no scene here", never the whole map's (Warehouse's is ~230 MB). */
  cut?: string;
  /** Nobody shows this scene's wireframe stand-in (the case room: the case
   *  stage waits for the room itself), so none is parsed — a second parse of
   *  the whole cut, 57 MB for Warehouse's, at the moment memory peaks. */
  noPreview?: boolean;
}

/**
 * WHERE THE GAME SHOWS EACH KIND OF ITEM (panorama/scripts/inspect.js, read
 * 2026-12-08): every vanity map has one preview slot per kind, each with its
 * own camera. A weapon stands at `[PR#]item` under `cam_<N>` (one per weapon
 * type — all on the same line of sight, differing only in distance, which this
 * viewer frames for itself, so the default pick covers them); a knife at
 * `[PR#]item8` under `cam_melee` (_InitMeleeScene); gloves at `[PR#]item7`
 * under `cam_gloves` (_InitGlovesScene). Each slot is ~1.2 m from the weapon's,
 * inside the weapon cut (scene-lite keeps 15 m round it and what every camera
 * within 4 m sees), so no extra export is needed.
 */
export type VanitySpot = "weapon" | "knife" | "gloves";
export const VANITY_SPOT_PICKS: Record<Exclude<VanitySpot, "weapon">, VanityPick> = {
  knife: { marker: "[PR#]item8", camera: "[PR#]cam_melee" },
  gloves: { marker: "[PR#]item7", camera: "[PR#]cam_gloves" },
};
/** The game's slot for a viewer's item. */
export function vanitySpotFor(kind: string | undefined, model: string): VanitySpot {
  if (kind === "glove") return "gloves";
  if (/^(knife|bayonet)/.test(model)) return "knife";
  return "weapon";
}

/** The cache key for a map and pick — what releaseVanity takes. */
export const vanityKey = (map: string, pick?: VanityPick) =>
  pick ? `${map}|${pick.cut ?? ""}|${pick.marker}|${pick.camera ?? ""}|${(pick.viewOnly ?? []).join(",")}|${pick.probeLift ?? 0}` : map;

/** How generous viewOnly is: the cameras' vertical FOV ×fov, any aspect up
 *  to `aspect`, and everything within `near` metres of the marker. */
const CULL_VIEW = { fov: 1.35, aspect: 2.4, near: 6 };

/** What a viewer needs from a loaded scene. */
export interface VanityScene {
  map: string;
  /** The scene, lit and fogged. Shared: render it, never re-parent it. */
  scene: ThreeNS.Scene;
  /** Where the game displays an item, in scene metres. */
  marker: ThreeNS.Vector3;
  /** From the marker toward the game's item camera, normalised. */
  toCamera: ThreeNS.Vector3;
  /** The game camera's vertical field of view, degrees. */
  fov: number;
  /** The game camera's distance to the marker, metres. */
  camDistance: number;
  /** How far above the marker the game's camera looks from, radians (+ is
   *  above): the scene is drawn from this height, whatever angle the viewer
   *  frames its item from (gloves are framed from nearly overhead; the game
   *  looks at them level). */
  camElevation: number;
  /** Depth of field, metres from the camera (the game's, see header). */
  dof: { farCrisp: number; farBlurry: number };
  /** Linear clear colour: the fog's, where there is no geometry. */
  sky: ThreeNS.Color;
  /** The map's rain parameters (info_map_parameters), when it has any. */
  rain: { strength: number; coverage: number; drying: number } | null;
  /** The map's frost, when its entities say anything about it (readFrost). */
  frost: SceneFrost | null;
  /** Reflections at the marker, prefiltered — for the item's own lighting. */
  env: ThreeNS.Texture;
  /** The GLB's bytes (its textures come on top). */
  bytes: number;
  /** The entity lump as the scene carries it (markers, cameras, lights). */
  entities: Entity[];
  /** Meshes viewOnly left out (0 without a pick that asks for it). */
  culled: number;
  /** The scene's lamps as three lights, for whatever is shown IN the scene
   *  (the case). In `scene` only when the cut has no baked lighting: a scene
   *  with CS2's own lighting is lit by its shaders (src/vanityLight.ts). */
  lights: ThreeNS.Group;
  /** CS2's baked lighting is on: how many meshes read the lightmap, and how
   *  many a light baked per vertex. Null on a cut without it. */
  baked: { lightmapped: number; vertexLit: number; unlit: number } | null;
  /** How CS2 lights the ITEM at this spot (itemLight): the map's sun and the
   *  slot's own lamp. Directions in the scene's frame. */
  itemLight: ItemLight;
}

/**
 * HOW THE GAME LIGHTS THE ITEM AT A SPOT. Every inspect scene hangs its own
 * lamps on each preview slot — `[PR#]light_item` beside `[PR#]item`, a
 * light_barn of 800 lm a couple of metres behind and above the weapon, aimed
 * at it (cs_italy_vanity, de_ancient_night_vanity: 2.5 m out, 42° up, on the
 * far side from the game's camera), dynamic, no bounce, no shadow: a RIM, the
 * thing that lifts the weapon off the scene behind it. The front of the item is
 * the map's own sun (light_environment) — Italy's warm late sun over the
 * camera's left shoulder, Ancient's blue moon.
 *
 * `dir` points FROM the marker TOWARD the light, normalised, in the scene's
 * frame (the viewer turns it by the backdrop's yaw). Colours are linear.
 */
export interface ItemLight {
  /** `intensity`: what the scene's own sun puts on a surface facing it, in
   *  three's units — the same number the scene is shaded with, so a weapon
   *  lit by it is as bright as the street it floats over. */
  sun: { dir: ThreeNS.Vector3; color: ThreeNS.Color; brightness: number; intensity: number } | null;
  /** `intensity`: the slot's lamp at the item, likewise (a barn light aimed
   *  at it: on its axis, inverse square from its brightness 100 units out). */
  rim: { dir: ThreeNS.Vector3; color: ThreeNS.Color; lumens: number; dist: number; intensity: number } | null;
}

/** A colour temperature, kelvin, as linear RGB (Tanner Helland's fit, sRGB). */
function kelvin(THREE: Three, k: number): ThreeNS.Color {
  const t = k / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const c = (x: number) => Math.min(1, Math.max(0, x / 255));
  return new THREE.Color().setRGB(c(r), c(g), c(b), THREE.SRGBColorSpace);
}

/** The sun, and the slot's strongest lamp aimed at it (see ItemLight). */
function itemLight(THREE: Three, ents: Entity[], marker: ThreeNS.Vector3, ownLight: string, tune: SceneTune, baked: boolean): ItemLight {
  // HUE ONLY in the colours: the brightest channel full, and how bright in
  // `intensity` — measured as the scene measures its own lights (vanityLight
  // with CS2's lighting: × π, × the scene's exposure; without it, the three
  // lights built below), so the weapon and the map agree.
  const linearPeak = (c: number[] | undefined) => {
    const v = c ?? [255, 255, 255];
    const lin = (x: number) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4);
    return Math.max(lin(v[0]), lin(v[1]), lin(v[2]));
  };
  const srgb = (c: number[] | undefined) => {
    const v = c ?? [255, 255, 255];
    const m = Math.max(1, v[0], v[1], v[2]);
    return new THREE.Color().setRGB(v[0] / m, v[1] / m, v[2] / m, THREE.SRGBColorSpace);
  };
  const sunE = ents.find((e) => e.classname === "light_environment" && e.enabled !== false && e.enabled !== "false");
  const sun = sunE
    ? {
        dir: forwardOf(THREE, sunE.angles).negate(),
        color: srgb(vec(sunE, "color")),
        brightness: num(sunE, "brightness", 1),
        intensity: baked
          ? Math.PI * num(sunE, "brightness", 1) * linearPeak(vec(sunE, "color")) * tune.baked * tune.bakedSun
          : num(sunE, "brightness", 1) * linearPeak(vec(sunE, "color")) * tune.sun,
      }
    : null;
  // The slot's own lamps: `[PR#]light_item`, or failing that the variant the
  // new-item screen uses (`_new`, in the same place). Of those, the one that
  // puts the most light on the item — lumens over distance², a barn's beam
  // four times an omni's spread.
  const named = (n: string) =>
    ents.filter((e) => e.targetname === n && /^light_(omni2|barn|rect|spot)$/.test(e.classname) && vec(e, "origin") && e.enabled !== false && e.enabled !== "false");
  const lamps = named(ownLight).length ? named(ownLight) : named(`${ownLight}_new`);
  let rim: ItemLight["rim"] = null;
  let bestScore = 0;
  for (const e of lamps) {
    const to = fromSource(THREE, vec(e, "origin")!).sub(marker);
    const dist = to.length();
    if (dist < 0.05) continue;
    const lumens = num(e, "brightness_lumens", 300);
    const score = (lumens * (e.classname === "light_omni2" ? 1 : 4)) / (dist * dist);
    if (score <= bestScore) continue;
    bestScore = score;
    // The entity's colour tinted by its temperature, then hue only again.
    const tint = srgb(vec(e, "color")).multiply(kelvin(THREE, num(e, "colortemperature", 6500)));
    const top = Math.max(tint.r, tint.g, tint.b, 1e-6);
    tint.multiplyScalar(1 / top);
    // CS2's lamp units: 2^brightness 100 units (2.54 m) out (scene-light.mjs);
    // the scene without CS2's lighting: lumens over π as candela (above).
    const intensity = baked
      ? Math.PI * 2 ** num(e, "brightness", 0) * (2.54 / dist) ** 2 * tune.bakedLamp * tune.baked
      : ((lumens / Math.PI) * tune.lamp) / (dist * dist);
    rim = { dir: to.normalize(), color: tint, lumens, dist, intensity };
  }
  return { sun, rim };
}

interface Entry {
  promise: Promise<VanityScene | null>;
  /** The wireframe stand-in (VanityPreview): resolved when it is built, or
   *  with null when the scene proper got there first, or failed. */
  preview: Promise<VanityPreview | null>;
  settlePreview: (p: VanityPreview | null) => void;
  refs: number;
  value: VanityScene | null;
  dispose: () => void;
  /** A pending linger-release (releaseVanity). */
  timer?: ReturnType<typeof setTimeout>;
  /** The context its GPU copy lives in (dropVanityCache). */
  renderer: ThreeNS.WebGLRenderer;
  /** Let go of by its last holder while still loading (letGo): the load
   *  stops at its next stage — unless it is acquired again first. */
  aborted: boolean;
  /** The load has stopped for it (loadVanity's checkpoint): too late to revive. */
  stopped: boolean;
  /** The load has answered, with the scene or with null. */
  settled: boolean;
  /** What the load has built so far, undone if it fails or is let go of
   *  part-way; emptied once the scene is ready (`dispose` has it then). */
  undo: (() => void)[];
  /** Gives the loader's own hold on the wireframe stand-in back (set by
   *  loadVanity): when the scene is ready, or the load fails. */
  endPreview: () => void;
}
const cache = new Map<string, Entry>();

/** A load let go of part-way (Entry.aborted): not a failure to report. */
class LoadLetGo extends Error {
  constructor() {
    super("let go of while it loaded");
  }
}

/** The scene for `map`, loading it on first ask. Pair every call with
 *  releaseVanity(vanityKey(map, pick)). Null when the map's viewer scene is
 *  not on this mount. `pick`: see VanityPick. */
export function acquireVanity(
  bundle: { THREE: Three; GLTFLoader: typeof GLTFLoaderT },
  renderer: ThreeNS.WebGLRenderer,
  map: string,
  pick?: VanityPick,
): Promise<VanityScene | null> {
  const key = vanityKey(map, pick);
  let e = cache.get(key);
  // A load that has already stopped is on its way out of the cache: a new one.
  if (e?.stopped) e = undefined;
  if (!e) {
    let settlePreview: (p: VanityPreview | null) => void = () => {};
    const preview = new Promise<VanityPreview | null>((r) => (settlePreview = r));
    const holder: Entry = {
      promise: Promise.resolve(null),
      preview,
      settlePreview,
      refs: 0,
      value: null,
      dispose: () => {},
      renderer,
      aborted: false,
      stopped: false,
      settled: false,
      undo: [],
      endPreview: () => {},
    };
    holder.promise = loadVanity(bundle, renderer, map, holder, pick).then((v) => {
      holder.settled = true;
      if (v) releaseDecodedImages(renderer, v.scene);
      return v;
    }).catch((err) => {
      holder.settled = true;
      if (err instanceof LoadLetGo) {
        if (SCENE_PERF) console.info(`[perf] ${key} let go of part-way: the rest of its load skipped`);
      } else console.warn(`[vanity] ${key}: ${(err as Error).message} — keeping the photographed backdrop`);
      // What it had built so far, given back.
      for (const f of holder.undo.splice(0).reverse()) {
        try {
          f();
        } catch {
          /* gone already */
        }
      }
      holder.endPreview();
      holder.settlePreview(null);
      if (cache.get(key) === holder) cache.delete(key);
      return null;
    });
    cache.set(key, holder);
    e = holder;
  }
  // LET GO OF MID-LOAD AND ASKED FOR AGAIN before it stopped (a switch away
  // and straight back): the load carries on for its new holder, rather than
  // a second copy starting beside it.
  e.aborted = false;
  e.refs++;
  clearTimeout(e.timer);
  return e.promise;
}

/**
 * A scene nobody holds goes. One still loading is not dropped as it stands:
 * it is marked, and stops at its next stage (loadVanity's checkpoints), giving
 * back what it had built — it used to run its whole load (the downloads, ~280
 * decodes, 100-250 MB of uploads, the reflection capture) only to be disposed
 * as it landed, and an acquire meanwhile started a second copy beside it.
 * Until it stops it stays in the cache, where an acquire revives it.
 */
function letGo(key: string, e: Entry) {
  clearTimeout(e.timer);
  if (!e.value && !e.settled) {
    e.aborted = true;
    return;
  }
  if (cache.get(key) === e) cache.delete(key);
  void e.promise.then(() => e.dispose());
}

/** A phone (coarse pointer): see shrinkSceneTextures. */
const SHRINK_SCENE_TEXTURES = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
/** The longest side over which a scene texture is halved before upload: 512
 *  on a phone; `?scenetexmax=N` to try another (0: as cut). */
const SCENE_TEX_MAX = (() => {
  try {
    const q = new URLSearchParams(location.search).get("scenetexmax");
    if (q !== null && Number.isFinite(Number(q))) return Math.max(0, Number(q));
  } catch {
    /* no location: the default */
  }
  return SHRINK_SCENE_TEXTURES ? 512 : 0;
})();

/**
 * HALF-SIZE SCENE TEXTURES ON A PHONE, before they are uploaded: every one
 * over 512 px on its longer side, halved (a quarter of the memory). A cut's
 * textures are sized for a desktop pane (scene-lite's SCREEN_H, ~250 MB with
 * mips), and on WebKit/ANGLE-Metal a scene measured ~600 MB of the GPU
 * process — the inventory's last scenery plus the case room was what an
 * iPhone 15 Pro Max reloaded the tab over (user, 2026-12-09). Halved this way:
 * Warehouse's case room ~209 → ~77 MB, Ancient (night) ~280 → ~115 MB; the
 * 512 px and smaller ones, most of what is near the camera, are untouched.
 * Per picture (two textures may share one); a bitmap that will not resize is
 * left as it was.
 */
/**
 * THE SCENE'S PICTURES DECODED AT THE SIZE A PHONE DRAWS THEM: GLTFLoader's
 * own ImageBitmapLoader, but the picture's size read from its header first
 * (bitmapTexture.ts imageSize) and, over `maxSide`, decoded at half size in the
 * decode itself. Halving after the decode (shrinkSceneTextures, which now
 * only sees what this could not size) is main-thread work in WebKit — ~48 ms
 * a 2048², the frames of 100-250 ms an iPhone-sized viewer showed while the
 * wireframe rose (Train, 2026-12-09) — where the decode at half size costs
 * what the full one did, off the main thread.
 */
function smallBitmapLoader(THREE: Three, manager: ThreeNS.LoadingManager, maxSide: number, stop: () => boolean): ThreeNS.ImageBitmapLoader {
  const loader = new THREE.ImageBitmapLoader(manager);
  /** A picture's stand-in once its scene is let go of (Entry.aborted): one
   *  black texel, so the parse finishes at once and quietly — a rejection
   *  apiece would be ~280 of GLTFLoader's errors — and is then given back. */
  const skipped = (): Pixels => ({ width: 1, height: 1, data: new Uint8Array(4) });
  loader.load = (url, onLoad, _onProgress, onError) => {
    const at = manager.resolveURL((loader.path ?? "") + url);
    manager.itemStart(at);
    void (async () => {
      const init: RequestInit = { credentials: loader.crossOrigin === "anonymous" ? "same-origin" : "include", headers: loader.requestHeader };
      // FETCHED AND DECODED IN A WORKER, an opaque picture handed back as
      // pixels (pixelDecode.ts): it goes up to the GPU in a millisecond where
      // a bitmap took 30-75 ms of main thread in WebKit. GLTFLoader wraps
      // whichever comes in a Texture; loadVanity marks the pixels' as data
      // textures before they are uploaded.
      let letGoNow = false;
      const off = await decodePictureOffThread(at, { maxSide: maxSide || undefined, init, stop }).catch((e) => {
        letGoNow = e instanceof PictureLetGo;
        return null;
      });
      // (One already decoded is kept: the parse's cleanup gives it back.)
      if (letGoNow || (!off && stop())) return skipped() as unknown as ImageBitmap;
      if (off) {
        if ("bitmap" in off) {
          if (off.sized) decodedSmall.add(off.bitmap);
          return off.bitmap as unknown as ImageBitmap;
        }
        return off.pixels as unknown as ImageBitmap;
      }
      const res = await fetch(at, init);
      const blob = await res.blob();
      const size = imageSize(new Uint8Array(await blob.slice(0, 32).arrayBuffer()));
      // As ImageBitmapLoader asks (GLTFLoader leaves its options as they come).
      const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none", ...halfIfOver(size, maxSide) });
      if (size) decodedSmall.add(bitmap);
      return bitmap;
    })().then(
      (bitmap) => {
        onLoad?.(bitmap);
        manager.itemEnd(at);
      },
      (e) => {
        onError?.(e);
        manager.itemError(at);
        manager.itemEnd(at);
      },
    );
  };
  return loader;
}

async function shrinkSceneTextures(textures: Iterable<ThreeNS.Texture>): Promise<void> {
  if (typeof createImageBitmap === "undefined") return;
  const sources = new Set<ThreeNS.Texture["source"]>();
  for (const t of textures) if (t?.isTexture && t.source) sources.add(t.source);
  // ONE AT A TIME, a frame between slices: resizing an ImageBitmap is main-
  // thread work in the call itself (Chromium: ~7 ms a 2048, in a single 200 ms
  // frame as the case room appeared when they were all started at once; WebKit
  // 240-270 ms).
  let slice = performance.now();
  for (const source of sources) {
    const img = source.data as (ImageBitmap & { close?: () => void }) | null;
    // Decoded at its size already (smallBitmapLoader, loadTextureOffThread's maxSide).
    if (!img || typeof img.close !== "function" || decodedSmall.has(img) || Math.max(img.width, img.height) <= SCENE_TEX_MAX) continue;
    try {
      const small = await createImageBitmap(img, {
        resizeWidth: Math.max(1, img.width >> 1),
        resizeHeight: Math.max(1, img.height >> 1),
        resizeQuality: "high",
        premultiplyAlpha: "none",
      });
      source.data = small;
      img.close();
    } catch {
      /* kept at full size */
    }
    if (performance.now() - slice > 8) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 32);
        requestAnimationFrame(done);
      });
      slice = performance.now();
    }
  }
}

/**
 * THE DECODED PICTURES GO ONCE THE GPU HAS THEM. three keeps every texture's
 * image so that it could upload it again; a scene's are all uploaded before
 * its load resolves (uploadAcrossFrames), and nothing re-uploads them — a
 * scene is dropped with its context. On WebKit (Safari 17+) GLTFLoader
 * decodes to ImageBitmaps, and each one is the whole picture again in the web
 * process: ~160 MB for the case room's 211 MB of textures, held on top of
 * the GPU's copy for as long as the room is cached — on an iPhone, alongside
 * a lingering 3D scenery, what the tab is killed over (user, 2026-12-09).
 *
 * Per SOURCE, and only when every texture seen using it has been uploaded at
 * its current version: two textures may share one picture (a sampler apiece),
 * and one not uploaded yet would draw black without it.
 */
function releaseDecodedImages(renderer: ThreeNS.WebGLRenderer, root: ThreeNS.Object3D) {
  const bySource = new Map<ThreeNS.Texture["source"], ThreeNS.Texture[]>();
  const see = (v: unknown) => {
    const t = v as ThreeNS.Texture | null;
    if (!t?.isTexture || (t as { isRenderTargetTexture?: boolean }).isRenderTargetTexture || !t.source) return;
    const list = bySource.get(t.source) ?? [];
    if (!list.includes(t)) list.push(t);
    bySource.set(t.source, list);
  };
  root.traverse((o) => {
    const mesh = o as ThreeNS.Mesh;
    if (!mesh.material) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      for (const v of Object.values(m)) see(v);
      const u = (m as ThreeNS.ShaderMaterial).uniforms;
      if (u) for (const k of Object.keys(u)) see(u[k]?.value);
    }
  });
  let freed = 0;
  for (const [source, users] of bySource) {
    const img = source.data as (ImageBitmap | HTMLImageElement | null) & { close?: () => void };
    if (!img || !(typeof img.close === "function" || isPixels(img) || (typeof HTMLImageElement !== "undefined" && img instanceof HTMLImageElement))) continue;
    const up = users.every((t) => {
      const p = renderer.properties.get(t) as { __version?: number };
      return t.version > 0 && p.__version === t.version;
    });
    if (!up) continue;
    freed += (img.width || 0) * (img.height || 0) * 4;
    source.data = null;
    try {
      img.close?.();
    } catch {
      /* already closed */
    }
  }
  if (freed) console.info(`[vanity] ${Math.round(freed / 1048576)} MB of decoded textures let go (on the GPU already)`);
}

/** A texture whose picture came as pixels (pixelDecode.ts), marked as the data
 *  texture three must upload it as — before anything uploads it. */
export function markPixels(v: unknown) {
  const t = v as ThreeNS.Texture | null;
  if (!t?.isTexture || !isPixels(t.source?.data) || (t as { isDataTexture?: boolean }).isDataTexture) return;
  (t as { isDataTexture?: boolean }).isDataTexture = true;
  t.needsUpdate = true;
}

/** A parse given back before it was ever shown (a load let go of, or failed,
 *  part-way): its geometry, its materials, and their pictures, closed. */
function disposeTree(root: ThreeNS.Object3D) {
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (!m.isMesh) return;
    m.geometry?.dispose();
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
      if (!mat) continue;
      for (const v of Object.values(mat)) if ((v as ThreeNS.Texture | null)?.isTexture) disposeForGood(v as ThreeNS.Texture);
      mat.dispose();
    }
  });
}

/**
 * The wireframe stand-in for a scene acquireVanity is loading (same `map` and
 * `pick`): null when that scene is already up, or is not being loaded.
 */
export function previewVanity(map: string, pick?: VanityPick): Promise<VanityPreview | null> {
  const e = cache.get(vanityKey(map, pick));
  if (!e || e.value) return Promise.resolve(null);
  return e.preview;
}

/**
 * Let go of a scene. The last release gives its GPU memory back — at once
 * when the user switched to another preset (`linger` 0), or after `linger` ms
 * when a viewer simply closed: under this preset the next weapon opened is
 * seconds away, and re-parsing 30 MB, re-uploading it and re-capturing the
 * probe for it would be paid on every open.
 *
 * `map` is the cache key: the map itself, or vanityKey(map, pick) for a pick.
 */
export function releaseVanity(map: string, linger = 0) {
  const e = cache.get(map);
  if (!e) return;
  e.refs = Math.max(0, e.refs - 1);
  if (e.refs > 0) return;
  clearTimeout(e.timer);
  const drop = () => {
    if (e.refs > 0 || cache.get(map) !== e) return;
    // A load still in flight stops at its next stage (letGo).
    letGo(map, e);
  };
  if (linger > 0) e.timer = setTimeout(drop, linger);
  else drop();
}

/**
 * Let go NOW of every scene nobody is showing — the ones lingering after
 * their viewer closed (releaseVanity's `linger`) or warmed ahead of one —
 * except those in `keep`'s context. A phone opening a case calls it: the
 * inventory's last 3D scenery (~250 MB of textures in the viewers' context)
 * would otherwise sit beside the case room in the case stage's.
 */
export function evictIdleVanity(keep?: ThreeNS.WebGLRenderer) {
  for (const [key, e] of cache) {
    if (e.refs > 0 || (keep && e.renderer === keep)) continue;
    letGo(key, e);
  }
}

/** A context died (or is being let go of): every texture and program in it
 *  is gone. `renderer`: only the scenes loaded into that one — the case
 *  opening keeps its own context (src/caseStage.ts). */
export function dropVanityCache(renderer?: ThreeNS.WebGLRenderer) {
  for (const [key, e] of cache) {
    if (renderer && e.renderer !== renderer) continue;
    clearTimeout(e.timer);
    // A load in flight stops at its next stage; nothing revives it (it is
    // out of the cache, and its context is gone).
    if (!e.value && !e.settled) e.aborted = true;
    void e.promise.then(() => e.dispose());
    cache.delete(key);
  }
}

/** Where the game shows an item in a scene, and its camera on it — the slot
 *  `pick` names, or the weapon's (see VanityPick). Shared by the scene and its
 *  wireframe stand-in (buildPreview), so both stand in the same place. */
function spotOf(THREE: Three, ents: Entity[], pick?: VanityPick) {
  const items = ents.filter((e) => e.classname === "csgo_item_previewmodel" && vec(e, "origin"));
  // `[PR#]item` is the weapon slot (the others hold the pets, cases and the
  // inventory's display shelf). Failing that, any inspect slot, then any.
  const item = pick
    ? items.find((e) => e.targetname === pick.marker)
    : (items.find((e) => e.targetname === "[PR#]item") ??
      items.find((e) => e.weapon_state === "inspect" && !String(e.model ?? "")) ??
      items[0]);
  if (!item) throw new Error(pick ? `no ${pick.marker} in the scene` : "no csgo_item_previewmodel in the scene");
  const marker = fromSource(THREE, vec(item, "origin")!);
  // The camera that looks at it most squarely, from within a few metres —
  // or the one the pick names.
  let best: { e: Entity; score: number; dist: number } | null = null;
  const named = pick?.camera ? ents.find((c) => c.classname === "point_camera_vertical_fov" && c.targetname === pick.camera && vec(c, "origin")) : undefined;
  if (named) best = { e: named, score: 0, dist: fromSource(THREE, vec(named, "origin")!).distanceTo(marker) };
  for (const c of named ? [] : ents) {
    if (c.classname !== "point_camera_vertical_fov" || !vec(c, "origin")) continue;
    const at = fromSource(THREE, vec(c, "origin")!);
    const to = marker.clone().sub(at);
    const dist = to.length();
    if (dist > 4 || dist < 0.1) continue;
    const off = Math.acos(Math.min(1, Math.max(-1, to.normalize().dot(forwardOf(THREE, c.angles)))));
    const score = off * 4 + dist * 0.05 - (/cam_weapon_/.test(String(c.targetname)) ? 0.02 : 0);
    if (!best || score < best.score) best = { e: c, score, dist };
  }
  const cam = best?.e;
  const toCamera = cam
    ? fromSource(THREE, vec(cam, "origin")!).sub(marker).setY(0).normalize()
    : new THREE.Vector3(0, 0, 1);
  const fov = cam ? num(cam, "VerticalFOV", 35) : 35;
  const camDistance = best?.dist ?? 1;
  const camRel = cam ? fromSource(THREE, vec(cam, "origin")!).sub(marker) : null;
  const camElevation = camRel && camRel.lengthSq() > 1e-8 ? Math.asin(Math.max(-1, Math.min(1, camRel.y / camRel.length()))) : 0;
  const dof = {
    farCrisp: (cam ? num(cam, "dof_far_crisp", 150) : 150) * INCH,
    farBlurry: (cam ? num(cam, "dof_far_blurry", 200) : 200) * INCH,
  };

  return { marker, toCamera, fov, camDistance, camElevation, dof };
}

/**
 * A CUT PACKED WITH MESHOPTIMIZER (scripts/scene-pack.mjs, LCrew fork
 * 2026-12-11): its geometry compressed (KHR_meshopt_compression), ~30-40%
 * fewer bytes over the wire and decoded at GB/s as it parses. A loader for a
 * cut gets three's decoder only when the cut says it needs one, so a cut made
 * before (and every other GLB) loads exactly as it always did and the decoder
 * (~25 kB) is not fetched for it.
 */
function glbNeedsMeshopt(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 20) return false;
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(16, true) !== 0x4e4f534a) return false;
  const len = Math.min(dv.getUint32(12, true), buf.byteLength - 20);
  // The JSON chunk's extension lists, read as text: no parse needed.
  return /meshopt_compression/.test(new TextDecoder().decode(new Uint8Array(buf, 20, len)));
}
async function cutLoader(GLTFLoader: typeof GLTFLoaderT, buf: ArrayBuffer, manager?: ThreeNS.LoadingManager) {
  const loader = new GLTFLoader(manager);
  if (glbNeedsMeshopt(buf)) {
    const { MeshoptDecoder } = await import("three/examples/jsm/libs/meshopt_decoder.module.js");
    loader.setMeshoptDecoder(MeshoptDecoder);
  }
  return loader;
}

/**
 * The cut as geometry only: the same GLB with its images, textures, samplers
 * and materials taken out, so GLTFLoader parses it without waiting on a single
 * texture. The binary chunk is the original's, untouched. Null for a buffer
 * that is not a GLB.
 */
function stripGlb(buf: ArrayBuffer): ArrayBuffer | null {
  const dv = new DataView(buf);
  if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a) return null;
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen))) as Record<string, unknown> & {
    meshes?: { primitives?: Record<string, unknown>[] }[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
  };
  delete json.images;
  delete json.textures;
  delete json.samplers;
  delete json.materials;
  for (const m of json.meshes ?? []) for (const p of m.primitives ?? []) delete p.material;
  const keep = (list?: string[]) => list?.filter((x) => !/texture/i.test(x));
  if (json.extensionsUsed) json.extensionsUsed = keep(json.extensionsUsed);
  if (json.extensionsRequired) json.extensionsRequired = keep(json.extensionsRequired);
  let text = new TextEncoder().encode(JSON.stringify(json));
  const pad = (4 - (text.length % 4)) % 4;
  if (pad) {
    const padded = new Uint8Array(text.length + pad).fill(0x20);
    padded.set(text);
    text = padded;
  }
  const bin = buf.byteLength > 20 + jsonLen ? new Uint8Array(buf, 20 + jsonLen) : new Uint8Array(0);
  const out = new Uint8Array(12 + 8 + text.length + bin.length);
  const o = new DataView(out.buffer);
  o.setUint32(0, 0x46546c67, true);
  o.setUint32(4, 2, true);
  o.setUint32(8, out.length, true);
  o.setUint32(12, text.length, true);
  o.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.set(bin, 20 + text.length);
  return out.buffer;
}

/** `?sceneperf`: each stage of a scene's load, timed, in the console. */
const SCENE_PERF = typeof location !== "undefined" && new URLSearchParams(location.search).has("sceneperf");
/** `?revealseen=0`: the rise runs through the stand-in's own guess, for comparing. */
const REVEAL_SEEN = typeof location === "undefined" || new URLSearchParams(location.search).get("revealseen") !== "0";
/** Points sampled from the stand-in's geometry for seenHeights: at most this many. */
const SAMPLE_POINTS = 90000;
/**
 * Points of a scene's geometry, in world space, for measuring how high and
 * low what a camera sees reaches (seenHeights): every n-th vertex, plus each
 * mesh's highest and lowest — a sign or a pole that is one mesh keeps its top.
 */
function samplePoints(root: ThreeNS.Object3D): Float32Array {
  const meshes: ThreeNS.Mesh[] = [];
  let total = 0;
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    const p = m.isMesh ? m.geometry.getAttribute("position") : null;
    if (p) {
      meshes.push(m);
      total += p.count;
    }
  });
  const stride = Math.max(1, Math.ceil(total / SAMPLE_POINTS));
  const out = new Float32Array((Math.ceil(total / stride) + meshes.length * 2 + 2) * 3);
  let n = 0;
  const put = (e: ArrayLike<number>, x: number, y: number, z: number) => {
    out[n++] = e[0] * x + e[4] * y + e[8] * z + e[12];
    out[n++] = e[1] * x + e[5] * y + e[9] * z + e[13];
    out[n++] = e[2] * x + e[6] * y + e[10] * z + e[14];
  };
  for (const m of meshes) {
    const p = m.geometry.getAttribute("position") as ThreeNS.BufferAttribute;
    const e = m.matrixWorld.elements;
    let hi = -1;
    let lo = -1;
    let hy = -Infinity;
    let ly = Infinity;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      const wy = e[1] * x + e[5] * y + e[9] * z + e[13];
      if (wy > hy) {
        hy = wy;
        hi = i;
      }
      if (wy < ly) {
        ly = wy;
        lo = i;
      }
      if (i % stride === 0) put(e, x, y, z);
    }
    if (hi >= 0) put(e, p.getX(hi), p.getY(hi), p.getZ(hi));
    if (lo >= 0) put(e, p.getX(lo), p.getY(lo), p.getZ(lo));
  }
  return out.subarray(0, n);
}

/**
 * HOW HIGH AND HOW LOW WHAT THIS CAMERA SEES REACHES, in the map: over the
 * sampled points in front of it and across the frame (a little beyond, for a
 * line that crosses the frame between two points outside it), the highest
 * and lowest — a point above the frame's top counting at the height the top
 * edge crosses at its depth, as the line up to it is drawn to there; one below
 * the bottom, likewise. Null when nothing is in view.
 *
 * The stand-in's rise used to end 9 m over the item whatever the view (user,
 * 2026-12-09): Inferno's sign at the end of the street, higher than that and
 * in frame, was never drawn, and the front's bright edge rested on it.
 */
function seenHeights(points: Float32Array, cam: ThreeNS.PerspectiveCamera, view: ThreeNS.Matrix4): { lo: number; hi: number } | null {
  const v = view.elements;
  const pr = cam.projectionMatrix.elements;
  const w2 = cam.matrixWorld.elements;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i];
    const y = points[i + 1];
    const z = points[i + 2];
    const xv = v[0] * x + v[4] * y + v[8] * z + v[12];
    const yv = v[1] * x + v[5] * y + v[9] * z + v[13];
    const zv = v[2] * x + v[6] * y + v[10] * z + v[14];
    const w = -zv;
    if (w <= cam.near) continue;
    const cx = pr[0] * xv + pr[8] * zv;
    if (Math.abs(cx) > 1.3 * w) continue;
    const cy = pr[5] * yv + pr[9] * zv;
    if (cy > w) {
      // Where the top edge crosses, at this point's depth.
      const ye = (w - pr[9] * zv) / pr[5];
      hi = Math.max(hi, w2[1] * xv + w2[5] * ye + w2[9] * zv + w2[13]);
    } else if (cy < -w) {
      const ye = (-w - pr[9] * zv) / pr[5];
      lo = Math.min(lo, w2[1] * xv + w2[5] * ye + w2[9] * zv + w2[13]);
    } else {
      hi = Math.max(hi, y);
      lo = Math.min(lo, y);
    }
  }
  return hi >= lo ? { lo, hi } : null;
}

/** How the wireframe looks: a cool blue, brightest at the rising front, fading
 *  with distance from the item so the far map does not turn into a white mesh. */
const PREVIEW_COLOR = 0x6fb7ff;

async function buildPreview(
  THREE: Three,
  GLTFLoader: typeof GLTFLoaderT,
  buf: ArrayBuffer,
  base: string,
  map: string,
  pick?: VanityPick,
): Promise<VanityPreview | null> {
  const stripped = stripGlb(buf);
  if (!stripped) return null;
  const gltf = await (await cutLoader(GLTFLoader, stripped)).parseAsync(stripped, base);
  const root = gltf.scene;
  const ents = ((root.userData?.vanity as { entities?: Entity[] } | undefined)?.entities ?? []) as Entity[];
  const spot = spotOf(THREE, ents, pick);
  const front = { value: -1e6 };
  const material = new THREE.ShaderMaterial({
    wireframe: true,
    transparent: true,
    depthWrite: false,
    uniforms: { uFront: front, uMarker: { value: spot.marker.clone() }, uColor: { value: new THREE.Color(PREVIEW_COLOR) } },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uFront;
      uniform vec3 uMarker;
      uniform vec3 uColor;
      varying vec3 vWorld;
      void main() {
        // Shown below the rising front, with a soft edge; brightest at it.
        float shown = 1.0 - smoothstep(uFront - 0.35, uFront, vWorld.y);
        if (shown <= 0.0) discard;
        // A faint blueprint, lit up where the front is passing.
        float edge = 1.0 - smoothstep(0.0, 0.5, abs(vWorld.y - uFront));
        // Dimmer with distance, but the far walls stay (Mirage's across the
        // square were all but gone at the old 22 m).
        float near = 1.0 - 0.75 * smoothstep(12.0, 90.0, distance(vWorld.xz, uMarker.xz));
        vec3 c = mix(uColor, vec3(1.0), edge * 0.7);
        gl_FragColor = vec4(c * (0.45 + 1.4 * edge), (0.10 + 0.75 * edge) * shown * near);
      }`,
  });
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (m.isMesh) m.material = material;
  });
  const scene = new THREE.Scene();
  scene.add(root);
  scene.updateMatrixWorld(true);
  // The front rises through the height the camera sees — from the ground a
  // little under the item to about the top of the frame (the game camera is
  // level with the item, its 35° view ~10 m tall at the scene's depth) — so
  // the whole rise is on screen. A first guess: each backdrop measures what
  // its own camera sees (seenHeights) from `points`.
  const box = new THREE.Box3().setFromObject(root);
  const from = Math.max(box.min.y, spot.marker.y - 2.5);
  const to = Math.min(box.max.y, spot.marker.y + 9);
  // ~5-11 ms (Mirage 65k points, Inferno 80k; WebKit, phone emulation).
  const points = REVEAL_SEEN ? samplePoints(root) : undefined;
  // The loader's own hold to start with (see VanityPreview.hold).
  let holds = 1;
  return {
    map,
    scene,
    ...spot,
    // Crisp: the stand-in is lines, and depth of field would smear them away.
    dof: { farCrisp: 1e5, farBlurry: 2e5 },
    sky: new THREE.Color(0x05070a),
    reveal: { front, from, to, points },
    hold() {
      if (holds <= 0) return false;
      holds++;
      return true;
    },
    release() {
      if (holds <= 0 || --holds > 0) return;
      root.traverse((o) => {
        const m = o as ThreeNS.Mesh;
        if (m.isMesh) m.geometry.dispose();
      });
      material.dispose();
    },
  };
}

/**
 * THE SCENE'S PROGRAMS, COMPILED FOR WHERE IT IS DRAWN — a half-float target
 * (the backdrop's rtScene, the probe's cube) — and a few objects a frame.
 *
 * three keys a program on the bound render target (tone mapping and output
 * colour space differ between a target and the canvas), and compileAsync ran
 * with none bound: it compiled the canvas's variants nobody draws, and the
 * backdrop's first frame compiled the real ones all at once. Chrome hides
 * that behind parallel compilation; Safari stalled 0.7-0.8 s as the scene
 * arrived (measured, 2026-12-08). Bound to a like target and spread over
 * frames, the work lands while the wireframe stand-in is still rising.
 */
/** The reflection probe's cube size; the scene's programs are compiled for an
 *  environment of exactly this size (see loadVanity). */
const PROBE_SIZE = 256;

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

/**
 * A black stand-in for a PMREM of PROBE_SIZE: an empty render target of the
 * same size, format and mapping as PMREMGenerator's own output (its
 * _createRenderTarget), which is all a program's defines read (the image's
 * height). Allocated, never drawn: WebGL hands it out zeroed.
 */
export function cubeUvStandIn(THREE: Three, renderer: ThreeNS.WebGLRenderer): ThreeNS.WebGLRenderTarget {
  const lodMax = Math.floor(Math.log2(PROBE_SIZE));
  const size = 2 ** lodMax;
  const rt = new THREE.WebGLRenderTarget(3 * Math.max(size, 16 * 7), 4 * size, {
    magFilter: THREE.LinearFilter,
    minFilter: THREE.LinearFilter,
    generateMipmaps: false,
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: false,
  });
  rt.texture.mapping = THREE.CubeUVReflectionMapping;
  rt.texture.name = "PMREM.cubeUv.standIn";
  keepRendererState(THREE, renderer, () => renderer.initRenderTarget(rt));
  return rt;
}

/** `fn`, with the shared renderer's target and clear put back after it: other
 *  viewers draw between this loader's awaits. */
function keepRendererState<T>(THREE: Three, renderer: ThreeNS.WebGLRenderer, fn: () => T): T {
  const target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  const clear = renderer.getClearColor(new THREE.Color());
  const alpha = renderer.getClearAlpha();
  try {
    return fn();
  } finally {
    renderer.setRenderTarget(target, face, mip);
    renderer.setClearColor(clear, alpha);
  }
}

/**
 * CubeCamera.update, ONE FACE A FRAME: the same six renders (and the mipmaps
 * after the last), each in its own synchronous stretch with the shared
 * renderer's state put back, so no frame of any viewer draws the cut six times.
 */
async function captureCubeAcrossFrames(THREE: Three, renderer: ThreeNS.WebGLRenderer, scene: ThreeNS.Scene, cube: ThreeNS.CubeCamera, clear: ThreeNS.Color) {
  if (cube.parent === null) cube.updateMatrixWorld();
  if (cube.coordinateSystem !== renderer.coordinateSystem) {
    cube.coordinateSystem = renderer.coordinateSystem;
    cube.updateCoordinateSystem();
  }
  const rt = cube.renderTarget;
  const mipmaps = rt.texture.generateMipmaps;
  rt.texture.generateMipmaps = false;
  const cams = cube.children as ThreeNS.Camera[];
  for (let i = 0; i < 6; i++) {
    keepRendererState(THREE, renderer, () => {
      const xr = renderer.xr.enabled;
      renderer.xr.enabled = false;
      // Mipmaps are made as the last face's render ends.
      if (i === 5) rt.texture.generateMipmaps = mipmaps;
      renderer.setClearColor(clear, 1);
      renderer.setRenderTarget(rt, i, 0);
      renderer.render(scene, cams[i]);
      renderer.xr.enabled = xr;
    });
    if (i < 5) await nextFrame();
  }
}

async function compileForBackdrop(THREE: Three, renderer: ThreeNS.WebGLRenderer, scene: ThreeNS.Scene, camera: ThreeNS.Camera): Promise<ThreeNS.Object3D[]> {
  const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
  const seen = new Set<string>();
  const objects: ThreeNS.Object3D[] = [];
  scene.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (!m.isMesh || !m.material) return;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    // One object per material and vertex layout covers every program.
    const key = `${mats.map((x) => x.uuid).join(",")}|${Object.keys(m.geometry?.attributes ?? {}).sort().join(",")}`;
    if (seen.has(key)) return;
    seen.add(key);
    objects.push(o);
  });
  let slice = performance.now();
  for (const o of objects) {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(rt);
    renderer.compile(o, camera, scene);
    renderer.setRenderTarget(prev);
    if (performance.now() - slice > 8) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      slice = performance.now();
    }
  }
  rt.dispose();
  return objects;
}

/** A layer nothing else draws on: warmDraws' private view of the scene. */
const WARM_LAYER = 31;

/**
 * ONE DRAW OF EACH PROGRAM (and of every object), before the scene is shown. A linked program is
 * not the whole first-draw cost: WebKit's Metal backend builds a pipeline per
 * program and target format on the first draw that needs one, and Cobblestone
 * (172 materials) spent 279 ms building them in the frame that showed it and
 * 301 ms in the reflection capture's first face (2026-12-09). So each
 * object is drawn once, two to a draw and as many draws as fit 8 ms of a
 * frame, into a 4×4 target of the
 * backdrop's own formats (VanityBackdrop's rtScene: HalfFloat colour, a depth
 * texture, no MSAA) — on a private layer, with the scene's lights on it too so
 * every program is the one the backdrop will use.
 */
async function warmDraws(THREE: Three, renderer: ThreeNS.WebGLRenderer, scene: ThreeNS.Scene, objects: ThreeNS.Object3D[]) {
  const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(4, 4) });
  const cam = new THREE.PerspectiveCamera(60, 1, 0.05, 400);
  cam.layers.set(WARM_LAYER);
  const lights: ThreeNS.Object3D[] = [];
  scene.traverse((o) => {
    if ((o as ThreeNS.Light).isLight) lights.push(o);
  });
  let slice = performance.now();
  for (let i = 0; i < objects.length; ) {
    const batch: [ThreeNS.Object3D, boolean][] = [];
    while (i < objects.length && batch.length < 2) {
      const o = objects[i++];
      batch.push([o, o.frustumCulled]);
      o.layers.enable(WARM_LAYER);
      o.frustumCulled = false;
    }
    for (const l of lights) l.layers.enable(WARM_LAYER);
    try {
      keepRendererState(THREE, renderer, () => {
        renderer.setRenderTarget(rt);
        renderer.render(scene, cam);
      });
    } finally {
      for (const [o, culled] of batch) {
        o.layers.disable(WARM_LAYER);
        o.frustumCulled = culled;
      }
      for (const l of lights) l.layers.disable(WARM_LAYER);
    }
    if (performance.now() - slice > 8) {
      await nextFrame();
      slice = performance.now();
    }
  }
  rt.depthTexture?.dispose();
  rt.dispose();
}

async function loadVanity(
  { THREE, GLTFLoader }: { THREE: Three; GLTFLoader: typeof GLTFLoaderT },
  renderer: ThreeNS.WebGLRenderer,
  map: string,
  holder: Entry,
  pick?: VanityPick,
): Promise<VanityScene | null> {
  const base = `${getAssetOrigin()}/models/`;
  const t0 = performance.now();
  const mark = (what: string) => SCENE_PERF && console.info(`[perf] ${map} ${what} ${(performance.now() - t0).toFixed(0)} ms @${performance.now().toFixed(0)}`);
  /** Between stages: a scene let go of meanwhile (letGo) stops here, and
   *  acquireVanity's catch undoes what it had built (holder.undo). */
  const stopped = () => holder.aborted;
  const checkpoint = () => {
    if (!holder.aborted) return;
    holder.stopped = true;
    throw new LoadLetGo();
  };
  const tag = await sceneCutTag(map, pick?.cut);
  checkpoint();
  const res = await fetch(withCutTag(withAssetVersion(`${base}scenes/${map}${pick?.cut ? `.${pick.cut}` : ""}.view.glb`), tag));
  if (!res.ok) throw new Error(`no viewer scene (HTTP ${res.status}) — run the vanity-scenes extraction step`);
  const buf = await res.arrayBuffer();
  mark(`glb ${(buf.byteLength / 1048576).toFixed(1)} MB`);
  checkpoint();
  // The wireframe first: geometry only, so it is up while the textures load.
  // The loader holds it (VanityPreview.hold) until the scene is ready or the
  // load fails (holder.endPreview, from acquireVanity's catch).
  let preview: VanityPreview | null = null;
  let previewEnded = false;
  holder.endPreview = () => {
    previewEnded = true;
    preview?.release();
    preview = null;
  };
  if (pick?.noPreview) holder.settlePreview(null);
  else void buildPreview(THREE, GLTFLoader, buf, base, map, pick)
    .then((p) => {
      // The scene proper already up, or the load over: nobody will show it.
      if (p && (holder.value || previewEnded)) {
        p.release();
        holder.settlePreview(null);
        return;
      }
      preview = p;
      holder.settlePreview(p);
    })
    .catch(() => holder.settlePreview(null));
  const bytes = buf.byteLength;
  // A loader-local manager (see loadGltf): the textures carry the extraction
  // stamp like every other model's.
  const manager = new THREE.LoadingManager();
  // And the cut's own tag (sceneCutTag): a re-cut may keep a texture's name.
  manager.setURLModifier((url) => (/^(data|blob):/.test(url) || /[?&]v=/.test(url) ? url : withCutTag(withAssetVersion(url), tag)));
  // The pictures decoded off the main thread, an opaque one as pixels, and a
  // phone's at the size it draws them (smallBitmapLoader).
  manager.addHandler(/\.(webp|png)([?#]|$)/i, smallBitmapLoader(THREE, manager, SCENE_TEX_MAX, stopped));
  const gltf = await (await cutLoader(GLTFLoader, buf, manager)).parseAsync(buf, base);
  mark("parsed (textures decoded)");
  const root = gltf.scene;
  // Given back if the load stops from here on: its geometry, materials and
  // decoded pictures (and, once lit, the variants that replaced them).
  holder.undo.push(() => disposeTree(root));
  // PICTURES THAT CAME AS PIXELS (pixelDecode.ts) ARE DATA TEXTURES from the
  // start: three uploads a data texture's array with texSubImage2D, mipmaps
  // and all, and anything else as an image element — a TypeError for a plain
  // object. They used to be marked only after the scene's lighting, whose
  // sun shadow map uploads the cut-outs' leaf textures first: those failed,
  // and the leaves cast no shadow. (The lighting's own layer textures are
  // marked as they arrive: vanityLight.ts layerTexture.)
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (!m.isMesh) return;
    for (const mat of Array.isArray(m.material) ? m.material : [m.material]) for (const v of Object.values(mat)) markPixels(v);
  });
  checkpoint();
  const vanity = root.userData?.vanity as { entities?: Entity[]; light?: SceneLight; overlayLift?: number } | undefined;
  const ents = (vanity?.entities ?? []) as Entity[];
  if (!((vanity?.overlayLift ?? 0) >= 2)) settleOverlays(root);
  const snapped = await snapFloatingOverlays(THREE, root);
  mark("overlays");
  checkpoint();
  if (snapped) console.info(`[vanity] ${map}: ${snapped} overlay sheet(s) laid back on their surfaces`);
  // CS2's own baked lighting, when the cut carries it (scripts/scene-light.mjs).
  // `?scenelight=0` shows the scene without it, for comparing.
  const baked = vanity?.light && new URLSearchParams(location.search).get("scenelight") !== "0" ? stationaryLights(vanity.light, ents) : null;

  // ---- The item marker and the game's camera on it ------------------------------
  const { marker, toCamera, fov, camDistance, camElevation, dof } = spotOf(THREE, ents, pick);

  // ---- Fog, and the sky it stands in for ----------------------------------------
  const fogE = ents.find((e) => e.classname === "env_gradient_fog");
  const fogBase = new THREE.Color();
  const fc = fogE ? vec(fogE, "fogcolor") : undefined;
  if (fc) fogBase.setRGB(fc[0] / 255, fc[1] / 255, fc[2] / 255, THREE.SRGBColorSpace);
  else fogBase.setRGB(0.3, 0.35, 0.45, THREE.SRGBColorSpace);
  // The fog colour is LIT by nothing in our renderer, while the game's is lit
  // by the night: scaled to sit where the moonlit haze does in the game's own
  // backdrop (src/assets/backdrops/ancient-night.jpg).
  const tune = sceneTune(map);
  const fogColor = fogBase.clone().multiplyScalar(tune.fog);
  const scene = new THREE.Scene();
  // No fog entity, no fog (warehouse_vanity is an indoor hall without one;
  // the old default ramped to full haze at 12.7 m).
  scene.fog = fogE ? new THREE.Fog(fogColor, num(fogE, "fogstart", 1) * INCH, num(fogE, "fogend", 500) * INCH) : null;
  const fogMax = fogE ? num(fogE, "fogmaxopacity", 1) : 1;
  const fogExp = fogE ? num(fogE, "fogfalloffexponent", 1) : 1;
  // Where there is no geometry and the cut has no sky of its own: the fog's
  // colour.
  const sky = fogBase.clone().multiplyScalar(tune.sky);

  // ---- Lights, from the entity lump -----------------------------------------------
  // The game's lamps are entities. As three lights they are direct light
  // only, with a hemisphere standing in for the bounce: what lights a scene
  // whose cut has no baked lighting, and what lights the case shown in one
  // that has (VanityScene.lights).
  const lights = new THREE.Group();
  const srgb = (c: number[] | undefined, fallback = [255, 255, 255]) => {
    const v = c ?? fallback;
    return new THREE.Color().setRGB(v[0] / 255, v[1] / 255, v[2] / 255, THREE.SRGBColorSpace);
  };
  const sun = ents.find((e) => e.classname === "light_environment");
  if (sun) {
    const dir = forwardOf(THREE, sun.angles);
    const l = new THREE.DirectionalLight(srgb(vec(sun, "color")), num(sun, "brightness", 1) * tune.sun);
    l.position.copy(marker).addScaledVector(dir, -40);
    l.target.position.copy(marker);
    lights.add(l, l.target);
  }
  // The sky's own colour from above (Ancient: the night's), the ground's below.
  lights.add(new THREE.HemisphereLight(fogBase.clone(), new THREE.Color(...tune.ground), tune.hemi));
  // The game's item lights (`[PR#]light_item*`) are swapped per preview slot;
  // only the weapon slot's own pair is the weapon's. Everything else within
  // reach of the view, nearest first, capped — three pays per light per pixel.
  const ownLight = pick ? pick.marker.replace("item", "light_item") : "[PR#]light_item";
  const lamps = ents
    .filter((e) => /^light_(omni2|barn|rect|spot)$/.test(e.classname) && vec(e, "origin") && e.enabled !== "false")
    .filter((e) => !/light_item/.test(String(e.targetname)) || e.targetname === ownLight)
    .map((e) => ({ e, at: fromSource(THREE, vec(e, "origin")!) }))
    .filter(({ at }) => at.distanceTo(marker) < 30)
    .sort((a, b) => a.at.distanceTo(marker) - b.at.distanceTo(marker))
    .slice(0, tune.maxLamps);
  for (const { e, at } of lamps) {
    const lumens = num(e, "brightness_lumens", 300);
    const range = num(e, "range", 512) * INCH;
    const colour = srgb(vec(e, "color"));
    if (e.classname === "light_omni2") {
      const l = new THREE.PointLight(colour, (lumens / (4 * Math.PI)) * tune.lamp, range, 2);
      l.position.copy(at);
      lights.add(l);
    } else {
      // A rect or barn light faces its forward axis: a wide spot.
      const l = new THREE.SpotLight(colour, (lumens / Math.PI) * tune.lamp, range, Math.PI / 2.6, 0.7, 2);
      l.position.copy(at);
      l.target.position.copy(at).add(forwardOf(THREE, e.angles));
      lights.add(l, l.target);
    }
  }
  if (!baked) scene.add(lights);
  const culled = pick?.viewOnly?.length ? cullToView(THREE, root, ents, pick.viewOnly, marker) : 0;

  // ---- Materials, and CS2's light on them ----------------------------------------
  const textures = new Set<ThreeNS.Texture>();
  const anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (!m.isMesh) return;
    for (const mat of (Array.isArray(m.material) ? m.material : [m.material]) as ThreeNS.MeshStandardMaterial[]) {
      for (const k of ["map", "normalMap", "emissiveMap", "roughnessMap", "aoMap"] as const) {
        const t = mat[k];
        if (t) {
          textures.add(t);
          t.anisotropy = anisotropy;
        }
      }
      if (mat.emissiveMap) mat.emissiveIntensity = tune.emissive;
    }
  });
  const lighting = await applySceneLighting(THREE, {
    gltf,
    root,
    light: baked,
    base,
    manager,
    marker,
    anisotropy,
    tune: { baked: tune.baked, sun: tune.bakedSun, sunWhiten: tune.sunWhiten, lamp: tune.bakedLamp, sky: tune.bakedSky, wet: tune.wet, look: tune.look },
    renderer,
    texMax: SCENE_TEX_MAX,
    // The other preview slots' item lights are not this spot's.
    keepLamp: (name) => !/light_item/.test(name) || name === ownLight,
    // CS2's fog: a falloff exponent and a ceiling (fogmaxopacity) on three's
    // linear ramp.
    fog: { max: fogMax, exp: fogExp },
  });
  for (const t of lighting.textures) textures.add(t);
  // A cut whose baked light could not be read after all (its lightmap would
  // not load): lit as one without, by three's lights.
  if (baked && !lighting.baked) scene.add(lights);
  holder.undo.push(() => {
    lighting.dispose();
    for (const t of textures) disposeForGood(t);
  });
  mark("lighting");
  checkpoint();
  // ON THE GPU A FEW AT A TIME, before anything draws the scene: ~230 textures
  // uploaded (and mipmapped) inside the first frame that showed it was the
  // stall the user saw as the scene arrived. Spread over frames here, while
  // the wireframe stand-in is still animating, the first frame has nothing
  // left to upload.
  if (SCENE_TEX_MAX > 0) await shrinkSceneTextures(textures);
  if (SCENE_PERF) {
    const sizes: Record<string, number> = {};
    for (const t of textures) {
      const d = t?.source?.data as { width?: number; height?: number } | null;
      if (d?.width) sizes[`${d.width}x${d.height}`] = (sizes[`${d.width}x${d.height}`] ?? 0) + 1;
    }
    console.info(`[perf] texture sizes ${JSON.stringify(Object.entries(sizes).sort())}`);
  }
  mark("shrunk");
  checkpoint();
  // Every picture that came as pixels is a data texture by now (marked as
  // parsed, and as the lighting's layers arrived); any other is caught here.
  let asPixels = 0;
  for (const t of textures) {
    markPixels(t);
    if (t && isPixels(t.source?.data)) asPixels++;
  }
  await uploadAcrossFrames(renderer, textures);
  mark(`uploaded ${textures.size} (${asPixels} as pixels)`);
  checkpoint();
  if (lighting.sky) scene.add(lighting.sky);
  scene.add(root);
  scene.updateMatrixWorld(true);

  // ---- Reflections at the marker ----------------------------------------------------
  // ONE SET OF PROGRAMS, compiled before anything is shown. The scene's own
  // wet stone reflects the probe captured below, and an environment's size is
  // part of every program (CUBEUV_TEXEL_*): compiled without one and then with
  // it, the scene was compiled twice, the second time in the frames just
  // before it appeared (WebKit, 2026-12-09: ten links and the capture in one
  // 120 ms frame). So it stands in a black environment of the probe's own
  // size (PROBE_SIZE) from the start — black reflects nothing, so the capture
  // sees what it saw without one — and the probe then replaces it with no
  // program changing.
  //
  // And every program LINKED before anything draws with it: a first draw that
  // finds one still linking waits for it on the main thread (WebKit: a 757 ms
  // frame on a cold start). compile() only issues the work; programsReady
  // waits on KHR_parallel_shader_compile's completion flag without blocking.
  const before = new Set<unknown>(renderer.info.programs ?? []);
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileCubemapShader();
  const standIn = cubeUvStandIn(THREE, renderer);
  holder.undo.push(() => {
    pmrem.dispose();
    standIn.dispose();
  });
  scene.environment = standIn.texture;
  scene.environmentIntensity = tune.envSelf;
  const programmed = await compileForBackdrop(THREE, renderer, scene, new THREE.PerspectiveCamera(fov, 1, 0.05, 400));
  mark("compiled");
  await programsReady(renderer, before);
  mark("linked");
  checkpoint();
  // The objects that carry a program first (their pipelines), then the rest
  // (their vertex buffers, which also go up on a first draw: Cobblestone's
  // 406 meshes put the whole 24 MB cut on the GPU in the frame that showed it).
  const drawn = new Set(programmed);
  const rest: ThreeNS.Object3D[] = [];
  scene.traverse((o) => {
    if ((o as ThreeNS.Mesh).isMesh && !drawn.has(o)) rest.push(o);
  });
  await warmDraws(THREE, renderer, scene, [...programmed, ...rest]);
  mark("warm draws");
  checkpoint();
  const cubeRT = new THREE.WebGLCubeRenderTarget(PROBE_SIZE, { type: THREE.HalfFloatType });
  holder.undo.push(() => cubeRT.dispose());
  const cube = new THREE.CubeCamera(0.05, 400, cubeRT);
  cube.position.copy(marker);
  cube.position.y += pick?.probeLift ?? 0;
  // A face a frame (six renders of the cut in one frame were most of that
  // 120 ms), then the filtering in a frame of its own.
  await captureCubeAcrossFrames(THREE, renderer, scene, cube, sky);
  mark("probe");
  await nextFrame();
  // The last stage: from here to the answer is all synchronous.
  checkpoint();
  const env =keepRendererState(THREE, renderer, () => pmrem.fromCubemap(cubeRT.texture).texture);
  pmrem.dispose();
  cubeRT.dispose();
  scene.environment = env;
  standIn.dispose();

  const rainE = ents.find((e) => e.classname === "info_map_parameters");
  const value: VanityScene = {
    map,
    scene,
    marker,
    toCamera,
    fov,
    camDistance,
    camElevation,
    dof,
    sky,
    rain: rainE
      ? {
          strength: num(rainE, "envrainstrength", 0),
          coverage: num(rainE, "envwetnesscoverage", 0),
          drying: num(rainE, "envwetnessdryingamount", 0),
        }
      : null,
    frost: readFrost(ents),
    env,
    bytes,
    entities: ents,
    culled,
    lights,
    baked: baked ? lighting.counts : null,
    itemLight: itemLight(THREE, ents, marker, ownLight, tune, !!baked),
  };
  // Undone no more: the scene's dispose (below) has it all from here.
  holder.undo.length = 0;
  holder.value = value;
  mark("ready");
  // The viewer swaps the stand-in out as this resolves. The loader's hold on
  // it goes now; it stays for as long as a backdrop still draws it — under
  // the scene's priming, and through the wipe (VanityPreview.hold).
  holder.settlePreview(null);
  holder.endPreview();
  holder.dispose = () => {
    env.dispose();
    lighting.dispose();
    scene.traverse((o) => {
      const m = o as ThreeNS.Mesh;
      if (!m.isMesh) return;
      m.geometry.dispose();
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat.dispose();
    });
    for (const t of textures) t.dispose();
    holder.value = null;
  };
  return value;
}

/**
 * VanityPick.viewOnly: drop the meshes none of the named cameras can see and
 * that are not near the marker (the reflections see all round it). Run on the
 * fresh parse, before anything is compiled or uploaded. Returns how many went.
 */
function cullToView(THREE: Three, root: ThreeNS.Object3D, ents: Entity[], names: string[], marker: ThreeNS.Vector3): number {
  const views = ents
    .filter((c) => c.classname === "point_camera_vertical_fov" && names.includes(String(c.targetname)) && vec(c, "origin"))
    .map((c) => {
      const cam = new THREE.PerspectiveCamera(num(c, "VerticalFOV", 35) * CULL_VIEW.fov, CULL_VIEW.aspect, 0.05, 400);
      cam.position.copy(fromSource(THREE, vec(c, "origin")!));
      cam.lookAt(cam.position.clone().add(forwardOf(THREE, c.angles)));
      cam.updateMatrixWorld(true);
      return new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    });
  if (!views.length) return 0;
  root.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const drop: ThreeNS.Mesh[] = [];
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (!m.isMesh) return;
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    box.copy(m.geometry.boundingBox!).applyMatrix4(m.matrixWorld);
    if (box.distanceToPoint(marker) > CULL_VIEW.near && !views.some((f) => f.intersectsBox(box))) drop.push(m);
  });
  // Never uploaded, so nothing on the GPU to free: the parse just lets go.
  for (const m of drop) m.removeFromParent();
  return drop.length;
}

/**
 * A map's frost, from its entities. scene-lite keeps every key of
 * info_map_parameters, env_wind and env_volumetric_fog_controller because
 * whichever of them a winter map sets is not known in advance (the game sets
 * g_vFrostState from C++). Every key that looks wintry is kept in `keys` for
 * whoever reads the scene next; a numeric `*frost*` key is taken as the
 * frost's amount — in 0..1 as a fraction of full coverage (FROST_FULL), above
 * 1 as frostCur itself — and a `*glaze*` one in 0..1 as the glaze. Both are
 * inferences from the names, made only when such keys exist.
 */
export interface SceneFrost {
  /** The amount as a fraction of full coverage (0..1), or frostCur (> 1). */
  amount?: number;
  glaze?: number;
  keys: Record<string, unknown>;
}

const WEATHER_ENTITIES = /^(info_map_parameters|env_wind|env_volumetric_fog_controller)$/;

function readFrost(ents: Entity[]): SceneFrost | null {
  const keys: Record<string, unknown> = {};
  for (const e of ents) {
    if (!WEATHER_ENTITIES.test(e.classname)) continue;
    for (const [k, v] of Object.entries(e)) {
      if (/frost|snow|winter|freez|\bice|icy|cold/i.test(k)) keys[`${e.classname}.${k}`] = v;
    }
  }
  const names = Object.keys(keys);
  if (!names.length) return null;
  const pick = (re: RegExp) => {
    const k = names.find((n) => re.test(n.split(".")[1]) && typeof keys[n] === "number" && Number.isFinite(keys[n] as number));
    return k ? Math.max(0, keys[k] as number) : undefined;
  };
  const out: SceneFrost = { keys };
  const glaze = pick(/glaze/i);
  const amount = pick(/frost(?!.*(glaze|heat|melt|speed|rate|time))/i);
  if (amount !== undefined) out.amount = amount;
  if (glaze !== undefined) out.glaze = Math.min(1, glaze);
  console.info(`[vanity] winter keys: ${JSON.stringify(keys)}`);
  return out;
}

/**
 * Light levels, dialled against the game's own picture of this scene
 * (src/assets/backdrops/ancient-night.jpg) under the preset's exposure. The
 * game's lightmaps (bounce, the lamps' baked contribution) are not in the
 * export, so these stand in for them; they are not the entities' raw numbers.
 *
 * Ancient (night)'s — and every map's that has no entry in MAP_TUNES, so a
 * scene that is not dialled in yet (the Warehouse) looks as it always did.
 */
export const SCENE_TUNE = {
  /** The fog colour as lit. */
  fog: 0.3,
  /** The sky (no geometry), against the raw fog colour. */
  sky: 0.35,
  /** light_environment brightness → three directional intensity. */
  sun: 1.6,
  /** Hemisphere fill in the sky's colour (the baked bounce). */
  hemi: 6,
  /** The hemisphere's ground colour, linear: dark wet stone. */
  ground: [0.03, 0.03, 0.035] as [number, number, number],
  /** Lumens → candela, scaled. */
  lamp: 0.25,
  emissive: 2.5,
  /** The scene's own reflections of its probe. */
  envSelf: 0.5,
  maxLamps: 10,
  /**
   * WITH CS2's BAKED LIGHTING (src/vanityLight.ts) none of the above lights
   * the scene: the lightmaps do, in the game's own units. `baked` is the
   * exposure they are shown at (the game's is automatic, within its
   * post_processing_volume's limits), the rest scale one part against it.
   */
  baked: 1,
  bakedSun: 1,
  /** 0..1: the sun's colour pulled toward grey (see vanityLight). */
  sunWhiten: 0,
  bakedLamp: 1,
  bakedSky: 1,
  /** x roughness on the surfaces a rainy map wets (F_WETNESS). */
  wet: 1,
  /** The sky and the colours of the computed light (ComputedLook) — an
   *  overcast grey unless a map says otherwise (MAP_TUNES). */
  look: {
    skyHigh: [0.5, 0.56, 0.66],
    skyLow: [0.75, 0.76, 0.78],
    ambient: 1,
    bounce: [0.3, 0.28, 0.25],
    shade: [0.05, 0.055, 0.065],
    cloud: [0.9, 0.9, 0.92],
    cloudCover: 0.55,
    cloudScale: 1.2,
  } as ComputedLook,
  /** Depth of field at its widest, as a fraction of the pane's height. Half
   *  the first cut's 0.02, which melted the ruins into a wash (user, 2026-12-04);
   *  the `sceneblur` knob scales it. */
  blur: 0.01,
};

export type SceneTune = typeof SCENE_TUNE;

/**
 * Per map, over SCENE_TUNE, where a scene must differ: matched against the
 * map's resolved name (a pattern preset's, `*cbble*vanity`, is only known once
 * the mount's index says it). `blur` is per viewer and stays SCENE_TUNE's.
 */
const MAP_TUNES: { match: RegExp; tune: Partial<Omit<SceneTune, "blur">> }[] = [
  {
    // COBBLESTONE (winter): daylight on snow, not a moonlit night. The fog is
    // a lit haze and the sky behind it bright, so neither is darkened the way
    // Ancient's night is; the bounce comes up off snow, so the hemisphere's
    // ground is pale and its sky fill gentler. A FIRST GUESS — no viewer cut
    // of the scene exists yet to dial it against.
    match: /cbble|cobble/i,
    tune: { fog: 0.9, sky: 1, hemi: 2.5, ground: [0.45, 0.48, 0.52] },
  },
  {
    // ITALY: late sun under a pink haze. Dialled against the game's own
    // picture of this corner (CS2's map screenshot): its plaster in the sun
    // reads (0.62, 0.48, 0.37) linear, the same wall in shade 0.4 of that, the
    // sky (0.55, 0.40, 0.40) and the paving in shade a cool (0.12, 0.10, 0.13)
    // — a sky bright enough, and walls close enough, that the shade is mostly
    // bounce (hence `ambient`), and bluer overhead than the clouds are.
    match: /italy/i,
    tune: {
      // CS2's own lightmaps, in the game's units, with its sun real time on
      // them (stationaryLights): the street in the sun reads as the game's.
      baked: 1,
      look: {
        skyHigh: [0.5, 0.52, 0.74],
        skyLow: [0.9, 0.7, 0.68],
        ambient: 2.4,
        bounce: [0.95, 0.8, 0.72],
        shade: [0.26, 0.22, 0.26],
        cloud: [1.0, 0.74, 0.7],
        cloudCover: 0.6,
        cloudScale: 1.1,
      },
    },
  },
  {
    // ANCIENT (NIGHT): moonlight through rain cloud, and the warm lamps the
    // map stands in its ruins. Against the game's picture: the sky reads
    // (0.05, 0.08, 0.17) linear, moonlit stone (0.02, 0.03, 0.04), the lamp-lit
    // temple (0.11, 0.09, 0.08). Wet stone: a sheen.
    match: /ancient_night/i,
    tune: {
      // Re-dialled 2026-12-05 for the lightmaps read as CS2 reads them (the
      // directional irradiance, x pi): the moonlit wall and the lamp-lit
      // doorway against the game's picture, still night.
      baked: 0.7,
      bakedSun: 0.8,
      sunWhiten: 0.55,
      fog: 0.18,
      envSelf: 0.35,
      wet: 0.55,
      look: {
        skyHigh: [0.085, 0.092, 0.118],
        skyLow: [0.11, 0.12, 0.15],
        ambient: 1.8,
        bounce: [0.5, 0.5, 0.5],
        shade: [0.034, 0.036, 0.04],
        cloud: [0.11, 0.13, 0.18],
        cloudCover: 0.7,
        cloudScale: 1.2,
      },
    },
  },
  {
    // THE WAREHOUSE (where a case is opened): indoors, no sun and no sky —
    // its own lamps, and a dim grey fill for what they do not reach.
    match: /warehouse/i,
    tune: {
      baked: 1,
      bakedLamp: 1.6,
      look: {
        skyHigh: [0.1, 0.1, 0.11],
        skyLow: [0.1, 0.1, 0.11],
        ambient: 1,
        bounce: [0.4, 0.4, 0.4],
        shade: [0.1, 0.1, 0.11],
        cloud: [0.1, 0.1, 0.11],
        cloudCover: 0,
        cloudScale: 1,
      },
    },
  },
];

/** The tuning a map's scene is built with. `?scenetune={"baked":0.5}` lays a
 *  developer's numbers over it (deep for `look`), for dialling a scene in
 *  against the game's picture without a rebuild. */
export function sceneTune(map: string): SceneTune {
  const extra = MAP_TUNES.find((t) => t.match.test(map))?.tune;
  let tune: SceneTune = extra ? { ...SCENE_TUNE, ...extra } : SCENE_TUNE;
  try {
    const q = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("scenetune");
    if (q) {
      const over = JSON.parse(q) as Partial<SceneTune>;
      tune = { ...tune, ...over, look: { ...tune.look, ...(over.look ?? {}) } };
    }
  } catch {
    /* not JSON: the map's own */
  }
  return tune;
}

// ---- Per viewer: the perspective pass and the screen quad --------------------------

/** What the backdrop draws: a loaded scene, or its wireframe stand-in. */
export type VanityStage = Pick<VanityScene, "map" | "scene" | "marker" | "toCamera" | "fov" | "camDistance" | "camElevation" | "dof" | "sky">;

/**
 * THE SCENE'S WIREFRAME, while the scene itself loads (user, 2026-12-08: "a
 * wireframe of the map model that would fade in from bottom to the top").
 * Built from the cut's geometry alone — the GLB with its images, textures and
 * materials taken out — so it is up as soon as the file is, while the scene
 * proper still waits on its ~230 textures, its lighting and its reflections.
 * It stands exactly where the scene will (spotOf): the same slot, the same
 * game camera. `reveal` is the height of the front that rises through it;
 * the backdrop drives it (REVEAL_MS), on under the scene as that rises in.
 */
export type VanityPreview = VanityStage & {
  reveal: { front: ThreeNS.IUniform<number>; from: number; to: number; points?: Float32Array };
  /**
   * HELD WHILE ANYTHING MAY DRAW IT: its loader until the scene is ready (or
   * fails), and each backdrop that shows it — through the wipe that rises
   * the scene in over it, too. The last release gives its geometry back.
   * It used to go on a fixed 3 s timer once the scene was ready, while it
   * was still being drawn under the scene's priming and wipe (a hitch
   * delays the wipe further): drawn again after that, its buffers went back
   * up mid-wipe — a hitch — and were never let go of. And never at all when
   * the load failed after it was up. `hold` answers false once it has gone.
   */
  hold(): boolean;
  release(): void;
};

export interface VanityBackdrop {
  /** The quad to add to the item's scene. Hidden until a scene is shown. */
  readonly mesh: ThreeNS.Mesh;
  /** Point at a loaded scene (or none). `viewDir` is the item camera's
   *  opening direction from its target, for lining the game's camera up. */
  setScene(v: VanityStage | null, viewDir: ThreeNS.Vector3): void;
  /**
   * Keep the frame drawn last up, as a still, and let go of what it was drawn
   * from: nothing is drawn again (and the stage may be disposed) until the
   * next setScene — the hand-over from one scene to another (viewer3d.ts).
   */
  freeze(): void;
  /** Re-render on the next update even if the camera has not moved. */
  invalidate(): void;
  /** A wireframe stand-in is rising, or the scene over it (setScene from a
   *  stand-in): draw every frame until it is done. */
  readonly animating: boolean;
  /** The camera's offsets from the game's (src/sceneCam.ts): yaw and lift
   *  move the room under the item here; pitch and distance are the caller's
   *  (they ride the eye it passes to update). */
  setView(view: { yaw: number; lift: number }): void;
  /** The yaw that maps the scene onto the viewer's world — the reflections
   *  must turn by it too (scene.environmentRotation). */
  readonly yaw: number;
  /**
   * Render the scene for this frame's camera, if anything changed. `ortho` is
   * the item's camera; the rest override what is read off it — the viewer
   * holds the room still, so it passes the OPENING view (plus a little sway)
   * rather than the orbit's: `zoom` stands in for `ortho.zoom`, `shift` (CSS
   * px, setViewOffset's sense) for its view offset, `blur` scales SCENE_TUNE.blur.
   */
  update(
    renderer: ThreeNS.WebGLRenderer,
    cam: {
      position: ThreeNS.Vector3;
      quaternion: ThreeNS.Quaternion;
      target: ThreeNS.Vector3;
      ortho: ThreeNS.OrthographicCamera;
      zoom?: number;
      shift?: { x: number; y: number };
      blur?: number;
      /** × the distance at which the scene is to scale with the item. */
      dist?: number;
    },
    cssW: number,
    cssH: number,
    itemRadius: number,
  ): void;
  /** Frames the scene was actually re-rendered in, for the perf numbers. */
  readonly renders: number;
  dispose(): void;
}

/**
 * What the scene is drawn into: at most `scale` of the drawing buffer and
 * `rows` rows (scene-lite sizes the textures for the same rows, SCENE_SCREEN_H).
 */
export const SCENE_RT = { scale: 0.75, rows: 1200, samples: 0 };
/** How long the wireframe stand-in's front takes to rise through the view. */
export const REVEAL_MS = 2200;
/**
 * THE SCENE RISES IN BEHIND ITS WIREFRAME (user, 2026-12-09: "the wireframe
 * can smoothly finish, and even if it is in the middle, if the textures are
 * ready, then both are wiping up semi at the same time"). Both fronts are
 * heights in the map, so they run parallel on screen — over near ground and
 * far rooftops alike — and never cross:
 * - the wireframe's front rises on its own clock (REVEAL_MS), whenever the
 *   scene arrives;
 * - the scene's front rises from the moment it is ready (WIPE_MS for the
 *   whole height), but stays WIPE_GAP under the wireframe's while that is
 *   still rising — a soft minimum, so it eases onto the wireframe's pace
 *   rather than snapping to it;
 * - the gap closes as the wireframe finishes, and the scene's front carries
 *   on over the top (sky, and what stands above the rise, fade in last).
 * A scene that arrives after the wireframe has finished simply rises, as
 * before. The wireframe is drawn under it either way — no more than the
 * wipe always drew.
 */
const WIPE_MS = 1100;
/** How long a hand-over's still takes to fade under what follows it. */
const STILL_FADE_MS = 1200;
/**
 * A SCENE THAT CAME QUICKLY IS NOT HELD TO THE WIREFRAME'S PACE (load-time
 * budget, 2026-12-11). Arriving within QUICK_AFTER_MS of its wireframe's
 * start (built ahead: the session's pinned scenery, a Scenery card the
 * pointer rested on), it rises in over QUICK_WIPE_MS on its own and the last
 * scenery's still fades as fast: the slow pace is for a scene that is still
 * loading, where the wireframe has something to show for the wait. Measured
 * before: a switch to a scene ready at 0.2 s was fully in at 2.6 s.
 */
const QUICK_AFTER_MS = 800;
const QUICK_WIPE_MS = 200;
const QUICK_STILL_MS = 200;
/** A frame this late (ms) counts as a hitch the rise waits out (update). */
const HITCH_MS = 50;
/** The sky's height map (skyMat): its size, and the steps down the screen
 *  a sky texel looks for what stands beneath it. */
const SKY_MAP = [128, 72] as const;
const SKY_STEPS = 72;
/** Metres the scene's front keeps under the wireframe's while that rises. */
const WIPE_GAP = 1.0;
/** Metres over which the scene fades in at its front. */
const WIPE_SOFT = 0.6;
/** The gap closes from this long before the wireframe finishes to WIPE_CLOSE[1] after. */
const WIPE_CLOSE = [250, 350] as const;
/** How round the scene front's turn onto the wireframe's pace is, in metres. */
const WIPE_ROUND = 0.3;
const easeInOut = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};
/** min(a, b), rounded off over `k` where the two meet. */
const softMin = (a: number, b: number, k: number) => Math.min(a, b) - k * Math.log(1 + Math.exp(-Math.abs(a - b) / k));
{
  // `?scenemsaa=0`, `?scenerows=900`: a developer comparing costs.
  const q = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  if (q.has("scenemsaa")) SCENE_RT.samples = Math.max(0, Number(q.get("scenemsaa")) || 0);
  if (q.has("scenerows")) SCENE_RT.rows = Math.max(100, Number(q.get("scenerows")) || 1200);
}

export function createVanityBackdrop(THREE: Three): VanityBackdrop {
  let v: VanityStage | null = null;
  let yaw = 0;
  /** The pad's turn and lift (setView), on top of the game camera's line-up. */
  let yawOff = 0;
  let lift = 0;
  const place = () => {
    if (!v) return;
    frame.position.copy(v.marker);
    frame.position.y += lift;
    frame.rotation.set(0, -(yaw + yawOff), 0);
    dirty = true;
  };
  let renders = 0;
  /** The wireframe the scene is rising over, and when the scene began to. */
  let wipeFrom: VanityPreview | null = null;
  let rtPrev: ThreeNS.WebGLRenderTarget | null = null;
  let wipeStart = 0;
  /** When the wireframe up (or being wiped) began to rise, and how far the
   *  last frame drawn had it. */
  let revealStart = 0;
  let lastRevealT = 1;
  /** When the last update ran, while the rise or the wipe is going (see
   *  A HITCH PAUSES THE RISE). 0: not counting. */
  let lastTick = 0;
  const isPreview = (s: VanityStage | null): s is VanityPreview => !!s && "reveal" in s;
  /** The stand-ins this backdrop holds (VanityPreview.hold): the one up, and
   *  the one a scene is rising over. */
  const held = new Set<VanityPreview>();
  /** Gives back every stand-in this backdrop no longer draws. */
  const releaseUnused = () => {
    for (const p of held) {
      if (p === v || p === wipeFrom) continue;
      held.delete(p);
      p.release();
    }
  };
  /** The heights the rise runs through for this camera (seenHeights, on the
   *  stand-in's first frame here), or the stand-in's own guess until then. */
  let range: { from: number; to: number } | null = null;
  const rangeOf = (p: VanityPreview) => range ?? p.reveal;
  const viewInv = new THREE.Matrix4();
  /** The wireframe's front, `now`. */
  const wireFront = (p: VanityPreview, now: number) => {
    const { from, to } = rangeOf(p);
    return from + (to - from) * easeInOut((now - revealStart) / REVEAL_MS);
  };
  /** The scene's front, `now` (see WIPE_MS), and whether it is over the top. */
  const sceneFront = (p: VanityPreview, now: number) => {
    const { from, to } = rangeOf(p);
    const lo = from - WIPE_SOFT;
    // Over the top by more than the soft edge and the rounding take off.
    const hi = to + WIPE_SOFT + 0.4;
    if (quickWipe) {
      const t = (now - wipeStart) / QUICK_WIPE_MS;
      return { front: lo + (hi - lo) * easeInOut(t), done: t >= 1 };
    }
    const own = lo + (hi - lo) * easeInOut((now - wipeStart) / WIPE_MS);
    const end = revealStart + REVEAL_MS;
    const close = easeInOut((now - (end - WIPE_CLOSE[0])) / (WIPE_CLOSE[0] + WIPE_CLOSE[1]));
    const cap = wireFront(p, now) - WIPE_GAP + (hi - to + WIPE_GAP) * close;
    return { front: softMin(own, cap, WIPE_ROUND), done: now - wipeStart >= WIPE_MS && now >= end + WIPE_CLOSE[1] };
  };
  const frame = new THREE.Group();
  const persp = new THREE.PerspectiveCamera(35, 1, 0.05, 400);
  frame.add(persp);
  let rtScene: ThreeNS.WebGLRenderTarget | null = null;
  let rtBlur: ThreeNS.WebGLRenderTarget | null = null;
  // The last camera a frame was rendered for: a new frame renders only when
  // this changes.
  const lastWorld = new Float64Array(16);
  const lastProj = new Float64Array(16);
  let lastBlur = NaN;
  let dirty = true;
  const clear = new THREE.Color();

  const dofMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tColor: { value: null },
      tDepth: { value: null },
      uNear: { value: 0.05 },
      uFar: { value: 400 },
      uCrisp: { value: 4 },
      uBlurry: { value: 5 },
      uMaxR: { value: SCENE_TUNE.blur },
      uAspect: { value: 1 },
      uTexelY: { value: 1 / 512 },
      // The scene rising over its wireframe: see shownAt.
      uWiping: { value: 0 },
      uWipe: { value: 0 },
      uRange: { value: new THREE.Vector2() },
      uInvProj: { value: new THREE.Matrix4() },
      uCamWorld: { value: new THREE.Matrix4() },
      tSkyline: { value: null },
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: /* glsl */ `
      #include <packing>
      varying vec2 vUv;
      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform float uNear, uFar, uCrisp, uBlurry, uMaxR, uAspect, uTexelY;
      uniform float uWiping, uWipe;
      uniform vec2 uRange;
      uniform mat4 uInvProj, uCamWorld;
      uniform sampler2D tSkyline;
      // THE SCENE RISING OVER ITS WIREFRAME (see WIPE_MS), as a mask in this
      // pass's alpha: how far a texel is shown, by the HEIGHT IN THE MAP it
      // stands at — the wireframe's own front is a height too — against the
      // scene's front. Taken at the same taps, with the same weights, as the
      // colour's depth of field: a blurred statue's glow and the mask fade out
      // together, where a mask cut at the depth edge left the glow chopped off
      // hard against the wireframe's black (Cobblestone, user 2026-12-09).
      // THE SKY rises from what stands beneath it on screen (skyMat), on up
      // at the front's pace — it used to wait for a wall 40 m off, which
      // looking up at Cobblestone's statue came long after the statue itself.
      float shownAt( vec2 uv ) {
        float z = textureLod( tDepth, uv, 0.0 ).x;
        float h;
        if ( z >= 0.99999 ) {
          h = uRange.x + textureLod( tSkyline, uv, 0.0 ).x * ( uRange.y - uRange.x );
        } else {
          vec4 p = uInvProj * vec4( uv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0 );
          h = ( uCamWorld * vec4( p.xyz / p.w, 1.0 ) ).y;
        }
        h = clamp( h, uRange.x, uRange.y );
        return 1.0 - smoothstep( uWipe - ${WIPE_SOFT.toFixed(2)}, uWipe, h );
      }
      float coc( vec2 uv ) {
        float z = - perspectiveDepthToViewZ( texture2D( tDepth, uv ).x, uNear, uFar );
        return smoothstep( uCrisp, uBlurry, z );
      }
      float luma( vec3 c ) { c = c / ( 1.0 + c ); return dot( c, vec3( 0.299, 0.587, 0.114 ) ); }
      // What is in focus gets its edges smoothed here (FXAA's idea, five
      // reads): multisampling the scene's target costs a frame in two.
      vec3 smoothEdges( vec3 base ) {
        vec2 px = vec2( uTexelY / uAspect, uTexelY );
        vec3 nw = textureLod( tColor, vUv + px * vec2( -0.5, -0.5 ), 0.0 ).rgb;
        vec3 ne = textureLod( tColor, vUv + px * vec2( 0.5, -0.5 ), 0.0 ).rgb;
        vec3 sw = textureLod( tColor, vUv + px * vec2( -0.5, 0.5 ), 0.0 ).rgb;
        vec3 se = textureLod( tColor, vUv + px * vec2( 0.5, 0.5 ), 0.0 ).rgb;
        float lnw = luma( nw ), lne = luma( ne ), lsw = luma( sw ), lse = luma( se ), lm = luma( base );
        float lmin = min( lm, min( min( lnw, lne ), min( lsw, lse ) ) );
        float lmax = max( lm, max( max( lnw, lne ), max( lsw, lse ) ) );
        if ( lmax - lmin < max( 0.03, lmax * 0.12 ) ) return base;
        vec2 dir = vec2( -( ( lnw + lne ) - ( lsw + lse ) ), ( lnw + lsw ) - ( lne + lse ) );
        float reduce = max( ( lnw + lne + lsw + lse ) * 0.03, 1.0 / 128.0 );
        dir = clamp( dir / ( min( abs( dir.x ), abs( dir.y ) ) + reduce ), -6.0, 6.0 ) * px;
        vec3 a = 0.5 * ( textureLod( tColor, vUv + dir * ( 1.0 / 3.0 - 0.5 ), 0.0 ).rgb + textureLod( tColor, vUv + dir * ( 2.0 / 3.0 - 0.5 ), 0.0 ).rgb );
        vec3 b = a * 0.5 + 0.25 * ( textureLod( tColor, vUv - dir * 0.5, 0.0 ).rgb + textureLod( tColor, vUv + dir * 0.5, 0.0 ).rgb );
        float lb = luma( b );
        return lb < lmin || lb > lmax ? a : b;
      }
      void main() {
        float c0 = coc( vUv );
        float r = c0 * uMaxR;
        vec4 base = texture2D( tColor, vUv );
        if ( r < uTexelY ) {
          float m = 1.0;
          if ( uWiping > 0.5 ) {
            // In focus: the edge smoothed over the same half-texel corners.
            vec2 px = vec2( uTexelY / uAspect, uTexelY ) * 0.5;
            m = ( 2.0 * shownAt( vUv ) + shownAt( vUv + px ) + shownAt( vUv - px ) + shownAt( vUv + vec2( px.x, -px.y ) ) + shownAt( vUv + vec2( -px.x, px.y ) ) ) / 6.0;
          }
          gl_FragColor = vec4( smoothEdges( base.rgb ), m );
          return;
        }
        // A disc of taps on the golden angle, from a mip level that makes
        // neighbouring taps overlap — a smooth bokeh from sixteen reads.
        float lod = clamp( log2( r / uTexelY / 3.0 ), 0.0, 5.0 );
        vec3 acc = vec3( 0.0 );
        float wsum = 0.0;
        float macc = 0.0;
        for ( int i = 0; i < 16; i ++ ) {
          float fi = float( i );
          float a = fi * 2.39996323;
          float rr = sqrt( ( fi + 0.5 ) / 16.0 ) * r;
          vec2 uv = vUv + vec2( cos( a ) / uAspect, sin( a ) ) * rr;
          // A sharper (nearer) sample does not bleed into a blurred one.
          float w = smoothstep( 0.0, 0.5, coc( uv ) / max( c0, 1e-3 ) );
          acc += textureLod( tColor, uv, lod ).rgb * w;
          if ( uWiping > 0.5 ) macc += shownAt( uv ) * w;
          wsum += w;
        }
        float m = uWiping > 0.5 ? ( wsum > 0.0 ? macc / wsum : shownAt( vUv ) ) : 1.0;
        gl_FragColor = vec4( wsum > 0.0 ? acc / wsum : base.rgb, m );
      }`,
  });
  const dofScene = new THREE.Scene();
  const dofQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), dofMat);
  dofQuad.frustumCulled = false;
  dofScene.add(dofQuad);
  const dofCam = new THREE.Camera();
  /**
   * THE SKY'S HEIGHTS, a small map over the frame (SKY_MAP), each texel the
   * height (0..1 across the rise) the scene's mask takes for it: a texel on
   * something drawn, that thing's own; a texel of sky, the height of what
   * stands beneath it on screen — found stepping down — plus how far above
   * it it is, a frame's height counting as the whole rise; with nothing
   * beneath, its height up the frame. So the sky comes in just behind the
   * skyline under it, statue or roof, and on up from there; filtered up from
   * this size, its front is smooth. (From the top of each column, as first
   * tried, the sky between Cobblestone's statue and its towers waited for
   * the towers' tops above it.) Drawn each frame of a wipe, before the depth
   * of field.
   */
  const skyMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tDepth: { value: null },
      uRange: dofMat.uniforms.uRange,
      uInvProj: dofMat.uniforms.uInvProj,
      uCamWorld: dofMat.uniforms.uCamWorld,
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform sampler2D tDepth;
      uniform vec2 uRange;
      uniform mat4 uInvProj, uCamWorld;
      float heightAt( vec2 uv, float z ) {
        vec4 p = uInvProj * vec4( uv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0 );
        return ( ( uCamWorld * vec4( p.xyz / p.w, 1.0 ) ).y - uRange.x ) / max( uRange.y - uRange.x, 1e-3 );
      }
      void main() {
        float z = textureLod( tDepth, vUv, 0.0 ).x;
        if ( z < 0.99999 ) {
          gl_FragColor = vec4( heightAt( vUv, z ), 0.0, 0.0, 1.0 );
          return;
        }
        for ( int i = 1; i <= ${SKY_STEPS}; i ++ ) {
          float y = vUv.y - float( i ) / ${SKY_STEPS}.0;
          if ( y < 0.0 ) break;
          float zz = textureLod( tDepth, vec2( vUv.x, y ), 0.0 ).x;
          if ( zz < 0.99999 ) {
            gl_FragColor = vec4( heightAt( vec2( vUv.x, y ), zz ) + ( vUv.y - y ), 0.0, 0.0, 1.0 );
            return;
          }
        }
        gl_FragColor = vec4( vUv.y, 0.0, 0.0, 1.0 );
      }`,
  });
  const skyScene = new THREE.Scene();
  const skyQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), skyMat);
  skyQuad.frustumCulled = false;
  skyScene.add(skyQuad);
  /**
   * Then spread sideways: a texel of sky comes in no later than what stands
   * beside it on screen, plus how far off that is (a frame's height counting
   * as the whole rise, as up the screen). Cobblestone's statue stands close
   * and is shot from below, so it is low in the map and comes in early, while
   * the sky beside its head had only the tall towers behind beneath it: the
   * statue stood on black. Now the sky spreads out from it as it comes in.
   * A minimum of cones, so the sky's edge is smooth — the columns alone came
   * in as strips and steps.
   */
  const skyBlurMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: { tMap: { value: null }, uTexX: { value: 1 / SKY_MAP[0] }, uAspect: { value: 1 } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform sampler2D tMap;
      uniform float uTexX, uAspect;
      void main() {
        float m = textureLod( tMap, vUv, 0.0 ).x;
        for ( int i = -16; i <= 16; i ++ ) {
          float du = float( i ) * uTexX;
          m = min( m, textureLod( tMap, vUv + vec2( du, 0.0 ), 0.0 ).x + abs( du ) * uAspect );
        }
        gl_FragColor = vec4( m, 0.0, 0.0, 1.0 );
      }`,
  });
  const skyBlurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), skyBlurMat);
  skyBlurQuad.frustumCulled = false;
  const skyBlurScene = new THREE.Scene();
  skyBlurScene.add(skyBlurQuad);
  let rtSkyRaw: ThreeNS.WebGLRenderTarget | null = null;
  let rtSky: ThreeNS.WebGLRenderTarget | null = null;

  const quadMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tScene: { value: null },
      tPrev: { value: null },
      uWiping: { value: 0 },
      tStill: { value: null },
      uStill: { value: 0 },
      uStillMix: { value: 0 },
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 1.0, 1.0); }",
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform sampler2D tScene;
      uniform sampler2D tPrev;
      uniform float uWiping;
      uniform sampler2D tStill;
      uniform float uStill, uStillMix;
      void main() {
        vec4 s = texture2D( tScene, vUv );
        vec3 c = s.rgb;
        // The scene over its wireframe, by the depth of field pass's mask
        // (shownAt), filtered up from the scene's size: soft at every edge.
        if ( uWiping > 0.5 ) c = mix( texture2D( tPrev, vUv ).rgb, c, s.a );
        // The last scene's still, going (see STILL_FADE_MS): under a
        // wireframe, the brighter of the two — the lines draw over the old
        // scene as it dims; under a scene, a cross-fade.
        if ( uStill > 0.0 ) {
          vec3 o = texture2D( tStill, vUv ).rgb;
          c = uStillMix > 0.5 ? mix( c, o, uStill ) : max( c, o * uStill );
        }
        gl_FragColor = vec4( c, 1.0 );
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  /**
   * THE LAST SCENE'S STILL, GOING. A hand-over (viewer3d.ts) freezes the frame
   * drawn last; the stage set after it — the next scene's wireframe, or the
   * scene itself — comes in over that still as it fades, rather than over
   * black: a wireframe's first moments are a front rising from below the
   * view, so a still dropped at once left the black the review saw.
   */
  let rtStill: ThreeNS.WebGLRenderTarget | null = null;
  let stillStart = 0;
  /** How long the still up now takes to fade (QUICK_STILL_MS when what
   *  follows it came quickly). */
  let stillMs = STILL_FADE_MS;
  /** The rise under way is a quick one (QUICK_AFTER_MS). */
  let quickWipe = false;
  /** The frame drawn last is up as a still (freeze), not yet handed on. */
  let frozen = false;
  const dropStill = () => {
    rtStill?.dispose();
    rtStill = null;
    quadMat.uniforms.tStill.value = null;
    quadMat.uniforms.uStill.value = 0;
  };
  /** The scene is all in: draw it alone again. */
  const endWipe = () => {
    // The scene is all in, whether it rose or came up at once.
    if (v && !isPreview(v)) loadMark("scene-risen", v.map);
    wipeFrom = null;
    quadMat.uniforms.uWiping.value = 0;
    quadMat.uniforms.tPrev.value = null;
    dofMat.uniforms.uWiping.value = 0;
    dofMat.uniforms.tSkyline.value = null;
    skyMat.uniforms.tDepth.value = null;
    rtPrev?.dispose();
    rtPrev = null;
    rtSky?.dispose();
    rtSkyRaw?.dispose();
    rtSky = rtSkyRaw = null;
    // The wireframe the scene rose over is drawn no more.
    releaseUnused();
  };
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMat);
  mesh.frustumCulled = false;
  // Behind everything, including the item's own transparent passes.
  mesh.renderOrder = -1000;
  mesh.visible = false;

  const ensureTargets = (w: number, h: number) => {
    if (rtScene && rtScene.width === w && rtScene.height === h) return;
    rtScene?.dispose();
    rtBlur?.dispose();
    rtScene = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      depthTexture: new THREE.DepthTexture(w, h),
      // Multisampling is a knob (`?scenemsaa=4`), off by default: with the
      // depth resolve and the mip chain it costs a frame in two at 4K. The
      // depth-of-field pass smooths the edges of what is in focus instead.
      samples: SCENE_RT.samples,
    });
    rtBlur = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
    quadMat.uniforms.tScene.value = rtBlur.texture;
    dirty = true;
  };

  return {
    mesh,
    get yaw() {
      return yaw + yawOff;
    },
    get renders() {
      return renders;
    },
    setScene(next, viewDir) {
      // A stand-in is held for as long as this backdrop may draw it. One
      // already let go of (its scene came up in the moment it took to get
      // here) is not drawn: its geometry would go back up, and stay.
      if (isPreview(next) && !held.has(next)) {
        if (next.hold()) held.add(next);
        else next = null;
      }
      // Out of a hand-over's still: it fades under what comes next — the
      // frame drawn last becomes the still, the next draws to a fresh one.
      if (frozen) {
        frozen = false;
        dropStill();
        if (next && rtBlur) {
          rtStill = rtBlur;
          rtBlur = new THREE.WebGLRenderTarget(rtStill.width, rtStill.height, { type: THREE.HalfFloatType, depthBuffer: false });
          quadMat.uniforms.tScene.value = rtBlur.texture;
          quadMat.uniforms.tStill.value = rtStill.texture;
          quadMat.uniforms.uStill.value = 1;
          quadMat.uniforms.uStillMix.value = isPreview(next) ? 0 : 1;
          stillStart = performance.now();
          // Straight to a scene that is ready: no wait to fade through.
          stillMs = isPreview(next) ? STILL_FADE_MS : QUICK_STILL_MS;
        }
      }
      if (next !== v) {
        // From a wireframe stand-in to the scene it stood in for: rise in.
        // (The same stage again — a preset re-applied — leaves a rise be.)
        const fromPreview = isPreview(v) && !!next && !isPreview(next) && v.map === next.map;
        wipeFrom = fromPreview ? (v as VanityPreview) : null;
        wipeStart = performance.now();
        quickWipe = fromPreview && wipeStart - revealStart < QUICK_AFTER_MS;
        // A still from the last scenery goes with the quick rise, not after it.
        if (quickWipe && rtStill) {
          const left = Math.max(0, stillMs - (wipeStart - stillStart));
          stillStart = wipeStart - (QUICK_STILL_MS - Math.min(left, QUICK_STILL_MS));
          stillMs = QUICK_STILL_MS;
        }
        lastTick = 0;
        if (!wipeFrom) endWipe();
        // A new wireframe starts rising.
        if (isPreview(next)) {
          revealStart = performance.now();
          lastRevealT = -1;
          range = null;
        }
      }
      v = next;
      releaseUnused();
      dirty = true;
      mesh.visible = !!next;
      if (!next) return;
      // Turn the scene so the game's own item camera is where this viewer's
      // camera opens: p_viewer = Ry(yaw) · (p_scene − marker).
      const heading = (d: ThreeNS.Vector3) => Math.atan2(d.x, d.z);
      yaw = heading(viewDir) - heading(next.toCamera);
      place();
      persp.fov = next.fov;
    },
    freeze() {
      if (!v) return;
      frozen = true;
      // The still is the scene's own colour, rtBlur: a wipe in progress is
      // ended (its wireframe let go of) and the frame stands as drawn.
      wipeFrom = null;
      endWipe();
      v = null;
      releaseUnused();
    },
    invalidate() {
      dirty = true;
    },
    get animating() {
      // Time-bounded too: a backdrop no one updates (hidden) does not keep a
      // viewer from ever going quiet.
      const now = performance.now();
      return (
        (!!wipeFrom && now - wipeStart < WIPE_MS + REVEAL_MS + 1000) ||
        (isPreview(v) && lastRevealT < 1 && now - revealStart < REVEAL_MS + 500) ||
        (!!rtStill && now - stillStart < STILL_FADE_MS + 500)
      );
    },
    setView(view) {
      const y = (view.yaw * Math.PI) / 180;
      if (y === yawOff && view.lift === lift) return;
      yawOff = y;
      lift = view.lift;
      place();
    },
    update(renderer, cam, cssW, cssH, itemRadius) {
      if (!v || !mesh.visible) return;
      const dpr = renderer.getPixelRatio();
      // A share of the drawing buffer, at most SCENE_RT.rows rows: it is a
      // backdrop, mostly out of focus — and it is redrawn only when the
      // camera moves.
      const s = Math.min(SCENE_RT.scale, SCENE_RT.rows / Math.max(1, cssH * dpr));
      const w = Math.max(16, Math.round(cssW * dpr * s));
      const h = Math.max(16, Math.round(cssH * dpr * s));
      ensureTargets(w, h);
      // The perspective camera that frames, at the item, what the
      // orthographic one frames.
      const o = cam.ortho;
      const halfH = (o.top - o.bottom) / (2 * (cam.zoom ?? o.zoom));
      const d = (halfH / Math.tan(((v.fov * Math.PI) / 180) / 2)) * (cam.dist ?? 1);
      persp.quaternion.copy(cam.quaternion);
      persp.position.copy(cam.position).sub(cam.target).normalize().multiplyScalar(d).add(cam.target);
      persp.aspect = (o.right - o.left) / (o.top - o.bottom);
      persp.near = Math.max(0.03, d - itemRadius * 0.6);
      persp.far = 400;
      if (cam.shift) {
        if (cam.shift.x || cam.shift.y) persp.setViewOffset(cssW, cssH, cam.shift.x, cam.shift.y, cssW, cssH);
        else persp.clearViewOffset();
      } else if (o.view?.enabled) persp.setViewOffset(o.view.fullWidth, o.view.fullHeight, o.view.offsetX, o.view.offsetY, o.view.width, o.view.height);
      else persp.clearViewOffset();
      const blur = SCENE_TUNE.blur * (cam.blur ?? 1);
      persp.updateProjectionMatrix();
      frame.updateMatrixWorld(true);
      // A stand-in's first frame here: how high and low what this camera sees
      // reaches, for its rise (and the scene's after it) to run through.
      if (isPreview(v) && !range) {
        const r = v.reveal;
        const seen = r.points ? seenHeights(r.points, persp, viewInv.copy(persp.matrixWorld).invert()) : null;
        const from = seen ? Math.max(seen.lo, r.from - 30) - 0.4 : r.from;
        // Past the top by the front's bright edge, so it does not rest on
        // anything when the rise ends.
        const to = seen ? Math.min(Math.max(seen.hi + 0.6, from + 2), from + 80) : r.to;
        range = { from, to };
      }
      const wm = persp.matrixWorld.elements;
      const pm = persp.projectionMatrix.elements;
      // While the wireframe rises, or the scene over it, every frame is a
      // new one.
      const now = performance.now();
      // A HITCH PAUSES THE RISE rather than jumping it: a frame that came
      // late (the page busy loading — a scene's textures going up, the item's
      // programs linking) moves both clocks on by what it lost, so the fronts
      // carry on from where they stood instead of leaping a stretch at once.
      // Only a clock still running: a finished rise moved on would sink back.
      const rising = (isPreview(v) || !!wipeFrom) && now - revealStart < REVEAL_MS;
      if (rising || wipeFrom) {
        const gap = lastTick ? now - lastTick : 0;
        if (gap > HITCH_MS) {
          const lost = gap - 1000 / 60;
          if (rising) revealStart += lost;
          if (wipeFrom) wipeStart += lost;
        }
        lastTick = now;
      } else lastTick = 0;
      const revealT = isPreview(v) ? Math.min(1, (now - revealStart) / REVEAL_MS) : 1;
      // The still's fade is the quad's alone: no new frame of the stage.
      if (rtStill) {
        const left = 1 - easeInOut((now - stillStart) / stillMs);
        if (left > 0) quadMat.uniforms.uStill.value = left;
        else dropStill();
      }
      let same = !dirty && blur === lastBlur && !wipeFrom && revealT === lastRevealT;
      for (let i = 0; i < 16 && same; i++) same = wm[i] === lastWorld[i] && pm[i] === lastProj[i];
      if (same) return;
      for (let i = 0; i < 16; i++) {
        lastWorld[i] = wm[i];
        lastProj[i] = pm[i];
      }
      dirty = false;
      lastBlur = blur;
      lastRevealT = revealT;
      renders++;
      // The wireframe's front for this frame — set here, right before it is
      // drawn: a stand-in is shared by the viewers on its scene.
      if (isPreview(v)) v.reveal.front.value = wireFront(v, now);
      const prevTarget = renderer.getRenderTarget();
      renderer.getClearColor(clear);
      const prevAlpha = renderer.getClearAlpha();
      const prevAuto = renderer.autoClear;
      renderer.autoClear = true;
      renderer.setClearColor(v.sky, 1);
      renderer.setRenderTarget(rtScene);
      renderer.render(v.scene, persp);
      // Depth of field, re-based on the focus distance: the game's numbers
      // are from ITS camera, which stands camDistance from the item.
      const u = dofMat.uniforms;
      u.tColor.value = rtScene!.texture;
      u.tDepth.value = rtScene!.depthTexture;
      u.uNear.value = persp.near;
      u.uFar.value = persp.far;
      u.uCrisp.value = d + Math.max(0.5, v.dof.farCrisp - v.camDistance);
      // Past the crisp edge whatever the entity says: smoothstep's edges
      // equal or inverted are undefined in GLSL.
      u.uBlurry.value = Math.max(u.uCrisp.value + 0.1, d + Math.max(1, v.dof.farBlurry - v.camDistance));
      u.uAspect.value = w / h;
      u.uTexelY.value = 1 / h;
      u.uMaxR.value = blur;
      const wipe = wipeFrom ? sceneFront(wipeFrom, now) : null;
      if (wipeFrom && !wipe?.done) {
        // The mask's inputs, and the skyline the sky rises from.
        const rr = rangeOf(wipeFrom);
        u.uRange.value.set(rr.from, rr.to);
        u.uInvProj.value.copy(persp.projectionMatrixInverse);
        u.uCamWorld.value.copy(persp.matrixWorld);
        u.uWipe.value = wipe!.front;
        u.uWiping.value = 1;
        rtSkyRaw ??= new THREE.WebGLRenderTarget(SKY_MAP[0], SKY_MAP[1], { type: THREE.HalfFloatType, depthBuffer: false });
        rtSky ??= new THREE.WebGLRenderTarget(SKY_MAP[0], SKY_MAP[1], { type: THREE.HalfFloatType, depthBuffer: false });
        skyMat.uniforms.tDepth.value = rtScene!.depthTexture;
        renderer.setRenderTarget(rtSkyRaw);
        renderer.render(skyScene, dofCam);
        skyBlurMat.uniforms.tMap.value = rtSkyRaw.texture;
        skyBlurMat.uniforms.uAspect.value = w / h;
        renderer.setRenderTarget(rtSky);
        renderer.render(skyBlurScene, dofCam);
        u.tSkyline.value = rtSky.texture;
      } else if (wipeFrom) endWipe();
      renderer.setRenderTarget(rtBlur);
      renderer.render(dofScene, dofCam);
      if (wipeFrom) {
        if (!rtPrev || rtPrev.width !== w || rtPrev.height !== h) {
          rtPrev?.dispose();
          rtPrev = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType });
        }
        // The wireframe keeps rising under the scene coming in.
        wipeFrom.reveal.front.value = wireFront(wipeFrom, now);
        renderer.setClearColor(wipeFrom.sky, 1);
        renderer.setRenderTarget(rtPrev);
        renderer.render(wipeFrom.scene, persp);
        quadMat.uniforms.tPrev.value = rtPrev.texture;
        quadMat.uniforms.uWiping.value = 1;
      }
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(clear, prevAlpha);
      renderer.autoClear = prevAuto;
    },
    dispose() {
      dropStill();
      rtPrev?.dispose();
      rtSky?.dispose();
      rtSkyRaw?.dispose();
      skyMat.dispose();
      skyQuad.geometry.dispose();
      skyBlurMat.dispose();
      skyBlurQuad.geometry.dispose();
      rtScene?.depthTexture?.dispose();
      rtScene?.dispose();
      rtBlur?.dispose();
      rtScene = rtBlur = null;
      dofMat.dispose();
      dofQuad.geometry.dispose();
      quadMat.dispose();
      mesh.geometry.dispose();
      mesh.removeFromParent();
      v = null;
      wipeFrom = null;
      releaseUnused();
    },
  };
}


/** How far scene-lite lifted an overlay off its surface before it took the
 *  UNIT normal, less the 4 mm it meant: the export's normals are ~99 long, so
 *  "4 mm" came out 0.3977 m (measured on warehouse_vanity's floor litter and
 *  cs_italy_vanity's ivy, both matched to their surface by lightmap UV). */
const OLD_OVERLAY_LIFT_M = 0.3977 - 0.004;

/** A cut from before that fix (no `overlayLift` 2 in its extras): its
 *  overlays — the Warehouse's paper litter, Italy's signs and ivy stems — stand
 *  40 cm off the floor and walls; put them back on. */
/**
 * OVERLAYS THAT FLOAT, laid back on what they are painted on.
 *
 * An overlay (csgo_static_overlay) is a sheet over a surface: road markings,
 * signs, grime. Train's came out of the export 0.40 m above the asphalt — the
 * "05" and the yellow hatching by the tracks — so as the backdrop swayed with
 * the orbit they slid over the ground like a second layer (user, 2026-12-08).
 * The cut's own 4 mm lift is right (scene-lite, OVERLAY_LIFT_VERSION 2); the
 * offset is in the sheets as exported.
 *
 * Per sheet: a few of its vertices are cast back along their normal onto the
 * other geometry near it; where they agree (within 5 cm of each other) that
 * the sheet stands clear of a surface by 3-80 cm, the whole sheet is moved
 * back by that much, less the 4 mm that keeps it from z-fighting. A sheet on
 * its surface, or one the casts disagree about (it overhangs an edge), is
 * left as it is.
 *
 * CASTS AGAINST WHAT LIES ON THEIR OWN PATH ONLY, a little at a time. A cast
 * used to test every triangle of every mesh whose bounds reached the sheet
 * (no acceleration structure): nine casts a sheet, against Train's and
 * Inferno's ground meshes, held single frames 380-500 ms while the wireframe
 * stand-in rose (Chromium and WebKit, 2026-12-09). Now each cast's path — a
 * metre from just in front of the sheet — has a box, and one pass over the
 * meshes near any of them (in each mesh's own space: no per-vertex
 * transform) hands each cast the few triangles that reach into its box. The
 * casts then test only those — three's own triangle test, facing the way the
 * mesh's material draws, as Raycaster would; the same sheets move by the
 * same amounts (checked on Train, Inferno, Mirage and Italy). The pass yields
 * every few thousand triangles once OVERLAY_SLICE_MS is spent.
 */
const OVERLAY_GAP_M = 0.004;
/** Milliseconds of overlay work per frame before the rest waits for the next. */
const OVERLAY_SLICE_MS = 6;
async function snapFloatingOverlays(THREE: Three, root: ThreeNS.Object3D): Promise<number> {
  root.updateMatrixWorld(true);
  const isOverlay = (m: ThreeNS.Mesh) =>
    ((Array.isArray(m.material) ? m.material : [m.material]) as ThreeNS.Material[]).some(
      (x) => (x?.userData as { overlay?: boolean } | undefined)?.overlay,
    );
  const overlays: ThreeNS.Mesh[] = [];
  const solids: ThreeNS.Mesh[] = [];
  root.traverse((o) => {
    const m = o as ThreeNS.Mesh;
    if (m.isMesh) (isOverlay(m) ? overlays : solids).push(m);
  });
  if (!overlays.length) return 0;
  const ray = new THREE.Ray();
  const union = new THREE.Box3();
  const other = new THREE.Box3();
  const localUnion = new THREE.Box3();
  const inv = new THREE.Matrix4();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const at = new THREE.Vector3();
  const normalMatrix = new THREE.Matrix3();
  type Cast = { o: ThreeNS.Vector3; d: ThreeNS.Vector3; box: ThreeNS.Box3; local: ThreeNS.Box3; tri: number[]; face: number[] };
  let moved = 0;
  let slice = performance.now();
  let busy = 0;
  let scanned = 0;
  let gathered = 0;
  const yieldIfDue = async () => {
    if (performance.now() - slice < OVERLAY_SLICE_MS) return;
    busy += performance.now() - slice;
    await nextFrame();
    slice = performance.now();
  };
  const faceOf = (m: ThreeNS.Material | undefined) => (!m ? -1 : m.side === THREE.DoubleSide ? 2 : m.side === THREE.BackSide ? 1 : 0);
  for (const mesh of overlays) {
    await yieldIfDue();
    const g = mesh.geometry;
    const p = g.getAttribute("position");
    const n = g.getAttribute("normal");
    if (!p || !n || g.userData.overlaySnapped) continue;
    normalMatrix.getNormalMatrix(mesh.matrixWorld);
    const samples = Math.min(9, p.count);
    const step = Math.max(1, Math.floor(p.count / samples));
    // Every cast the sheet may need, in order (the first `samples` that hit
    // count): from just in front of the sheet, back through it, a metre.
    const casts: Cast[] = [];
    union.makeEmpty();
    for (let i = 0; i < p.count; i += step) {
      const o = new THREE.Vector3().fromBufferAttribute(p, i).applyMatrix4(mesh.matrixWorld);
      const d = new THREE.Vector3().fromBufferAttribute(n, i).applyMatrix3(normalMatrix).normalize();
      o.addScaledVector(d, 0.02);
      d.negate();
      const box = new THREE.Box3().setFromPoints([o, a.copy(o).addScaledVector(d, 1)]).expandByScalar(1e-3);
      union.union(box);
      casts.push({ o, d, box, local: new THREE.Box3(), tri: [], face: [] });
    }
    for (const s of solids) {
      if (!s.geometry.boundingBox) s.geometry.computeBoundingBox();
      if (!other.copy(s.geometry.boundingBox!).applyMatrix4(s.matrixWorld).intersectsBox(union)) continue;
      const sg = s.geometry;
      const sp = sg.getAttribute("position");
      if (!sp) continue;
      const idx = sg.index;
      inv.copy(s.matrixWorld).invert();
      localUnion.copy(union).applyMatrix4(inv);
      const mine = casts.filter((k) => k.local.copy(k.box).applyMatrix4(inv).intersectsBox(localUnion));
      const { min, max } = localUnion;
      const e = s.matrixWorld.elements;
      const mats = s.material;
      const drawEnd = Math.min(idx ? idx.count : sp.count, sg.drawRange.start + sg.drawRange.count);
      const ranges =
        Array.isArray(mats) && sg.groups.length
          ? sg.groups.map((gr) => ({ start: Math.max(gr.start, sg.drawRange.start), end: Math.min(gr.start + gr.count, drawEnd), f: faceOf(mats[gr.materialIndex ?? 0]) }))
          : [{ start: sg.drawRange.start, end: drawEnd, f: faceOf(Array.isArray(mats) ? mats[0] : mats) }];
      for (const r of ranges) {
        if (r.f < 0) continue;
        let since = 0;
        for (let i = r.start; i + 2 < r.end; i += 3) {
          if (++since === 4096) {
            since = 0;
            await yieldIfDue();
          }
          scanned++;
          const i0 = idx ? idx.getX(i) : i;
          const i1 = idx ? idx.getX(i + 1) : i + 1;
          const i2 = idx ? idx.getX(i + 2) : i + 2;
          const x0 = sp.getX(i0);
          const x1 = sp.getX(i1);
          const x2 = sp.getX(i2);
          const xl = Math.min(x0, x1, x2);
          const xh = Math.max(x0, x1, x2);
          if (xh < min.x || xl > max.x) continue;
          const z0 = sp.getZ(i0);
          const z1 = sp.getZ(i1);
          const z2 = sp.getZ(i2);
          const zl = Math.min(z0, z1, z2);
          const zh = Math.max(z0, z1, z2);
          if (zh < min.z || zl > max.z) continue;
          const y0 = sp.getY(i0);
          const y1 = sp.getY(i1);
          const y2 = sp.getY(i2);
          const yl = Math.min(y0, y1, y2);
          const yh = Math.max(y0, y1, y2);
          if (yh < min.y || yl > max.y) continue;
          for (const k of mine) {
            const lb = k.local;
            if (xh < lb.min.x || xl > lb.max.x || yh < lb.min.y || yl > lb.max.y || zh < lb.min.z || zl > lb.max.z) continue;
            gathered++;
            k.face.push(r.f);
            k.tri.push(
              e[0] * x0 + e[4] * y0 + e[8] * z0 + e[12],
              e[1] * x0 + e[5] * y0 + e[9] * z0 + e[13],
              e[2] * x0 + e[6] * y0 + e[10] * z0 + e[14],
              e[0] * x1 + e[4] * y1 + e[8] * z1 + e[12],
              e[1] * x1 + e[5] * y1 + e[9] * z1 + e[13],
              e[2] * x1 + e[6] * y1 + e[10] * z1 + e[14],
              e[0] * x2 + e[4] * y2 + e[8] * z2 + e[12],
              e[1] * x2 + e[5] * y2 + e[9] * z2 + e[13],
              e[2] * x2 + e[6] * y2 + e[10] * z2 + e[14],
            );
          }
        }
      }
    }
    const offs: number[] = [];
    for (const k of casts) {
      if (offs.length >= samples) break;
      ray.set(k.o, k.d);
      let best = Infinity;
      for (let t = 0; t < k.face.length; t++) {
        a.fromArray(k.tri, t * 9);
        b.fromArray(k.tri, t * 9 + 3);
        c.fromArray(k.tri, t * 9 + 6);
        // As three's Mesh.raycast: a back-side material is hit from behind.
        const f = k.face[t];
        const hit = f === 1 ? ray.intersectTriangle(c, b, a, true, at) : ray.intersectTriangle(a, b, c, f === 0, at);
        if (!hit) continue;
        const d = k.o.distanceTo(at);
        if (d <= 1 && d < best) best = d;
      }
      if (best < Infinity) offs.push(best - 0.02);
    }
    if (offs.length < Math.max(3, Math.ceil(samples * 0.6))) continue;
    offs.sort((x, y) => x - y);
    const median = offs[offs.length >> 1];
    const agree = offs.filter((x) => Math.abs(x - median) < 0.05).length;
    if (median < 0.03 || median > 0.8 || agree < offs.length * 0.6) continue;
    const k = median - OVERLAY_GAP_M;
    for (let i = 0; i < p.count; i++) {
      const nx = n.getX(i);
      const ny = n.getY(i);
      const nz = n.getZ(i);
      const l = Math.hypot(nx, ny, nz) || 1;
      p.setXYZ(i, p.getX(i) - (nx / l) * k, p.getY(i) - (ny / l) * k, p.getZ(i) - (nz / l) * k);
    }
    p.needsUpdate = true;
    g.computeBoundingBox();
    g.computeBoundingSphere();
    g.userData.overlaySnapped = true;
    moved++;
  }
  busy += performance.now() - slice;
  if (SCENE_PERF) console.info(`[perf] overlay snap: ${overlays.length} sheets, ${solids.length} solids, ${scanned} triangles scanned, ${gathered} gathered, ${busy.toFixed(0)} ms of work`);
  return moved;
}

function settleOverlays(root: ThreeNS.Object3D) {
  root.traverse((o) => {
    const mesh = o as ThreeNS.Mesh;
    if (!mesh.isMesh) return;
    const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as ThreeNS.Material[];
    if (!mats.some((m) => (m?.userData as { overlay?: boolean } | undefined)?.overlay)) return;
    const g = mesh.geometry;
    const p = g.getAttribute("position");
    const n = g.getAttribute("normal");
    if (!p || !n || g.userData.vnSettled) return;
    g.userData.vnSettled = true;
    for (let i = 0; i < p.count; i++) {
      const nx = n.getX(i);
      const ny = n.getY(i);
      const nz = n.getZ(i);
      const k = OLD_OVERLAY_LIFT_M / (Math.hypot(nx, ny, nz) || 1);
      p.setXYZ(i, p.getX(i) - nx * k, p.getY(i) - ny * k, p.getZ(i) - nz * k);
    }
    p.needsUpdate = true;
    g.computeBoundingBox();
    g.computeBoundingSphere();
  });
}
