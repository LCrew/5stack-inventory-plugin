// A CS2 vanity scene, cut down to what the 3D viewer draws behind an item.
//
// The vanity-scenes step exports a scene's world as the CLI writes it: every
// vertex stream the engine has (tangents, lightmap/blend UV sets, vertex paint),
// every material's colour, normal and packed rough/metal/AO maps at full size.
// For de_ancient_night_vanity that is a 102 MB GLB and 566 MB of textures
// (lossless WebP) — fine for a bake, and far too much to send a browser for a
// backdrop.
//
// This writes <map>.view.glb beside it, with:
//   - the scenery only: the preview models the game places with entities
//     (skinned: the pets, the eggs, their basket), the additive light shafts,
//     decals, the black unlit shells, the baking helpers and a prop's coarser
//     levels of detail are dropped; the sheets laid on walls (signs, ivy
//     stems: csgo_static_overlay) are kept, lifted a few millimetres off them;
//   - POSITION, NORMAL (8-bit, KHR_mesh_quantization), TEXCOORD_0 and 16-bit
//     indices where they fit — no tangents;
//   - ITS LIGHTING (scene-light.mjs): CS2's own baked lightmaps where the step
//     decoded them (SCENE_LIGHT) — the lightmap UV as TEXCOORD_1, the lightmaps
//     under scenes/<map>/ — and, for everything they do not cover (all of it,
//     when there are none), a light computed here per vertex from rays cast
//     against the scene (`_LIGHT`); the sun and the lamps in the extras;
//   - the vertex stream CS2's blend shaders mix their layers by, where a
//     primitive uses it: `_BLEND` (how much of the material's second layer —
//     moss over stone, brick under plaster);
//   - colour, normal, packed occlusion/roughness/metalness and self-illum maps,
//     re-encoded as lossy WebP AT THE SIZE THE VIEW NEEDS: a texture is as big
//     as the nearest surface wearing it is drawn (texSizes), up to
//     SCENE_MAX_TEX, all of them within SCENE_TEX_MEM_MB of GPU memory;
//   - the layers the export does not tie to a material — a blend's second
//     colour, a window's frame, mask and room (csgo_simple_3layer_parallax), a
//     pane's dust and tint (csgo_glass) — as textures named in the material's
//     extras (the viewer's shaders read them; a glTF viewer ignores them);
//   - the entity lump, parsed — markers, cameras, lights, fog, sky, the map's
//     rain parameters — in scenes[0].extras.vanity, which three hands the
//     viewer as gltf.scene.userData. The viewer decides which of them to use.
//
// The file stays a plain glTF any viewer draws (and the viewer before this one
// still reads): everything new is a custom attribute, an extra, or a file of
// its own.
//
//   node scripts/scene-lite.mjs <map>.glb <map>.json <models root> <out .view.glb> <out texture dir> <uri prefix>
//
// <models root> is where the export's textures were copied (flat, .png or the
// lossless .webp model-textures turns them into). SCENE_EXTRA_TEX names a
// folder of the extra layers' textures (flat, by the .vtex's base name) and
// SCENE_LIGHT the scene's decoded lighting. Needs `cwebp`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { loadSceneLight } from "./scene-light.mjs";

/** The largest a texture is sent at, on its longer side. */
const MAX_TEX = Number(process.env.SCENE_MAX_TEX ?? 2048);
/** The rows the viewer draws a scene at (vanityScene.ts), which is what a
 *  texture's size is measured against. */
const SCREEN_H = Number(process.env.SCENE_SCREEN_H ?? 1200);
/** GPU memory the cut's textures may take, mip chains included. */
const TEX_MEM_MB = Number(process.env.SCENE_TEX_MEM_MB ?? 256);
const EXTRA_TEX = process.env.SCENE_EXTRA_TEX ?? "";

const [srcGlb, reportPath, texRoot, outGlb, outTexDir, uriPrefix] = process.argv.slice(2);
if (!uriPrefix) {
  console.error("usage: scene-lite.mjs <map>.glb <map>.json <models root> <out .view.glb> <out texture dir> <uri prefix>");
  process.exit(2);
}

// ---- GLB in/out -----------------------------------------------------------------

function readGlb(buf) {
  if (buf.toString("ascii", 0, 4) !== "glTF") throw new Error("not a GLB");
  const jsonLen = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen));
  const binStart = 20 + jsonLen;
  const bin = binStart + 8 <= buf.length ? buf.subarray(binStart + 8, binStart + 8 + buf.readUInt32LE(binStart)) : Buffer.alloc(0);
  return { doc, bin };
}

function writeGlb(doc, bin) {
  let json = Buffer.from(JSON.stringify(doc), "utf8");
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const binPadded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const out = Buffer.concat([Buffer.alloc(12), Buffer.alloc(8), json, Buffer.alloc(8), binPadded]);
  out.write("glTF", 0, "ascii");
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  out.writeUInt32LE(binPadded.length, 20 + json.length);
  out.writeUInt32LE(0x004e4942, 24 + json.length);
  return out;
}

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** Read accessor `i` as plain numbers, whatever its storage. */
function readAccessor(doc, bin, i) {
  const a = doc.accessors[i];
  if (a.sparse) throw new Error(`accessor ${i} is sparse`);
  const bv = doc.bufferViews[a.bufferView];
  const comps = COMPONENTS[a.type];
  const size = BYTES[a.componentType];
  const stride = bv.byteStride ?? comps * size;
  const base = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
  const out = new Float64Array(a.count * comps);
  const rd = {
    5126: (o) => bin.readFloatLE(o),
    5125: (o) => bin.readUInt32LE(o),
    5123: (o) => bin.readUInt16LE(o),
    5121: (o) => bin.readUInt8(o),
    5122: (o) => bin.readInt16LE(o),
    5120: (o) => bin.readInt8(o),
  }[a.componentType];
  for (let k = 0; k < a.count; k++) {
    for (let c = 0; c < comps; c++) out[k * comps + c] = rd(base + k * stride + c * size);
  }
  if (a.normalized) {
    const div = { 5121: 255, 5123: 65535, 5120: 127, 5122: 32767 }[a.componentType] ?? 1;
    for (let k = 0; k < out.length; k++) out[k] = Math.max(-1, out[k] / div);
  }
  return { a, data: out, comps };
}

// ---- The entity lump ---------------------------------------------------------------

/** Every entity in a lump, as key -> value. Reads both spellings the CLI
 *  writes: the KV3 DATA block (`values = { key = value }`) and the .vents
 *  text (`====N====` rulers, `key "value"` lines). */
