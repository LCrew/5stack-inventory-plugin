/**
 * HOW A CS2 SCENE IS LIT, AND ITS MATERIALS, in the 3D viewer's inspect scenes
 * (src/vanityScene.ts loads the scene and calls this).
 *
 * WHAT CS2 DOES (ValveResourceFormat's renderer is the reference: Renderer/
 * Shaders/common/lighting.slang, lighting_barn.slang, baked_lighting_vs.slang,
 * World/WorldLoader.cs LoadWorldLightingInfo). A CS2 map bakes its lighting
 * into `maps/<map>/lightmaps/`:
 *
 *   - `irradiance` (v8.3+: `directional_irradiance_sh2_dc`): the light arriving
 *     at a surface, as the constant band of a spherical-harmonic fit — every
 *     BOUNCE, the SKY, and the direct light of every light whose `directlight`
 *     is 1 and that names no shadow channel ("baked": most lamps);
 *   - `directional_irradiance_sh2_r/g/b`: the linear band, per channel — which
 *     way that light comes from, so a normal map still shades;
 *   - `direct_light_shadows`: four channels of SHADOW (1 in shadow) for the
 *     lights that stay real-time — "stationary": any light that names a
 *     channel with `bakedshadowindex`, whatever its `directlight`. Italy's sun
 *     is `directlight` 1 on channel 0 and is NOT in the irradiance (read off
 *     the decoded maps, 2026-12-05: the irradiance is sky and bounce only, and
 *     channel 0 is the complement of a shadow map drawn down the sun).
 *
 * A lightmapped surface reads them at its lightmap UV (× the world's
 * m_vLightmapUvScale). What the map does not lightmap — most props — is lit
 * from the map's light-probe volumes (an ambient cube per probe, and the same
 * four shadow channels) or from lighting baked per vertex.
 *
 * WHAT THE VIEWER GETS (scripts/scene-light.mjs): the constant band and one
 * luminance-weighted direction as two 8-bit textures, the shadow channels as a
 * third, the lightmap UV as the geometry's second UV set. The real-time lights
 * come as numbers (`light.sun`, `light.lamps`).
 *
 * WHERE THERE IS NO LIGHTMAP — a prop the map lights from its probe volumes,
 * or a whole scene whose lightmaps the extraction could not decode — the
 * lighting is COMPUTED by the extraction from the scene's own geometry, per
 * vertex (`_LIGHT`): how much high sky, low sky and sunlit surface a vertex
 * sees, and how open it is. Those are fractions; the colours they multiply
 * (ComputedLook) are this file's, per map, dialled against the game's own
 * pictures. The sun is then real time under a shadow map drawn once here.
 *
 * WHAT THIS DOES WITH IT: patches each of the scene's MeshStandardMaterials so
 * three's own shading runs on that light — it goes in where three would put
 * its ambient and image-based diffuse, the sun and the lamps are shaded by
 * three's BRDF (RE_Direct) under their shadow. No three light touches the
 * scene.
 *
 * Also here, because they are the same patch: the second layer of a blend
 * material (csgo_environment_blend: moss over stone, by vertex paint), the
 * fake rooms behind windows (csgo_simple_3layer_parallax) and panes of glass
 * (csgo_glass) — see the shaders below — and the sky.
 */
import type * as ThreeNS from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { loadTextureOffThread, programsReady, uploadAcrossFrames } from "./bitmapTexture";
import { isPixels } from "./pixelDecode";

/** Meshes drawn into the sun's shadow map per frame (see applySceneLighting). */
const SHADOW_SLICE = 64;

type Three = typeof ThreeNS;

/** A texture of the lighting set: `uri` is relative to the models root. */
interface LightTexture {
  uri: string;
  /** rgb × rgb × range is the value (a square-root encoding in 8 bits). */
  range?: number;
}

/** scenes[0].extras.vanity.light, as scripts/scene-light.mjs writes it. All
 *  positions and directions are in the scene's own frame (metres, Y up). */
export interface SceneLight {
  irradiance?: LightTexture;
  /**
   * Which way the baked light arrives. `format` says how it is stored:
   *   "ahd" — CS2's directional_irradiance (lightmap game version 1-2, every
   *           vanity map so far): xy the dominant direction in TANGENT space,
   *           z the share that arrives from all round; as the CLI decoded it;
   *   "sh"  — the v8.3+ linear SH band, luminance weighted, in the export's
   *           axes (directional_irradiance_sh2_*);
   *   absent — a cut made before 2026-12-05, when an "ahd" texture went
   *           through the SH remap: (1 − r, g, 1 − b) undoes it.
   */
  direction?: LightTexture & { format?: "ahd" | "sh" };
  shadows?: LightTexture;
  /** `_LIGHT` is there: the extraction computed a light per vertex for
   *  whatever has no lightmap. */
  computed?: { rays: number; reachMetres: number };
  /** The real-time sun: direction TO it, colour × brightness (linear), and
   *  the shadow channel that is its own. */
  sun?: { dir: number[]; color: number[]; mask: number[] };
  /** A sun the lightmaps hold whole: it lights only what has no lightmap. */
  sunBaked?: { dir: number[]; color: number[]; mask: number[] };
  /** Real-time lamps (see LAMP_STRIDE). */
  lamps?: SceneLamp[];
  sky?: LightTexture & { yaw?: number; tint?: number[] };
}

/**
 * The colours the computed light's fractions multiply, and the sky drawn when
 * the cut has none of its own. Linear, in the units the sun's colour is in
 * (light_environment's colour × brightness).
 */
export interface ComputedLook {
  /** The sky overhead and near the horizon, as radiance. */
  skyHigh: [number, number, number];
  skyLow: [number, number, number];
  /** x the sky's share of the light. Above 1 it stands in for the bounces
   *  after the first, which a bright street has plenty of. */
  ambient: number;
  /** What sunlit ground and walls throw back (an average albedo). */
  bounce: [number, number, number];
  /** The light left where neither sky nor sun reaches. */
  shade: [number, number, number];
  /** Clouds over the sky: their colour, how much of it they cover (0..1) and
   *  how large they are. */
  cloud: [number, number, number];
  cloudCover: number;
  cloudScale: number;
}

