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
 *     is 1 ("baked": Italy's sun, most lamps);
 *   - `directional_irradiance_sh2_r/g/b`: the linear band, per channel — which
 *     way that light comes from, so a normal map still shades;
 *   - `direct_light_shadows`: four channels of SHADOW for the lights that stay
 *     real-time (`directlight` 3, "stationary": Ancient's moon, the warehouse's
 *     spots), each light naming its channel with `bakedshadowindex`.
 *
 * A lightmapped surface reads them at its lightmap UV (× the world's
 * m_vLightmapUvScale). What the map does not lightmap — most props — is lit
 * from the map's light-probe volumes (an ambient cube per probe, and the same
 * four shadow channels) or from lighting baked per vertex.
 *
 * WHAT THE VIEWER GETS (scripts/scene-light.mjs): the constant band and one
 * luminance-weighted direction as two 8-bit textures, the shadow channels as a
 * third, the lightmap UV as the geometry's second UV set; for everything else
 * the probe lighting evaluated per vertex (`_LIGHT`: rgb the light, a the
 * sun's shadow). The real-time lights come as numbers (`light.sun`,
 * `light.lamps`).
 *
 * WHAT THIS DOES WITH IT: patches each of the scene's MeshStandardMaterials so
 * three's own shading runs on CS2's light — the baked irradiance goes in where
 * three would put its ambient and image-based diffuse, the sun and the lamps
 * are shaded by three's BRDF (RE_Direct) under their baked shadow. No three
 * light touches the scene.
 *
 * Also here, because they are the same patch: the second layer of a blend
 * material (csgo_environment_blend: moss over stone, by vertex paint), the
 * fake rooms behind windows (csgo_simple_3layer_parallax) and panes of glass
 * (csgo_glass) — see the shaders below — and the sky.
 */
import type * as ThreeNS from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";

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
  direction?: LightTexture;
  shadows?: LightTexture;
  /** `_LIGHT`'s range (same encoding as the lightmap's). */
  vertexRange?: number;
  /** The real-time sun: direction TO it, colour × brightness (linear), and
   *  the shadow channel that is its own. */
  sun?: { dir: number[]; color: number[]; mask: number[] };
  /** Real-time lamps (see LAMP_STRIDE). */
  lamps?: SceneLamp[];
  sky?: LightTexture & { yaw?: number; tint?: number[] };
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
const MAX_LAMPS = 12;

export interface SceneLighting {
  /** Uniforms shared by every patched material. */
  readonly uniforms: Record<string, ThreeNS.IUniform>;
  readonly textures: ThreeNS.Texture[];
  readonly sky: ThreeNS.Mesh | null;
  /** How many of the scene's meshes read the lightmap / a baked vertex light. */
  readonly counts: { lightmapped: number; vertexLit: number; unlit: number };
  dispose(): void;
}