function parseEntities(text) {
  const out = [];
  const value = (v) => {
    v = v.trim();
    if (v.startsWith("[")) {
      const nums = v.replace(/[[\]]/g, "").split(",").map((s) => Number(s.trim()));
      return nums.every(Number.isFinite) ? nums : v;
    }
    const q = /^(?:resource_name:)?"(.*)"$/.exec(v);
    if (q) v = q[1];
    if (/^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v)) return Number(v);
    if (/^-?[\d.]+( -?[\d.]+){2,3}$/.test(v)) return v.split(" ").map(Number);
    return v;
  };
  if (/values\s*=\s*\{/.test(text)) {
    for (const m of text.matchAll(/values\s*=\s*\{([^{}]*)\}/g)) {
      const e = {};
      for (const line of m[1].split("\n")) {
        const kv = /^\s*([A-Za-z0-9_.:]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (kv) e[kv[1]] = value(kv[2]);
      }
      out.push(e);
    }
  } else {
    for (const block of text.split(/====\d+====/)) {
      const e = {};
      for (const line of block.split("\n")) {
        const kv = /^\s*([A-Za-z0-9_.:]+)\s+(.*?)\s*$/.exec(line);
        if (kv) e[kv[1]] = value(kv[2]);
      }
      if (e.classname) out.push(e);
    }
  }
  return out;
}

/** What the viewer reads, per class. Everything else in the lump stays in
 *  the report. */
const ENTITY_KEYS = {
  csgo_item_previewmodel: ["targetname", "origin", "angles", "weapon_state"],
  point_camera_vertical_fov: ["targetname", "origin", "angles", "VerticalFOV", "dof_enabled", "dof_near_blurry", "dof_near_crisp", "dof_far_crisp", "dof_far_blurry"],
  // `directlight` and `bakedshadowindex` say whether a light is drawn in real
  // time (src/vanityLight.ts stationaryLights).
  light_environment: ["origin", "angles", "color", "brightness", "colortemperature", "directlight", "bakedshadowindex", "enabled"],
  light_omni2: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "bakedshadowindex", "enabled"],
  light_barn: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "bakedshadowindex", "enabled", "size_params"],
  light_rect: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "bakedshadowindex", "enabled", "size_params"],
  light_spot: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "bakedshadowindex", "enabled", "innerconeangle", "outerconeangle"],
  env_gradient_fog: ["fogcolor", "fogstart", "fogend", "fogmaxopacity", "fogstrength", "heightfog", "fogstartheight", "fogendheight", "fogfalloffexponent"],
  env_sky: ["skyname", "brightnessscale", "tint_color"],
  post_processing_volume: ["minexposure", "maxexposure", "enableexposure"],
  // Every key: the weather (rain, wetness — and on a winter map whatever
  // drives the frost) is read off this entity, and which keys a new map sets
  // is not known in advance.
  info_map_parameters: "*",
  env_cubemap_fog: ["origin", "fogcolor", "fogstart", "fogend", "fogmaxopacity", "fogfalloffexponent", "heightfog", "fogheightstart", "fogheightend", "fogheightexponent", "cubemapsourcetype", "lodbias"],
  env_wind: "*",
  env_volumetric_fog_controller: "*",
};

// ---- What to keep -------------------------------------------------------------------

/** Shader families that are not scenery a backdrop wants. */
const DROP_SHADERS = /^(csgo_effects|csgo_black_unlit|csgo_character|csgo_decal|csgo_sprite)/;
/** Baking helpers and tool geometry, by node or material name. */
const DROP_NAMES = /blocklight|steam_backdrop|_physics|toolsskybox|tools\/|clip/i;

const shaderOf = (m) => m?.extras?.vmat?.ShaderName ?? "";
const intParams = (m) => m?.extras?.vmat?.IntParams ?? {};

/**
 * AN OVERLAY (csgo_static_overlay): a sheet laid on a wall — a shop's sign, the
 * ivy's stems, the streaks under a sill. Kept when it is one a glTF material
 * can say: blended by its alpha (F_BLEND_MODE 1) or cut out by it (2). The
 * others multiply into what is behind them. Returns the alphaMode, or null.
 */
function overlayMode(m) {
  if (!/^csgo_static_overlay/.test(shaderOf(m))) return null;
  return { 1: "BLEND", 2: "MASK" }[intParams(m).F_BLEND_MODE] ?? null;
}
/** Is this primitive's material scenery the cut draws? */
function drawn(m) {
  if (DROP_SHADERS.test(shaderOf(m)) || DROP_NAMES.test(m?.name ?? "")) return false;
  return !/^csgo_static_overlay/.test(shaderOf(m)) || overlayMode(m) !== null;
}
/** How far an overlay is lifted off its wall, metres: it is coplanar with it. */
const OVERLAY_LIFT_M = 0.004;
/** Written into the cut (extras.vanity.overlayLift) once the lift is along the
 *  unit normal: the viewer moves an older cut's overlays back itself
 *  (src/vanityLight.ts OLD_OVERLAY_LIFT_M). */
const OVERLAY_LIFT_VERSION = 2;

/**
 * Roughness for a material the export gave no rough/metal map. A wet surface's
 * sheen is what makes a night street read as one, so it gets the glossiest
 * number.
 */
function roughnessFor(m) {
  if (intParams(m).F_WETNESS) return 0.42;
  if (/foliage/.test(shaderOf(m))) return 0.7;
  return 0.75;
}

// ---- Images --------------------------------------------------------------------------

