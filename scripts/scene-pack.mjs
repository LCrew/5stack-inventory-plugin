// A viewer's cut of a CS2 vanity scene (scene-lite.mjs), its geometry
// compressed with meshoptimizer (KHR_meshopt_compression) — LCrew fork,
// 2026-12-11.
//
// The cuts are almost all geometry: de_train_vanity's is 21.4 MB (8.5 MB
// gzipped) of vertex and index data and no pictures (those are files of their
// own). On the user's ~10 MB/s line that alone is ~0.9 s of a first visit, and
// Ancient (night)'s ~1.8 s. meshoptimizer's codecs are made for exactly this
// and decode at several GB/s in the browser (three ships the decoder), so a
// cut is packed here and three's GLTFLoader unpacks it as it parses.
//
// WHAT CHANGES, AND WHAT DOES NOT. Every buffer view keeps its layout — the
// same component types, the same byte stride — so what the viewer gets after
// decoding is the very attribute set it got before (the int8 normals stay
// int8 at stride 4, the lightmap UVs uint16, `_LIGHT`/`_BLEND` RGBA8, indices
// uint16). Everything is stored losslessly except two float streams, which go
// through meshoptimizer's exponential filter: POSITION at POS_BITS of mantissa
// per vertex (one shared exponent per vertex), TEXCOORD_0 at UV_BITS per
// component. At 20 bits a position 100 m from the map's origin moves by at
// most ~0.1 mm — well under the overlay sheets' lift off their walls — and a
// texture coordinate by 2^-20 of itself. `--check` (and SCENE_MESHOPT_CHECK)
// decodes the result again and reports the largest change per stream.
//
// The file stays a GLB any current glTF loader reads (three, Babylon,
// glTF-Transform, gltfpack); a loader without a meshopt decoder refuses it
// (the extension is required).
//
//   node scripts/scene-pack.mjs [--pos-bits 20] [--uv-bits 20] [--check] [--index <index.json>] <cut.glb>...
//
// packs each file IN PLACE (already packed: left alone), rewrites or removes
// its `.gz` (gzip -9, as the precompress step writes them — a stale .gz would
// be sent in its place), and updates the scene index's `bytes` and `rev` for
// it (default: index.json beside the file), so the viewer's cut tag changes
// and no browser or Cloudflare edge keeps the old bytes under the new name.
//
// scene-lite.mjs packs every cut it writes through packSceneGlb (SCENE_MESHOPT=0
// to stop it), so this CLI is only for cuts made before.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const EXT = "KHR_meshopt_compression";
const CS = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NC = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
export const DEFAULT_POS_BITS = 20;
export const DEFAULT_UV_BITS = 20;

let encoderPromise = null;
/** meshoptimizer's encoder, or null where the package is not installed. */
async function encoder() {
  encoderPromise ??= import("meshoptimizer")
    .then(async (m) => {
      await m.MeshoptEncoder.ready;
      return m;
    })
    .catch(() => null);
  return encoderPromise;
}

function readGlb(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error("not a GLB");
  const jsonLen = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.subarray(20, 20 + jsonLen).toString("utf8"));
  const binStart = 20 + jsonLen;
  const bin = binStart + 8 <= buf.length ? buf.subarray(binStart + 8, binStart + 8 + buf.readUInt32LE(binStart)) : Buffer.alloc(0);
  return { doc, bin };
}

function writeGlb(doc, bin) {
  let json = Buffer.from(JSON.stringify(doc), "utf8");
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const binPadded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const out = Buffer.concat([Buffer.alloc(20), json, Buffer.alloc(8), binPadded]);
  out.write("glTF", 0, "ascii");
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  out.writeUInt32LE(binPadded.length, 20 + json.length);
  out.writeUInt32LE(0x004e4942, 24 + json.length);
  return out;
}

export function isPacked(doc) {
  return (doc.extensionsUsed ?? []).some((e) => /meshopt_compression$/.test(e));
}

/**
 * The GLB in `buf`, its geometry meshopt-compressed — or null when there is
 * nothing to do (already packed, no geometry) or the encoder is not
 * installed. `stats` per stream: raw and packed bytes, and with `check` the
 * largest change the filters made.
 */
