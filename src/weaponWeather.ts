/**
 * CS2's WEATHER ON A WEAPON — rain, ported from the game's own weapon shader.
 *
 * csgo_weapon.vfx shades rain and frost itself, AFTER the paint compositor:
 * csgo_customweapon (the compositor) has neither, so a wet weapon is the
 * finished paint seen through water, not a different paint. What follows is
 * the RAIN half of `main()` in the decompiled pixel shader
 * (SteamTracking/GameTracking-CS2 game/csgo/shaders_vulkan_dir/shaders/vfx/
 * csgo_weapon.slang, from line 1009), constants exact, adapted to three's
 * MeshStandardMaterial:
 *
 *   1. One sample of the engine's droplet sheet (materials/dev/water_droplets:
 *      .xy a droplet normal, .z each droplet's random phase, .w its mask) at
 *      UV0 × 2.5 — × 3 more where the surface has few UVs per inch.
 *   2. `vis`: whether a droplet is there at this moment. Each one appears,
 *      then fades over a quarter of its cycle; the cycle is
 *      g_flRainExposureLocalTimer × 0.1 × _m13², offset by its phase and by the
 *      object-space position along the barrel. No droplets on undersides — the
 *      world normal's up component gates them (Source Z is three's Y).
 *   3. REFRACTION: every material texture (colour, rough/metal, normal, AO) is
 *      sampled at uv + n2 × −0.02 × vis × mask — the paint seen through the
 *      droplet.
 *   4. The wet look: albedo toward pow(albedo, 1.6) × 0.6, roughness toward
 *      0.1 weighted by AO, a SECOND normal for specular (the droplet, and the
 *      normal map's detail amplified up to 2.5×), and an inverted quarter of
 *      the droplet in the diffuse normal.
 *   5. LIGHTING WITH TWO NORMALS: CS2's GGX takes H, V and the reflection from
 *      the specular normal and N·L from the diffuse one; the sun's diffuse term
 *      gets a droplet wrap. three's BRDF has one normal, so RE_Direct is
 *      replaced and the IBL lookup is pointed at the specular normal.
 *
 * WHAT IS NOT CS2's: the droplet tangent frame is built from screen-space
 * derivatives of UV0 (T = +u, B = +v — the frame CS2's MikkTSpace tangents
 * give a DirectX-UV mesh), because the viewer's baked weapons carry no tangents
 * (bakePose drops them, see there). The droplet texture is in that same
 * convention, so it is applied directly rather than through the material's
 * normalScale. And the per-view constants the game sets from C++ (_m13 rain
 * intensity, _m14 wetness scale) are unknown, so they are knobs here.
 *
 * FROST is the other half of the same `main()` (csgo_weapon.slang 1336-1491,
 * its light 1555 and 2236-2246), ported the same way and run after the rain,
 * on what the rain left (the refracted UV, the wet roughness, the normal with
 * the droplet in it), the order the game runs them in:
 *
 *   1. Two samples of the engine's frost sheet (materials/dev/frost: .xy a
 *      crystal normal, .z height/density, .w a second density for rough
 *      surfaces), tiled about once per 4 inches whatever the UV density —
 *      a whole power of two of UV0 — one of them at 1/8 that rate (.z only),
 *      the other turned 37° and pushed by a hundredth of an inch of parallax.
 *   2. COVERAGE: frost grows first where the normal map is busy and the
 *      surface faces up in the model, never in occluded crevices (AO^16), and
 *      on rough surfaces sooner than on smooth ones, then spreads with
 *      g_vFrostState.x (`frostCur`) — near-full at about 2.2 — through the
 *      sheet's density, so it advances as crystals rather than a fade.
 *   3. CONTRAST: more frost where the paint itself is busy — the colour map's
 *      luminance against a blurred read of it (two mip levels up, at least a
 *      64-texel level), so it settles on edges, print and scratches.
 *   4. THE LOOK: the diffuse goes to rgb(0.8, 0.86, 0.92) under the frost, the
 *      F0 toward 0.02, the roughness toward 0.4 (0.12 glazed), the normal tilts
 *      to the crystals, and the frost's height bumps the normal (the surface
 *      gradient of a 0.01-0.05 inch layer).
 *   5. LIGHT THROUGH IT, for the sun only (here: the directional lamps): a
 *      wrap past the terminator tinted (0.5, 0.75, 1), shaped by a
 *      Henyey-Greenstein lobe with g = 0.6 so a backlit frost glows, and the
 *      ambient in its crevices pulled toward blue.
 *
 * The steady state of an inspected weapon: frostCur = frostMax (no melt,
 * so none of the receding, melt-water or heat-source machinery runs),
 * g_vFrostState.w — the glaze — a knob. See FROST_DEFAULTS.
 *
 * WHAT FROST APPROXIMATES — besides the rain's own (the tangent frame): CS2
 * bumps with dFdxFine/dFdyFine, WebGL2 only has dFdx/dFdy (coarse on some
 * GPUs: the bump steps in 2×2 blocks there); three's BRDF has no separate
 * "ambient" for the crevice tint, so it is applied to three's indirect diffuse
 * (env + ambient + hemisphere) after AO, divided out of the frosted albedo;
 * "the sun" is every directional light, since three does not know which lamp
 * is the sun; the IBL's metallic F0 is three's (material.diffuseColor), moved
 * toward 0.02 the same way. And the frost sheet itself is a procedural
 * stand-in until the extraction step decodes the game's (proceduralFrost).
 *
 * Wet twins, not patched originals: a weapon's materials can be shared with
 * the parsed-GLB cache (an unpainted weapon) and with every other viewer of
 * it, and their compiled programs are what every other preset draws with. So
 * weather swaps each mesh to a private clone that compiles to its own program,
 * and clear weather swaps it back — the dry weapon is never recompiled and
 * never changes. One twin carries both: rain and frost are each switched by
 * their own uniform (uRainWet, uFrostAmount), so either, both or neither run
 * in one program and a preset switch recompiles nothing.
 */
import type * as ThreeNS from "three";
import { getAssetOrigin, withAssetVersion } from "./api";
import { loadRawPngTexture } from "./rawPng";

type Three = typeof ThreeNS;

/** The rain's per-view state, as uniforms — one set per viewer, shared by
 *  reference by every wet material in it, so a frame's update is a few writes. */