function imageSize(file) {
  const fd = fs.openSync(file, "r");
  const b = Buffer.alloc(64);
  fs.readSync(fd, b, 0, 64, 0);
  fs.closeSync(fd);
  if (b.toString("ascii", 1, 4) === "PNG") return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const kind = b.toString("ascii", 12, 16);
    if (kind === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

/** A texture's file: an export image's uri, or a material's .vtex path (the
 *  CLI names a decoded texture by the .vtex's base name). */
function findSource(uri) {
  const base = path.basename(decodeURIComponent(uri));
  const stem = base.replace(/\.[a-z0-9]+$/i, "");
  for (const dir of EXTRA_TEX ? [texRoot, EXTRA_TEX] : [texRoot]) {
    for (const cand of [base, `${stem}.webp`, `${stem}.png`]) {
      const p = path.join(dir, cand);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

// ---- Main ------------------------------------------------------------------------------

const { doc, bin } = readGlb(fs.readFileSync(srcGlb));
// The shape-only export (no --gltf_export_materials) has no materials at all:
// every primitive gets one plain stand-in, so a cut of it still renders (clay).
doc.materials ??= [];
const STAND_IN = doc.materials.length;
doc.materials.push({ name: "stand_in", pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1] } });
for (const mesh of doc.meshes ?? []) for (const p of mesh.primitives) p.material ??= STAND_IN;
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));

// Nodes: scenery only.
const keepNode = (n) => {
  if (n.mesh === undefined) return false;
  if (DROP_NAMES.test(n.name ?? "")) return false;
  const mesh = doc.meshes[n.mesh];
  return mesh.primitives.some((p) => {
    if (p.attributes.JOINTS_0 !== undefined) return false; // an entity's preview model
    return drawn(doc.materials[p.material]);
  });
};

const out = {
  asset: { version: "2.0", generator: `scene-lite.mjs (from ${doc.asset?.generator ?? "?"})` },
  extensionsUsed: ["KHR_mesh_quantization"],
  extensionsRequired: ["KHR_mesh_quantization"],
  scene: 0,
  scenes: [{ name: doc.scenes?.[0]?.name ?? "scene", nodes: [] }],
  nodes: [],
  meshes: [],
  materials: [],
  textures: [],
  images: [],
  samplers: doc.samplers ?? [],
  accessors: [],
  bufferViews: [],
  buffers: [{ byteLength: 0 }],
};
const chunks = [];
let binLen = 0;
const pushView = (buf, target) => {
  const pad = (4 - (binLen % 4)) % 4;
  if (pad) {
    chunks.push(Buffer.alloc(pad));
    binLen += pad;
  }
  out.bufferViews.push({ buffer: 0, byteOffset: binLen, byteLength: buf.length, ...(target ? { target } : {}) });
  chunks.push(buf);
  binLen += buf.length;
  return out.bufferViews.length - 1;
};

// TEXTURES ARE ASKED FOR FIRST AND ENCODED LAST: how big one is sent depends
// on how large the nearest surface wearing it is drawn, which is only known
// once every mesh has been through (texSizes).
/** role: colour | normal | orm | mask. */
const wanted = []; // { src, role, need, image }
const wantedByKey = new Map();
const texByKey = new Map();
fs.mkdirSync(outTexDir, { recursive: true });

function wantTexture(src, role, sampler) {
  if (!src) return undefined;
  const key = `${src}|${role}`;
  let w = wantedByKey.get(key);
  if (!w) {
    out.images.push({ name: path.basename(src).replace(/\.[a-z0-9]+$/i, "") });
    w = { src, role, need: 0, image: out.images.length - 1 };
    wanted.push(w);
    wantedByKey.set(key, w);
  }
  const tkey = `${w.image}|${sampler ?? "-"}`;
  let t = texByKey.get(tkey);
  if (t === undefined) {
    out.textures.push({ ...(sampler !== undefined ? { sampler } : {}), source: w.image });
    t = out.textures.length - 1;
    texByKey.set(tkey, t);
  }
  return { index: t, want: w };
}

/** An export texture reference, as a texture of the cut. */
function liteTexture(ref, role, wants) {
  if (!ref) return undefined;
  const t = doc.textures[ref.index];
  const img = doc.images[t.source];
  const got = wantTexture(img?.uri ? findSource(img.uri) : null, role, t.sampler);
  if (!got) return undefined;
  wants.push(got.want);
  return { index: got.index, ...(ref.scale !== undefined ? { scale: ref.scale } : {}) };
}

/** A texture the export left out, by the material's own .vtex path. */
function extraTexture(vtex, role, wants) {
  const got = vtex ? wantTexture(findSource(vtex), role, 0) : undefined;
  if (!got) return undefined;
  wants.push(got.want);
  return { index: got.index };
}

const matMap = new Map();
/** Per cut material: the textures it wears, and the streams it reads. */
const matInfo = [];
const missingLayers = new Set();

function liteMaterial(i) {
  if (matMap.has(i)) return matMap.get(i);
  const m = doc.materials[i];
  const pbr = m.pbrMetallicRoughness ?? {};
  const v = m.extras?.vmat ?? {};
  const shader = v.ShaderName ?? "";
  const tp = v.TextureParams ?? {};
  const fp = v.FloatParams ?? {};
  const vp = v.VectorParams ?? {};
  const flags = Object.fromEntries(Object.entries(v.IntParams ?? {}).filter(([k]) => k.startsWith("F_")));
  const wants = [];
  const info = { wants, blend: false };
  const overlay = overlayMode(m);
  const extras = { shader, flags, ...(overlay ? { overlay: true } : {}) };

  let color = liteTexture(pbr.baseColorTexture, "colour", wants);
  const orm = liteTexture(pbr.metallicRoughnessTexture, "orm", wants);
  const normal = liteTexture(m.normalTexture, "normal", wants);
  const emissive = liteTexture(m.emissiveTexture, "colour", wants);
  const miss = (name) => {
    if (tp[name]) missingLayers.add(tp[name]);
    return undefined;
  };

  if (/_blend/.test(shader) && tp.g_tColor2 && tp.g_tColor2 !== tp.g_tColor1) {
    // THE SECOND LAYER, by vertex paint (`_BLEND`.x): moss over stone, brick
    // under plaster. The export ties only the first layer to the material.
    const color2 = extraTexture(tp.g_tColor2, "colour", wants) ?? miss("g_tColor2");
    if (color2) {
      info.blend = true;
      extras.blend = {
        color: color2,
        ...(vp.g_vTextureColorTint2 ? { tint: vp.g_vTextureColorTint2.slice(0, 3) } : {}),
        ...(vp.g_vTexCoordScale2 ? { scale: vp.g_vTexCoordScale2.slice(0, 2) } : {}),
        ...(fp.g_flBlendSoftness2 !== undefined ? { softness: fp.g_flBlendSoftness2 } : {}),
      };
    }
  } else if (/3layer_parallax/.test(shader)) {
    // A WINDOW: a frame and pane (layer 0, where its mask is white) over a
    // curtain (layer 1, by its alpha) over the room (layer 2), each drawn a
    // depth behind the surface. The export hands layer 1 over as the base
    // colour — a lit white curtain across the whole window.
    const frame = extraTexture(tp.g_tColor, "colour", wants) ?? miss("g_tColor");
    const mask = extraTexture(tp.g_tLayer0Mask, "mask", wants) ?? miss("g_tLayer0Mask");
    const layer1 = extraTexture(tp.g_tLayer1Color, "colour", wants) ?? color;
    const layer2 = extraTexture(tp.g_tLayer2Color, "colour", wants) ?? miss("g_tLayer2Color");
    extras.window = {
      ...(mask ? { mask } : {}),
      ...(layer1 ? { layer1 } : {}),
      ...(layer2 ? { layer2 } : {}),
      offset1: fp.g_flLayer1Offset ?? 0,
      offset2: fp.g_flLayer2Offset ?? 0,
      emissive1: (vp.g_vLayer1EmissiveTint ?? [1, 1, 1]).slice(0, 3).map((c) => c * (fp.g_flLayer1EmissiveLevel ?? 0)),
      emissive2: (vp.g_vLayer2EmissiveTint ?? [1, 1, 1]).slice(0, 3).map((c) => c * (fp.g_flLayer2EmissiveLevel ?? 0)),
    };
    if (frame) color = frame;
  } else if (/^csgo_glass/.test(shader)) {
    // A PANE: dust (its alpha is how opaque) over a tint that colours what is
    // seen through it.
    const dust = extraTexture(tp.g_tGlassDust, "colour", wants) ?? miss("g_tGlassDust");
    const tint = extraTexture(tp.g_tGlassTintColor, "colour", wants) ?? miss("g_tGlassTintColor");
    extras.glass = { ...(tint ? { tint } : {}), color: (vp.GlassTintColor ?? [1, 1, 1]).slice(0, 3) };
    if (dust) color = dust;
  }

  const lm = {
    name: m.name,
    pbrMetallicRoughness: {
      ...(pbr.baseColorFactor ? { baseColorFactor: pbr.baseColorFactor } : {}),
      ...(color ? { baseColorTexture: color } : {}),
      // With the export's own packed map the factors are the export's (1, 1
      // unless it says otherwise); without, a constant per shader family.
      ...(orm
        ? { metallicRoughnessTexture: orm, metallicFactor: pbr.metallicFactor ?? 1, roughnessFactor: pbr.roughnessFactor ?? 1 }
        : { metallicFactor: 0, roughnessFactor: roughnessFor(m) }),
    },
    ...(normal ? { normalTexture: normal } : {}),
    ...(orm && m.occlusionTexture ? { occlusionTexture: { index: orm.index } } : {}),
    ...(emissive ? { emissiveTexture: emissive, emissiveFactor: m.emissiveFactor ?? [1, 1, 1] } : {}),
    ...(overlay ? { alphaMode: overlay } : m.alphaMode ? { alphaMode: m.alphaMode } : {}),
    ...(m.alphaCutoff !== undefined ? { alphaCutoff: m.alphaCutoff } : {}),
    ...(m.doubleSided ? { doubleSided: true } : {}),
    extras,
  };
  out.materials.push(lm);
  matInfo.push(info);
  matMap.set(i, out.materials.length - 1);
  return out.materials.length - 1;
}

/**
 * How many pixels of the picture one whole repeat of a material's texture
 * covers, at most, on this primitive: metres per UV unit × the picture's
 * pixels per metre where the primitive comes nearest a camera. That number IS
 * the texture size worth sending.
 */
function drawnSize(pos, uv, idx, used, matrix) {
  if (!uv) return 0;
  let world = 0;
  let tex = 0;
  for (let k = 0; k + 2 < idx.length; k += 3) {
    const a = used[idx[k]] * 3;
    const b = used[idx[k + 1]] * 3;
    const c = used[idx[k + 2]] * 3;
    const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]];
    const e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
    world += Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]);
    const ua = (a / 3) * 2;
    const ub = (b / 3) * 2;
    const uc = (c / 3) * 2;
    tex += Math.abs((uv[ub] - uv[ua]) * (uv[uc + 1] - uv[ua + 1]) - (uv[uc] - uv[ua]) * (uv[ub + 1] - uv[ua + 1]));
  }
  if (!(tex > 1e-9) || !(world > 0)) return 0;
  const metresPerUv = Math.sqrt(world / tex);
  let near = Infinity;
  for (const v of used) {
    let x = pos[v * 3];
    let y = pos[v * 3 + 1];
    let z = pos[v * 3 + 2];
    if (matrix) [x, y, z] = [matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12], matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13], matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]];
    for (const e of eyes) {
      const d = (x - e[0]) ** 2 + (y - e[1]) ** 2 + (z - e[2]) ** 2;
      if (d < near) near = d;
    }
  }
  const dist = Math.max(EYE_NEAR_M, Math.sqrt(near));
  return metresPerUv * (SCREEN_H / (2 * dist * Math.tan((eyeFov * Math.PI) / 360)));
}

