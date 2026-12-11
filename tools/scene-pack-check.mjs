// scripts/scene-pack.mjs, end to end: a small cut with every stream scene-lite
// writes (float positions and texture coordinates, int8 normals at stride 4,
// uint16 lightmap UVs, RGBA8 `_LIGHT`/`_BLEND`, uint16 indices, scene extras)
// is packed, then parsed by three's own GLTFLoader with three's own meshopt
// decoder — the viewer's path — and every attribute is compared with the
// original: same type, size, normalisation and stride; lossless streams
// identical, the filtered two within their bits. Also: packing twice leaves
// the file alone, and a GLB the viewer gets from an older cut needs no decoder.
//
//   node tools/scene-pack-check.mjs [real-cut.glb ...]
//
// With paths, real cuts are run through the same comparison (not written).
import fs from "node:fs";
import { packSceneGlb, isPacked } from "../scripts/scene-pack.mjs";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) failed++;
};

function glb(doc, bin) {
  let json = Buffer.from(JSON.stringify(doc));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const b = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const out = Buffer.concat([Buffer.alloc(20), json, Buffer.alloc(8), b]);
  out.write("glTF", 0, "ascii");
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  out.writeUInt32LE(b.length, 20 + json.length);
  out.writeUInt32LE(0x004e4942, 24 + json.length);
  return out;
}

/** A synthetic cut: one mesh, `n` vertices of every stream scene-lite writes. */
function synthetic(n = 3000) {
  const parts = [];
  const views = [];
  const accessors = [];
  let off = 0;
  const add = (u8, extra, acc) => {
    views.push({ buffer: 0, byteOffset: off, byteLength: u8.byteLength, ...extra });
    parts.push(Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));
    off += u8.byteLength;
    const pad = (4 - (off % 4)) % 4;
    if (pad) {
      parts.push(Buffer.alloc(pad));
      off += pad;
    }
    accessors.push({ bufferView: views.length - 1, ...acc });
    return accessors.length - 1;
  };
  const pos = new Float32Array(n * 3);
  const uv0 = new Float32Array(n * 2);
  const nrm = new Int8Array(n * 4);
  const uv1 = new Uint16Array(n * 2);
  const light = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    // A map's worth of spread (-60..60 m), and tiling UVs up to ~700.
    pos.set([Math.sin(i * 0.37) * 60, Math.cos(i * 0.11) * 8, (i / n) * 120 - 60], i * 3);
    uv0.set([Math.sin(i * 0.05) * 700, (i % 97) / 97], i * 2);
    nrm.set([127, -64, 12, 0], i * 4);
    uv1.set([(i * 13) & 0xffff, (i * 7) & 0xffff], i * 2);
    light.set([i & 255, (i >> 2) & 255, 200, 255], i * 4);
  }
  const idx = new Uint16Array(((n - 2) * 3) | 0);
  for (let t = 0; t < n - 2; t++) idx.set([t, t + 1, t + 2], t * 3);
  const P = add(new Uint8Array(pos.buffer), { target: 34962 }, { componentType: 5126, count: n, type: "VEC3", min: [-60, -8, -60], max: [60, 8, 60] });
  const N = add(new Uint8Array(nrm.buffer), { target: 34962, byteStride: 4 }, { componentType: 5120, normalized: true, count: n, type: "VEC3" });
  const T0 = add(new Uint8Array(uv0.buffer), { target: 34962 }, { componentType: 5126, count: n, type: "VEC2" });
  const T1 = add(new Uint8Array(uv1.buffer), { target: 34962 }, { componentType: 5123, normalized: true, count: n, type: "VEC2" });
  const L = add(new Uint8Array(light.buffer), { target: 34962, byteStride: 4 }, { componentType: 5121, normalized: true, count: n, type: "VEC4" });
  const I = add(new Uint8Array(idx.buffer), { target: 34963 }, { componentType: 5123, count: idx.length, type: "SCALAR" });
  const bin = Buffer.concat(parts);
  const doc = {
    asset: { version: "2.0" },
    extensionsUsed: ["KHR_mesh_quantization"],
    extensionsRequired: ["KHR_mesh_quantization"],
    scene: 0,
    scenes: [{ nodes: [0], extras: { vanity: { entities: [{ classname: "info_target", targetname: "[PR#]item" }], overlayLift: 2 } } }],
    nodes: [{ mesh: 0, name: "cut" }],
    meshes: [{ primitives: [{ attributes: { POSITION: P, NORMAL: N, TEXCOORD_0: T0, TEXCOORD_1: T1, _LIGHT: L }, indices: I }] }],
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: bin.length }],
  };
  return glb(doc, bin);
}

/** Geometry only (as the viewer's wireframe parse does): a real cut's
 *  materials name picture files Node cannot load. */
function geometryOnly(buf) {
  const len = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.subarray(20, 20 + len).toString());
  for (const k of ["images", "textures", "samplers", "materials"]) delete doc[k];
  for (const m of doc.meshes ?? []) for (const p of m.primitives ?? []) delete p.material;
  const binStart = 20 + len;
  return glb(doc, buf.subarray(binStart + 8, binStart + 8 + buf.readUInt32LE(binStart)));
}
const parse = (buf, decoder) =>
  new Promise((res, rej) => {
    const l = new GLTFLoader();
    if (decoder) l.setMeshoptDecoder(MeshoptDecoder);
    const g = geometryOnly(buf);
    const ab = g.buffer.slice(g.byteOffset, g.byteOffset + g.byteLength);
    l.parse(ab, "", res, rej);
  });