export interface RainUniforms {
  [name: string]: { value: unknown };
  /** g_flRainExposureToSkyWetness × _m14 — the shader's `wet`. 0 = dry. */
  uRainWet: { value: number };
  /** _m14, the global wetness scale. Also the `vis` ramp's denominator. */
  uRainScale: { value: number };
  /** _m13, global rain intensity; the cycle runs at its square. */
  uRainSpeed: { value: number };
  /** g_flRainExposureLocalTimer, seconds. */
  uRainTimer: { value: number };
  /** materials/dev/water_droplets, linear. */
  uRainDrops: { value: ThreeNS.Texture | null };
  /** _m28: viewer world → scene world, metres (three axes). */
  uRainOrigin: { value: ThreeNS.Vector3 };
  /** The scene's up, in viewer world. The inspect turn rotates the ROOM about
   *  the weapon here (see applyInspect), so "up" turns with it. */
  uRainUp: { value: ThreeNS.Vector3 };
  /** THE GLINT — not the game's: one more lamp, specular only and mostly on
   *  the droplets, so they read in a dim scene (RAIN_GLINT). Its strength;
   *  0 turns it off. */
  uRainGlint: { value: number };
  /** Toward the glint lamp, in VIEW space: it stands over the viewer's
   *  shoulder, so the droplets catch it from wherever the weapon is turned. */
  uRainGlintDir: { value: ThreeNS.Vector3 };
}

/**
 * Defaults for a scene with rain in it. `wet` 1 is a weapon that has been out
 * in it long enough to soak (the exposure ramps to 1 in game) on a map whose
 * wetness coverage is 1 (`envwetnesscoverage`, info_map_parameters). `speed`
 * is _m13, read as the map's `envrainstrength` — an inference (the constant
 * is set from C++), 0.19 being de_ancient_night_vanity's, the one rain map so
 * far; a loaded scene supplies its own.
 */
export const RAIN_DEFAULTS = { wet: 1, scale: 1, speed: 0.19, glint: 1.5 };

/** The frost's state, as uniforms — beside RainUniforms, same sharing. */
export interface FrostUniforms {
  [name: string]: { value: unknown };
  /** g_vFrostState.x = .y (frostCur = frostMax: the steady state). 0 = no frost. */
  uFrostAmount: { value: number };
  /** g_vFrostState.w: 0 crystalline, 1 glazed (smoother, less of it on smooth paint). */
  uFrostGlaze: { value: number };
  /** materials/dev/frost, linear. */
  uFrostTex: { value: ThreeNS.Texture | null };
}

export type WeatherUniforms = RainUniforms & FrostUniforms;

/**
 * Defaults for a frosted weapon. `amount` is frostCur in the game's own units
 * (set from C++; the range is not known): coverage is near-full at about
 * FROST_FULL, and below it frost holds to edges, print and the upper faces —
 * 1.6 shows both, the paint still readable through it. `glaze` 0 is
 * crystalline frost, not ice.
 */
export const FROST_DEFAULTS = { amount: 1.6, glaze: 0 };
/** frostCur at which the shader's coverage is near-full (see the spec). A map
 *  parameter in 0..1 is read as a fraction of this (vanityScene readFrost). */
export const FROST_FULL = 2.2;

export function createRainUniforms(THREE: Three): RainUniforms {
  return {
    uRainWet: { value: 0 },
    uRainScale: { value: RAIN_DEFAULTS.scale },
    uRainSpeed: { value: RAIN_DEFAULTS.speed },
    uRainTimer: { value: 0 },
    uRainDrops: { value: null },
    uRainOrigin: { value: new THREE.Vector3() },
    uRainUp: { value: new THREE.Vector3(0, 1, 0) },
    uRainGlint: { value: RAIN_DEFAULTS.glint },
    // Up and a little right of the eye, leaning in from behind it.
    uRainGlintDir: { value: new THREE.Vector3(0.35, 0.65, 0.68).normalize() },
  };
}

// ---- The droplet sheet ---------------------------------------------------------

let dropletTex: Promise<ThreeNS.Texture> | null = null;

/**
 * materials/dev/water_droplets, as the weather-assets extraction step wrote
 * it (models/weather/water_droplets.png). DATA, not colour: linear and
 * repeating. ONE LEVEL, NO MIPMAPS — the game's own texture is 256² RGBA8888
 * with VTEX_FLAG_NO_LOD and a single mip (its DATA block in
 * models/weather.json), so the shader always reads it sharp; that is kept.
 * Its RGB matters under zero alpha — the phase and the normal are read where
 * the mask is 0 — so it goes through rawPng's loader on browsers that empty
 * those texels. An instance that has not run the step gets a procedural
 * stand-in (proceduralDroplets) rather than no rain.
 */
export function loadDropletTexture(THREE: Three): Promise<ThreeNS.Texture> {
  return (dropletTex ??= (async () => {
    const url = withAssetVersion(`${getAssetOrigin()}/models/weather/water_droplets.png`);
    let t: ThreeNS.Texture | null = null;
    try {
      t = (await loadRawPngTexture(THREE, url)) ?? (await new THREE.TextureLoader().loadAsync(url));
    } catch {
      t = null;
    }
    if (!t) {
      console.warn("[weather] models/weather/water_droplets.png missing — using the procedural stand-in");
      t = proceduralDroplets(THREE);
    }
    t.colorSpace = THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.flipY = false;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  })());
}

/**
 * A STAND-IN for water_droplets, for an instance without the real one. Same
 * channel layout so the shader cannot tell: round droplets with a dome normal
 * in .xy (stored the way the game's is: n2 = xy×2−1 with y negated, in a
 * +u/+v frame), a random phase per droplet in .z, the droplet in .w. Tiles.
 * It is not the game's sheet — sizes and density are guessed.
 */
export function proceduralDroplets(THREE: Three): ThreeNS.Texture {
  const N = 256;
  const data = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    data[i * 4] = 128;
    data[i * 4 + 1] = 128;
    data[i * 4 + 2] = 0;
    data[i * 4 + 3] = 0;
  }
  // A fixed seed: every load is the same sheet.
  let s = 0x2f6b1a3d;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (let k = 0; k < 420; k++) {
    const cx = rnd() * N;
    const cy = rnd() * N;
    const r = 1.5 + Math.pow(rnd(), 2.2) * 7;
    const phase = Math.floor(rnd() * 255);
    for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) {
      for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
        const dx = (x + 0.5 - cx) / r;
        const dy = (y + 0.5 - cy) / r;
        const d2 = dx * dx + dy * dy;
        if (d2 > 1) continue;
        const px = ((x % N) + N) % N;
        const py = ((y % N) + N) % N;
        const o = (py * N + px) * 4;
        // A droplet already there keeps its texels: no overlapping domes.
        if (data[o + 3] > 0) continue;
        // Dome normal in (+u, +v); stored with y negated like the game's.
        const nx = dx * 0.85;
        const ny = dy * 0.85;
        data[o] = Math.round((nx * 0.5 + 0.5) * 255);
        data[o + 1] = Math.round((0.5 - ny * 0.5) * 255);
        data[o + 2] = phase;
        data[o + 3] = Math.round(Math.min(1, (1 - Math.sqrt(d2)) * 4) * 255);
      }
    }
  }
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

// ---- The frost sheet -------------------------------------------------------------

let frostTex: Promise<ThreeNS.Texture> | null = null;