/** The export's lightmap UV set on a primitive: its last UV set that is an
 *  unwrap — inside the unit square, and not a point. (CS2 keeps it after the
 *  layers' own second UV set; which set a material reads it from is in the
 *  compiled shader's input signature, which the export does not carry.) */
function lightmapUv(p, srcIdx) {
  for (const key of ["TEXCOORD_3", "TEXCOORD_2", "TEXCOORD_1"]) {
    const ai = p.attributes[key];
    if (ai === undefined || doc.accessors[ai].type !== "VEC2") continue;
    const { data } = readAccessor(doc, bin, ai);
    let lo0 = Infinity, lo1 = Infinity, hi0 = -Infinity, hi1 = -Infinity;
    for (const v of srcIdx) {
      const x = data[v * 2];
      const y = data[v * 2 + 1];
      if (x < lo0) lo0 = x;
      if (x > hi0) hi0 = x;
      if (y < lo1) lo1 = y;
      if (y > hi1) hi1 = y;
    }
    if (lo0 >= -1e-4 && lo1 >= -1e-4 && hi0 <= 1.0001 && hi1 <= 1.0001 && (hi0 - lo0 > 1e-6 || hi1 - lo1 > 1e-6)) return data;
  }
  return null;
}

const stats = { lightmapped: 0, vertexLit: 0, unlit: 0, blended: 0, lodTriangles: 0 };

/**
 * THE COARSER LEVELS OF DETAIL of a prop, which the export writes beside the
 * finest: more nodes of the same name, each a mesh of the same material in the
 * same place with fewer triangles (a scooter at 25k, 13k and 5k). Drawn
 * together they fight over every pixel. A primitive is one when another of a
 * node of its name and its material fills the same box with more triangles.
 * Returns them as `mesh:primitive`.
 */
function coarserLods(nodes) {
  const out = new Set();
  const byName = new Map();
  for (const n of nodes) {
    if (n.mesh === undefined) continue;
    if (!byName.has(n.name)) byName.set(n.name, []);
    byName.get(n.name).push(n);
  }
  for (const group of byName.values()) {
    const list = [];
    const meshes = new Set(group.map((n) => n.mesh));
    if (group.length < 2 && doc.meshes[group[0].mesh].primitives.length < 2) continue;
    for (const mi of meshes) {
      doc.meshes[mi].primitives.forEach((p, i) => {
        if (p.attributes.JOINTS_0 !== undefined || p.indices === undefined || (p.mode ?? 4) !== 4 || !drawn(doc.materials[p.material])) return;
        list.push({ key: `${mi}:${i}`, p, b: primBounds(p), n: doc.accessors[p.indices].count });
      });
    }
    for (const a of list) {
      for (const b of list) {
        if (a === b || a.p.material !== b.p.material || b.n <= a.n) continue;
        const diag = Math.hypot(b.b.max[0] - b.b.min[0], b.b.max[1] - b.b.min[1], b.b.max[2] - b.b.min[2]);
        const tol = 0.04 * diag + 0.02;
        if ([0, 1, 2].every((c) => Math.abs(a.b.min[c] - b.b.min[c]) <= tol && Math.abs(a.b.max[c] - b.b.max[c]) <= tol)) {
          out.add(a.key);
          break;
        }
      }
    }
  }
  return out;
}
let lods = new Set();

