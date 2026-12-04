// A CS2 vanity scene, cut down to what the 3D viewer draws behind an item.
//
// The vanity-scenes step exports a scene's world as the CLI writes it: every
// vertex stream the engine has (tangents, three lightmap/blend UV sets, the
// foliage's wind weights in COLOR_0), every material's colour, normal and
// packed rough/metal/AO maps at full size. For de_ancient_night_vanity that is
// a 102 MB GLB and 566 MB of textures (lossless WebP) — fine for a bake, and
// far too much to send a browser for a backdrop that is drawn at a fraction of
// the pane's resolution and mostly out of focus.
//
// This writes <map>.view.glb beside it, with:
//   - the scenery only: the preview models the game places with entities
//     (skinned: the pets, the eggs, their basket), the additive light shafts,
//     decals, the black unlit shells and the baking helpers are dropped;
//   - POSITION, NORMAL (8-bit, KHR_mesh_quantization), TEXCOORD_0 and 16-bit
//     indices where they fit — no tangents, no lightmap/blend UVs, no COLOR_0
//     (on this export it is wind animation weights, not colour);
//   - colour, normal and self-illum maps only, re-encoded as lossy WebP at
//     most MAX_TEX on a side (normals half that), under scenes/<map>/
//     (rough/metal/AO dropped: a constant per shader family stands in — see
//     roughnessFor);
//   - the entity lump, parsed — markers, cameras, lights, fog, the map's
//     rain parameters — in scenes[0].extras.vanity, which three hands the
//     viewer as gltf.scene.userData. The viewer decides which of them to use.
//
//   node scripts/scene-lite.mjs <map>.glb <map>.json <models root> <out .view.glb> <out texture dir> <uri prefix>
//
// <models root> is where the export's textures were copied (flat, .png or the
// lossless .webp model-textures turns them into). Needs `cwebp`.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MAX_TEX = Number(process.env.SCENE_MAX_TEX ?? 512);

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
  light_environment: ["origin", "angles", "color", "brightness", "colortemperature"],
  light_omni2: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "enabled"],
  light_barn: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "enabled", "size_params"],
  light_rect: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "enabled", "size_params"],
  light_spot: ["targetname", "origin", "angles", "color", "brightness", "brightness_lumens", "colortemperature", "range", "directlight", "enabled", "innerconeangle", "outerconeangle"],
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
const DROP_SHADERS = /^(csgo_effects|csgo_static_overlay|csgo_black_unlit|csgo_character|csgo_decal|csgo_sprite)/;
/** Baking helpers and tool geometry, by node or material name. */
const DROP_NAMES = /blocklight|steam_backdrop|_physics|toolsskybox|tools\/|clip/i;

const shaderOf = (m) => m?.extras?.vmat?.ShaderName ?? "";
const intParams = (m) => m?.extras?.vmat?.IntParams ?? {};

/**
 * Roughness for a material whose rough/metal map is not sent. The scene is
 * mostly wet stone (F_WETNESS) and leaves; a wet surface's sheen is what makes
 * a night street read as one, so it gets the glossiest number.
 */
function roughnessFor(m) {
  if (intParams(m).F_WETNESS) return 0.42;
  if (/foliage/.test(shaderOf(m))) return 0.7;
  return 0.75;
}

// ---- Images --------------------------------------------------------------------------