/** What the weather-assets step says about the frost sheet (models/weather.json). */
interface FrostEntry {
  /** Mount-relative path, e.g. models/weather/frost.png — or .exr, whatever the CLI wrote. */
  path: string | null;
  /** The step tried and the CLI could not decode it (`frost_error`). */
  failed: boolean;
  /** The game's own mip count (`NumMipLevels` in `frost_info`), when known. */
  mips: number | null;
}

async function frostEntry(): Promise<FrostEntry> {
  try {
    const r = await fetch(withAssetVersion(`${getAssetOrigin()}/models/weather.json`));
    if (!r.ok) return { path: null, failed: false, mips: null };
    const j = (await r.json()) as Record<string, unknown>;
    const info = typeof j.frost_info === "string" ? j.frost_info : "";
    const mips = /NumMipLevels\s*=\s*(\d+)/.exec(info);
    return {
      path: typeof j.frost === "string" ? j.frost : null,
      failed: typeof j.frost_error === "string",
      mips: mips ? Number(mips[1]) : null,
    };
  } catch {
    return { path: null, failed: false, mips: null };
  }
}

/**
 * An EXR (the CLI writes one for a float-format texture) as RGBA8: the sheet
 * is normals and densities, well inside 8 bits, and an 8-bit texture can
 * build its mips on every WebGL2 (a half-float one needs a renderable-float
 * extension WebKit does not promise). A signed sheet (normals below 0 in .xy)
 * is re-packed ×0.5+0.5, the layout the shader decodes. Rows as EXRLoader
 * hands them: the same way up as a PNG with flipY off (see paintComposite's
 * loadExr for that measurement).
 */
async function loadExrAsRgba8(THREE: Three, url: string): Promise<ThreeNS.Texture | null> {
  const { EXRLoader } = await import("three/examples/jsm/loaders/EXRLoader.js");
  const src = await new EXRLoader().setDataType(THREE.FloatType).loadAsync(url);
  const img = src.image as { width: number; height: number; data: Float32Array };
  src.dispose();
  const { width: w, height: h, data } = img;
  if (!w || !h || !data) return null;
  const ch = data.length / (w * h);
  let signed = false;
  for (let i = 0; i < w * h && !signed; i++) signed = data[i * ch] < -0.02 || (ch > 1 && data[i * ch + 1] < -0.02);
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    for (let c = 0; c < 4; c++) {
      let v = c < ch ? data[i * ch + c] : 1;
      if (signed && c < 2) v = v * 0.5 + 0.5;
      out[i * 4 + c] = Math.round(Math.min(1, Math.max(0, v)) * 255);
    }
  }
  return new THREE.DataTexture(out, w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
}

/**
 * materials/dev/frost, where the weather-assets step put it: weather.json's
 * `frost` (any format the CLI chose — PNG, or EXR for a float texture), else
 * models/weather/frost.png. DATA, linear and repeating. Mipmapped and
 * anisotropic like the game's sampler (g_sAniso, read with explicit
 * gradients), unless the game's own texture has a single level
 * (`NumMipLevels = 1` in `frost_info`), which is then kept, as the droplets'
 * is. A mount whose step could not decode it (`frost_error`), or has not run,
 * gets the procedural stand-in — frost now, the real sheet once it is there.
 */
export function loadFrostTexture(THREE: Three): Promise<ThreeNS.Texture> {
  return (frostTex ??= (async () => {
    const entry = await frostEntry();
    let t: ThreeNS.Texture | null = null;
    // A failure the step recorded is not worth a 404 on every page.
    if (entry.path || !entry.failed) {
      const path = (entry.path ?? "models/weather/frost.png").replace(/^\/+/, "");
      const url = withAssetVersion(`${getAssetOrigin()}/${path}`);
      try {
        if (/\.exr$/i.test(path)) t = await loadExrAsRgba8(THREE, url);
        else t = (await loadRawPngTexture(THREE, url)) ?? (await new THREE.TextureLoader().loadAsync(url));
      } catch {
        t = null;
      }
    }
    const real = !!t;
    if (!t) {
      console.info("[weather] no decoded materials/dev/frost on this mount — using the procedural stand-in");
      t = proceduralFrost(THREE);
    }
    t.colorSpace = THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.flipY = false;
    t.magFilter = THREE.LinearFilter;
    const oneLevel = real && entry.mips === 1;
    t.minFilter = oneLevel ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = !oneLevel;
    // three clamps it to what the GPU offers.
    t.anisotropy = 8;
    t.needsUpdate = true;
    return t;
  })());
}

/**
 * A STAND-IN for materials/dev/frost, until the extraction step decodes the
 * game's. The channel layout the shader reads, so swapping in the real sheet
 * changes nothing else: .xy a crystal normal (×0.5+0.5, in the sheet's own
 * frame — the shader turns it 37°), .z height/density, .w a second density.
 * It tiles. What is in it is guessed, not the game's: fern-like needles (a
 * spine with branches at ±60°, as hoar frost grows) over flat plate
 * crystals with a random tilt each, on a cloudy density so the frost
 * advances in patches.
 */