export interface SceneLamp {
  name?: string;
  at: number[];
  /** Forward, for a lamp that has one (a barn or rect light). */
  dir?: number[];
  /** Linear colour × the brightness it has 100 units (2.54 m) out. */
  color: number[];
  /** Metres. */
  range: number;
  /** Half-angles in degrees: fully lit inside `inner`, dark outside `outer`. */
  inner?: number;
  outer?: number;
  mask?: number[];
}

/** The most lamps a scene's shader loops over, nearest the item first. */
const MAX_LAMPS = 16;

export interface SceneLighting {
  /** Uniforms shared by every patched material. */
  readonly uniforms: Record<string, ThreeNS.IUniform>;
  readonly textures: ThreeNS.Texture[];
  readonly sky: ThreeNS.Mesh | null;
  /** How many of the scene's meshes read the lightmap / a baked vertex light. */
  readonly counts: { lightmapped: number; vertexLit: number; unlit: number };
  /** The sun's shadow map, when the scene has a real-time sun. */
  readonly shadowMap: ThreeNS.WebGLRenderTarget | null;
  /** The materials read CS2's baked light. False with a `light` given only
   *  when its lightmap would not load (and it has no computed light): the
   *  caller lights the scene with three's lights then, as a cut with none. */
  readonly baked: boolean;
  dispose(): void;
}

const three = (a: number[] | undefined, d: [number, number, number]) => (a && a.length >= 3 ? ([a[0], a[1], a[2]] as [number, number, number]) : d);

/**
 * A cut's lights as CS2 means them. A light with a baked shadow channel
 * (`bakedshadowindex` 0..3) is STATIONARY — the engine draws its direct light
 * in real time and reads only its shadow from `direct_light_shadows` — even
 * when its `directlight` says 1. Cuts exported before 2026-12-05 file such a
 * sun as `sunBaked` (baked whole, nothing real time on a lightmapped surface),
 * which leaves a sunlit street with the sky's light only: Italy came out navy.
 * Read here from the entity lump, so those cuts are right without a re-export.
 */
export function stationaryLights(light: SceneLight, ents: ReadonlyArray<Record<string, unknown>>): SceneLight {
  const channel = (e: Record<string, unknown> | undefined) => {
    const v = Number(e?.bakedshadowindex);
    return Number.isInteger(v) && v >= 0 && v < 4 ? v : -1;
  };
  const sunE = ents.find((e) => e.classname === "light_environment" && e.enabled !== false && e.enabled !== "false");
  if (!light.sunBaked || !light.shadows) return light;
  // Those cuts' entity copies left the key out, too: the sun's channel is
  // then the first — every scene exported so far that has one (Italy's sun,
  // Ancient's moon) is on 0.
  const i = sunE && "bakedshadowindex" in sunE ? channel(sunE) : 0;
  if (i < 0) return light;
  const { sunBaked, ...rest } = light;
  return { ...rest, sun: { ...sunBaked, mask: [0, 1, 2, 3].map((k) => (k === i ? 1 : 0)) } };
}

/**
 * Light `root` (a freshly parsed scene) the way its map does, and dress its
 * layered materials. Resolves once every texture it needs is decoded.
 *
 * `light` null: no baked lighting on this mount's cut — the materials still
 * get their layers, and the caller lights the scene with three lights.
 */