/** Triangles as sets of corners in winding order, rotation-free: meshopt's
 *  triangle codec may start a triangle at another corner (same triangle,
 *  same winding — nothing in the viewer depends on which corner is first). */
function triangles(ix) {
  const out = [];
  for (let t = 0; t + 2 < ix.length; t += 3) {
    const a = ix[t], b = ix[t + 1], c = ix[t + 2];
    const m = Math.min(a, b, c);
    out.push(m === a ? `${a},${b},${c}` : m === b ? `${b},${c},${a}` : `${c},${a},${b}`);
  }
  return out;
}

function geometries(gltf) {
  const out = [];
  gltf.scene.traverse((o) => o.isMesh && out.push(o.geometry));
  return out;
}

async function compare(label, original, { posTol, uvTol }) {
  const r = await packSceneGlb(original, { check: true });
  ok(!!r, `${label}: packed`);
  if (!r) return;
  console.log(`     ${(r.before / 1e6).toFixed(2)} MB -> ${(r.after / 1e6).toFixed(2)} MB`);
  const a = await parse(original, false);
  const b = await parse(r.buf, true);
  const ga = geometries(a);
  const gb = geometries(b);
  ok(ga.length === gb.length && ga.length > 0, `${label}: same meshes (${ga.length})`);
  // three's names for the two filtered streams.
  let worst = { position: 0, uv: 0 };
  let same = true;
  for (let m = 0; m < ga.length; m++) {
    const A = ga[m];
    const B = gb[m];
    const names = Object.keys(A.attributes).sort();
    if (names.join() !== Object.keys(B.attributes).sort().join()) {
      same = false;
      console.log(`     mesh ${m}: attributes ${names} vs ${Object.keys(B.attributes).sort()}`);
      continue;
    }
    for (const k of names) {
      const x = A.attributes[k];
      const y = B.attributes[k];
      const shape = (t) => [t.itemSize, t.normalized, t.isInterleavedBufferAttribute ? t.data.stride : 0, (t.array ?? t.data.array).constructor.name].join("/");
      if (shape(x) !== shape(y) || x.count !== y.count) {
        same = false;
        console.log(`     mesh ${m} ${k}: ${shape(x)} x${x.count} vs ${shape(y)} x${y.count}`);
        continue;
      }
      for (let i = 0; i < x.count; i++) {
        for (let c = 0; c < x.itemSize; c++) {
          const d = Math.abs(x.getComponent(i, c) - y.getComponent(i, c));
          if (k in worst) worst[k] = Math.max(worst[k], d);
          else if (d !== 0) {
            if (same) console.log(`     mesh ${m} ${k}[${i}].${c}: ${x.getComponent(i, c)} vs ${y.getComponent(i, c)}`);
            same = false;
          }
        }
      }
    }
    const ia = A.index?.array;
    const ib = B.index?.array;
    const ta = ia ? triangles(ia) : [];
    const tb = ib ? triangles(ib) : [];
    if (!!ia !== !!ib || (ia && (ia.length !== ib.length || ia.constructor !== ib.constructor || ta.some((v, i) => v !== tb[i])))) {
      same = false;
      console.log(`     mesh ${m}: indices differ`);
    }
  }
  ok(same, `${label}: every lossless stream identical, same types and strides`);
  ok(worst.position <= posTol, `${label}: positions within ${posTol} m (worst ${worst.position.toExponential(2)})`);
  ok(worst.uv <= uvTol, `${label}: texture coordinates within ${uvTol} (worst ${worst.uv.toExponential(2)})`);
  ok(JSON.stringify(a.scene.userData) === JSON.stringify(b.scene.userData), `${label}: scene extras (entities) unchanged`);
  ok((await packSceneGlb(r.buf)) === null, `${label}: a packed cut is left alone`);
}

const syn = synthetic();
await compare("synthetic cut", syn, { posTol: 2e-4, uvTol: 1e-3 });
// An older cut needs no decoder: three refuses a packed one without it, so
// the viewer only sets one when the file asks (vanityScene.ts glbNeedsMeshopt).
ok(!isPacked(JSON.parse(syn.subarray(20, 20 + syn.readUInt32LE(12)).toString())), "an unpacked cut does not name the extension");
const packed = (await packSceneGlb(syn)).buf;
let refused = false;
await parse(packed, false).catch(() => (refused = true));
ok(refused, "three refuses a packed cut without the decoder (so the viewer must set it)");
// A real cut spans up to ~130 m (the warehouse hall): at 20 bits a vertex
// moves up to ~0.25 mm there. The bound is what matters for the picture: an
// overlay sheet is lifted 4 mm off its wall (scene-lite OVERLAY_LIFT_M), and a
// shift several times smaller than that cannot sink it.
for (const f of process.argv.slice(2)) await compare(f.split("/").pop(), fs.readFileSync(f), { posTol: 5e-4, uvTol: 1e-3 });
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall scene-pack checks passed");
process.exit(failed ? 1 : 0);