export function proceduralFrost(THREE: Three): ThreeNS.Texture {
  const N = 256;
  const wrap = (v: number) => ((v % N) + N) % N;
  let s = 0x6a09e667;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);

  // Tiling value noise, `cells` lattice cells across the sheet.
  const lattice = (cells: number) => {
    const g = new Float32Array(cells * cells);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    return (x: number, y: number) => {
      const fx = (x / N) * cells;
      const fy = (y / N) * cells;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const tx = fx - x0;
      const ty = fy - y0;
      const sx = tx * tx * (3 - 2 * tx);
      const sy = ty * ty * (3 - 2 * ty);
      const at = (i: number, j: number) => g[(((j % cells) + cells) % cells) * cells + (((i % cells) + cells) % cells)];
      const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
      const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
      return a + (b - a) * sy;
    };
  };
  const octaves = [lattice(4), lattice(8), lattice(16), lattice(32)];
  const fbm = (x: number, y: number) => (octaves[0](x, y) * 8 + octaves[1](x, y) * 4 + octaves[2](x, y) * 2 + octaves[3](x, y)) / 15;
  const grainA = lattice(64);
  const grainB = lattice(128);

  // Plate crystals: small facets (a jittered 64x64 grid, so a sixteenth of
  // an inch at the shader's ~4-inch tile), each tilted its own way — grain
  // that glints, not a mosaic.
  const G = 64;
  const CELL = N / G;
  const cells = Array.from({ length: G * G }, (_, i) => {
    const a = rnd() * Math.PI * 2;
    const m = 0.08 + rnd() * 0.3;
    return { x: ((i % G) + 0.15 + rnd() * 0.7) * CELL, y: (Math.floor(i / G) + 0.15 + rnd() * 0.7) * CELL, nx: Math.cos(a) * m, ny: Math.sin(a) * m, d: rnd() };
  });

  // Needles, drawn into a height field (finite differences give their normal).
  const H = new Float32Array(N * N);
  const needle = (x0: number, y0: number, ang: number, len: number, w: number, amp: number) => {
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const x1 = x0 + dx * len;
    const y1 = y0 + dy * len;
    const lo = [Math.floor(Math.min(x0, x1) - w - 1), Math.floor(Math.min(y0, y1) - w - 1)];
    const hi = [Math.ceil(Math.max(x0, x1) + w + 1), Math.ceil(Math.max(y0, y1) + w + 1)];
    for (let y = lo[1]; y <= hi[1]; y++) {
      for (let x = lo[0]; x <= hi[0]; x++) {
        const px = x + 0.5 - x0;
        const py = y + 0.5 - y0;
        const t = Math.max(0, Math.min(len, px * dx + py * dy));
        const d = Math.hypot(px - dx * t, py - dy * t);
        if (d >= w) continue;
        // A ridge, thinning toward the tip.
        const taper = 1 - (t / len) * 0.6;
        const h = amp * taper * (1 - d / w) ** 1.5;
        const o = wrap(y) * N + wrap(x);
        if (h > H[o]) H[o] = h;
      }
    }
  };
  for (let k = 0; k < 150; k++) {
    const x0 = rnd() * N;
    const y0 = rnd() * N;
    const ang = rnd() * Math.PI * 2;
    const len = 8 + rnd() * 26;
    const w = 0.9 + rnd() * 0.5;
    needle(x0, y0, ang, len, w, 0.6 + rnd() * 0.4);
    // Branches off the spine, both sides, shorter toward the tip.
    for (let t = 3 + rnd() * 2; t < len - 2; t += 3 + rnd() * 2) {
      const bx = x0 + Math.cos(ang) * t;
      const by = y0 + Math.sin(ang) * t;
      const bl = (len - t) * (0.25 + rnd() * 0.2);
      for (const side of [-1, 1]) if (rnd() < 0.8) needle(bx, by, ang + side * (Math.PI / 3), bl, w * 0.8, 0.5);
    }
  }

  const data = new Uint8Array(N * N * 4);
  const pack = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      // Nearest facet: its own grid cell and the eight round it, wrapped.
      let best = Infinity;
      let cell = cells[0];
      const gx0 = Math.floor(x / CELL);
      const gy0 = Math.floor(y / CELL);
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const c = cells[(((gy0 + j) % G) + G) % G * G + ((((gx0 + i) % G) + G) % G)];
          const ddx = Math.abs(x + 0.5 - c.x);
          const ddy = Math.abs(y + 0.5 - c.y);
          const d = Math.min(ddx, N - ddx) ** 2 + Math.min(ddy, N - ddy) ** 2;
          if (d < best) {
            best = d;
            cell = c;
          }
        }
      }
      const o = y * N + x;
      const h = H[o];
      // The needles' slope (Sobel-ish, wrapped), their normal over the plate's.
      const gx = (H[y * N + wrap(x + 1)] - H[y * N + wrap(x - 1)]) * 0.5;
      const gy = (H[wrap(y + 1) * N + x] - H[wrap(y - 1) * N + x]) * 0.5;
      let nx = cell.nx * (1 - h) - gx * 1.6;
      let ny = cell.ny * (1 - h) - gy * 1.6;
      const len = Math.hypot(nx, ny);
      if (len > 0.9) {
        nx *= 0.9 / len;
        ny *= 0.9 / len;
      }
      const cloud = fbm(x, y);
      const grain = grainA(x, y) * 0.6 + grainB(x, y) * 0.4;
      data[o * 4] = pack(nx * 0.5 + 0.5);
      data[o * 4 + 1] = pack(ny * 0.5 + 0.5);
      // Height/density: the cloud, raised along the needles.
      data[o * 4 + 2] = pack(0.15 + cloud * 0.6 + h * 0.4);
      // The second density (rough surfaces): granular — the plates and the grain.
      data[o * 4 + 3] = pack(0.2 + cell.d * 0.35 + grain * 0.35 + h * 0.3);
    }
  }
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

// ---- The shader patch ----------------------------------------------------------

const RAIN_VERTEX_PARS = /* glsl */ `
varying vec3 vRainWP;
varying vec2 vRainUv;
varying float vRainObjX;
varying vec3 vFrostObjN;
`;

const RAIN_VERTEX = /* glsl */ `
{
  vec4 rainP = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    rainP = batchingMatrix * rainP;
  #endif
  #ifdef USE_INSTANCING
    rainP = instanceMatrix * rainP;
  #endif
  vRainWP = ( modelMatrix * rainP ).xyz;
  // UV0, the set the game samples the droplets with (input_4).
  vRainUv = uv;
  // input_0.x: object-space x in Source units. The model GLBs keep the
  // game's inch-valued, Z-up vertex data under a root node that carries the
  // metre/axis conversion (scripts/glb-source-space.mjs), so this IS it.
  vRainObjX = position.x;
  // input_1: the object-space normal, raw (the frost favours faces whose
  // Source Z points up in the model).
  vFrostObjN = normal;
}
`;

const RAIN_FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uRainDrops;
uniform float uRainWet, uRainScale, uRainSpeed, uRainTimer;
uniform vec3 uRainOrigin, uRainUp;
uniform float uRainGlint;
uniform vec3 uRainGlintDir;
varying vec3 vRainWP;
varying vec2 vRainUv;
varying float vRainObjX;

// Set in main(), read by the lighting below — the game's _13998/_16305/...
vec2 rainOfs;
vec2 rainN2;
float rainVis;
float rainMask;
float rainPhase;
// The specular normal (_17115) and the droplet wrap (_13694).
vec3 rainSpecN;
float rainDropWrap;

uniform sampler2D uFrostTex;
uniform float uFrostAmount, uFrostGlaze;
varying vec3 vFrostObjN;
// Set in main(), read by the lighting: the frost amount (_13876), its light
// through it (_10451), the raw AO it was built with, and whether the lamp
// being added is a sun (only the sun scatters through the frost).
float frostAmt;
float frostSss;
float frostAo;
float frostSun;

// The sheet's 37° frame (csgo_weapon.slang 1405-1406): UVs go in turned one
// way (GLSL's v * M), the crystal normal comes out turned back (M * n).
vec2 frostRot( vec2 v ) { return vec2( 0.798636 * v.x - 0.601815 * v.y, 0.601815 * v.x + 0.798636 * v.y ); }
vec2 frostRotBack( vec2 n ) { return vec2( 0.798636 * n.x + 0.601815 * n.y, - 0.601815 * n.x + 0.798636 * n.y ); }