export async function applySceneLighting(
  THREE: Three,
  opts: {
    gltf: GLTF;
    root: ThreeNS.Object3D;
    light: SceneLight | null;
    /** The models root the lighting textures' uris are relative to. */
    base: string;
    manager: ThreeNS.LoadingManager;
    marker: ThreeNS.Vector3;
    anisotropy: number;
    /** × the baked light, the sun and the lamps (the scene's exposure). */
    tune: { baked: number; sun: number; sunWhiten: number; lamp: number; sky: number; wet: number; look: ComputedLook };
    /** Draws the sun's shadow map (once). */
    renderer: ThreeNS.WebGLRenderer;
    /** A phone's longest texture side: pictures over it are decoded at half
     *  size (loadTextureOffThread's maxSide). 0 or absent: as cut. */
    texMax?: number;
    /** Lamps left out by name (other preview slots' item lights). */
    keepLamp?: (name: string) => boolean;
    /** Fog, patched into the same program. */
    fog?: { max: number; exp: number } | null;
  },
): Promise<SceneLighting> {
  const { gltf, root, light, tune } = opts;
  const textures: ThreeNS.Texture[] = [];
  const data = async (t: LightTexture | undefined, srgb = false) => {
    if (!t) return null;
    // DECODED OFF THE MAIN THREAD (an exact ImageBitmap where the browser
    // decodes this kind exactly, the <img> otherwise). A TextureLoader <img>
    // is decoded inside its upload: 57-96 ms of main thread a 2048² lightmap
    // in WebKit, while the wireframe was up (2026-12-09). The manager's URL
    // (asset version, the cut's tag) all the same.
    // ONE LAYER THAT WILL NOT LOAD IS A LAYER LEFT OFF, after a second try —
    // not the whole scene: a 502 on the shadow map or the sky used to reject
    // the Promise.all below and drop the scene to the photograph (the same
    // class as layerTexture's, below). What follows already does without
    // any of them: no shadow map, the sun drawn in its own; no sky, one
    // painted; no lightmap, three's lights (loadVanity, SceneLighting.baked).
    const url = opts.manager.resolveURL(opts.base + t.uri);
    const load = () => loadTextureOffThread(THREE, url, { flipY: false, maxSide: opts.texMax || undefined });
    let tex: ThreeNS.Texture;
    try {
      tex = await load();
    } catch {
      try {
        await new Promise((r) => setTimeout(r, 500));
        tex = await load();
      } catch (e) {
        console.warn(`[vanity] ${t.uri}: ${(e as Error).message} — that layer left off`);
        return null;
      }
    }
    // glTF's UV origin (top left), no mips (a lightmap's charts would bleed
    // into each other down the chain), straight numbers.
    tex.flipY = false;
    tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    textures.push(tex);
    return tex;
  };
  const sunOf = light?.sun ?? light?.sunBaked;
  // The sun's colour, pulled toward grey by `sunWhiten`: a moon as blue as
  // its entity says paints stone a blue the game's own grading takes out.
  const sunRgb = three(sunOf?.color, [0, 0, 0]);
  {
    const grey = 0.2126 * sunRgb[0] + 0.7152 * sunRgb[1] + 0.0722 * sunRgb[2];
    for (let c = 0; c < 3; c++) sunRgb[c] += (grey - sunRgb[c]) * tune.sunWhiten;
  }
  const [irr, dir, shadows, skyTex] = await Promise.all([data(light?.irradiance), data(light?.direction), data(light?.shadows), data(light?.sky)]);

  // ---- The real-time lights ---------------------------------------------------------
  const lamps = (light?.lamps ?? [])
    .filter((l) => !l.name || !opts.keepLamp || opts.keepLamp(l.name))
    .map((l) => ({ l, d: Math.hypot(l.at[0] - opts.marker.x, l.at[1] - opts.marker.y, l.at[2] - opts.marker.z) }))
    .filter(({ l, d }) => d < l.range + 30)
    .sort((a, b) => a.d - b.d)
    .slice(0, MAX_LAMPS)
    .map(({ l }) => l);
  const cosd = (deg: number) => Math.cos((deg * Math.PI) / 180);
  /**
   * A spot's cone, its inner half-angle kept INSIDE its outer one: the shader
   * fades between their cosines with smoothstep, which GLSL leaves undefined
   * for equal or inverted edges: what a lamp whose entity says inner >=
   * outer lit was up to the driver (Metal under WebKit, D3D or Metal under
   * ANGLE), not the map.
   */
  const cone = (l: SceneLamp) => {
    const outer = l.outer ?? 60;
    return { outer, inner: Math.max(0, Math.min(l.inner ?? 30, outer - 0.5)) };
  };
  // three's BRDF takes radiometric light (its Lambert term divides by π);
  // Source's light units already have that π in them.
  const PI = Math.PI;
  const uniforms: Record<string, ThreeNS.IUniform> = {
    uLmIrr: { value: irr },
    uLmDir: { value: dir },
    uLmShadow: { value: shadows },
    uLmRange: { value: (light?.irradiance?.range ?? 1) * tune.baked },
    // The computed light's colours (three's irradiance: radiance × π).
    uSkyHigh: { value: new THREE.Vector3(...tune.look.skyHigh).multiplyScalar(PI * tune.sky * tune.baked * tune.look.ambient) },
    uSkyLow: { value: new THREE.Vector3(...tune.look.skyLow).multiplyScalar(PI * tune.sky * tune.baked * tune.look.ambient) },
    uShade: { value: new THREE.Vector3(...tune.look.shade).multiplyScalar(PI * tune.baked) },
    uBounce: { value: new THREE.Vector3(...sunRgb).multiply(new THREE.Vector3(...tune.look.bounce)).multiplyScalar(PI * tune.sun * tune.baked) },
    uSunDepth: { value: null },
    uSunMatrix: { value: new THREE.Matrix4() },
    uSunTexel: { value: new THREE.Vector3(1 / 2048, 0.02, 0) },
    uSunDir: { value: new THREE.Vector3(...three(sunOf?.dir, [0, 1, 0])).normalize() },
    uSunColor: { value: new THREE.Vector3(...sunRgb).multiplyScalar(PI * tune.sun * tune.baked) },
    uSunMask: { value: new THREE.Vector4(...(sunOf?.mask ?? [0, 0, 0, 0])) },
    uLampPos: { value: lamps.map((l) => new THREE.Vector4(l.at[0], l.at[1], l.at[2], l.range)) },
    uLampDir: { value: lamps.map((l) => new THREE.Vector4(...three(l.dir, [0, -1, 0]), l.dir ? cosd(cone(l).outer) : -2)) },
    uLampColor: {
      value: lamps.map((l) => {
        // The brightness is the one 100 units out: × that distance squared.
        const k = PI * 2.54 * 2.54 * tune.lamp * tune.baked;
        return new THREE.Vector4(l.color[0] * k, l.color[1] * k, l.color[2] * k, l.dir ? cosd(cone(l).inner) : -3);
      }),
    },
    uLampMask: { value: lamps.map((l) => new THREE.Vector4(...(l.mask ?? [0, 0, 0, 0]))) },
    uFogMax: { value: opts.fog?.max ?? 1 },
    uFogExp: { value: opts.fog?.exp ?? 1 },
    uWet: { value: tune.wet },
  };
  const hasSun = !!sunOf && uniforms.uSunColor.value.lengthSq() > 0;
  // A real-time sun lights everything; a baked one only what the lightmaps
  // leave out.
  const sunEverywhere = hasSun && !!light?.sun;
  const baked = !!light && (!!irr || !!light.computed);
  // The sun's shadows are drawn here for whatever has no lightmap to read
  // CS2's shadow channel from.
  const sunShadowMap = baked && hasSun && (!shadows || !!light?.computed);

  // ---- The materials -------------------------------------------------------------------
  // One material may be worn by a lightmapped wall, a vertex-lit trim and a
  // blended one: a variant per combination of the streams a mesh has.
  const variants = new Map<string, ThreeNS.MeshStandardMaterial>();
  const pending: Promise<unknown>[] = [];
  const layerTexture = (ref: { index: number } | undefined, into: ThreeNS.IUniform, srgb: boolean) => {
    if (!ref) return;
    pending.push(
      (gltf.parser.getDependency("texture", ref.index) as Promise<ThreeNS.Texture | null>).then((t) => {
        // A texture that failed to load (GLTFLoader answers null — a 502 on
        // one of Cobblestone's 300 files, 2026-12-09) is a layer left off,
        // not the whole scene: this used to throw and drop the scene.
        if (!t) return;
        // Pixels from the decode worker go up as a data texture (see
        // vanityScene.ts markPixels) — marked before anything uploads it.
        if (isPixels(t.source?.data)) (t as { isDataTexture?: boolean }).isDataTexture = true;
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.anisotropy = opts.anisotropy;
        t.needsUpdate = true;
        textures.push(t);
        into.value = t;
      }),
    );
  };
  const counts = { lightmapped: 0, vertexLit: 0, unlit: 0 };
  root.traverse((o) => {
    const mesh = o as ThreeNS.Mesh;
    if (!mesh.isMesh) return;
    const g = mesh.geometry;
    // Under their own names: three declares `uv1` itself only when a map
    // reads it, and a leading underscore is the loader's, not ours.
    for (const [from, to] of [
      ["uv1", "aLm"],
      ["_light", "aLight"],
      ["_blend", "aBlend"],
    ] as const) {
      const a = g.getAttribute(from);
      if (a) {
        g.setAttribute(to, a);
        g.deleteAttribute(from);
      }
    }
    const lm = baked && !!irr && !!g.getAttribute("aLm");
    const vl = baked && !lm && !!light?.computed && !!g.getAttribute("aLight");
    if (lm) counts.lightmapped++;
    else if (vl) counts.vertexLit++;
    else counts.unlit++;
    const blendAttr = !!g.getAttribute("aBlend");
    const one = (src: ThreeNS.MeshStandardMaterial) => {
      const ex = (src.userData ?? {}) as MaterialExtras;
      const blend = blendAttr && ex.blend ? ex.blend : null;
      const key = `${src.uuid}|${lm ? "L" : vl ? "V" : "-"}|${blend ? "B" : "-"}`;
      let mat = variants.get(key);
      if (mat) return mat;
      mat = src.clone();
      mat.userData = src.userData;
      variants.set(key, mat);
      const own: Record<string, ThreeNS.IUniform> = {};
      const defines: string[] = [];
      if (baked) defines.push("VN_BAKED");
      if (lm) defines.push("VN_LM");
      if (lm && dir) {
        defines.push("VN_LMDIR");
        const format = light?.direction?.format;
        if (format !== "sh") defines.push("VN_LM_AHD");
        if (!format) defines.push("VN_LM_AHD_REMAPPED");
      } else if (lm && light?.direction?.format !== "sh") defines.push("VN_LM_AHD");
      if (lm && shadows) defines.push("VN_LMSHADOW");
      if (vl) defines.push("VN_VL");
      if (baked && hasSun && (sunEverywhere || !lm)) {
        defines.push("VN_SUN");
        if (sunShadowMap && !(lm && shadows)) defines.push("VN_SUNMAP");
      }
      if (baked && lamps.length) defines.push(`VN_LAMPS ${lamps.length}`);
      if (blend) {
        defines.push("VN_BLEND");
        own.uBlendMap = { value: null };
        own.uBlendTint = { value: new THREE.Vector3(...three(blend.tint, [1, 1, 1])) };
        own.uBlendScale = { value: new THREE.Vector2(blend.scale?.[0] ?? 1, blend.scale?.[1] ?? 1) };
        layerTexture(blend.color, own.uBlendMap, true);
      }
      if (ex.flags?.F_WETNESS) defines.push("VN_WET");
      const win = ex.window;
      if (win && mat.normalMap) {
        defines.push("VN_WINDOW");
        own.uWinMask = { value: null };
        own.uWinLayer1 = { value: null };
        own.uWinLayer2 = { value: null };
        own.uWinOffset = { value: new THREE.Vector2(win.offset1 / 1024, win.offset2 / 1024) };
        own.uWinEmissive1 = { value: new THREE.Vector3(...three(win.emissive1, [0, 0, 0])) };
        own.uWinEmissive2 = { value: new THREE.Vector3(...three(win.emissive2, [0, 0, 0])) };
        if (win.mask) {
          defines.push("VN_WINDOW_MASK");
          layerTexture(win.mask, own.uWinMask, false);
        }
        layerTexture(win.layer1, own.uWinLayer1, true);
        layerTexture(win.layer2, own.uWinLayer2, true);
        if (win.layer2) defines.push("VN_WINDOW_ROOM");
      }
      if (ex.overlay) {
        // A sheet lying on a wall: in front of it, and never hiding it.
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -2;
        mat.polygonOffsetUnits = -4;
        if (mat.transparent) mat.depthWrite = false;
      }
      const glass = /^csgo_glass/.test(ex.shader ?? "");
      if (glass) {
        defines.push("VN_GLASS");
        own.uGlassTint = { value: null };
        own.uGlassColor = { value: new THREE.Vector3(...three(ex.glass?.color, [1, 1, 1])) };
        if (ex.glass?.tint) {
          defines.push("VN_GLASS_TINT");
          layerTexture(ex.glass.tint, own.uGlassTint, true);
        }
        // Premultiplied by hand (see the shader): what shows through is the
        // backdrop × the pane's transmission.
        mat.transparent = true;
        mat.depthWrite = false;
        mat.blending = THREE.CustomBlending;
        mat.blendSrc = THREE.OneFactor;
        mat.blendDst = THREE.OneMinusSrcAlphaFactor;
        mat.blendSrcAlpha = THREE.OneFactor;
        mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
      }
      const head = defines.map((d) => `#define ${d}`).join("\n");
      mat.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, uniforms, own);
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", `${head}\n#include <common>\n${VERTEX_PARS}`)
          .replace("#include <project_vertex>", `#include <project_vertex>\n${VERTEX_MAIN}`);
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", `${head}\n#include <common>\n${FRAGMENT_PARS}`)
          .replace("#include <map_fragment>", `#include <map_fragment>\n${FRAGMENT_LAYERS}`)
          .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>\n${FRAGMENT_ROUGHNESS}`)
          .replace("#include <lights_fragment_maps>", `#include <lights_fragment_maps>\n${FRAGMENT_LIGHT}`)
          .replace("#include <opaque_fragment>", `#include <opaque_fragment>\n${FRAGMENT_OUT}`)
          .replace("#include <fog_pars_fragment>", "#include <fog_pars_fragment>\nuniform float uFogMax, uFogExp;")
          .replace(
            "#include <fog_fragment>",
            // CS2's fog: a falloff exponent and a ceiling (fogmaxopacity) on
            // three's linear ramp.
            `#ifdef USE_FOG
               float vfog = pow( saturate( ( vFogDepth - fogNear ) / max( fogFar - fogNear, 1e-3 ) ), uFogExp ) * uFogMax;
               gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, vfog );
             #endif`,
          );
      };
      mat.customProgramCacheKey = () => `vanity2|${defines.join(",")}`;
      return mat;
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map((m) => one(m as ThreeNS.MeshStandardMaterial)) : one(mesh.material as ThreeNS.MeshStandardMaterial);
  });
  await Promise.all(pending);

  // ---- The sun's shadow map ------------------------------------------------------------
  // Drawn once: the scene does not move. An orthographic view down the sun's
  // direction over everything the scene holds; leaves cut out by their alpha.
  let shadowMap: ThreeNS.WebGLRenderTarget | null = null;
  if (sunShadowMap) {
    // 2048² on a phone (coarse pointer): 16 MB of depth rather than 64, where
    // memory is what the tab is killed over; the backdrop is drawn smaller
    // there too.
    const coarse = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
    const size = Math.min(coarse ? 2048 : 4096, opts.renderer.capabilities.maxTextureSize);
    // Only the depth is read. The colour attachment every target has is one
    // byte a texel (RedFormat), not four: at 4096² that was 64 MB of GPU
    // memory per scene nothing looked at (an iPhone's budget, 2026-12-09).
    shadowMap = new THREE.WebGLRenderTarget(size, size, {
      depthTexture: new THREE.DepthTexture(size, size, THREE.UnsignedIntType),
      depthBuffer: true,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      generateMipmaps: false,
    });
    shadowMap.texture.minFilter = shadowMap.texture.magFilter = THREE.NearestFilter;
    shadowMap.depthTexture!.minFilter = shadowMap.depthTexture!.magFilter = THREE.NearestFilter;
    const stage = new THREE.Scene();
    const parent = root.parent;
    stage.add(root);
    stage.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const sunDir = uniforms.uSunDir.value as ThreeNS.Vector3;
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
    const centre = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    cam.position.copy(centre).addScaledVector(sunDir, radius + 1);
    cam.up.set(0, 1, 0);
    if (Math.abs(sunDir.y) > 0.98) cam.up.set(1, 0, 0);
    cam.lookAt(centre);
    cam.updateMatrixWorld(true);
    // Fit the box as the sun sees it, so no texel is spent on empty ground.
    const inv = cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    const fit = new THREE.Box3();
    const corner = new THREE.Vector3();
    for (let i = 0; i < 8; i++) fit.expandByPoint(corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).applyMatrix4(inv));
    cam.left = fit.min.x;
    cam.right = fit.max.x;
    cam.bottom = fit.min.y;
    cam.top = fit.max.y;
    cam.near = Math.max(0.05, -fit.max.z - 0.5);
    cam.far = -fit.min.z + 0.5;
    cam.updateProjectionMatrix();
    // Depth only, with a stand-in per mesh: opaque things share one, cut-outs
    // keep their texture and threshold, see-through things cast nothing.
    const solid = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
    const cutouts = new Map<ThreeNS.Material, ThreeNS.Material>();
    const swapped: [ThreeNS.Mesh, ThreeNS.Material | ThreeNS.Material[], boolean][] = [];
    root.traverse((o) => {
      const mesh = o as ThreeNS.Mesh;
      if (!mesh.isMesh) return;
      const m = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as ThreeNS.MeshStandardMaterial;
      swapped.push([mesh, mesh.material, mesh.visible]);
      if (m.transparent) mesh.visible = false;
      else if (m.alphaTest > 0 && m.map) {
        let c = cutouts.get(m);
        if (!c) cutouts.set(m, (c = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide, map: m.map, alphaTest: m.alphaTest })));
        mesh.material = c;
      } else mesh.material = solid;
    });
    const r = opts.renderer;
    // Drawn warm: the cut-outs' leaves on the GPU and the two depth programs
    // linked before the one frame that renders it. Cold, that frame uploaded
    // 1-2K textures and linked inside it (WebKit, 2026-12-09: 114 ms, 58 ms)
    // while the wireframe stand-in was meant to be animating.
    await uploadAcrossFrames(r, [...cutouts.values()].map((c) => (c as ThreeNS.MeshBasicMaterial).map));
    {
      const before = new Set<unknown>(r.info.programs ?? []);
      const prev = r.getRenderTarget();
      r.setRenderTarget(shadowMap);
      r.compile(stage, cam);
      r.setRenderTarget(prev);
      await programsReady(r, before);
    }
    // IN SLICES, A FRAME APIECE: the whole cut into the depth map in one go
    // was a 237 ms frame in WebKit (505 draws, Cobblestone, 2026-12-09) while
    // the wireframe was up. Cleared once, then SHADOW_SLICE meshes a frame,
    // each slice's depth testing against the ones before it.
    const drawable = swapped.filter(([mesh]) => mesh.visible).map(([mesh]) => mesh);
    for (const mesh of drawable) mesh.visible = false;
    for (let i = 0; i === 0 || i < drawable.length; i += SHADOW_SLICE) {
      const slice = drawable.slice(i, i + SHADOW_SLICE);
      for (const mesh of slice) mesh.visible = true;
      const prevTarget = r.getRenderTarget();
      const prevAuto = r.autoClear;
      r.autoClear = i === 0;
      r.setRenderTarget(shadowMap);
      r.render(stage, cam);
      r.setRenderTarget(prevTarget);
      r.autoClear = prevAuto;
      for (const mesh of slice) mesh.visible = false;
      if (i + SHADOW_SLICE < drawable.length) await new Promise<void>((res) => requestAnimationFrame(() => res()));
    }
    for (const [mesh, mat, vis] of swapped) {
      mesh.material = mat;
      mesh.visible = vis;
    }
    solid.dispose();
    for (const c of cutouts.values()) c.dispose();
    stage.remove(root);
    parent?.add(root);
    uniforms.uSunDepth.value = shadowMap.depthTexture;
    // World -> the map's uv and depth.
    (uniforms.uSunMatrix.value as ThreeNS.Matrix4)
      .set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
      .multiply(cam.projectionMatrix)
      .multiply(cam.matrixWorldInverse);
    const texelMetres = Math.max(cam.right - cam.left, cam.top - cam.bottom) / size;
    (uniforms.uSunTexel.value as ThreeNS.Vector3).set(1 / size, texelMetres * 2.5, 0);
  }

  // ---- The sky -------------------------------------------------------------------------
  // The map's own (light.sky, an equirectangular picture) or, when the cut has
  // none, one painted here: a gradient from the horizon up, under drifting-
  // looking (still) clouds — in the colours the computed light takes its sky
  // from, so the scene and its sky agree.
  let sky: ThreeNS.Mesh | null = null;
  if (baked || skyTex) {
    if (skyTex) {
      skyTex.wrapS = THREE.RepeatWrapping;
      skyTex.generateMipmaps = true;
      skyTex.minFilter = THREE.LinearMipmapLinearFilter;
      skyTex.needsUpdate = true;
    }
    const look = tune.look;
    const k = tune.sky * tune.baked;
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      fog: false,
      defines: skyTex ? { SKY_TEXTURE: 1 } : {},
      uniforms: {
        tSky: { value: skyTex },
        uRange: { value: (light?.sky?.range ?? 1) * k },
        uTint: { value: new THREE.Vector3(...three(light?.sky?.tint, [1, 1, 1])) },
        uYaw: { value: light?.sky?.yaw ?? 0 },
        uHigh: { value: new THREE.Vector3(...look.skyHigh).multiplyScalar(k) },
        uLow: { value: new THREE.Vector3(...look.skyLow).multiplyScalar(k) },
        uCloud: { value: new THREE.Vector3(...look.cloud).multiplyScalar(k) },
        uCover: { value: look.cloudCover },
        uScale: { value: look.cloudScale },
        uSun: { value: (uniforms.uSunDir.value as ThreeNS.Vector3).clone() },
        uSunGlow: { value: (uniforms.uSunColor.value as ThreeNS.Vector3).clone().multiplyScalar(hasSun ? 0.06 : 0) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = position;
          // On the far plane, wherever the camera is: the sky has no parallax.
          vec4 p = projectionMatrix * vec4( mat3( viewMatrix ) * position, 1.0 );
          gl_Position = p.xyww;
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform sampler2D tSky;
        uniform float uRange, uYaw, uCover, uScale;
        uniform vec3 uTint, uHigh, uLow, uCloud, uSun, uSunGlow;
        float hash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
        float noise( vec2 p ) {
          vec2 i = floor( p ), f = fract( p );
          f = f * f * ( 3.0 - 2.0 * f );
          return mix( mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
        }
        float fbm( vec2 p ) {
          float v = 0.0, a = 0.5;
          for ( int i = 0; i < 5; i ++ ) { v += a * noise( p ); p = p * 2.03 + vec2( 17.0, 31.0 ); a *= 0.5; }
          return v;
        }
        void main() {
          vec3 d = normalize( vDir );
          #ifdef SKY_TEXTURE
            vec2 uv = vec2( atan( d.z, d.x ) * 0.15915494 + 0.5 + uYaw, acos( clamp( d.y, -1.0, 1.0 ) ) * 0.31830989 );
            // The seam: the wrap in u would otherwise pick the smallest mip.
            vec3 c = textureGrad( tSky, uv, dFdx( d.xz ) * 0.16, dFdy( d.xz ) * 0.16 ).rgb;
            gl_FragColor = vec4( c * c * uRange * uTint, 1.0 );
          #else
            float up = max( d.y, 0.0 );
            vec3 c = mix( uLow, uHigh, pow( up, 0.55 ) );
            // Clouds on a flat ceiling, thinning toward the horizon's haze.
            vec2 q = d.xz / ( up + 0.12 ) * uScale;
            float cover = fbm( q + vec2( fbm( q * 0.5 ), fbm( q * 0.5 + 9.0 ) ) * 0.9 );
            // fbm sits around 0.5 within ±0.2: the cover moves the threshold
            // across that band.
            float edge = mix( 0.68, 0.3, uCover );
            float cloud = smoothstep( edge, edge + 0.16, cover ) * smoothstep( 0.0, 0.2, up );
            // Lit from the sun's side, greyer away from it.
            float toSun = max( dot( d, uSun ), 0.0 );
            c = mix( c, uCloud * ( 0.75 + 0.5 * toSun ), cloud * 0.85 );
            c += uSunGlow * ( pow( toSun, 6.0 ) + 4.0 * pow( toSun, 60.0 ) );
            // Below the horizon: the haze, darkening.
            // (1 - smoothstep with its edges in order: inverted edges are
            // undefined in GLSL, and left to the driver.)
            c = mix( c, uLow * 0.6, 1.0 - smoothstep( -0.3, 0.0, d.y ) );
            gl_FragColor = vec4( c, 1.0 );
          #endif
        }`,
    });
    sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
    sky.frustumCulled = false;
    sky.renderOrder = -10;
    sky.name = "vanity-sky";
  }

  return {
    baked,
    uniforms,
    textures,
    sky,
    counts,
    shadowMap,
    dispose() {
      shadowMap?.depthTexture?.dispose();
      shadowMap?.dispose();
      for (const m of variants.values()) m.dispose();
      for (const t of textures) t.dispose();
      if (sky) {
        sky.geometry.dispose();
        (sky.material as ThreeNS.Material).dispose();
      }
    },
  };
}

/** A cut material's extras (scripts/scene-lite.mjs liteMaterial). */
interface MaterialExtras {
  shader?: string;
  overlay?: boolean;
  flags?: Record<string, number>;
  blend?: { color: { index: number }; tint?: number[]; scale?: number[]; softness?: number };
  window?: {
    mask?: { index: number };
    layer1?: { index: number };
    layer2?: { index: number };
    offset1: number;
    offset2: number;
    emissive1?: number[];
    emissive2?: number[];
  };
  glass?: { tint?: { index: number }; color?: number[] };
}

const VERTEX_PARS = /* glsl */ `
#ifdef VN_LM
  attribute vec2 aLm;
  varying vec2 vLm;
#endif
#ifdef VN_VL
  attribute vec4 aLight;
  varying vec4 vVl;
#endif
#ifdef VN_BLEND
  attribute vec4 aBlend;
  varying vec4 vBlend;
#endif
varying vec3 vnWorld;
`;

const VERTEX_MAIN = /* glsl */ `
#ifdef VN_LM
  vLm = aLm;
#endif
#ifdef VN_VL
  vVl = aLight;
#endif
#ifdef VN_BLEND
  vBlend = aBlend;
#endif
vnWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
`;

const FRAGMENT_PARS = /* glsl */ `
varying vec3 vnWorld;
#ifdef VN_LM
  varying vec2 vLm;
  uniform sampler2D uLmIrr;
  uniform sampler2D uLmDir;
  uniform sampler2D uLmShadow;
  uniform float uLmRange;
#endif
#ifdef VN_VL
  varying vec4 vVl;
  uniform vec3 uSkyHigh;
  uniform vec3 uSkyLow;
  uniform vec3 uShade;
  uniform vec3 uBounce;
#endif
#ifdef VN_SUNMAP
  uniform sampler2D uSunDepth;
  uniform mat4 uSunMatrix;
  uniform vec3 uSunTexel;
  // The sun's shadow: sixteen taps on a rotated spiral, a few texels wide.
  float vnSunShadow( vec3 world, vec3 n ) {
    // Off the surface along its normal by a texel: no acne on a wall the sun grazes.
    vec4 s = uSunMatrix * vec4( world + n * uSunTexel.y, 1.0 );
    if ( s.x < 0.0 || s.x > 1.0 || s.y < 0.0 || s.y > 1.0 || s.z > 1.0 ) return 1.0;
    float turn = fract( sin( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) * 6.2831853;
    float lit = 0.0;
    for ( int i = 0; i < 16; i ++ ) {
      float fi = float( i );
      float a = fi * 2.39996323 + turn;
      vec2 o = vec2( cos( a ), sin( a ) ) * sqrt( ( fi + 0.5 ) / 16.0 ) * uSunTexel.x * 2.5;
      lit += step( s.z - 0.0006, texture2D( uSunDepth, s.xy + o ).x );
    }
    return lit / 16.0;
  }
#endif
#ifdef VN_SUN
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec4 uSunMask;
#endif
#ifdef VN_LAMPS
  uniform vec4 uLampPos[ VN_LAMPS ];
  uniform vec4 uLampDir[ VN_LAMPS ];
  uniform vec4 uLampColor[ VN_LAMPS ];
  uniform vec4 uLampMask[ VN_LAMPS ];
#endif
#ifdef VN_BLEND
  varying vec4 vBlend;
  uniform sampler2D uBlendMap;
  uniform vec3 uBlendTint;
  uniform vec2 uBlendScale;
#endif
#ifdef VN_WINDOW
  uniform sampler2D uWinMask;
  uniform sampler2D uWinLayer1;
  uniform sampler2D uWinLayer2;
  uniform vec2 uWinOffset;
  uniform vec3 uWinEmissive1;
  uniform vec3 uWinEmissive2;
#endif
#ifdef VN_GLASS
  uniform sampler2D uGlassTint;
  uniform vec3 uGlassColor;
#endif
uniform float uWet;
// A light's baked visibility: 1 less its channel of direct_light_shadows
// (lit when it names none).
float vnChannel( vec4 shadow, vec4 mask ) {
  return saturate( 1.0 - dot( shadow, mask ) );
}
float vnGlassOpacity = 1.0;
float vnWindowPane = 0.0;
`;

/** After the base colour is read: the layers over or under it. */
const FRAGMENT_LAYERS = /* glsl */ `
#if defined( VN_BLEND ) && defined( USE_MAP )
  {
    // csgo_environment_blend: the second layer where the vertex paint says,
    // its edge broken up by the first layer's own shade, read a few mips down
    // so it breaks in patches, not in grains (the game uses the layers'
    // height maps; a layer's dark joints fill first either way).
    vec4 second = texture2D( uBlendMap, vMapUv * uBlendScale );
    float paint = saturate( vBlend.x * 1.1 - 0.05 );
    float shade = dot( texture2D( map, vMapUv, 3.0 ).rgb, vec3( 0.3333 ) );
    float share = smoothstep( 0.3, 0.7, paint + ( 0.45 - shade ) * 0.35 );
    diffuseColor.rgb = mix( diffuseColor.rgb, second.rgb * uBlendTint, share );
  }
#endif
#if defined( VN_WINDOW ) && defined( USE_MAP )
  {
    // csgo_simple_3layer_parallax: the frame where the mask is white; behind
    // the pane a curtain (by its alpha) and the room, each slid along the
    // view by its depth (in 1024ths of the texture).
    vec3 vnV = normalize( vViewPosition );
    vec3 vnG = normalize( vNormal ) * ( gl_FrontFacing ? 1.0 : -1.0 );
    mat3 tbnW = getTangentFrame( - vViewPosition, vnG, vMapUv );
    float ndv = clamp( dot( vnV, vnG ), 1e-4, 1.0 );
    vec2 slide = vec2( dot( - vnV, tbnW[ 0 ] ), dot( - vnV, tbnW[ 1 ] ) ) * ( pow( ndv, 0.7 ) / - ndv );
    #ifdef VN_WINDOW_MASK
      float frame = texture2D( uWinMask, vMapUv ).r;
    #else
      // No mask on this mount: all pane, the grime of layer 0 thinly over it.
      float frame = 0.12;
    #endif
    vec4 curtain = texture2D( uWinLayer1, vMapUv + slide * uWinOffset.x );
    #ifdef VN_WINDOW_ROOM
      vec3 room = texture2D( uWinLayer2, vMapUv + slide * uWinOffset.y ).rgb;
    #else
      vec3 room = vec3( 0.02 );
    #endif
    #ifndef VN_WINDOW_MASK
      // Seen through glass from a bright street, a curtain is in the dark.
      curtain.rgb *= 0.22;
    #endif
    vec3 inside = mix( room, curtain.rgb, curtain.a );
    diffuseColor.rgb = mix( inside, sampledDiffuseColor.rgb, frame ) * diffuse;
    totalEmissiveRadiance += mix( room * uWinEmissive2, curtain.rgb * uWinEmissive1, curtain.a ) * ( 1.0 - frame );
    vnWindowPane = 1.0 - frame;
  }
#endif
#ifdef VN_GLASS
  // csgo_glass: the base colour is the dust on the pane, its alpha how opaque.
  #ifdef USE_MAP
    vnGlassOpacity = diffuseColor.a;
  #else
    // No dust texture on this mount: a clean pane with a thin film.
    diffuseColor.rgb = vec3( 0.5 );
    vnGlassOpacity = 0.08;
  #endif
#endif
`;

const FRAGMENT_ROUGHNESS = /* glsl */ `
#ifdef VN_WET
  // A map that rains: stone carries a film of water.
  roughnessFactor *= uWet;
#endif
// A backdrop's highlights are a sheen, never a glitter: a polished, bumpy
// surface seen at a grazing angle through a half-size target sparkles.
roughnessFactor = max( roughnessFactor, 0.3 );
#ifdef VN_WINDOW
  // The pane itself is glass, whatever is painted behind it.
  roughnessFactor = mix( roughnessFactor, 0.08, vnWindowPane );
#endif
`;

/** After three's own lights and image-based terms: CS2's baked light. */
const FRAGMENT_LIGHT = /* glsl */ `
#ifdef VN_BAKED
  // The baked light IS the ambient: the probe keeps the reflections only.
  iblIrradiance = vec3( 0.0 );
  vec3 vnN = inverseTransformDirection( normal, viewMatrix );
  vec4 vnShadow = vec4( 0.0 );
  float vnVis = 1.0;
  #if defined( VN_LM )
    vec3 vnDc = texture2D( uLmIrr, vLm ).rgb;
    vnDc = vnDc * vnDc * uLmRange;
    // Source shades diffuse as albedo × light, three as albedo / π × light:
    // what Source calls the indirect light goes in × π.
    #if defined( VN_LMDIR ) && defined( VN_LM_AHD )
    {
      // CS2's directional irradiance (lighting.slang ComputeLightmapShading):
      // the dominant direction in tangent space, and the share that arrives
      // from all round; the rest is shaded by the normal map along that
      // direction, over its z, so a flat surface keeps the whole irradiance.
      vec3 vnAhd = texture2D( uLmDir, vLm ).rgb;
      #ifdef VN_LM_AHD_REMAPPED
        vnAhd = vec3( 1.0 - vnAhd.r, vnAhd.g, 1.0 - vnAhd.b );
      #endif
      vec2 vnXY = vnAhd.xy * 2.0 - 1.0;
      vec3 vnLts = vec3( vnXY, sqrt( max( 0.0, 1.0 - dot( vnXY, vnXY ) ) ) );
      vec3 vnAround = vnDc * saturate( vnAhd.z );
      #ifdef USE_NORMALMAP_TANGENTSPACE
        vec3 vnNts = normalize( mapN );
      #else
        vec3 vnNts = vec3( 0.0, 0.0, 1.0 );
      #endif
      float vnNoL = max( 0.0, dot( vnLts, vnNts ) );
      irradiance += PI * ( vnNoL * ( vnDc - vnAround ) / max( vnLts.z, 0.05 ) + vnAround );
    }
    #elif defined( VN_LM_AHD )
      irradiance += PI * vnDc;
    #elif defined( VN_LMDIR )
      // Second-order SH: the constant band, the linear band along one
      // (luminance-weighted) direction, and the zonal band rebuilt along it
      // (lighting.slang EvaluateLightmapSH, which already carries the 1/π).
      vec3 vnL1 = texture2D( uLmDir, vLm ).rgb * 2.0 - 1.0;
      float vnRatio = length( vnL1 ) * 1.7320508;
      float vnCos = dot( vnL1, vnN ) / max( length( vnL1 ), 1e-4 );
      float vnShape = 0.886227 + 1.023328 * vnRatio * vnCos + PI * vnRatio * ( 0.08 + 0.6 * vnRatio ) * 0.0788479 * ( 3.0 * vnCos * vnCos - 1.0 );
      irradiance += vnDc * max( 0.0, vnShape );
    #else
      irradiance += vnDc * 0.886227;
    #endif
    #ifdef VN_LMSHADOW
      vnShadow = texture2D( uLmShadow, vLm );
    #endif
  #elif defined( VN_VL )
  {
    // The computed light (scripts/scene-light.mjs): the shares of high sky,
    // low sky and sunlit surface this point sees, and how open it is.
    vec4 seen = vVl * vVl;
    float closed = saturate( 1.0 - seen.r - seen.g );
    irradiance += uSkyHigh * seen.r + uSkyLow * seen.g + uBounce * seen.b + uShade * closed * ( 0.35 + 0.65 * seen.a );
  }
  #endif
  #ifdef VN_SUNMAP
    vnVis *= vnSunShadow( vnWorld, normalize( inverseTransformDirection( geometryNormal, viewMatrix ) ) );
  #endif
  #ifdef VN_SUN
  {
    IncidentLight sunLight;
    sunLight.direction = normalize( ( viewMatrix * vec4( uSunDir, 0.0 ) ).xyz );
    sunLight.color = uSunColor * vnVis * vnChannel( vnShadow, uSunMask );
    sunLight.visible = true;
    RE_Direct( sunLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  }
  #endif
  #ifdef VN_LAMPS
  for ( int i = 0; i < VN_LAMPS; i ++ ) {
    vec3 toLamp = uLampPos[ i ].xyz - vnWorld;
    float dist = length( toLamp );
    float range = uLampPos[ i ].w;
    if ( dist >= range ) continue;
    vec3 l = toLamp / dist;
    // Inverse square from the brightness 100 units out, faded out over the
    // last third of the range, inside the lamp's cone. Every smoothstep with
    // its edges in order — inverted or equal ones are undefined in GLSL (the
    // cone's are kept apart in cone(), above).
    float fade = ( 1.0 / max( dist * dist, 0.01 ) ) * ( 1.0 - smoothstep( range * 0.66, range, dist ) );
    if ( uLampDir[ i ].w > -1.5 ) fade *= smoothstep( uLampDir[ i ].w, uLampColor[ i ].w, dot( - l, uLampDir[ i ].xyz ) );
    fade *= vnChannel( vnShadow, uLampMask[ i ] );
    if ( fade <= 0.0 ) continue;
    IncidentLight lamp;
    lamp.direction = normalize( ( viewMatrix * vec4( l, 0.0 ) ).xyz );
    lamp.color = uLampColor[ i ].rgb * fade;
    lamp.visible = true;
    RE_Direct( lamp, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  }
  #endif
#endif
`;

const FRAGMENT_OUT = /* glsl */ `
#ifdef VN_GLASS
  {
    // What the pane lets through (csgo_glass GetMaterial): less at a grazing
    // angle, tinted, and none where the dust is opaque. Premultiplied: the
    // lit dust and the highlights add over the backdrop × the transmission.
    float cosV = saturate( dot( normalize( vViewPosition ), normal ) );
    float fres = mix( 0.04, 1.0, pow( 1.0 - cosV, 5.0 ) );
    vec3 tint = uGlassColor;
    float clear = 1.0;
    #ifdef VN_GLASS_TINT
      vec4 tintTex = texture2D( uGlassTint, vMapUv );
      tint *= tintTex.rgb;
    #endif
    vec3 through = ( 1.0 - fres ) * tint * ( 1.0 - vnGlassOpacity );
    vec3 lit = ( reflectedLight.directDiffuse + reflectedLight.indirectDiffuse ) * vnGlassOpacity + reflectedLight.directSpecular + reflectedLight.indirectSpecular + totalEmissiveRadiance;
    #ifndef VN_GLASS_TINT
      // The tint texture is what colours a pane; without it, a little green.
      through *= vec3( 0.86, 0.93, 0.9 );
    #endif
    gl_FragColor = vec4( lit, 1.0 - dot( through, vec3( 0.3333 ) ) * clear );
  }
#endif
`;