function liteMesh(meshIndex, matrix) {
  const mesh = doc.meshes[meshIndex];
  const prims = [];
  for (const [primIndex, p] of mesh.primitives.entries()) {
    if (p.attributes.JOINTS_0 !== undefined) continue;
    if (lods.has(`${meshIndex}:${primIndex}`)) {
      stats.lodTriangles += doc.accessors[p.indices].count / 3;
      continue;
    }
    const m = doc.materials[p.material];
    if (!drawn(m)) continue;
    if ((p.mode ?? 4) !== 4) continue;
    const pos = readAccessor(doc, bin, p.attributes.POSITION);
    const nrm = p.attributes.NORMAL !== undefined ? readAccessor(doc, bin, p.attributes.NORMAL) : null;
    const lift = overlayMode(m) && nrm ? OVERLAY_LIFT_M : 0;
    const uv = p.attributes.TEXCOORD_0 !== undefined ? readAccessor(doc, bin, p.attributes.TEXCOORD_0) : null;
    const srcIdx = p.indices !== undefined ? readAccessor(doc, bin, p.indices).data : Float64Array.from({ length: pos.a.count }, (_, k) => k);
    // ONLY THE VERTICES THIS PRIMITIVE DRAWS. The export writes an
    // aggregate's whole vertex buffer (every banyan on the map, ~98k
    // vertices) into each of its fragments, which then index a slice of it:
    // nine fragments, nine copies. Compacting to what the indices reach is
    // most of this file's saving.
    const remap = new Int32Array(pos.a.count).fill(-1);
    const used = [];
    const idx = new Uint32Array(srcIdx.length);
    for (let k = 0; k < srcIdx.length; k++) {
      const v = srcIdx[k];
      if (remap[v] < 0) {
        remap[v] = used.length;
        used.push(v);
      }
      idx[k] = remap[v];
    }
    const n = used.length;
    const material = liteMaterial(p.material);
    const info = matInfo[material];
    const need = drawnSize(pos.data, uv?.data, idx, used, matrix);
    for (const w of info.wants) w.need = Math.max(w.need, need || UNMEASURED_PX);
    const attributes = {};
    {
      const buf = Buffer.alloc(n * 12);
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < n; k++) {
        // Along the UNIT normal: the export's normals are not unit length
        // (an overlay's came out ~99 long), and lifting by the raw one put
        // the Warehouse's floor litter 40 cm up in the air and Italy's ivy
        // and signs 40 cm off the walls (cuts before OVERLAY_LIFT_VERSION).
        const s3 = used[k] * 3;
        const len = lift ? Math.hypot(nrm.data[s3], nrm.data[s3 + 1], nrm.data[s3 + 2]) || 1 : 1;
        for (let c = 0; c < 3; c++) {
          const x = pos.data[s3 + c] + (lift ? (nrm.data[s3 + c] / len) * lift : 0);
          buf.writeFloatLE(x, (k * 3 + c) * 4);
          lo[c] = Math.min(lo[c], x);
          hi[c] = Math.max(hi[c], x);
        }
      }
      out.accessors.push({ bufferView: pushView(buf, 34962), componentType: 5126, count: n, type: "VEC3", min: lo, max: hi });
      attributes.POSITION = out.accessors.length - 1;
    }
    /** Four bytes a vertex, normalised: a colour-like stream. */
    const bytes4 = (fill, signed = false) => {
      const buf = Buffer.alloc(n * 4);
      for (let k = 0; k < n; k++) fill(buf, k * 4, used[k]);
      const view = pushView(buf, 34962);
      out.bufferViews[view].byteStride = 4;
      return { bufferView: view, componentType: signed ? 5120 : 5121, normalized: true, count: n };
    };
    if (nrm) {
      // 8-bit, padded to 4 bytes a vertex (the spec's vertex alignment).
      out.accessors.push({
        ...bytes4((buf, o, v) => {
          const s = v * 3;
          const l = Math.hypot(nrm.data[s], nrm.data[s + 1], nrm.data[s + 2]) || 1;
          for (let c = 0; c < 3; c++) buf.writeInt8(Math.round((nrm.data[s + c] / l) * 127), o + c);
        }, true),
        type: "VEC3",
      });
      attributes.NORMAL = out.accessors.length - 1;
    }
    if (uv) {
      const buf = Buffer.alloc(n * 8);
      for (let k = 0; k < n; k++) {
        buf.writeFloatLE(uv.data[used[k] * 2], k * 8);
        buf.writeFloatLE(uv.data[used[k] * 2 + 1], k * 8 + 4);
      }
      out.accessors.push({ bufferView: pushView(buf, 34962), componentType: 5126, count: n, type: "VEC2" });
      attributes.TEXCOORD_0 = out.accessors.length - 1;
    }
    if (light) {
      // World-space copies for the lighting: what this primitive blocks, and
      // where its vertices are.
      const world = new Float32Array(n * 3);
      const worldN = nrm ? new Float32Array(n * 3) : null;
      for (let k = 0; k < n; k++) {
        const s3 = used[k] * 3;
        const v = [pos.data[s3], pos.data[s3 + 1], pos.data[s3 + 2]];
        const w = matrix ? [matrix[0] * v[0] + matrix[4] * v[1] + matrix[8] * v[2] + matrix[12], matrix[1] * v[0] + matrix[5] * v[1] + matrix[9] * v[2] + matrix[13], matrix[2] * v[0] + matrix[6] * v[1] + matrix[10] * v[2] + matrix[14]] : v;
        world.set(w, k * 3);
        if (worldN) {
          const q = [nrm.data[s3], nrm.data[s3 + 1], nrm.data[s3 + 2]];
          worldN.set(matrix ? [matrix[0] * q[0] + matrix[4] * q[1] + matrix[8] * q[2], matrix[1] * q[0] + matrix[5] * q[1] + matrix[9] * q[2], matrix[2] * q[0] + matrix[6] * q[1] + matrix[10] * q[2]] : q, k * 3);
        }
      }
      // Leaves, panes and the sheets on walls let the light by.
      if (!m?.alphaMode && !overlayMode(m) && !/^csgo_glass/.test(shaderOf(m))) {
        const tris = new Float32Array(idx.length * 3);
        for (let k = 0; k < idx.length; k++) tris.set(world.subarray(idx[k] * 3, idx[k] * 3 + 3), k * 3);
        light.addOccluder(tris);
      }
      // CS2's lightmap where the map has one for this surface (TEXCOORD_1),
      // else a light computed per vertex (`_LIGHT`) — see scene-light.mjs.
      const lm = light.lightmap ? lightmapUv(p, srcIdx) : null;
      if (lm) {
        // 16-bit: a texel of a 4096 lightmap in sixteen steps.
        const buf = Buffer.alloc(n * 4);
        for (let k = 0; k < n; k++) {
          buf.writeUInt16LE(Math.round(Math.min(1, Math.max(0, lm[used[k] * 2] * light.uvScale[0])) * 65535), k * 4);
          buf.writeUInt16LE(Math.round(Math.min(1, Math.max(0, lm[used[k] * 2 + 1] * light.uvScale[1])) * 65535), k * 4 + 2);
        }
        out.accessors.push({ bufferView: pushView(buf, 34962), componentType: 5123, normalized: true, count: n, type: "VEC2" });
        attributes.TEXCOORD_1 = out.accessors.length - 1;
        stats.lightmapped += idx.length / 3;
      } else {
        // Filled when every mesh is in (the rays need the whole scene).
        const buf = Buffer.alloc(n * 4, 255);
        if (light.vertexLight(world, worldN, buf)) {
          const view = pushView(buf, 34962);
          out.bufferViews[view].byteStride = 4;
          out.accessors.push({ bufferView: view, componentType: 5121, normalized: true, count: n, type: "VEC4" });
          attributes._LIGHT = out.accessors.length - 1;
          stats.vertexLit += idx.length / 3;
        } else stats.unlit += idx.length / 3;
      }
    }
    if (info.blend && p.attributes._TEXCOORD_4 !== undefined) {
      // x: the second layer's share; y: a third layer's; z: wetness; w: how
      // soft the blend's edge is.
      const bl = readAccessor(doc, bin, p.attributes._TEXCOORD_4).data;
      let any = false;
      for (const v of used) if (bl[v * 4] > 0.02) any = true;
      if (any) {
        out.accessors.push({
          ...bytes4((buf, o, v) => {
            for (let c = 0; c < 4; c++) buf[o + c] = Math.round(Math.min(1, Math.max(0, bl[v * 4 + c])) * 255);
          }),
          type: "VEC4",
        });
        attributes._BLEND = out.accessors.length - 1;
        stats.blended += idx.length / 3;
      }
    }
    const small = n <= 65535;
    const ib = Buffer.alloc(idx.length * (small ? 2 : 4));
    for (let k = 0; k < idx.length; k++) {
      if (small) ib.writeUInt16LE(idx[k], k * 2);
      else ib.writeUInt32LE(idx[k], k * 4);
    }
    out.accessors.push({ bufferView: pushView(ib, 34963), componentType: small ? 5123 : 5125, count: idx.length, type: "SCALAR" });
    prims.push({ attributes, indices: out.accessors.length - 1, material });
  }
  if (!prims.length) return -1;
  out.meshes.push({ name: mesh.name, primitives: prims });
  return out.meshes.length - 1;
}