/** A +u/+v tangent frame from screen derivatives (see the module header). */
mat3 rainFrame( vec3 eyePos, vec3 N, vec2 uv ) {
  vec3 q0 = dFdx( eyePos );
  vec3 q1 = dFdy( eyePos );
  vec2 st0 = dFdx( uv );
  vec2 st1 = dFdy( uv );
  vec3 q1perp = cross( q1, N );
  vec3 q0perp = cross( N, q0 );
  vec3 T = q1perp * st0.x + q0perp * st1.x;
  vec3 B = q1perp * st0.y + q0perp * st1.y;
  float lt = dot( T, T );
  float lb = dot( B, B );
  T = lt > 0.0 ? T * inversesqrt( lt ) : vec3( 0.0 );
  B = lb > 0.0 ? B * inversesqrt( lb ) : vec3( 0.0 );
  return mat3( T, B, N );
}
`;

/** After lights_physical_pars_fragment: the two-normal direct light. */
const RAIN_LIGHTING = /* glsl */ `
// GGX with CS2's split: H, N.V and N.H from the specular normal; N.L is the
// diffuse normal's, passed in.
vec3 BRDF_GGX_Rain( const in vec3 lightDir, const in vec3 viewDir, const in vec3 specN, const in float dotNL, const in PhysicalMaterial material ) {
  vec3 f0 = material.specularColorBlended;
  float f90 = material.specularF90;
  float alpha = pow2( material.roughness );
  vec3 halfDir = normalize( lightDir + viewDir );
  float dotNV = saturate( dot( specN, viewDir ) );
  float dotNH = saturate( dot( specN, halfDir ) );
  float dotVH = saturate( dot( viewDir, halfDir ) );
  vec3 F = F_Schlick( f0, f90, dotVH );
  float V = V_GGX_SmithCorrelated( alpha, dotNL, dotNV );
  float D = D_GGX( alpha, dotNH );
  return F * ( V * D );
}