export async function packSceneGlb(buf, { posBits = DEFAULT_POS_BITS, uvBits = DEFAULT_UV_BITS, check = false } = {}) {
  const mo = await encoder();
  if (!mo) return null;
  const { MeshoptEncoder } = mo;
  const { doc, bin } = readGlb(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
  if (isPacked(doc) || !doc.accessors?.length || !doc.bufferViews?.length) return null;
  if ((doc.buffers ?? []).length !== 1 || doc.buffers[0].uri !== undefined) throw new Error("expected one embedded buffer");

  // What each buffer view holds: an index list, a vertex stream (and which),
  // or anything else (left as it is).
  const role = new Map(); // view -> { kind: "index"|"vertex", name, accessor }
  const viewUse = new Map();
  for (let i = 0; i < doc.accessors.length; i++) {
    const v = doc.accessors[i].bufferView;
    if (v !== undefined) viewUse.set(v, (viewUse.get(v) ?? 0) + 1);
  }
  for (const m of doc.meshes ?? []) {
    for (const p of m.primitives ?? []) {
      if (p.indices !== undefined) role.set(doc.accessors[p.indices].bufferView, { kind: "index", accessor: p.indices, tri: (p.mode ?? 4) === 4 });
      for (const [name, a] of Object.entries(p.attributes ?? {})) role.set(doc.accessors[a].bufferView, { kind: "vertex", name, accessor: a });
      for (const t of p.targets ?? []) for (const a of Object.values(t)) role.set(doc.accessors[a].bufferView, { kind: "other" });
    }
  }

  const chunks = [];
  let realOff = 0; // into the new BIN chunk
  let virtOff = 0; // into the decoded (fallback) buffer
  const put = (u8) => {
    const at = realOff;
    chunks.push(Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));
    realOff += u8.byteLength;
    const pad = (4 - (realOff % 4)) % 4;
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      realOff += pad;
    }
    return at;
  };
  const stats = {};
  const note = (k, raw, packed, err) => {
    const s = (stats[k] ??= { raw: 0, packed: 0, maxError: 0 });
    s.raw += raw;
    s.packed += packed;
    if (err !== undefined) s.maxError = Math.max(s.maxError, err);
  };
  const decodeBack = check ? (await import("meshoptimizer")).MeshoptDecoder : null;
  if (decodeBack) await decodeBack.ready;

  const views = [];
  for (let vi = 0; vi < doc.bufferViews.length; vi++) {
    const bv = doc.bufferViews[vi];
    const src = bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength);
    const r = role.get(vi);
    const acc = r && r.accessor !== undefined ? doc.accessors[r.accessor] : null;
    const shareable = viewUse.get(vi) === 1 && acc && !acc.sparse && (acc.byteOffset ?? 0) === 0;
    if (!r || r.kind === "other" || !shareable) {
      // Kept as it is, in the real buffer.
      views.push({ ...bv, buffer: 0, byteOffset: put(src) });
      note("other", src.length, src.length);
      continue;
    }
    const cs = CS[acc.componentType];
    const elem = cs * NC[acc.type];
    const count = acc.count;
    if (r.kind === "index") {
      const mode = r.tri && count % 3 === 0 && cs >= 2 ? "TRIANGLES" : "INDICES";
      if (cs < 2) {
        views.push({ ...bv, buffer: 0, byteOffset: put(src) });
        note("other", src.length, src.length);
        continue;
      }
      const data = new Uint8Array(src.buffer, src.byteOffset, count * cs);
      const enc = MeshoptEncoder.encodeGltfBuffer(data, count, cs, mode, 1);
      const ext = { buffer: 0, byteOffset: put(enc), byteLength: enc.byteLength, byteStride: cs, count, mode };
      views.push(virtualView(bv, count * cs, undefined, ext));
      if (decodeBack) {
        // The triangle codec may start a triangle at another of its corners
        // (same winding): compared rotation-free.
        const out = new Uint8Array(count * cs);
        decodeBack.decodeGltfBuffer(out, count, cs, enc, mode, "NONE");
        const T = cs === 2 ? Uint16Array : Uint32Array;
        const a = new T(data.buffer.slice(data.byteOffset, data.byteOffset + count * cs));
        const b = new T(out.buffer);
        const rot = (x, t) => {
          const p = x[t], q = x[t + 1], r = x[t + 2], m = Math.min(p, q, r);
          return m === p ? `${p},${q},${r}` : m === q ? `${q},${r},${p}` : `${r},${p},${q}`;
        };
        for (let t = 0; t < count; t += mode === "TRIANGLES" ? 3 : 1) {
          if (mode === "TRIANGLES" ? rot(a, t) !== rot(b, t) : a[t] !== b[t]) throw new Error(`indices of view ${vi} did not decode back to the same triangles`);
        }
      }
      note("INDICES", count * cs, enc.byteLength);
      continue;
    }
    // A vertex stream: tightly packed or at its own stride, as it is now.
    const stride = bv.byteStride ?? elem;
    if (stride % 4 !== 0 || stride > 256) {
      views.push({ ...bv, buffer: 0, byteOffset: put(src) });
      note("other", src.length, src.length);
      continue;
    }
    const raw = new Uint8Array(count * stride);
    raw.set(new Uint8Array(src.buffer, src.byteOffset, Math.min(src.length, count * stride)));
    let data = raw;
    let filter;
    const isFloat = acc.componentType === 5126 && !acc.normalized;
    const filtered = isFloat && stride === elem && (r.name === "POSITION" || r.name === "TEXCOORD_0");
    if (filtered) {
      const floats = new Float32Array(raw.buffer, raw.byteOffset, (count * stride) / 4);
      const bits = r.name === "POSITION" ? posBits : uvBits;
      data = MeshoptEncoder.encodeFilterExp(floats, count, stride, bits, r.name === "POSITION" ? "SharedVector" : "Separate");
      filter = "EXPONENTIAL";
    }
    const enc = MeshoptEncoder.encodeGltfBuffer(data, count, stride, "ATTRIBUTES", 1);
    const ext = { buffer: 0, byteOffset: put(enc), byteLength: enc.byteLength, byteStride: stride, count, mode: "ATTRIBUTES" };
    if (filter) ext.filter = filter;
    views.push(virtualView(bv, count * stride, bv.byteStride ?? (filter ? stride : undefined), ext));
    let err;
    if (decodeBack) {
      const out = new Uint8Array(count * stride);
      decodeBack.decodeGltfBuffer(out, count, stride, enc, "ATTRIBUTES", filter ?? "NONE");
      if (filter) {
        const a = new Float32Array(raw.buffer, raw.byteOffset, (count * stride) / 4);
        const b = new Float32Array(out.buffer, out.byteOffset, (count * stride) / 4);
        err = 0;
        for (let i = 0; i < a.length; i++) err = Math.max(err, Math.abs(a[i] - b[i]));
      } else if (!Buffer.from(out).equals(Buffer.from(raw))) {
        throw new Error(`stream ${r.name} of view ${vi} did not decode back to itself`);
      }
    }
    note(r.name, count * stride, enc.byteLength, err);
  }
  // Decoded views live in a fallback buffer that is never fetched.
  for (const v of views) if (v.extensions?.[EXT]) v.byteOffset = (virtOff = align4(virtOff)) + 0, (virtOff += v.byteLength);
  // (byteOffset set above; the comma expression keeps the running total.)
  const out = structuredClone(doc);
  out.bufferViews = views.map(({ _virt, ...v }) => v);
  out.buffers = [{ byteLength: realOff }, { byteLength: align4(virtOff), extensions: { [EXT]: { fallback: true } } }];
  out.extensionsUsed = [...new Set([...(out.extensionsUsed ?? []), EXT])];
  out.extensionsRequired = [...new Set([...(out.extensionsRequired ?? []), EXT])];
  const packed = writeGlb(out, Buffer.concat(chunks));
  return { buf: packed, before: buf.byteLength, after: packed.length, stats };
}