/**
 * THE SIZE EACH TEXTURE IS SENT AT. `need` is how many pixels of the picture
 * one repeat of it covers on the nearest surface wearing it (drawnSize): the
 * nearest power of two to that, by role — a normal map at half its colour's
 * (its detail is the first thing depth of field takes, and it is the bulk of
 * the GPU memory), the packed occlusion/roughness map at half again. Then the
 * whole set is scaled down together until it fits TEX_MEM_MB.
 */
const ROLE = {
  colour: { scale: 1, min: 128, cap: 1, q: "82" },
  normal: { scale: 0.5, min: 128, cap: 0.5, q: "90" },
  orm: { scale: 0.5, min: 64, cap: 0.25, q: "84" },
  mask: { scale: 0.5, min: 64, cap: 0.5, q: "88" },
};
/** A texture no surface gave a measure for (no UVs to measure). */
const UNMEASURED_PX = 256;
function texSizes() {
  for (const w of wanted) w.size = imageSize(w.src) ?? { w: 512, h: 512 };
  const sized = (k) => {
    let mem = 0;
    for (const w of wanted) {
      const r = ROLE[w.role];
      const long = Math.max(w.size.w, w.size.h);
      const want = 2 ** Math.round(Math.log2(Math.max(1, w.need * r.scale * k)));
      const side = Math.min(long, Math.max(r.min, Math.min(MAX_TEX * r.cap, want)));
      const s = side / long;
      w.w = Math.max(1, Math.round(w.size.w * s));
      w.h = Math.max(1, Math.round(w.size.h * s));
      mem += w.w * w.h * 4 * (4 / 3);
    }
    return mem / 1e6;
  };
  let k = 1;
  let mem = sized(k);
  for (let i = 0; i < 24 && mem > TEX_MEM_MB; i++) mem = sized((k *= 0.9));
  return { scale: k, memMB: Math.round(mem) };
}

let texBytes = 0;
function encodeTextures() {
  for (const w of wanted) {
    const stem = path.basename(w.src).replace(/\.[a-z0-9]+$/i, "");
    // The size is in the name: two cuts of one scene share this folder, and
    // each sizes a texture for its own view.
    const name = `${stem}.${Math.max(w.w, w.h)}.webp`;
    const dst = path.join(outTexDir, name);
    if (!fs.existsSync(dst)) {
      const r = ROLE[w.role];
      // Data maps keep their channels apart (-sharp_yuv): lossy WebP halves
      // the chroma, and in a normal or a packed map chroma is the data.
      execFileSync("cwebp", ["-quiet", "-q", r.q, "-alpha_q", "90", ...(w.role === "colour" ? [] : ["-sharp_yuv"]), "-resize", String(w.w), String(w.h), w.src, "-o", dst]);
    }
    texBytes += fs.statSync(dst).size;
    out.images[w.image].uri = `${uriPrefix}${name}`;
  }
}