void RE_Direct_Rain( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  vec3 L = directLight.direction;
  float dotNL = saturate( dot( geometryNormal, L ) );
  vec3 irradiance = dotNL * directLight.color;
  #ifdef USE_CLEARCOAT
    float dotNLcc = saturate( dot( geometryClearcoatNormal, L ) );
    clearcoatSpecularDirect += dotNLcc * directLight.color * BRDF_GGX_Clearcoat( L, geometryViewDir, geometryClearcoatNormal, material );
  #endif
  reflectedLight.directSpecular += irradiance * BRDF_GGX_Rain( L, geometryViewDir, rainSpecN, dotNL, material ) * material.multiScatteringCompensation;
  vec3 halfDir = normalize( L + geometryViewDir );
  vec3 F = F_Schlick( material.specularColor, material.specularF90, saturate( dot( geometryViewDir, halfDir ) ) );
  // The droplet wrap (csgo_weapon.slang 1726-1731): a lit droplet shows light
  // round its far side, the way a lens does.
  float diffNL = dotNL;
  if ( rainDropWrap > 0.0 ) {
    float a = dot( rainSpecN, L );
    float w = saturate( rainDropWrap );
    diffNL = mix( dotNL,
      ( ( 0.5 + dotNL * 0.5 ) + pow( 1.0 - saturate( a ), 4.0 ) ) * saturate( ( a + 0.2 ) * 4.0 )
        * saturate( mix( dot( geometryNormal + 10.0 * ( rainSpecN - geometryNormal ), L ), 1.0, w ) ),
      w );
  }
  vec3 diffTerm = vec3( diffNL );
  // THE FROST'S LIGHT (csgo_weapon.slang 2236-2241), the sun only: a wrap
  // 0.2 past the terminator, the part beyond plain N.L tinted (0.5, 0.75, 1),
  // shaped 30% by a Henyey-Greenstein lobe (g = 0.6, so 0.64 / (1.36 +
  // 1.2 V.L)^1.5 — strongest with the sun behind the frost) times the game's
  // cubic in N.L; it stands in for N.L by the frost's scattering amount.
  if ( frostSun > 0.5 && frostSss > 0.0 ) {
    float sNL = dot( geometryNormal, L );
    float nl = saturate( sNL );
    float wrapNL = saturate( ( sNL + 0.2 ) * 0.8333333 ) * 0.8333333;
    float phase = 0.64 * pow( 1.36 + 1.2 * dot( geometryViewDir, L ), -1.5 )
      * ( 1.3268 + nl * ( 2.138 + nl * ( 1.6777 + nl * ( -0.3617 ) ) ) );
    vec3 through = ( vec3( min( wrapNL, nl ) ) + vec3( 0.5, 0.75, 1.0 ) * max( wrapNL - nl, 0.0 ) ) * mix( 1.0, phase, 0.3 );
    diffTerm += frostSss * ( through - vec3( nl ) );
  }
  reflectedLight.directDiffuse += diffTerm * directLight.color * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Rain
`;

/**
 * After the lights: THE GLINT. Not in csgo_weapon — an extra lamp so the
 * droplets read in a moonlit scene (the user asked for one, 2026-12-04).
 * Specular only, through the same two-normal GGX as the scene's lamps, at full
 * strength on a droplet and a fifth of it on the wet film between them: the
 * weapon's own lighting (its diffuse, the paint) is left as it was.
 */
const RAIN_GLINT = /* glsl */ `
if ( uRainWet > 0.0 && uRainGlint > 0.0 ) {
  vec3 glintL = normalize( uRainGlintDir );
  float glintNL = saturate( dot( geometryNormal, glintL ) );
  float glintW = uRainGlint * mix( 0.2, 1.0, rainDropWrap );
  reflectedLight.directSpecular += vec3( 0.92, 0.96, 1.0 ) * ( glintNL * glintW )
    * BRDF_GGX_Rain( glintL, geometryViewDir, rainSpecN, glintNL, material ) * material.multiScatteringCompensation;
}
`;

/** Before the colour map is read: the droplet sample and the refraction offset
 *  (csgo_weapon.slang 1031-1067). */
const RAIN_BEGIN = /* glsl */ `
rainOfs = vec2( 0.0 );
rainN2 = vec2( 0.0 );
rainVis = 0.0;
rainMask = 0.0;
rainPhase = 0.0;
rainDropWrap = 0.0;
if ( uRainWet > 0.0 ) {
  // World position in Source inches (_10413 = input_2 + _m28).
  vec3 rainP = ( vRainWP + uRainOrigin ) * 39.37007874;
  vec2 dUV = vRainUv * 2.5;
  // Few UVs per square inch (a big, sparsely unwrapped surface): denser drops.
  float uvArea = length( cross( vec3( dFdx( vRainUv ), 0.0 ), vec3( dFdy( vRainUv ), 0.0 ) ) );
  float pArea = max( 1e-4, length( cross( dFdx( rainP ), dFdy( rainP ) ) ) );
  if ( uvArea / pArea < 0.002 ) dUV *= 3.0;
  // Source XY is three's (Z, X).
  vec4 drop = texture2D( uRainDrops, dUV + vec2( rainP.z, rainP.x ) * 1e-4 );
  rainN2 = drop.xy * 2.0 - 1.0;
  rainN2.y = - rainN2.y;
  rainMask = drop.w;
  rainPhase = drop.z + vRainObjX * 0.01;
  #ifndef FLAT_SHADED
    vec3 rainWN = inverseTransformDirection( normalize( vNormal ), viewMatrix );
  #else
    vec3 rainWN = uRainUp;
  #endif
  rainVis = saturate( ( ( uRainWet * 0.25 - fract( rainPhase + uRainTimer * 0.1 * uRainSpeed * uRainSpeed ) ) * 5.0 ) / ( uRainScale + 0.001 ) )
    * saturate( ( dot( rainWN, uRainUp ) + 0.75 ) * 4.0 );
  rainOfs = rainN2 * ( -0.02 ) * rainVis * rainMask;
}
`;

/** After the normal map: the wet material (csgo_weapon.slang 1163-1182). */
const RAIN_MATERIAL = /* glsl */ `
rainSpecN = normal;
if ( uRainWet > 0.0 ) {
  float rainRough = roughnessFactor;
  float rainAo = 1.0;
  #ifdef USE_AOMAP
    // Refracted like every other texture read here (REFRACTED_UVS).
    rainAo = texture2D( aoMap, vAoMapUv ).r;
  #endif
  float roughHigh = saturate( ( rainRough - 0.75 ) * 4.0 );
  float dropNz = sqrt( 1.0 - saturate( dot( rainN2, rainN2 ) ) );
  float wet01 = saturate( uRainWet );
  float darken = saturate( rainVis * rainMask + wet01 * 0.5 ) * ( roughHigh * 0.75 + 0.25 ) * wet01;
  float dropAmt = rainVis * saturate( 1.0 - roughHigh );
  float dropMasked = dropAmt * rainMask;
  diffuseColor.rgb = mix( diffuseColor.rgb, pow( max( diffuseColor.rgb, vec3( 0.0 ) ), vec3( 1.6 ) ) * 0.6, darken );
  roughnessFactor = mix( rainRough, 0.1, rainAo * saturate( dropMasked * 4.0
    + ( cos( ( rainPhase + uRainTimer * 0.2 ) * 6.283185 ) * 0.5 + 0.5 ) * wet01 * 0.2 + uRainWet * 0.4 ) );
  vec3 Nv = nonPerturbedNormal;
  mat3 rtbn = rainFrame( - vViewPosition, Nv, vRainUv );
  vec3 dropN = normalize( rtbn[0] * rainN2.x + rtbn[1] * rainN2.y + Nv * dropNz );
  // The normal map's detail amplified up to 2.5x, then the droplet over it.
  rainSpecN = normalize( mix( normalize( mix( Nv, normal, 1.0 + darken * 1.5 ) ), dropN, dropAmt ) );
  // A quarter of the droplet, mirrored, in the diffuse normal (the sign flip
  // against the specular one is the game's).
  vec3 dropInv = normalize( rtbn[0] * ( - rainN2.x ) + rtbn[1] * ( - rainN2.y ) + Nv * dropNz );
  normal = normalize( mix( normal, dropInv, dropAmt * 0.25 ) );
  rainDropWrap = saturate( dropMasked * 2.0 );
}
`;

/**
 * After the rain's material: THE FROST (csgo_weapon.slang 1336-1491), the
 * steady state — frostCur = frostMax = uFrostAmount, no melt water, no heat
 * source — so the receding branch, the wet film and the heat ring are all
 * zero and left out. Every reference to a material texture's UV in here is
 * refracted by REFRACTED_UVS like the rest of main(): `vMapUv` below IS the
 * droplet-refracted UV the game reads the colour map at (_23261).
 */
const FROST_MATERIAL = /* glsl */ `
frostAmt = 0.0;
frostSss = 0.0;
frostAo = 1.0;
frostSun = 0.0;
// A uniform branch, so the derivatives below stay defined.
if ( uFrostAmount > 0.0 ) {
  #ifdef USE_AOMAP
    frostAo = texture2D( aoMap, vAoMapUv ).r;
  #endif
  // UV0 through the droplet (_23261), and the position in Source inches —
  // only its derivatives are read, so view space serves (_9737).
  vec2 fUv = vRainUv + rainOfs;
  vec3 fP = - vViewPosition * 39.37007874;
  vec3 fPdx = dFdx( fP );
  vec3 fPdy = dFdy( fP );
  vec2 fUdx = dFdx( fUv );
  vec2 fUdy = dFdy( fUv );
  vec3 fV = isOrthographic ? vec3( 0.0, 0.0, 1.0 ) : normalize( vViewPosition );
  vec3 Nv = nonPerturbedNormal;
  // The normal so far: the map's, with the rain's droplet in it (_14786).
  vec3 Nm = normal;
  float rough2 = roughnessFactor;
  float rh = saturate( max( ( rough2 - 0.75 ) * 4.0, 0.0 ) );
  // UVs per inch, and the sheet's scale: a whole power of two of UV0 that
  // puts one tile on about 4 inches (_12353, _12407).
  float uvPerUnit = sqrt( abs( fUdx.x * fUdy.y - fUdx.y * fUdy.x ) / max( length( cross( fPdx, fPdy ) ), 1e-8 ) );
  float fScale = exp2( floor( log2( 0.25 / max( uvPerUnit, 1e-6 ) ) + 0.5 ) );
  float k8 = fScale * 0.125;
  float lo = textureGrad( uFrostTex, fUv * k8 + vec2( 0.37 ), fUdx * k8, fUdy * k8 ).z;
  float cur = uFrostAmount;
  float fmax = uFrostAmount;
  float glaze = uFrostGlaze;
  float gradK = fScale * exp2( -0.25 );
  mat3 ftbn = rainFrame( - vViewPosition, Nv, vRainUv );
  // A hundredth of an inch of parallax, in UV.
  vec2 par = vec2( dot( fV, ftbn[ 0 ] ), dot( fV, ftbn[ 1 ] ) ) / max( dot( fV, Nv ), 0.25 ) * ( -0.01 * uvPerUnit );
  vec4 f = textureGrad( uFrostTex, frostRot( ( fUv + par ) * fScale ), frostRot( fUdx * gradK ), frostRot( fUdy * gradK ) );
  vec2 fN = frostRotBack( f.xy * 2.0 - 1.0 );
  // Where frost takes (_10634 .. _12274).
  float ao = frostAo;
  float dev = saturate( length( Nm - Nv ) );
  float aoFlat = ao * ao * ( 1.0 - dev );
  float base = saturate( mix( 1.0, dev, 0.4 ) * pow( ao, 16.0 ) * mix( 1.0, saturate( normalize( vFrostObjN ).z ), 0.2 ) + 0.2 );
  float s = mix( saturate( mix( base, base * f.z, 0.6 ) + ( lo - 0.5 ) * 0.3 ),
                 saturate( base * mix( 1.0, lo, 0.2 ) * mix( 0.7, 1.0, aoFlat ) ), rh ) - 1.0;
  float tNow = s + cur * 0.46;
  float tMax = s + fmax * 0.46;
  float cov = saturate( tNow * mix( 8.0, 2.5, rh ) );
  cov = mix( cov, max( cov, saturate( tMax * 2.5 ) ), rh );
  float solid = saturate( tNow * 2.5 );
  // CONTRAST (_6721): the colour map's luminance here against a blur of it —
  // two mips up, and no sharper than the 64-texel level.
  float contrast = mix( 0.8, 1.0, metalnessFactor ) * 0.5;
  #ifdef USE_MAP
  {
    vec2 cSize = vec2( textureSize( map, 0 ) );
    vec2 mUdx = dFdx( vMapUv );
    vec2 mUdy = dFdy( vMapUv );
    float cLod = log2( max( max( length( mUdx * cSize ), length( mUdy * cSize ) ), 1e-6 ) );
    const vec3 LUM = vec3( 0.2125, 0.7154, 0.0721 );
    float lumBlur = dot( textureLod( map, vMapUv, max( log2( max( cSize.x, cSize.y ) * 0.015625 ), cLod + 2.0 ) ).rgb, LUM );
    float lumHere = dot( textureLod( map, vMapUv, cLod ).rgb, LUM );
    contrast += 1.8 * saturate( abs( lumBlur - lumHere ) / max( lumBlur, 0.001 ) * 2.0 );
  }
  #endif
  float dense = cov * contrast;
  // How much frost (_13876); melt = 0 in the steady state.
  float frost = saturate( cov
    * mix( mix( 0.02, 0.0, rh ), 1.0, max( solid * solid, mix( saturate( length( fN ) * 3.0 ), f.w, rh ) ) )
    * mix( 0.3, 2.7 * mix( 0.5, 1.0, aoFlat ), rh )
    * ( 0.75 + pow( 1.0 - saturate( dot( Nm, fV ) ), 3.0 ) )
    * mix( 1.0, saturate( f.w * 0.5 + 0.5 ), rh )
    * contrast
    * mix( 1.0, 0.35, glaze * ( 1.0 - rh ) ) );
  // Its thickness, in inches, bumps the normal (the surface gradient, _24600).
  float fh = frost * mix( 0.01, 0.05, rh );
  vec3 fR2 = cross( fPdy, Nm );
  float fDet = dot( fPdx, fR2 );
  vec3 Nb = normalize( Nm * abs( fDet ) - ( fR2 * dFdx( fh ) + cross( Nm, fPdx ) * dFdy( fh ) ) * sign( fDet ) );
  // The crystals tilt it, as far as the frost is dense (_17117).
  vec3 ft = normalize( vec3( fN, 1.0 ) );
  normal = normalize( mix( Nb, normalize( ftbn[ 0 ] * ft.x + ftbn[ 1 ] * ft.y + Nb * ft.z ), dense * ( 1.0 - rh * 0.9 ) ) );
  roughnessFactor = mix( rough2, mix( 0.4, 0.12, glaze ), dense * mix( 0.5, 1.0, solid ) );
  frostAmt = frost;
  frostSss = max( 0.0, frost * solid * 0.5 );
  // The specular normal is the frosted one, unless the rain set its own
  // (_17892: the rain's wins).
  if ( uRainWet <= 0.0 ) rainSpecN = normal;
}
`;

/** After the material's colours are split (lights_physical_fragment): the
 *  frost's albedo and F0 (_16308, _17116). */
const FROST_SURFACE = /* glsl */ `
if ( frostAmt > 0.0 ) {
  material.diffuseContribution = mix( material.diffuseContribution, vec3( 0.8, 0.86, 0.92 ), frostAmt );
  // F0 toward 0.02: the direct light's, and both halves three's IBL mixes by
  // metalness (the dielectric F0, and the metal's, which is diffuseColor).
  float fF0 = frostAmt * 0.6;
  material.specularColorBlended = mix( material.specularColorBlended, vec3( 0.02 ), fF0 );
  material.specularColor = mix( material.specularColor, vec3( 0.02 ), fF0 );
  material.diffuseColor = mix( material.diffuseColor, vec3( 0.02 ), fF0 );
}
`;

/** After the AO: the ambient in the frost's crevices goes blue (_9982). The
 *  game's ambient irradiance is three's indirect diffuse over the albedo. */
const FROST_AMBIENT = /* glsl */ `
if ( frostSss > 0.0 ) {
  vec3 fAlb = max( material.diffuseContribution, vec3( 1e-4 ) );
  vec3 amb = reflectedLight.indirectDiffuse / fAlb;
  vec3 cold = mix( pow( max( amb, vec3( 0.0 ) ), vec3( 1.4, 0.6, 0.45 ) ), amb, saturate( frostAo * 0.75 ) );
  reflectedLight.indirectDiffuse = mix( amb, cold, frostSss ) * fAlb;
}
`;

/** Every material texture's UV varying: sampled through the droplet. */
const REFRACTED_UVS = /\bv(Map|AlphaMap|RoughnessMap|MetalnessMap|NormalMap|AoMap|EmissiveMap)Uv\b/g;
/** The chunks that read material textures — expanded so their UVs can be
 *  offset. normal_fragment_begin is NOT among them: its derivative tangent
 *  frame must see the mesh's UVs, not the refracted ones (CS2's tangents are
 *  mesh attributes, untouched by the droplets). */
const TEXTURE_CHUNKS = [
  "map_fragment",
  "alphamap_fragment",
  "roughnessmap_fragment",
  "metalnessmap_fragment",
  "normal_fragment_maps",
  "emissivemap_fragment",
  "aomap_fragment",
];

function expand(THREE: Three, src: string, chunk: string, edit: (s: string) => string = (s) => s): string {
  const text = (THREE.ShaderChunk as Record<string, string>)[chunk];
  return src.replace(`#include <${chunk}>`, () => edit(text));
}