const align4 = (n) => n + ((4 - (n % 4)) % 4);

/** A buffer view whose bytes are decoded into the fallback buffer (1). */
function virtualView(bv, byteLength, byteStride, ext) {
  const v = { buffer: 1, byteOffset: 0, byteLength, extensions: { ...(bv.extensions ?? {}), [EXT]: ext } };
  if (byteStride !== undefined) v.byteStride = byteStride;
  if (bv.target !== undefined) v.target = bv.target;
  if (bv.name !== undefined) v.name = bv.name;
  return v;
}

// ---- CLI ------------------------------------------------------------------------

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    if (i < 0) return dflt;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const flag = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const posBits = Number(opt("--pos-bits", DEFAULT_POS_BITS));
  const uvBits = Number(opt("--uv-bits", DEFAULT_UV_BITS));
  const indexArg = opt("--index", null);
  const check = flag("--check");
  const dryRun = flag("--dry-run");
  if (!args.length) {
    console.error("usage: node scripts/scene-pack.mjs [--pos-bits N] [--uv-bits N] [--check] [--dry-run] [--index index.json] <cut.glb>...");
    process.exit(2);
  }
  if (!(await encoder())) {
    console.error("meshoptimizer is not installed (npm i meshoptimizer)");
    process.exit(1);
  }
  const touched = [];
  for (const file of args) {
    const buf = fs.readFileSync(file);
    const r = await packSceneGlb(buf, { posBits, uvBits, check });
    if (!r) {
      console.log(`${file}: already packed (or no geometry) — left alone`);
      continue;
    }
    const gz = (b) => zlib.gzipSync(b, { level: 9 }).length;
    const line = Object.entries(r.stats)
      .map(([k, s]) => `${k} ${(s.raw / 1e6).toFixed(2)}->${(s.packed / 1e6).toFixed(2)}MB${s.maxError ? ` (max change ${s.maxError.toExponential(2)})` : ""}`)
      .join(", ");
    console.log(`${file}: ${(r.before / 1e6).toFixed(2)} MB (gz ${(gz(buf) / 1e6).toFixed(2)}) -> ${(r.after / 1e6).toFixed(2)} MB (gz ${(gz(r.buf) / 1e6).toFixed(2)}); ${line}`);
    if (dryRun) continue;
    const tmp = `${file}.packing`;
    fs.writeFileSync(tmp, r.buf);
    fs.renameSync(tmp, file);
    // The .gz beside it was the old file: rewritten if there was one, as the
    // precompress step would, so nginx's gzip_static never sends the old cut.
    if (fs.existsSync(`${file}.gz`)) {
      fs.writeFileSync(`${file}.gz.packing`, zlib.gzipSync(r.buf, { level: 9 }));
      fs.renameSync(`${file}.gz.packing`, `${file}.gz`);
    }
    touched.push(file);
  }
  // The scene index: new bytes and rev (its mtime, as the step writes it).
  const byIndex = new Map();
  for (const f of touched) {
    const idx = indexArg ?? path.join(path.dirname(f), "index.json");
    if (fs.existsSync(idx)) byIndex.set(idx, [...(byIndex.get(idx) ?? []), f]);
  }
  for (const [idx, files] of byIndex) {
    const j = JSON.parse(fs.readFileSync(idx, "utf8"));
    let n = 0;
    for (const s of j.scenes ?? []) {
      for (const e of [s, ...Object.values(s.cuts ?? {})]) {
        const f = files.find((x) => e.view && x.endsWith(path.basename(e.view)));
        if (!f) continue;
        const st = fs.statSync(f);
        e.bytes = st.size;
        e.rev = Math.floor(st.mtimeMs / 1000);
        n++;
      }
    }
    fs.writeFileSync(`${idx}.packing`, JSON.stringify(j, null, 1));
    fs.renameSync(`${idx}.packing`, idx);
    if (fs.existsSync(`${idx}.gz`)) fs.rmSync(`${idx}.gz`);
    console.log(`${idx}: ${n} cut(s) re-tagged`);
  }
}