// ONE CUT PER USE. A vanity map is a whole level (warehouse_vanity's hall runs
// ~140 m, 8.6 M triangles) of which the game shows a few metres round one item
// spot at a time. A cut is centred on ONE spot (SCENE_CUT_MARKER: `[PR#]item`,
// the weapon's, by default; `[PR#]item6` for the case) and keeps:
//   - everything within SCENE_NEAR_M of it (the room round the item, in every
//     direction — the scene camera pad can turn the view), and
//   - whatever the spot's cameras can see, widened (field of view ×1.35, any
//     aspect up to 2.4:1), out to SCENE_FAR_M from the camera.
// The spot's cameras: those named by SCENE_CUT_CAMERAS (a regex: `cam_case`),
// else every camera within 4 m of the spot. With no such spot in the map the
// old rule applies: within SCENE_KEEP_M of any spot or camera. 0 keeps all.
const KEEP_M = Number(process.env.SCENE_KEEP_M ?? 25);
const NEAR_M = Number(process.env.SCENE_NEAR_M ?? 15);
const FAR_M = Number(process.env.SCENE_FAR_M ?? 30);
const CUT_MARKER = process.env.SCENE_CUT_MARKER ?? "[PR#]item";
const CUT_CAMERAS = process.env.SCENE_CUT_CAMERAS ? new RegExp(process.env.SCENE_CUT_CAMERAS) : null;
const INCH_M = 0.0254;
/** Source (x, y, z) inches -> the export's (y, z, x) metres. */
const srcPoint = (v) => {
  const o = Array.isArray(v) ? v : String(v ?? "").match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number);
  return o?.length === 3 ? [o[1] * INCH_M, o[2] * INCH_M, o[0] * INCH_M] : null;
};
/** A Source entity's forward (pitch, yaw degrees) in the export's axes. */
const srcForward = (angles) => {
  const a = Array.isArray(angles) ? angles : String(angles ?? "0 0 0").match(/-?[\d.]+/g)?.map(Number) ?? [0, 0, 0];
  const p = ((a[0] ?? 0) * Math.PI) / 180;
  const y = ((a[1] ?? 0) * Math.PI) / 180;
  const f = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)];
  return [f[1], f[2], f[0]];
};
const allEnts = Object.values(report.entities ?? {}).flatMap((t) => parseEntities(String(t)));
const anchors = [];
const markers = [];
const cameras = [];
for (const e of allEnts) {
  const at = srcPoint(e.origin);
  if (!at) continue;
  if (e.classname === "csgo_item_previewmodel") {
    anchors.push(at);
    markers.push({ name: String(e.targetname ?? ""), at });
  } else if (e.classname === "point_camera_vertical_fov") {
    anchors.push(at);
    cameras.push({ name: String(e.targetname ?? ""), at, fwd: srcForward(e.angles), fov: Number(e.VerticalFOV ?? e.fov ?? 45) || 45 });
  }
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const cutMarker = markers.find((m) => m.name === CUT_MARKER) ?? null;
const cutCameras = !cutMarker
  ? []
  : cameras
      .filter((c) => (CUT_CAMERAS ? CUT_CAMERAS.test(c.name) : Math.hypot(...sub(c.at, cutMarker.at)) < 4))
      .map((c) => {
        // The four side planes of a widened frustum, as inward normals.
        const fwd = norm(c.fwd);
        const right = norm(cross(fwd, [0, 1, 0]));
        const up = cross(right, fwd);
        const v = Math.min(1.45, ((c.fov * 1.35) / 2) * (Math.PI / 180));
        const h = Math.min(1.5, Math.atan(Math.tan(v) * 2.4));
        const plane = (axis, half, sign) => axis.map((x, i) => -sign * Math.cos(half) * x + Math.sin(half) * fwd[i]);
        return { ...c, fwd, planes: [plane(right, h, 1), plane(right, h, -1), plane(up, v, 1), plane(up, v, -1)] };
      });
/** A root node's local matrix (column-major), from `matrix` or TRS. */
function nodeMatrix(n) {
  if (n.matrix) return n.matrix;
  const [tx, ty, tz] = n.translation ?? [0, 0, 0];
  const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = n.scale ?? [1, 1, 1];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return [
    (1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0,
    2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0,
    2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
/**
 * A primitive's own bounds, from the vertices its indices reach — NOT the
 * accessor's min/max. An aggregate's fragments each carry the WHOLE merged
 * vertex buffer (see liteMesh), and its min/max with it: every crate-side
 * fragment along warehouse_vanity's 140 m hall claimed the hall's extent, so
 * the one 120 m away "came within" 6 m of the case and was kept (a 78 MB cut
 * for a view that sees 31 MB). The position read is cached for the run of
 * fragments that share it.
 */
let posCache = { key: -1, data: null };
const boundsCache = new Map();
function primBounds(p) {
  const key = `${p.attributes.POSITION}:${p.indices ?? "-"}`;
  if (boundsCache.has(key)) return boundsCache.get(key);
  if (posCache.key !== p.attributes.POSITION) posCache = { key: p.attributes.POSITION, data: readAccessor(doc, bin, p.attributes.POSITION).data };
  const pos = posCache.data;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const visit = (k) => {
    for (let c = 0; c < 3; c++) {
      const v = pos[k * 3 + c];
      if (v < lo[c]) lo[c] = v;
      if (v > hi[c]) hi[c] = v;
    }
  };
  if (p.indices !== undefined) for (const k of readAccessor(doc, bin, p.indices).data) visit(k);
  else for (let k = 0; k < pos.length / 3; k++) visit(k);
  const b = { min: lo, max: hi };
  boundsCache.set(key, b);
  return b;
}

/** Does this cut keep the node? Unknown bounds: yes. */
function nearAnAnchor(n) {
  if (cutMarker ? !NEAR_M && !FAR_M : !KEEP_M || !anchors.length) return true;
  const m = nodeMatrix(n);
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of doc.meshes[n.mesh].primitives) {
    if (p.attributes.POSITION === undefined) return true;
    const a = primBounds(p);
    if (!Number.isFinite(a.min[0])) continue;
    for (let c = 0; c < 8; c++) {
      const v = [c & 1 ? a.max[0] : a.min[0], c & 2 ? a.max[1] : a.min[1], c & 4 ? a.max[2] : a.min[2]];
      for (let r = 0; r < 3; r++) {
        const w = m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r];
        lo[r] = Math.min(lo[r], w);
        hi[r] = Math.max(hi[r], w);
      }
    }
  }
  const toBox = (q) => Math.hypot(...[0, 1, 2].map((r) => Math.max(lo[r] - q[r], 0, q[r] - hi[r])));
  if (!cutMarker) return anchors.some((q) => toBox(q) <= KEEP_M);
  if (toBox(cutMarker.at) <= NEAR_M) return true;
  // In a camera's (widened) view, within reach: the box's bounding sphere
  // against the four side planes, and its near side within FAR_M.
  const c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const r = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2;
  return cutCameras.some((cam) => {
    const d = sub(c, cam.at);
    const z = dot(d, cam.fwd);
    return z > -r && z - r < FAR_M && cam.planes.every((pl) => dot(d, pl) >= -r);
  });
}

// Where a texture's size is measured from (drawnSize): the cut's cameras, or
// the spot itself. Nothing is taken to be nearer than EYE_NEAR_M — the viewer
// clips the scene in front of the item.
const eyes = cutCameras.length ? cutCameras.map((c) => c.at) : cutMarker ? [cutMarker.at] : anchors.length ? anchors : [[0, 0, 0]];
const eyeFov = Math.max(20, Math.min(...(cutCameras.length ? cutCameras : [{ fov: 35 }]).map((c) => c.fov)));
const EYE_NEAR_M = Number(process.env.SCENE_EYE_NEAR_M ?? 1.5);

// The entities, parsed once here rather than in every browser.
const entities = [];
for (const e of allEnts) {
  const keys = ENTITY_KEYS[e.classname];
  if (!keys) continue;
  const kept = { classname: e.classname };
  if (keys === "*") Object.assign(kept, e);
  else for (const k of keys) if (e[k] !== undefined) kept[k] = e[k];
  entities.push(kept);
}

// The scene's lighting: CS2's own bake where the step decoded it (SCENE_LIGHT),
// computed from the scene's geometry where not. SCENE_LIGHT_OFF=1: neither.
fs.mkdirSync(outTexDir, { recursive: true });
const light = process.env.SCENE_LIGHT_OFF === "1" ? null : loadSceneLight(process.env.SCENE_LIGHT ?? "", { entities: allEnts, outDir: outTexDir, uriPrefix });

/** How far past the cut's own reach geometry is still kept as an occluder. */
const OCCLUDER_REACH_M = Number(process.env.SCENE_LIGHT_OCCLUDER_M ?? 10);
/** A node the cut leaves out still stands in the light's way. */
function occluderOnly(n) {
  if (!light?.computes) return;
  const matrix = nodeMatrix(n);
  // Only what stands within a ray's reach of the cut (a hall 140 m long is
  // eighteen million triangles of which a case's corner needs one).
  const centre = cutMarker?.at;
  const far = FAR_M + OCCLUDER_REACH_M;
  for (const p of doc.meshes[n.mesh].primitives) {
    const m = doc.materials[p.material];
    if (p.attributes.JOINTS_0 !== undefined || !drawn(m) || m?.alphaMode || overlayMode(m) || /^csgo_glass/.test(shaderOf(m)) || p.indices === undefined) continue;
    if (centre) {
      const b = primBounds(p);
      const d = Math.hypot(...[0, 1, 2].map((r) => Math.max(b.min[r] - centre[r], 0, centre[r] - b.max[r])));
      if (d > far) continue;
    }
    const pos = readAccessor(doc, bin, p.attributes.POSITION).data;
    const idx = readAccessor(doc, bin, p.indices).data;
    // Triangle by triangle: an aggregate's fragment is spread over the map.
    const tris = new Float32Array(idx.length * 3);
    let o = 0;
    for (let k = 0; k + 2 < idx.length; k += 3) {
      let near = !centre;
      for (let c = 0; c < 3; c++) {
        const v = idx[k + c] * 3;
        const x = pos[v], y = pos[v + 1], z = pos[v + 2];
        const w = [matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12], matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13], matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]];
        tris.set(w, o + c * 3);
        if (!near && Math.hypot(w[0] - centre[0], w[1] - centre[1], w[2] - centre[2]) <= far) near = true;
      }
      if (near) o += 9;
    }
    light.addOccluder(tris.subarray(0, o));
  }
}