/**
 * Patch a compiled-to-be shader with the weather: rain, then frost, each
 * switched by its own uniform. Called from a weather twin's onBeforeCompile
 * AFTER whatever the original material patches (paint SFX), so the SFX mask is
 * refracted too — in the game it is a channel of the same rough/metal texture.
 */
export function patchWeather(THREE: Three, shader: ThreeNS.WebGLProgramParametersWithUniforms, uniforms: WeatherUniforms) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = shader.vertexShader
    .replace("#include <common>", `#include <common>\n${RAIN_VERTEX_PARS}`)
    .replace("#include <project_vertex>", `#include <project_vertex>\n${RAIN_VERTEX}`);

  let fs = shader.fragmentShader
    .replace("#include <common>", `#include <common>\n${RAIN_FRAGMENT_PARS}`)
    .replace("#include <lights_physical_pars_fragment>", `#include <lights_physical_pars_fragment>\n${RAIN_LIGHTING}`)
    .replace("#include <map_fragment>", `${RAIN_BEGIN}\n#include <map_fragment>`)
    // After the normal map AND anything a patch added behind it (paint SFX's
    // flakes), before clearcoat and the albedo effects that follow. The frost
    // reads what the rain left, as in the game.
    .replace("#include <clearcoat_normal_fragment_begin>", `${RAIN_MATERIAL}\n${FROST_MATERIAL}\n#include <clearcoat_normal_fragment_begin>`)
    .replace("#include <lights_physical_fragment>", `#include <lights_physical_fragment>\n${FROST_SURFACE}`)
    .replace("#include <lights_fragment_end>", `#include <lights_fragment_end>\n${RAIN_GLINT}`)
    // Before the expansion below, so it lands after the AO's own text.
    .replace("#include <aomap_fragment>", `#include <aomap_fragment>\n${FROST_AMBIENT}`);
  for (const c of TEXTURE_CHUNKS) fs = expand(THREE, fs, c);
  // The environment's BRDF and reflection take the specular normal; its
  // irradiance keeps the diffuse one (the game's ambient uses N). The sun
  // lamps (three's directional ones, and sun lights where it has them) are
  // marked for the frost's light through it.
  const SUN = "#if ( NUM_SUN_LIGHTS > 0 ) && defined( RE_Direct )";
  const DIR = "#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )";
  const RECT = "#if ( NUM_RECT_AREA_LIGHTS > 0 ) && defined( RE_Direct_RectArea )";
  fs = expand(THREE, fs, "lights_fragment_begin", (s) => {
    s = s.replace("float dotNVms = saturate( dot( geometryNormal, geometryViewDir ) );", "float dotNVms = saturate( dot( rainSpecN, geometryViewDir ) );");
    const first = s.includes(SUN) && (!s.includes(DIR) || s.indexOf(SUN) < s.indexOf(DIR)) ? SUN : DIR;
    return s.replace(first, `frostSun = 1.0;\n${first}`).replace(RECT, `frostSun = 0.0;\n${RECT}`);
  });
  fs = expand(THREE, fs, "lights_fragment_maps", (s) =>
    s.replace("getIBLRadiance( geometryViewDir, geometryNormal, material.roughness )", "getIBLRadiance( geometryViewDir, rainSpecN, material.roughness )"),
  );
  // Refract every material texture read in main() — the expanded chunks and
  // any patch's own reads of them.
  const at = fs.indexOf("void main()");
  shader.fragmentShader = fs.slice(0, at) + fs.slice(at).replace(REFRACTED_UVS, (m) => `(${m} + rainOfs)`);
}