function imageSize(file) {
  const b = fs.readFileSync(file);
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

function findSource(uri) {
  const base = path.basename(decodeURIComponent(uri));
  const stem = base.replace(/\.[a-z0-9]+$/i, "");
  for (const cand of [base, `${stem}.webp`, `${stem}.png`]) {
    const p = path.join(texRoot, cand);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ---- Main ------------------------------------------------------------------------------

const { doc, bin } = readGlb(fs.readFileSync(srcGlb));
const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));

// Nodes: scenery only.
const keepNode = (n) => {
  if (n.mesh === undefined) return false;
  if (DROP_NAMES.test(n.name ?? "")) return false;
  const mesh = doc.meshes[n.mesh];
  return mesh.primitives.some((p) => {
    if (p.attributes.JOINTS_0 !== undefined) return false; // an entity's preview model
    const m = doc.materials[p.material];
    return !DROP_SHADERS.test(shaderOf(m)) && !DROP_NAMES.test(m?.name ?? "");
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

const matMap = new Map();
const texMap = new Map();
const imgMap = new Map();
let texBytes = 0;
const writtenImages = [];
fs.mkdirSync(outTexDir, { recursive: true });

function liteImage(imgIndex, role) {
  const key = `${imgIndex}`;
  if (imgMap.has(key)) return imgMap.get(key);
  const img = doc.images[imgIndex];
  const src = img.uri ? findSource(img.uri) : null;
  if (!src) {
    imgMap.set(key, -1);
    return -1;
  }
  const stem = path.basename(src).replace(/\.[a-z0-9]+$/i, "");
  const dst = path.join(outTexDir, `${stem}.webp`);
  const size = imageSize(src) ?? { w: MAX_TEX, h: MAX_TEX };
  // Normals at half the colour's size: behind depth of field their detail is
  // the first thing to go, and they are the bulk of the GPU memory.
  const cap = role === "normal" ? MAX_TEX / 2 : MAX_TEX;
  const scale = Math.min(1, cap / Math.max(size.w, size.h));
  const w = Math.max(1, Math.round(size.w * scale));
  const h = Math.max(1, Math.round(size.h * scale));
  // Normals keep more bits than colour: a blocky normal reads as a dented
  // surface, a blocky colour behind depth of field does not read at all.
  const q = role === "normal" ? "90" : "80";
  execFileSync("cwebp", ["-quiet", "-q", q, "-alpha_q", "90", "-resize", String(w), String(h), src, "-o", dst]);
  texBytes += fs.statSync(dst).size;
  writtenImages.push(path.basename(dst));
  out.images.push({ name: img.name, uri: `${uriPrefix}${path.basename(dst)}` });
  const idx = out.images.length - 1;
  imgMap.set(key, idx);
  return idx;
}

function liteTexture(ref, role) {
  if (!ref) return undefined;
  const t = doc.textures[ref.index];
  const key = `${ref.index}`;
  let idx = texMap.get(key);
  if (idx === undefined) {
    const image = liteImage(t.source, role);
    if (image < 0) {
      texMap.set(key, -1);
      return undefined;
    }
    out.textures.push({ ...(t.sampler !== undefined ? { sampler: t.sampler } : {}), source: image });
    idx = out.textures.length - 1;
    texMap.set(key, idx);
  }
  if (idx < 0) return undefined;
  return { index: idx, ...(ref.scale !== undefined ? { scale: ref.scale } : {}) };
}

function liteMaterial(i) {
  if (matMap.has(i)) return matMap.get(i);
  const m = doc.materials[i];
  const pbr = m.pbrMetallicRoughness ?? {};
  const v = m.extras?.vmat ?? {};
  const flags = Object.fromEntries(Object.entries(v.IntParams ?? {}).filter(([k]) => k.startsWith("F_")));
  const lm = {
    name: m.name,
    pbrMetallicRoughness: {
      ...(pbr.baseColorFactor ? { baseColorFactor: pbr.baseColorFactor } : {}),
      ...(pbr.baseColorTexture ? { baseColorTexture: liteTexture(pbr.baseColorTexture, "color") } : {}),
      metallicFactor: 0,
      roughnessFactor: roughnessFor(m),
    },
    ...(m.normalTexture ? { normalTexture: liteTexture(m.normalTexture, "normal") } : {}),
    ...(m.emissiveTexture ? { emissiveTexture: liteTexture(m.emissiveTexture, "color"), emissiveFactor: m.emissiveFactor ?? [1, 1, 1] } : {}),
    ...(m.alphaMode ? { alphaMode: m.alphaMode } : {}),
    ...(m.alphaCutoff !== undefined ? { alphaCutoff: m.alphaCutoff } : {}),
    ...(m.doubleSided ? { doubleSided: true } : {}),
    extras: { shader: v.ShaderName ?? "", flags },
  };
  for (const k of ["baseColorTexture"]) if (!lm.pbrMetallicRoughness[k]) delete lm.pbrMetallicRoughness[k];
  for (const k of ["normalTexture", "emissiveTexture"]) if (!lm[k]) delete lm[k];
  out.materials.push(lm);
  matMap.set(i, out.materials.length - 1);
  return out.materials.length - 1;
}

function liteMesh(meshIndex) {
  const mesh = doc.meshes[meshIndex];
  const prims = [];
  for (const p of mesh.primitives) {
    if (p.attributes.JOINTS_0 !== undefined) continue;
    const m = doc.materials[p.material];
    if (DROP_SHADERS.test(shaderOf(m)) || DROP_NAMES.test(m?.name ?? "")) continue;
    if ((p.mode ?? 4) !== 4) continue;
    const pos = readAccessor(doc, bin, p.attributes.POSITION);
    const nrm = p.attributes.NORMAL !== undefined ? readAccessor(doc, bin, p.attributes.NORMAL) : null;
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
    const attributes = {};
    {
      const buf = Buffer.alloc(n * 12);
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < n; k++) {
        for (let c = 0; c < 3; c++) {
          const x = pos.data[used[k] * 3 + c];
          buf.writeFloatLE(x, (k * 3 + c) * 4);
          lo[c] = Math.min(lo[c], x);
          hi[c] = Math.max(hi[c], x);
        }
      }
      out.accessors.push({ bufferView: pushView(buf, 34962), componentType: 5126, count: n, type: "VEC3", min: lo, max: hi });
      attributes.POSITION = out.accessors.length - 1;
    }
    if (nrm) {
      // 8-bit, padded to 4 bytes a vertex (the spec's vertex alignment).
      const buf = Buffer.alloc(n * 4);
      for (let k = 0; k < n; k++) {
        const s = used[k] * 3;
        const l = Math.hypot(nrm.data[s], nrm.data[s + 1], nrm.data[s + 2]) || 1;
        for (let c = 0; c < 3; c++) buf.writeInt8(Math.round((nrm.data[s + c] / l) * 127), k * 4 + c);
      }
      const view = pushView(buf, 34962);
      out.bufferViews[view].byteStride = 4;
      out.accessors.push({ bufferView: view, componentType: 5120, normalized: true, count: n, type: "VEC3" });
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
    const small = n <= 65535;
    const ib = Buffer.alloc(idx.length * (small ? 2 : 4));
    for (let k = 0; k < idx.length; k++) {
      if (small) ib.writeUInt16LE(idx[k], k * 2);
      else ib.writeUInt32LE(idx[k], k * 4);
    }
    out.accessors.push({ bufferView: pushView(ib, 34963), componentType: small ? 5123 : 5125, count: idx.length, type: "SCALAR" });
    prims.push({ attributes, indices: out.accessors.length - 1, material: liteMaterial(p.material) });
  }
  if (!prims.length) return -1;
  out.meshes.push({ name: mesh.name, primitives: prims });
  return out.meshes.length - 1;
}

// ONLY WHAT A CAMERA CAN SEE FROM NEAR ITS MARKERS. A vanity map is a whole
// level (warehouse_vanity's hall runs ~140 m) of which the game shows the few
// metres round its item spots and cameras. A node is kept if its bounds come
// within SCENE_KEEP_M metres of any csgo_item_previewmodel or
// point_camera_vertical_fov; beyond that the game's own fog or walls hide it.
// 0 keeps everything.
const KEEP_M = Number(process.env.SCENE_KEEP_M ?? 25);
const INCH_M = 0.0254;
const anchors = [];
for (const text of Object.values(report.entities ?? {})) {
  for (const e of parseEntities(String(text))) {
    if (e.classname !== "csgo_item_previewmodel" && e.classname !== "point_camera_vertical_fov") continue;
    const o = String(e.origin ?? "").match(/-?[\d.]+(?:e-?\d+)?/g)?.map(Number);
    // Source (x, y, z) inches -> the export's (y, z, x) metres.
    if (o?.length === 3) anchors.push([o[1] * INCH_M, o[2] * INCH_M, o[0] * INCH_M]);
  }
}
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
/** Is any of the node's mesh within KEEP_M of an anchor? Unknown bounds: yes. */
function nearAnAnchor(n) {
  if (!KEEP_M || !anchors.length) return true;
  const m = nodeMatrix(n);
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of doc.meshes[n.mesh].primitives) {
    const a = doc.accessors[p.attributes.POSITION];
    if (!a?.min || !a?.max) return true;
    for (let c = 0; c < 8; c++) {
      const v = [c & 1 ? a.max[0] : a.min[0], c & 2 ? a.max[1] : a.min[1], c & 4 ? a.max[2] : a.min[2]];
      for (let r = 0; r < 3; r++) {
        const w = m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r];
        lo[r] = Math.min(lo[r], w);
        hi[r] = Math.max(hi[r], w);
      }
    }
  }
  return anchors.some((q) => Math.hypot(...[0, 1, 2].map((r) => Math.max(lo[r] - q[r], 0, q[r] - hi[r]))) <= KEEP_M);
}

const meshMap = new Map();
let dropped = 0;
let culled = 0;
for (const ni of doc.scenes[0].nodes) {
  const n = doc.nodes[ni];
  if (!keepNode(n)) {
    dropped++;
    continue;
  }
  if (!nearAnAnchor(n)) {
    culled++;
    continue;
  }
  let mi = meshMap.get(n.mesh);
  if (mi === undefined) {
    mi = liteMesh(n.mesh);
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

// The entities, parsed once here rather than in every browser.
const lumps = Object.values(report.entities ?? {});
const entities = [];
for (const text of lumps) {
  for (const e of parseEntities(String(text))) {
    const keys = ENTITY_KEYS[e.classname];
    if (!keys) continue;
    const kept = { classname: e.classname };
    if (keys === "*") Object.assign(kept, e);
    else for (const k of keys) if (e[k] !== undefined) kept[k] = e[k];
    entities.push(kept);
  }
}
out.scenes[0].extras = { vanity: { map: report.map, entities } };

const binAll = Buffer.concat(chunks);
out.buffers[0].byteLength = binAll.length;
if (!out.textures.length) delete out.textures;
if (!out.images.length) delete out.images;
if (!out.samplers.length) delete out.samplers;
fs.mkdirSync(path.dirname(outGlb), { recursive: true });
fs.writeFileSync(outGlb, writeGlb(out, binAll));
const summary = {
  path: outGlb,
  bytes: fs.statSync(outGlb).size,
  nodes: out.nodes.length,
  dropped,
  culled,
  keepMetres: KEEP_M,
  materials: out.materials.length,
  images: writtenImages.length,
  textureBytes: texBytes,
  maxTexture: MAX_TEX,
  entities: entities.length,
};
console.log(JSON.stringify(summary));