const three = (a: number[] | undefined, d: [number, number, number]) => (a && a.length >= 3 ? ([a[0], a[1], a[2]] as [number, number, number]) : d);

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
    tune: { baked: number; sun: number; lamp: number; sky: number; wet: number };
    /** Lamps left out by name (other preview slots' item lights). */
    keepLamp?: (name: string) => boolean;
    /** Fog, patched into the same program. */
    fog?: { max: number; exp: number } | null;
  },
): Promise<SceneLighting> {
  const { gltf, root, light, tune } = opts;
  const loader = new THREE.TextureLoader(opts.manager);
  const textures: ThreeNS.Texture[] = [];
  const data = async (t: LightTexture | undefined, srgb = false) => {
    if (!t) return null;
    const tex = await loader.loadAsync(opts.base + t.uri);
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
  // three's BRDF takes radiometric light (its Lambert term divides by π);
  // Source's light units already have that π in them.
  const PI = Math.PI;
  const uniforms: Record<string, ThreeNS.IUniform> = {
    uLmIrr: { value: irr },
    uLmDir: { value: dir },
    uLmShadow: { value: shadows },
    uLmRange: { value: (light?.irradiance?.range ?? 1) * tune.baked },
    uVlRange: { value: (light?.vertexRange ?? 1) * tune.baked },
    uSunDir: { value: new THREE.Vector3(...three(light?.sun?.dir, [0, 1, 0])).normalize() },
    uSunColor: { value: new THREE.Vector3(...three(light?.sun?.color, [0, 0, 0])).multiplyScalar(PI * tune.sun * tune.baked) },
    uSunMask: { value: new THREE.Vector4(...(light?.sun?.mask ?? [0, 0, 0, 0])) },
    uLampPos: { value: lamps.map((l) => new THREE.Vector4(l.at[0], l.at[1], l.at[2], l.range)) },
    uLampDir: { value: lamps.map((l) => new THREE.Vector4(...three(l.dir, [0, -1, 0]), l.dir ? cosd(l.outer ?? 60) : -2)) },
    uLampColor: {
      value: lamps.map((l) => {
        // The brightness is the one 100 units out: × that distance squared.
        const k = PI * 2.54 * 2.54 * tune.lamp * tune.baked;
        return new THREE.Vector4(l.color[0] * k, l.color[1] * k, l.color[2] * k, l.dir ? cosd(l.inner ?? 30) : -3);
      }),
    },
    uLampMask: { value: lamps.map((l) => new THREE.Vector4(...(l.mask ?? [0, 0, 0, 0]))) },
    uFogMax: { value: opts.fog?.max ?? 1 },
    uFogExp: { value: opts.fog?.exp ?? 1 },
    uWet: { value: tune.wet },
  };
  const hasSun = !!light?.sun && uniforms.uSunColor.value.lengthSq() > 0;
  const baked = !!light && (!!irr || light.vertexRange !== undefined);

  // ---- The materials -------------------------------------------------------------------
  // One material may be worn by a lightmapped wall, a vertex-lit trim and a
  // blended one: a variant per combination of the streams a mesh has.
  const variants = new Map<string, ThreeNS.MeshStandardMaterial>();
  const pending: Promise<unknown>[] = [];
  const layerTexture = (ref: { index: number } | undefined, into: ThreeNS.IUniform, srgb: boolean) => {
    if (!ref) return;
    pending.push(
      (gltf.parser.getDependency("texture", ref.index) as Promise<ThreeNS.Texture>).then((t) => {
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
    const vl = baked && !lm && !!g.getAttribute("aLight");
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
      if (lm && dir) defines.push("VN_LMDIR");
      if (lm && shadows) defines.push("VN_LMSHADOW");
      if (vl) defines.push("VN_VL");
      if (baked && hasSun) defines.push("VN_SUN");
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
      if (win?.mask && mat.normalMap) {
        defines.push("VN_WINDOW");
        own.uWinMask = { value: null };
        own.uWinLayer1 = { value: null };
        own.uWinLayer2 = { value: null };
        own.uWinOffset = { value: new THREE.Vector2(win.offset1 / 1024, win.offset2 / 1024) };
        own.uWinEmissive1 = { value: new THREE.Vector3(...three(win.emissive1, [0, 0, 0])) };
        own.uWinEmissive2 = { value: new THREE.Vector3(...three(win.emissive2, [0, 0, 0])) };
        layerTexture(win.mask, own.uWinMask, false);
        layerTexture(win.layer1, own.uWinLayer1, true);
        layerTexture(win.layer2, own.uWinLayer2, true);
        if (win.layer2) defines.push("VN_WINDOW_ROOM");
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

  // ---- The sky -------------------------------------------------------------------------
  let sky: ThreeNS.Mesh | null = null;
  if (skyTex && light?.sky) {
    skyTex.wrapS = THREE.RepeatWrapping;
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      fog: false,
      uniforms: {
        tSky: { value: skyTex },
        uRange: { value: (light.sky.range ?? 1) * tune.sky * tune.baked },
        uTint: { value: new THREE.Vector3(...three(light.sky.tint, [1, 1, 1])) },
        uYaw: { value: light.sky.yaw ?? 0 },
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
        uniform float uRange, uYaw;
        uniform vec3 uTint;
        void main() {
          vec3 d = normalize( vDir );
          vec2 uv = vec2( atan( d.z, d.x ) * 0.15915494 + 0.5 + uYaw, acos( clamp( d.y, -1.0, 1.0 ) ) * 0.31830989 );
          // The seam: the wrap in u would otherwise pick the smallest mip.
          vec3 c = textureGrad( tSky, uv, dFdx( d.xz ) * 0.16, dFdy( d.xz ) * 0.16 ).rgb;
          gl_FragColor = vec4( c * c * uRange * uTint, 1.0 );
        }`,
    });
    skyTex.generateMipmaps = true;
    skyTex.minFilter = THREE.LinearMipmapLinearFilter;
    skyTex.needsUpdate = true;
    sky = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
    sky.frustumCulled = false;
    sky.renderOrder = -10;
    sky.name = "vanity-sky";
  }

  return {
    uniforms,
    textures,
    sky,
    counts,
    dispose() {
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
  uniform float uVlRange;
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
float vnGlassOpacity = 1.0;
float vnWindowPane = 0.0;
`;

/** After the base colour is read: the layers over or under it. */
const FRAGMENT_LAYERS = /* glsl */ `
#if defined( VN_BLEND ) && defined( USE_MAP )
  {
    // csgo_environment_blend: the second layer where the vertex paint says,
    // its edge broken up by the first layer's own shade (the game uses the
    // layers' height maps; a layer's dark joints fill first either way).
    vec4 second = texture2D( uBlendMap, vMapUv * uBlendScale );
    float paint = saturate( vBlend.x * 1.1 - 0.05 );
    float shade = dot( sampledDiffuseColor.rgb, vec3( 0.3333 ) );
    float share = smoothstep( 0.3, 0.7, paint + ( 0.5 - shade ) * 0.5 );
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
    float frame = texture2D( uWinMask, vMapUv ).r;
    vec4 curtain = texture2D( uWinLayer1, vMapUv + slide * uWinOffset.x );
    #ifdef VN_WINDOW_ROOM
      vec3 room = texture2D( uWinLayer2, vMapUv + slide * uWinOffset.y ).rgb;
    #else
      vec3 room = vec3( 0.02 );
    #endif
    vec3 inside = mix( room, curtain.rgb, curtain.a );
    diffuseColor.rgb = mix( inside, sampledDiffuseColor.rgb, frame ) * diffuse;
    totalEmissiveRadiance += mix( room * uWinEmissive2, curtain.rgb * uWinEmissive1, curtain.a ) * ( 1.0 - frame );
    vnWindowPane = 1.0 - frame;
  }
#endif
#ifdef VN_GLASS
  // csgo_glass: the base colour is the dust on the pane, its alpha how opaque.
  vnGlassOpacity = diffuseColor.a;
#endif
`;

const FRAGMENT_ROUGHNESS = /* glsl */ `
#ifdef VN_WET
  // A map that rains: stone carries a film of water.
  roughnessFactor *= uWet;
#endif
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
    #ifdef VN_LMDIR
      // Second-order SH: the constant band, the linear band along one
      // (luminance-weighted) direction, and the zonal band rebuilt along it
      // (lighting.slang EvaluateLightmapSH; × π, three's Lambert divides).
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
    irradiance += vVl.rgb * vVl.rgb * uVlRange;
    vnVis = vVl.a;
  #endif
  #ifdef VN_SUN
  {
    IncidentLight sunLight;
    sunLight.direction = normalize( ( viewMatrix * vec4( uSunDir, 0.0 ) ).xyz );
    sunLight.color = uSunColor * vnVis * saturate( 1.0 - dot( vnShadow, uSunMask ) );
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
    // last third of the range, inside the lamp's cone.
    float fade = ( 1.0 / max( dist * dist, 0.01 ) ) * smoothstep( range, range * 0.66, dist );
    if ( uLampDir[ i ].w > -1.5 ) fade *= smoothstep( uLampDir[ i ].w, uLampColor[ i ].w, dot( - l, uLampDir[ i ].xyz ) );
    fade *= saturate( 1.0 - dot( vnShadow, uLampMask[ i ] ) );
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
    gl_FragColor = vec4( lit, 1.0 - dot( through, vec3( 0.3333 ) ) * clear );
  }
#endif
`;