// ---- Per viewer ------------------------------------------------------------------

type Mat = ThreeNS.MeshStandardMaterial;

export interface WeaponWeather {
  readonly uniforms: WeatherUniforms;
  /** Weather twins on (rain, frost or both — their uniforms say which) or the
   *  originals back (clear weather). */
  setActive(on: boolean): void;
  readonly active: boolean;
  /** Re-copy every twin from its original, after the original changed (a
   *  re-composite re-points its maps, paint SFX re-patches it). */
  sync(): void;
  /** The timer, per frame. `rate` is the timer speed knob (0 freezes it). */
  tick(dtSeconds: number, rate: number): void;
  /** The twins made so far (their programs are kept past dispose: viewer3d
   *  keepPrograms). */
  twinMaterials(): Mat[];
  dispose(): void;
}

/**
 * Weather for one viewer's weapon. `meshes` is asked every time the weather
 * turns on or the twins are re-synced, so it can follow a material swap.
 */
export function createWeaponWeather(THREE: Three, meshes: () => ThreeNS.Mesh[]): WeaponWeather {
  const uniforms: WeatherUniforms = {
    ...createRainUniforms(THREE),
    uFrostAmount: { value: 0 },
    uFrostGlaze: { value: FROST_DEFAULTS.glaze },
    uFrostTex: { value: null },
  };
  /** original -> its weather twin. */
  const twins = new Map<Mat, Mat>();
  /** Every twin, so one is never twinned again. */
  const isTwin = new WeakSet<ThreeNS.Material>();
  let active = false;

  const isRainable = (m: ThreeNS.Material | null | undefined): m is Mat =>
    !!m && (m as Mat).isMeshStandardMaterial === true && !isTwin.has(m);

  /** Copy an original onto its twin, keeping the twin's patch. */
  const copyInto = (twin: Mat, orig: Mat) => {
    // Material.copy round-trips userData through JSON, which flattens what a
    // patch keeps there (see charmOwnCopy) — so the original's is set aside.
    const ud = orig.userData;
    orig.userData = {};
    try {
      twin.copy(orig);
    } finally {
      orig.userData = ud;
    }
    // Shared by reference, as charmOwnCopy does: whatever reads a mesh's
    // material's userData reads the same thing wet or dry.
    twin.userData = ud;
    twin.name = orig.name;
    // The original's own patch first (paint SFX reads its uniforms off its own
    // closure), then the weather over it. Read at compile time, so a
    // re-patched original is picked up by the next compile.
    twin.onBeforeCompile = (shader, renderer) => {
      orig.onBeforeCompile.call(twin, shader, renderer);
      patchWeather(THREE, shader, uniforms);
    };
    twin.customProgramCacheKey = () => `${orig.customProgramCacheKey()}|weather2`;
    twin.needsUpdate = true;
  };

  const twinOf = (orig: Mat) => {
    let t = twins.get(orig);
    if (!t) {
      // The original's own class: a MeshPhysicalMaterial copied into a
      // standard one would keep the PHYSICAL define without its uniforms.
      t = new (orig.constructor as new () => Mat)();
      isTwin.add(t);
      copyInto(t, orig);
      twins.set(orig, t);
    }
    return t;
  };

  /** Each mesh's material(s), original or twin, mapped through `f`. */
  const remap = (f: (m: ThreeNS.Material) => ThreeNS.Material) => {
    for (const mesh of meshes()) {
      const m = mesh.material;
      mesh.material = Array.isArray(m) ? m.map(f) : f(m);
    }
  };
  const originalOf = (m: ThreeNS.Material) => {
    for (const [o, t] of twins) if (t === m) return o;
    return m;
  };

  return {
    uniforms,
    get active() {
      return active;
    },
    setActive(on) {
      if (on === active) return;
      active = on;
      if (on) remap((m) => (isRainable(m) ? twinOf(m) : m));
      else remap(originalOf);
    },
    sync() {
      for (const [o, t] of twins) copyInto(t, o);
      // A mesh that has been handed a NEW original since (a material swap)
      // gets a twin of that one.
      if (active) remap((m) => (isRainable(m) ? twinOf(m) : m));
    },
    tick(dt, rate) {
      // Wrapped well inside float precision: fract() of a timer that has run
      // for a day would step visibly. 1000 s is a whole number of every cycle
      // the shader runs at speed 1 (10 s, 5 s).
      uniforms.uRainTimer.value = (uniforms.uRainTimer.value + dt * rate) % 1000;
    },
    twinMaterials() {
      return [...twins.values()];
    },
    dispose() {
      if (active) remap(originalOf);
      active = false;
      for (const t of twins.values()) t.dispose();
      twins.clear();
    },
  };
}