lods = coarserLods(doc.scenes[0].nodes.map((ni) => doc.nodes[ni]).filter(keepNode));
const meshMap = new Map();
let dropped = 0;
let culled = 0;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
for (const ni of doc.scenes[0].nodes) {
  const n = doc.nodes[ni];
  if (!keepNode(n)) {
    dropped++;
    continue;
  }
  if (!nearAnAnchor(n)) {
    culled++;
    occluderOnly(n);
    continue;
  }
  let mi = meshMap.get(n.mesh);
  if (mi === undefined) {
    const m = nodeMatrix(n);
    mi = liteMesh(n.mesh, m.every((x, k) => Math.abs(x - IDENTITY[k]) < 1e-6) ? null : m);
    meshMap.set(n.mesh, mi);
  }
  if (mi < 0) {
    dropped++;
    continue;
  }
  const node = { name: n.name, mesh: mi };
  for (const k of ["matrix", "translation", "rotation", "scale"]) if (n[k]) node[k] = n[k];
  out.nodes.push(node);
  out.scenes[0].nodes.push(out.nodes.length - 1);
}

const sizing = texSizes();
encodeTextures();
// What the viewer lights the scene by: the lightmaps (written beside the
// textures), the sun and the lamps the game still lights in real time, the sky.
const lighting = light ? light.finish() : null;
out.scenes[0].extras = { vanity: { map: report.map, entities, overlayLift: OVERLAY_LIFT_VERSION, ...(lighting ? { light: lighting.extras } : {}) } };

const binAll = Buffer.concat(chunks);
out.buffers[0].byteLength = binAll.length;
if (!out.textures.length) delete out.textures;
if (!out.images.length) delete out.images;
if (!out.samplers.length) delete out.samplers;
fs.mkdirSync(path.dirname(outGlb), { recursive: true });
// The geometry meshopt-compressed (scene-pack.mjs): the viewer decodes it as it
// parses. SCENE_MESHOPT=0 writes it as before; an install without the
// meshoptimizer package does too, and says so.
let glbBytes = writeGlb(out, binAll);
let packed = null;
if (process.env.SCENE_MESHOPT !== "0") {
  const { packSceneGlb } = await import("./scene-pack.mjs");
  const bits = (v) => (Number(v) >= 8 && Number(v) <= 24 ? Number(v) : undefined);
  const r = await packSceneGlb(glbBytes, { posBits: bits(process.env.SCENE_MESHOPT_POS_BITS), uvBits: bits(process.env.SCENE_MESHOPT_UV_BITS) });
  if (r) {
    packed = { before: r.before, after: r.after };
    glbBytes = r.buf;
  } else console.error("scene-lite: meshoptimizer is not installed — the cut is written unpacked");
}
fs.writeFileSync(outGlb, glbBytes);
const summary = {
  path: outGlb,
  bytes: fs.statSync(outGlb).size,
  ...(packed ? { meshopt: packed } : {}),
  nodes: out.nodes.length,
  dropped,
  culled,
  cut: cutMarker ? { marker: cutMarker.name, cameras: cutCameras.map((c) => c.name), nearMetres: NEAR_M, farMetres: FAR_M } : { keepMetres: KEEP_M },
  materials: out.materials.length,
  images: wanted.length,
  textureBytes: texBytes,
  textureMemMB: sizing.memMB,
  textureScale: +sizing.scale.toFixed(2),
  textureSizes: Object.fromEntries([...new Set(wanted.map((w) => Math.max(w.w, w.h)))].sort((a, b) => b - a).map((s) => [s, wanted.filter((w) => Math.max(w.w, w.h) === s).length])),
  maxTexture: MAX_TEX,
  ...(missingLayers.size ? { missingLayers: [...missingLayers].sort() } : {}),
  triangles: stats,
  ...(lighting ? { light: lighting.summary } : {}),
  entities: entities.length,
};
console.log(JSON.stringify(summary));
