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
 * FROST lives next to rain in the same shader (g_vFrostState, materials/dev/
 * frost) and is meant to slot in here the same way: its uniforms beside
 * RainUniforms, its GLSL as a FROST block after the rain one (it reads the
 * refracted UV and the rain's roughness), switched by its own uniform. Not
 * ported yet.
 *
 * Wet twins, not patched originals: a weapon's materials can be shared with
 * the parsed-GLB cache (an unpainted weapon) and with every other viewer of
 * it, and their compiled programs are what every other preset draws with. So
 * rain swaps each mesh to a private clone that compiles to its own program, and
 * dry swaps it back — the dry weapon is never recompiled and never changes.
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

// ---- The shader patch ----------------------------------------------------------

const RAIN_VERTEX_PARS = /* glsl */ `
varying vec3 vRainWP;
varying vec2 vRainUv;
varying float vRainObjX;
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
  reflectedLight.directDiffuse += diffNL * directLight.color * BRDF_Lambert( material.diffuseContribution ) * ( 1.0 - F );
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
 * Patch a compiled-to-be shader with rain. Called from a wet twin's
 * onBeforeCompile AFTER whatever the original material patches (paint SFX), so
 * the SFX mask is refracted too — in the game it is a channel of the same
 * rough/metal texture.
 */
export function patchRain(THREE: Three, shader: ThreeNS.WebGLProgramParametersWithUniforms, uniforms: RainUniforms) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = shader.vertexShader
    .replace("#include <common>", `#include <common>\n${RAIN_VERTEX_PARS}`)
    .replace("#include <project_vertex>", `#include <project_vertex>\n${RAIN_VERTEX}`);

  let fs = shader.fragmentShader
    .replace("#include <common>", `#include <common>\n${RAIN_FRAGMENT_PARS}`)
    .replace("#include <lights_physical_pars_fragment>", `#include <lights_physical_pars_fragment>\n${RAIN_LIGHTING}`)
    .replace("#include <map_fragment>", `${RAIN_BEGIN}\n#include <map_fragment>`)
    // After the normal map AND anything a patch added behind it (paint SFX's
    // flakes), before clearcoat and the albedo effects that follow.
    .replace("#include <clearcoat_normal_fragment_begin>", `${RAIN_MATERIAL}\n#include <clearcoat_normal_fragment_begin>`)
    .replace("#include <lights_fragment_end>", `#include <lights_fragment_end>\n${RAIN_GLINT}`);
  for (const c of TEXTURE_CHUNKS) fs = expand(THREE, fs, c);
  // The environment's BRDF and reflection take the specular normal; its
  // irradiance keeps the diffuse one (the game's ambient uses N).
  fs = expand(THREE, fs, "lights_fragment_begin", (s) =>
    s.replace("float dotNVms = saturate( dot( geometryNormal, geometryViewDir ) );", "float dotNVms = saturate( dot( rainSpecN, geometryViewDir ) );"),
  );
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
  readonly uniforms: RainUniforms;
  /** Wet twins on (rain) or the originals back (dry). */
  setRain(on: boolean): void;
  readonly raining: boolean;
  /** Re-copy every twin from its original, after the original changed (a
   *  re-composite re-points its maps, paint SFX re-patches it). */
  sync(): void;
  /** The timer, per frame. `rate` is the timer speed knob (0 freezes it). */
  tick(dtSeconds: number, rate: number): void;
  dispose(): void;
}

/**
 * Rain for one viewer's weapon. `meshes` is asked every time rain turns on or
 * the twins are re-synced, so it can follow a material swap.
 */
export function createWeaponWeather(THREE: Three, meshes: () => ThreeNS.Mesh[]): WeaponWeather {
  const uniforms = createRainUniforms(THREE);
  /** original -> its wet twin. */
  const twins = new Map<Mat, Mat>();
  /** Every twin, so one is never twinned again. */
  const isTwin = new WeakSet<ThreeNS.Material>();
  let raining = false;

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
    // closure), then the rain over it. Read at compile time, so a re-patched
    // original is picked up by the next compile.
    twin.onBeforeCompile = (shader, renderer) => {
      orig.onBeforeCompile.call(twin, shader, renderer);
      patchRain(THREE, shader, uniforms);
    };
    twin.customProgramCacheKey = () => `${orig.customProgramCacheKey()}|rain1`;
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
    get raining() {
      return raining;
    },
    setRain(on) {
      if (on === raining) return;
      raining = on;
      if (on) remap((m) => (isRainable(m) ? twinOf(m) : m));
      else remap(originalOf);
    },
    sync() {
      for (const [o, t] of twins) copyInto(t, o);
      // A mesh that has been handed a NEW original since (a material swap)
      // gets a twin of that one.
      if (raining) remap((m) => (isRainable(m) ? twinOf(m) : m));
    },
    tick(dt, rate) {
      // Wrapped well inside float precision: fract() of a timer that has run
      // for a day would step visibly. 1000 s is a whole number of every cycle
      // the shader runs at speed 1 (10 s, 5 s).
      uniforms.uRainTimer.value = (uniforms.uRainTimer.value + dt * rate) % 1000;
    },
    dispose() {
      if (raining) remap(originalOf);
      raining = false;
      for (const t of twins.values()) t.dispose();
      twins.clear();
    },
  };
}
