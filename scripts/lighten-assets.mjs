// Lighter copies of what the extraction put on the mount — the same pixels and
// the same bytes, in fewer bytes on the wire. Two passes, each a step of
// extract-models.sh (v39):
//
//   node scripts/lighten-assets.mjs inputs-2048 --models /cs2-models/models
//   node scripts/lighten-assets.mjs gzip        --models /cs2-models/models
//
// NEITHER REPLACES A FILE. Every output is a new file beside the original, for
// one reason: an older client reads this mount too (a tab still running the
// previous bundle, a pod mid-rollout). A file it cannot read, or a meta.json
// shape it does not know, would break it the moment the mount re-extracts. So
// the originals stay byte-for-byte what they were, every reader of them keeps
// working untouched, and only a client (or server) that knows about a lighter
// copy uses it.
//
//   inputs-2048  <key>.inputs[.hd]/<name>.2048.png for every composite input over
//                2048 px, listed in meta.json as `textures2048`. The compositor
//                renders at most 2048 outside the projected styles, and at that
//                cap the GPU samples a 4096 input at its 2048 mip anyway — this
//                is that mip, made once here instead of downloaded at 4x the size
//                and built on every client. Box filter per channel; sRGB-correct
//                for the two inputs the compositor reads as colour (ao, color);
//                RGB under zero alpha kept exactly (ao's alpha is noPaint).
//   gzip         <file>.gz (gzip -9) beside every .glb and .json over 1KB, for
//                servers that send a precompressed sibling instead of the raw
//                file (nothing compressed GLBs on the wire before this: an AK-47
//                was 3.3MB, its .gz is 1.1MB). PNG/WebP/EXR are compressed
//                already and gain nothing.
//
// Both are incremental and safe to interrupt: outputs are written to a temp name
// and renamed, and a re-run redoes only what changed. A .gz must never outlive a
// change to its original — extract-models.sh deletes them all at the start of a
// run and this pass, its last step, writes them back.
//
// WHY NOT MESHOPT. EXT_meshopt_compression was built and measured for the GLBs
// (2026-10-21): without quantisation or filters — the only form that keeps every
// float exact — it is lossless (15 models, every accessor, index buffer, skin
// and animation track identical through three's own decoder), but it only packs
// the raw float bytes that gzip packs anyway. Over 8 models, gzip -9 alone came
// to 8.12MB; meshopt + gzip to 7.95MB (2.0% less), 7.79MB with the v1 codec at
// its highest level. Not worth a second copy of every GLB and a decoder in the
// client. Meshopt's real wins come from quantising, which would move vertices.
//
// A third pass, LCrew fork (no version bump: it only adds a directory):
//
//   node scripts/lighten-assets.mjs texture-sidecars --models /cs2-models/models --paints /cs2-models/paints
//
//   texture-sidecars  <root>/lod2k/<path> — a 2048 copy of every model texture,
//                and every paint normal map, that is larger — listed in
//                <root>/lod2k/manifest.json. See "texture-sidecars" below.
//                Also models/lite/<path>: lighter copies of agents' and
//                gloves' textures (2026-12-11, "LITE COPIES" below).
//
// A fourth, LCrew fork (no version bump: it only adds files and a meta.json
// field older clients ignore):
//
//   node scripts/lighten-assets.mjs inputs-webp --models /cs2-models/models
//
//   inputs-webp  <key>.inputs[.hd]/<name>.webp beside every composite input PNG
//                and every .2048.png copy: lossless WebP that decodes to the
//                PNG's exact RGBA (RGB under zero alpha included, -exact), each
//                one decoded back and compared byte for byte before it is
//                listed — in meta.json `webp`. See "inputs-webp" below.
//
// No dependencies beyond node itself (zlib); texture-sidecars and inputs-webp
// also run dwebp and cwebp, which the image has for the other texture steps.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i > 0 ? argv[i + 1] : dflt;
};
const MODELS = path.resolve(arg("models", path.join(process.env.OUT_DIR ?? "/cs2-models", "models")));
// The step id in extract-models.sh's STEPS list, for the panel's progress row.
const STEP = arg("step", cmd);

// ---- progress ----------------------------------------------------------------
// Same file and the same read-modify-write the python steps use (see `progress`
// in extract-models.sh): the panel shows a unit count for the running step. A
// failure here must never fail the pass.
let lastProgress = 0;
function progress(done, total, force = false) {
  const pf = process.env.PROGRESS_FILE;
  if (!pf) return;
  const now = Date.now();
  if (!force && now - lastProgress < 500) return;
  lastProgress = now;
  try {
    let doc = { steps: [] };
    try {
      doc = JSON.parse(fs.readFileSync(pf, "utf8"));
    } catch {
      /* first write, or a torn one — start clean */
    }
    const s = (doc.steps ?? []).find((x) => x.name === STEP);
    if (!s) return;
    s.state = "running";
    s.done = done;
    s.total = total;
    doc.at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    fs.writeFileSync(pf, JSON.stringify(doc));
  } catch {
    /* progress is cosmetic */
  }
}

// ---- shared helpers ----------------------------------------------------------
/** Every file under `dir`, as "/"-separated relative paths. */
function walk(dir) {
  const out = [];
  const rec = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(path.join(abs, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  rec(dir, "");
  return out.sort();
}

/** Write via a temp name in the same directory, so a reader (or an interrupted
 *  run) only ever sees the old file or the complete new one. */
const TMP_SUFFIX = ".lighten-tmp";
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}${TMP_SUFFIX}${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const mb = (n) => `${(n / 1e6).toFixed(1)}MB`;

// ==== inputs-2048 ==============================================================
// ---- PNG codec (8-bit, non-interlaced) -----------------------------------------
// Decode handles what the CLI writes (grey, grey+alpha, RGB, RGBA at 8 bits);
// anything else (16-bit, palette, Adam7) is reported and skipped, never guessed.
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

const inflate = promisify(zlib.inflate);
const deflate = promisify(zlib.deflate);

async function decodePng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let width = 0, height = 0, depth = 0, type = -1, interlace = 0;
  const idat = [];
  for (let p = 8; p + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(p);
    const name = buf.toString("latin1", p + 4, p + 8);
    if (name === "IHDR") {
      width = buf.readUInt32BE(p + 8);
      height = buf.readUInt32BE(p + 12);
      depth = buf[p + 16];
      type = buf[p + 17];
      interlace = buf[p + 20];
    } else if (name === "IDAT") idat.push(buf.subarray(p + 8, p + 8 + len));
    else if (name === "IEND") break;
    p += 12 + len;
  }
  const ch = PNG_CHANNELS[type];
  if (!ch || depth !== 8 || interlace !== 0 || !width || !height || !idat.length) return null;
  const stride = width * ch;
  // Async, like the deflate below: zlib runs on libuv's pool, so several
  // textures decode and encode at once while this thread does the filtering.
  const raw = await inflate(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) return null;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const s = y * (stride + 1) + 1;
    const d = y * stride;
    const u = d - stride;
    if (f === 0 || (f === 2 && y === 0)) px.set(raw.subarray(s, s + stride), d);
    else if (f === 1) for (let i = 0; i < stride; i++) px[d + i] = raw[s + i] + (i >= ch ? px[d + i - ch] : 0);
    else if (f === 2) for (let i = 0; i < stride; i++) px[d + i] = raw[s + i] + px[u + i];
    else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= ch ? px[d + i - ch] : 0;
        const up = y ? px[u + i] : 0;
        px[d + i] = raw[s + i] + ((left + up) >> 1);
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? px[d + i - ch] : 0;
        const b = y ? px[u + i] : 0;
        const c = y && i >= ch ? px[u + i - ch] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        px[d + i] = raw[s + i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    } else return null;
  }
  // Widen to RGBA: what the compositor uploads either way (rawPng.ts does the same).
  if (ch === 4) return { width, height, data: px };
  const out = new Uint8Array(width * height * 4);
  for (let i = 0, o = 0; i < px.length; i += ch, o += 4) {
    if (ch === 3) {
      out[o] = px[i];
      out[o + 1] = px[i + 1];
      out[o + 2] = px[i + 2];
      out[o + 3] = 255;
    } else {
      out[o] = out[o + 1] = out[o + 2] = px[i];
      out[o + 3] = ch === 2 ? px[i + 1] : 255;
    }
  }
  return { width, height, data: out };
}

// zlib.crc32 is node 22.2+; the image runs 24, the table is for anything older.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 =
  typeof zlib.crc32 === "function"
    ? (buf) => zlib.crc32(buf) >>> 0
    : (buf) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
function pngChunk(name, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(name, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 8-bit RGBA PNG, always — the one shape src/rawPng.ts decodes itself, which is
 *  what keeps Safari from emptying a fully transparent input. `text` rides in a
 *  tEXt chunk (the source fingerprint the incremental check reads back). Every
 *  row uses the Paeth filter, and deflate runs at level 6 with Z_FILTERED, the
 *  strategy PNG encoders use: MEASURED on the AK-47's 2048 color/metalness, level
 *  9 is 3-6% smaller and 7-14x slower (7-12s a texture, which over the ~90 large
 *  inputs is a quarter of an hour added to every extraction). */
async function encodePngRgba(width, height, rgba, text) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const d = y * (stride + 1);
    const s = y * stride;
    const u = s - stride;
    raw[d] = 4;
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? rgba[s + i - 4] : 0;
      const b = y ? rgba[u + i] : 0;
      const c = y && i >= 4 ? rgba[u + i - 4] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      raw[d + 1 + i] = (rgba[s + i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    ...(text ? [pngChunk("tEXt", Buffer.from(`${text.key}\0${text.value}`, "latin1"))] : []),
    pngChunk("IDAT", await deflate(raw, { level: 6, memLevel: 9, strategy: zlib.constants.Z_FILTERED })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The tEXt value under `key` in a PNG, or null. Reads chunk headers only. */
function pngText(buf, key) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  for (let p = 8; p + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(p);
    const name = buf.toString("latin1", p + 4, p + 8);
    if (name === "tEXt") {
      const body = buf.subarray(p + 8, p + 8 + len);
      const nul = body.indexOf(0);
      if (nul > 0 && body.toString("latin1", 0, nul) === key) return body.toString("latin1", nul + 1);
    }
    if (name === "IDAT" || name === "IEND") break;
    p += 12 + len;
  }
  return null;
}

// ---- the downscale -------------------------------------------------------------
// sRGB <-> linear, as the GPU does it for an SRGB8_ALPHA8 texture (three uploads
// every srgb:true input that way, and the GPU builds that texture's mips in
// linear light). Decoding is a 256-entry table; encoding searches the table, so
// the result is the exact nearest 8-bit code with no pow() rounding drift.
const SRGB_TO_LIN = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
// Midpoints between adjacent codes in linear space: code k covers
// [MID[k-1], MID[k]), so encoding is a binary search with exact rounding.
const SRGB_MID = Float64Array.from({ length: 255 }, (_, i) => (SRGB_TO_LIN[i] + SRGB_TO_LIN[i + 1]) / 2);
function linToSrgb8(v) {
  let lo = 0, hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (v < SRGB_MID[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Halve an RGBA8 image with a 2x2 box filter, PER CHANNEL: alpha never weights
 * colour, so RGB under alpha 0 averages exactly like RGB anywhere else (a
 * premultiplying resize — Pillow's, ImageMagick's — zeroes it, and that RGB is
 * data here). `srgbRgb` averages R, G and B in linear light; alpha, and every
 * channel of a linear texture, average as stored. Rounds half up.
 */
function halve(img, srgbRgb) {
  const { width: w, height: h, data: src } = img;
  const W = w >> 1, H = h >> 1;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const r0 = 2 * y * w * 4, r1 = r0 + w * 4;
    for (let x = 0; x < W; x++) {
      const a = r0 + 8 * x, b = a + 4, c = r1 + 8 * x, d = c + 4;
      const o = (y * W + x) * 4;
      for (let k = 0; k < 4; k++) {
        if (srgbRgb && k < 3) {
          out[o + k] = linToSrgb8(
            (SRGB_TO_LIN[src[a + k]] + SRGB_TO_LIN[src[b + k]] + SRGB_TO_LIN[src[c + k]] + SRGB_TO_LIN[src[d + k]]) / 4,
          );
        } else {
          out[o + k] = (src[a + k] + src[b + k] + src[c + k] + src[d + k] + 2) >> 2;
        }
      }
    }
  }
  return { width: W, height: H, data: out };
}

// Which inputs the compositor samples as colour. Mirrors the loadTex calls in
// src/paintComposite.ts: ao and color are srgb:true, masks and metalness are
// data. A key not listed here is not downscaled at all.
const INPUT_SRGB = { ao: true, color: true, masks: false, metalness: false };
const MAX_INPUT = 2048;
// Bumped when the downscale itself changes, so every copy is rebuilt.
const INPUTS_2048_REV = 1;
const SRC_KEY = "lighten-assets-src";

/** Workers for the texture pass: the panel's number (JOBS_FILE), floored at 2
 *  and capped at 4. Each one holds a decoded 4096 map and its intermediates,
 *  ~250MB, so four is still under the 1.4GB of a single decompile worker. */
function poolSize() {
  let n = NaN;
  try {
    n = parseInt(fs.readFileSync(process.env.JOBS_FILE ?? "", "utf8"), 10);
  } catch {
    n = parseInt(process.env.EXTRACT_JOBS ?? "", 10);
  }
  const cores = parseInt(process.env.CORES ?? "", 10) || 4;
  return Math.max(1, Math.min(4, cores, Math.max(2, Number.isFinite(n) ? n : 1)));
}

/** One input -> its 2048 copy. Returns the copy's name, or null to list none. */
async function lowResCopy(dir, key, file, tally) {
  const src = path.join(MODELS, dir, file);
  let buf;
  try {
    buf = fs.readFileSync(src);
  } catch {
    return null;
  }
  // Dimensions from IHDR before decoding anything: most inputs are already 2048
  // or smaller and need nothing.
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  if (w <= MAX_INPUT && h <= MAX_INPUT) return null;
  // Halved until it fits, so every step needs even edges. Power-of-two maps
  // (every input on the mount) always have them; anything else would lose a
  // row or column and is left at full size rather than approximated.
  for (let cw = w, ch = h; cw > MAX_INPUT || ch > MAX_INPUT; cw /= 2, ch /= 2) {
    if (cw % 2 || ch % 2) return null;
  }
  const outName = file.replace(/\.png$/i, ".2048.png");
  const out = path.join(MODELS, dir, outName);
  // The copy carries a fingerprint of the file it was made from. A re-run
  // re-copies every input (composite-inputs copies them fresh), so an mtime would
  // rebuild all of them every time; the content is what matters.
  const fp = `r${INPUTS_2048_REV}:${buf.length}:${crc32(buf).toString(16)}`;
  try {
    if (pngText(fs.readFileSync(out), SRC_KEY) === fp) {
      tally.kept++;
      tally.full += buf.length;
      tally.small += fs.statSync(out).size;
      return outName;
    }
  } catch {
    /* no copy yet */
  }
  const img = await decodePng(buf);
  if (!img) {
    console.log(`!!   ${dir}/${file}: not an 8-bit PNG this pass can read — left at full size only`);
    tally.failed++;
    return null;
  }
  let cur = img;
  while (cur.width > MAX_INPUT || cur.height > MAX_INPUT) cur = halve(cur, INPUT_SRGB[key]);
  const png = await encodePngRgba(cur.width, cur.height, cur.data, { key: SRC_KEY, value: fp });
  writeAtomic(out, png);
  tally.made++;
  tally.full += buf.length;
  tally.small += png.length;
  return outName;
}

async function cmdInputs2048() {
  const dirs = fs
    .readdirSync(MODELS, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /\.inputs(\.hd)?$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const metas = new Map();
  const jobs = [];
  for (const dir of dirs) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(MODELS, dir, "meta.json"), "utf8"));
      metas.set(dir, { meta, lowres: {} });
      for (const [key, file] of Object.entries(meta.textures ?? {})) {
        if (key in INPUT_SRGB && /\.png$/i.test(file)) jobs.push({ dir, key, file });
      }
    } catch {
      /* no bundle here (or a half-written one): nothing to list */
    }
  }
  const tally = { made: 0, kept: 0, failed: 0, full: 0, small: 0 };
  let next = 0, done = 0;
  progress(0, jobs.length, true);
  const worker = async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      try {
        const name = await lowResCopy(j.dir, j.key, j.file, tally);
        if (name) metas.get(j.dir).lowres[j.key] = name;
      } catch (e) {
        // Never fatal: the input is simply not listed, so it loads at full size.
        console.log(`!!   ${j.dir}/${j.file}: ${e.message} — left at full size only`);
        tally.failed++;
      }
      progress(++done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: poolSize() }, worker));

  for (const [dir, { meta, lowres }] of metas) {
    // meta.json is rewritten only when the listing changes. `textures` is never
    // touched: it is what every client already reads, and still names the
    // full-size originals.
    const had = JSON.stringify(meta.textures2048 ?? null);
    if (Object.keys(lowres).length) meta.textures2048 = lowres;
    else delete meta.textures2048;
    if (JSON.stringify(meta.textures2048 ?? null) !== had) {
      writeAtomic(path.join(MODELS, dir, "meta.json"), JSON.stringify(meta));
    }
    // A copy no longer listed (its source shrank, or went away) is dead weight.
    const listed = new Set(Object.values(lowres));
    for (const f of fs.readdirSync(path.join(MODELS, dir))) {
      if (f.endsWith(".2048.png") && !listed.has(f)) fs.rmSync(path.join(MODELS, dir, f), { force: true });
    }
  }
  progress(jobs.length, jobs.length, true);
  console.log(
    `--- 2048 composite inputs: ${tally.made} made, ${tally.kept} already current` +
      `${tally.failed ? `, ${tally.failed} unreadable` : ""} — ${mb(tally.full)} of >2048 inputs` +
      ` have ${mb(tally.small)} of 2048 copies`,
  );
}

// ==== inputs-webp ===============================================================
// THE SAME PIXELS IN FEWER BYTES, for the compositor's sources. Every composite
// input is an 8-bit PNG the CLI wrote (and inputs-2048's copies are PNGs this
// file wrote), and PNG's deflate is a poor fit for them: lossless WebP stores
// the same texels 20-36% smaller (an HD AK-47's color.png 20.4MB -> 13.0MB).
//
// EXACT OR NOT AT ALL. The inputs are data, not pictures: ao's alpha is
// noPaint, masks carries its regions in RGB under an alpha of 0, and the wear
// curve reads both to the level. So each copy is made with `-exact` (keep RGB
// where alpha is 0 — plain lossless WebP is free to zero it) and then decoded
// back with dwebp and compared with the PNG's own decode, every byte of RGBA.
// Only a copy that matches is listed. One that does not is deleted and said
// so; the client reads the PNG, as before.
//
// LISTED IN A NEW FIELD, meta.json `webp`: { "<png name>": { file, alpha } }.
// `textures` and `textures2048` are untouched and every PNG stays, so a client
// that predates this (or the installed plugin, which shares the mount) loads
// exactly what it always did. `alpha` says whether any texel is under 255:
// such a file is exact only where the browser's WebP decode keeps
// unpremultiplied RGB (src/bitmapTexture.ts webpExactness) — not WebKit — and
// the client keeps the PNG there. An opaque one is exact everywhere.
//
// INCREMENTAL, like inputs-2048: composite-inputs copies every PNG afresh and
// rewrites meta.json on each run, so a copy's source is fingerprinted (size and
// CRC of the PNG) in <dir>/webp-src.json, and a re-run re-encodes only what
// changed. Written to a temp name and renamed; meta.json only when the listing
// changes. -z 6: measured on an HD AK-47, within 1% of -z 9's size at a third
// of its time (color.png 7.6s against 22.4s on an M3 Pro).
const INPUTS_WEBP_REV = 1;
const INPUTS_WEBP_Z = 6;
const WEBP_SRC = "webp-src.json";

/** One input PNG -> its WebP copy, verified. Returns `{ file, alpha }`, or null
 *  to list none. */
async function webpCopy(dir, file, prev, next, run, tally) {
  const src = path.join(MODELS, dir, file);
  let buf;
  try {
    buf = fs.readFileSync(src);
  } catch {
    return null;
  }
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const outName = file.replace(/\.png$/i, ".webp");
  const out = path.join(MODELS, dir, outName);
  const fp = `w${INPUTS_WEBP_REV}z${INPUTS_WEBP_Z}:${buf.length}:${crc32(buf).toString(16)}`;
  const had = prev[outName];
  if (had && had.src === fp && typeof had.alpha === "boolean") {
    try {
      const size = fs.statSync(out).size;
      if (size === had.bytes) {
        next[outName] = had;
        tally.kept++;
        tally.png += buf.length;
        tally.webp += size;
        return { file: outName, alpha: had.alpha };
      }
    } catch {
      /* the copy went missing: made again below */
    }
  }
  const img = await decodePng(buf);
  if (!img) {
    console.log(`!!   ${dir}/${file}: not an 8-bit PNG this pass can read — no WebP copy`);
    tally.failed++;
    return null;
  }
  let alpha = false;
  for (let i = 3; i < img.data.length; i += 4) {
    if (img.data[i] !== 255) {
      alpha = true;
      break;
    }
  }
  const tmp = `${out}${TMP_SUFFIX}${process.pid}`;
  const pam = `${tmp}.pam`;
  try {
    await run("cwebp", ["-quiet", "-lossless", "-exact", "-z", String(INPUTS_WEBP_Z), src, "-o", tmp], { maxBuffer: 1 << 20 });
    await run("dwebp", ["-quiet", "-pam", tmp, "-o", pam], { maxBuffer: 1 << 20 });
    const back = parsePam(fs.readFileSync(pam));
    const size = fs.statSync(tmp).size;
    const want = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
    if (!back || back.width !== img.width || back.height !== img.height || !Buffer.from(back.data.buffer, back.data.byteOffset, want.length).equals(want)) {
      console.log(`!!   ${dir}/${file}: the WebP does not decode to the PNG's pixels — not listed`);
      tally.inexact++;
      return null;
    }
    if (size >= buf.length) {
      // Nothing saved: the PNG is the copy.
      tally.bigger++;
      return null;
    }
    fs.renameSync(tmp, out);
    next[outName] = { src: fp, alpha, bytes: size };
    tally.made++;
    tally.png += buf.length;
    tally.webp += size;
    return { file: outName, alpha };
  } catch (e) {
    console.log(`!!   ${dir}/${file}: ${String(e.message).split("\n")[0]} — no WebP copy`);
    tally.failed++;
    return null;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(pam, { force: true });
  }
}

async function cmdInputsWebp() {
  for (const tool of ["dwebp", "cwebp"]) {
    if (spawnSync(tool, ["-version"], { stdio: "ignore" }).error) {
      console.log(`!! \`${tool}\` not found — no WebP input copies; clients load the PNGs.`);
      return;
    }
  }
  const nice = spawnSync("nice", ["-n", "19", "true"], { stdio: "ignore" }).status === 0;
  const run = (tool, args, opts) => (nice ? execFileP("nice", ["-n", "19", tool, ...args], opts) : execFileP(tool, args, opts));
  const dirs = fs
    .readdirSync(MODELS, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /\.inputs(\.hd)?$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const bundles = new Map();
  const jobs = [];
  for (const dir of dirs) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(MODELS, dir, "meta.json"), "utf8"));
    } catch {
      continue; // no bundle here (or a half-written one): nothing to list
    }
    let prev = {};
    try {
      const p = JSON.parse(fs.readFileSync(path.join(MODELS, dir, WEBP_SRC), "utf8"));
      if (p && typeof p === "object") prev = p;
    } catch {
      /* first run */
    }
    const b = { meta, prev, next: {}, listed: {} };
    bundles.set(dir, b);
    const files = new Set([...Object.values(meta.textures ?? {}), ...Object.values(meta.textures2048 ?? {})]);
    for (const file of [...files].sort()) if (typeof file === "string" && /\.png$/i.test(file)) jobs.push({ dir, file });
  }
  const tally = { made: 0, kept: 0, failed: 0, inexact: 0, bigger: 0, png: 0, webp: 0 };
  const t0 = Date.now();
  let next = 0, done = 0;
  progress(0, jobs.length, true);
  const worker = async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      const b = bundles.get(j.dir);
      try {
        const got = await webpCopy(j.dir, j.file, b.prev, b.next, run, tally);
        if (got) b.listed[j.file] = got;
      } catch (e) {
        console.log(`!!   ${j.dir}/${j.file}: ${e.message} — no WebP copy`);
        tally.failed++;
      }
      progress(++done, jobs.length);
    }
  };
  // An encode is a few seconds of one core: the panel's worker count, at most
  // 3, like texture-sidecars.
  await Promise.all(Array.from({ length: Math.max(1, Math.min(3, poolSize())) }, worker));

  // In name order, whatever order the encodes finished in: a listing that
  // has not changed must compare equal, or every run rewrites every meta.json.
  const sorted = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
  for (const [dir, b] of bundles) {
    const had = JSON.stringify(b.meta.webp ?? null);
    if (Object.keys(b.listed).length) b.meta.webp = sorted(b.listed);
    else delete b.meta.webp;
    if (JSON.stringify(b.meta.webp ?? null) !== had) writeAtomic(path.join(MODELS, dir, "meta.json"), JSON.stringify(b.meta));
    const src = JSON.stringify(sorted(b.next));
    if (!Object.keys(b.next).length) fs.rmSync(path.join(MODELS, dir, WEBP_SRC), { force: true });
    else if (src !== JSON.stringify(sorted(b.prev))) writeAtomic(path.join(MODELS, dir, WEBP_SRC), src);
    // A copy no longer listed (its PNG went away, or no longer verifies) is
    // dead weight — and must not outlive a source it no longer matches.
    const keep = new Set(Object.values(b.listed).map((l) => l.file));
    for (const f of fs.readdirSync(path.join(MODELS, dir))) {
      if (/\.webp$/i.test(f) && !keep.has(f)) fs.rmSync(path.join(MODELS, dir, f), { force: true });
    }
  }
  progress(jobs.length, jobs.length, true);
  const saved = tally.png ? ` (${Math.round((100 * (tally.png - tally.webp)) / tally.png)}% less)` : "";
  console.log(
    `--- WebP composite inputs: ${tally.made} made, ${tally.kept} already current` +
      `${tally.failed ? `, ${tally.failed} failed` : ""}${tally.inexact ? `, ${tally.inexact} NOT EXACT (not listed)` : ""}` +
      `${tally.bigger ? `, ${tally.bigger} no smaller than the PNG` : ""} — ${mb(tally.png)} of PNG as ${mb(tally.webp)} of WebP${saved}` +
      ` in ${((Date.now() - t0) / 1000).toFixed(0)}s`,
  );
}

// ==== texture-sidecars ==========================================================
// A 2048 copy of every model and paint texture that is larger, for the VIEWER
// (inputs-2048 above is the compositor's): `<root>/lod2k/<same relative path>`,
// listed in `<root>/lod2k/manifest.json`. The viewer loads the copy, and swaps
// the original in only once the user has zoomed in far enough for the
// difference to reach the screen (src/textureLod.ts).
//
// MEASURED on the Galil AR | Control, whose 3D view downloaded 60.6MB before it
// appeared: three 4096 lossless WebPs were 45.1MB of that (two normal maps and
// the ORM), and each is 64MB on the GPU before mips.
//
// A DIRECTORY OF ITS OWN, NOT FILES BESIDE THE ORIGINALS, for three reasons:
//   - the paint chain PRUNES paints/textures of every file its run did not
//     reference, so a copy in there would be deleted by the next full run;
//   - the manifest lives in the same directory as what it lists. When an
//     extraction rebuilds the paints from scratch (a CS2 build change) the
//     directory goes, and its manifest goes with it: a client is never told
//     about a copy that is not there;
//   - nothing that reads the mount today looks in it. Every existing file keeps
//     its name, its format and its bytes, which is what the installed plugin
//     sharing this mount needs.
//
// THE PIXELS. The copy is the original's own mip chain from level 1 down: a
// 2x2 box filter per channel, alpha never weighting colour (`halve`, as for
// the composite inputs), in linear light for the textures a material reads as
// colour and as stored for everything else. So at any view where the GPU
// would have sampled the original at mip 1 or smaller, it samples the same
// texels from the copy.
//   data    (normal maps, ORM/AO, masks — anything not known to be colour)
//           lossless WebP's near-lossless mode at 60: every channel within 2
//           levels of 255, no chroma subsampling, ~32% smaller than exact. A
//           texture with texels under alpha 255 is encoded exact instead:
//           cwebp ignores near-lossless under -exact, and without -exact it
//           rewrites the RGB under zero alpha, which is data here.
//   colour  (an image no GLB uses as anything but baseColor or emissive)
//           lossy WebP at q95 with sharp YUV, alpha plane exact.
//
// WHICH TEXTURES. Every .webp over 2048px under models/. Under paints/ only the
// ones the viewer draws straight from the file — a finish's own normal map
// (g_tNormal). The rest of a paint's textures are compositor inputs, which
// must stay the originals: the composite is stored and shared, and card bakes
// are made from it. `--paints-scope all` copies every paint texture anyway.
// ONE EXCEPTION, LCrew fork (2026-12-11): a glove finish's g_tSurface, the
// glove model's own curvature/AO map — 4096² on eleven gloves, 8.6-16.3 MB
// each. The glove compositor samples it 1:1 into a target of at most 2048
// with mips, so it reads exactly this mip and no other texel of the original;
// its copy is encoded LOSSLESS AND EXACT ("exact" below), not near-lossless,
// and the composite it makes is the original's (src/gloveComposite.ts,
// FROM_COPY).
//
// LITE COPIES (LCrew fork, 2026-12-11): `models/lite/<same path>`, listed in
// `models/lite/manifest.json` — for every texture an AGENT's GLB (agents/) or
// a GLOVE's (*gloves.glb, *handwraps.glb) names that lod2k does not copy (it
// is 2048 or smaller) and that is at least LITE_MIN px. Agents' maps are all
// 2048 and smaller, lossless, ~30 MB an agent, and lod2k never touched them.
//   colour  at its own size, lossy q95 as above (alpha exact).
//   data    halved to LITE_DATA_MAX (a 2048 normal or ORM map becomes 1024),
//           near-lossless 60 — or exact under alpha; one already that size is
//           re-encoded near-lossless at its own size.
// MEASURED on the Professional (agent, Chromium, 1728x1000 at 2x, Motion off,
// against the originals): these copies 57.6 dB, 0.5% of the pane more than 2
// levels off; every map at full size 59.4 dB / 0.4%; colour halved too 51.3
// dB / 1.2% (the fine prints soften) — hence colour at full size. Its download
// went 33.1 -> 12.9 MB. The manifest's `scale` gives each halved copy's
// factor (the client swaps the original in by the ORIGINAL's texel size), and
// `skip` the textures whose copy came out under LITE_WORTH smaller, so they
// are not tried again until their source changes. A copy is never listed
// that is not on disk; older clients never look in lite/.
//
// CHEAP ON A SHARED BOX. Decoding and encoding are dwebp/cwebp, niced to 19,
// at most SIDECAR_JOBS at once (default 3, each ~350MB at its peak), fewer
// while the machine is short of memory. Incremental: a copy is kept when it is
// no older than its source and the manifest already lists it for that source,
// so a second run stats files and does nothing. Safe to interrupt: copies are
// written to a temp name and renamed, and the manifest is rewritten as the run
// goes, never listing a copy that is not complete.
const LOD_DIR = "lod2k";
const LOD_MAX = 2048;
// Bumped when the downscale or the encoder settings change: every copy is then
// rebuilt, and (the token is on the copy's URL) fetched again.
const LOD_REV = 1;
const LOD_NEAR_LOSSLESS = 60;
const LOD_COLOUR_Q = 95;
// The lite copies (see "LITE COPIES" above).
const LITE_DIR = "lite";
const LITE_REV = 1;
const LITE_MIN = 512;
const LITE_DATA_MAX = 1024;
const LITE_WORTH = 0.85;

const execFileP = promisify(execFile);

/** Width and height off a WebP's header, or null. */
function webpSize(b) {
  if (b.length < 30 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WEBP") return null;
  const chunk = b.toString("latin1", 12, 16);
  if (chunk === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8L" && b[20] === 0x2f) {
    const bits = b.readUInt32LE(21);
    return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >>> 14) & 0x3fff) };
  }
  if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function headOf(file, n = 32) {
  const fd = fs.openSync(file, "r");
  try {
    const b = Buffer.alloc(n);
    return b.subarray(0, fs.readSync(fd, b, 0, n, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** A GLB's JSON chunk, or null. Reads the header and that chunk only. */
function glbJsonOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20 || head.toString("latin1", 0, 4) !== "glTF") return null;
    const len = head.readUInt32LE(12);
    if (head.toString("latin1", 16, 20) !== "JSON" || len > 64 * 1024 * 1024) return null;
    const body = Buffer.alloc(len);
    fs.readSync(fd, body, 0, len, 20);
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

/**
 * The model textures that are COLOUR: named by some GLB as a base colour or an
 * emissive map, and by none as anything else. The ORM is bound as occlusion and
 * as metallic-roughness and stays data; so does every image no GLB names.
 */
function colourImages(models, files) {
  const colour = new Set();
  const data = new Set();
  for (const rel of files) {
    if (!rel.endsWith(".glb")) continue;
    const j = glbJsonOf(path.join(models, rel));
    if (!j?.images?.length) continue;
    const uriOf = (t) => {
      const src = t?.index == null ? null : j.textures?.[t.index]?.source;
      const uri = src == null ? null : j.images[src]?.uri;
      if (!uri || /^([a-z][a-z0-9+.-]*:|\/)/i.test(uri)) return null;
      try {
        return decodeURIComponent(uri);
      } catch {
        return uri;
      }
    };
    for (const m of j.materials ?? []) {
      const pbr = m.pbrMetallicRoughness ?? {};
      for (const t of [pbr.baseColorTexture, m.emissiveTexture]) {
        const u = uriOf(t);
        if (u) colour.add(u);
      }
      const other = [pbr.metallicRoughnessTexture, m.normalTexture, m.occlusionTexture];
      // Extensions carry textures too (clearcoat, transmission, specular…).
      // None is plain colour for certain, so anything found there is data.
      const find = (o) => {
        if (!o || typeof o !== "object") return;
        if (typeof o.index === "number") other.push(o);
        for (const v of Object.values(o)) find(v);
      };
      find(m.extensions);
      for (const t of other) {
        const u = uriOf(t);
        if (u) data.add(u);
      }
    }
  }
  for (const u of data) colour.delete(u);
  return colour;
}

/** The paint textures the viewer draws straight from the file: every finish's
 *  g_tNormal, as paths relative to the paints root. */
function paintNormals(paints) {
  const out = new Set();
  let names = [];
  try {
    names = fs.readdirSync(path.join(paints, "materials"));
  } catch {
    return out;
  }
  const take = (p) => {
    if (typeof p === "string" && p) out.add(p.replace(/^\/+/, ""));
  };
  const find = (o) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) return o.forEach(find);
    if (o.m_strName === "g_tNormal") take(o.m_strTextureRuntimeResourcePath);
    if (o.m_name === "g_tNormal") take(o.m_pValue);
    for (const v of Object.values(o)) find(v);
  };
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const text = fs.readFileSync(path.join(paints, "materials", n), "utf8");
      if (text.includes("g_tNormal")) find(JSON.parse(text));
    } catch {
      /* unreadable: its normal simply gets no copy */
    }
  }
  return out;
}

function memAvailableMB() {
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (m) return Math.round(Number(m[1]) / 1024);
  } catch {
    /* not Linux */
  }
  return Infinity;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parsePam(buf) {
  const end = buf.indexOf("ENDHDR\n");
  if (end < 0 || buf.toString("latin1", 0, 2) !== "P7") return null;
  const head = buf.toString("latin1", 0, end);
  const num = (k) => Number(new RegExp(`${k}\\s+(\\d+)`).exec(head)?.[1] ?? 0);
  const width = num("WIDTH"), height = num("HEIGHT");
  if (num("DEPTH") !== 4 || num("MAXVAL") !== 255 || !width || !height) return null;
  const data = buf.subarray(end + 7);
  if (data.length < width * height * 4) return null;
  return { width, height, data };
}

/** PPM when every texel is opaque (the copy then has no alpha channel, like a
 *  source without one), PAM otherwise. */
function toPnm(img) {
  const { width, height, data } = img;
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (!opaque) {
    const head = Buffer.from(`P7\nWIDTH ${width}\nHEIGHT ${height}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`, "latin1");
    return { opaque, body: Buffer.concat([head, data]) };
  }
  const head = Buffer.from(`P6\n${width} ${height}\n255\n`, "latin1");
  const body = Buffer.alloc(head.length + width * height * 3);
  head.copy(body);
  for (let i = 0, o = head.length; i < data.length; i += 4, o += 3) {
    body[o] = data[i];
    body[o + 1] = data[i + 1];
    body[o + 2] = data[i + 2];
  }
  return { opaque, body };
}

/**
 * The image files an AGENT's or a GLOVE's GLB names (relative to the models
 * root, where the extraction flat-copies every texture): what the lite pass
 * copies. Agents are every GLB under agents/; gloves every *gloves.glb and
 * *handwraps.glb, the names the extraction gives them.
 */
function liteImages(models, files) {
  const out = new Set();
  for (const rel of files) {
    if (!rel.endsWith(".glb") || !(rel.startsWith("agents/") || /(^|\/)[^/]*(gloves|handwraps)\.glb$/.test(rel))) continue;
    const j = glbJsonOf(path.join(models, rel));
    for (const img of j?.images ?? []) {
      const uri = img?.uri;
      if (!uri || /^([a-z][a-z0-9+.-]*:|\/)/i.test(uri)) continue;
      try {
        out.add(decodeURIComponent(uri));
      } catch {
        out.add(uri);
      }
    }
  }
  return out;
}

/** Every glove finish's g_tSurface (paths relative to the paints root): the
 *  glove model's own curvature/AO map, which the glove compositor samples
 *  1:1 into a target of at most 2048 (src/gloveComposite.ts, FROM_COPY). */
function gloveSurfaces(paints) {
  const out = new Set();
  let names = [];
  try {
    names = fs.readdirSync(path.join(paints, "materials"));
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const text = fs.readFileSync(path.join(paints, "materials", n), "utf8");
      if (!/"m_shaderName"\s*:\s*"[^"]*customglove/.test(text)) continue;
      for (const p of JSON.parse(text).m_textureParams ?? []) {
        if (p?.m_name === "g_tSurface" && typeof p.m_pValue === "string" && p.m_pValue) out.add(p.m_pValue.replace(/^\/+/, ""));
      }
    } catch {
      /* unreadable: its surface simply gets no copy */
    }
  }
  return out;
}

async function cmdTextureSidecars() {
  const PAINTS = path.resolve(arg("paints", path.join(MODELS, "..", "paints")));
  const scope = arg("paints-scope", process.env.SIDECAR_PAINTS ?? "normals");
  for (const tool of ["dwebp", "cwebp"]) {
    if (spawnSync(tool, ["-version"], { stdio: "ignore" }).error) {
      console.log(`!! \`${tool}\` not found — no texture copies made; clients load the full-size textures.`);
      return;
    }
  }
  const nice = spawnSync("nice", ["-n", "19", "true"], { stdio: "ignore" }).status === 0;
  try {
    os.setPriority(19);
  } catch {
    /* not permitted: the children are niced anyway */
  }
  const run = (tool, args, opts) => (nice ? execFileP("nice", ["-n", "19", tool, ...args], opts) : execFileP(tool, args, opts));

  const jobsWanted = Math.max(1, Math.min(8, parseInt(process.env.SIDECAR_JOBS ?? "", 10) || Math.min(3, poolSize())));
  const newTally = () => ({ made: 0, kept: 0, failed: 0, odd: 0, full: 0, small: 0, dropped: 0, skipped: 0 });
  const tally = newTally();
  const liteTally = newTally();
  const t0 = Date.now();

  // ---- what to copy, per root ----------------------------------------------
  // `plan(rel, size)`: the largest edge the copy may have and how it is
  // encoded — "colour" (lossy q95), "data" (near-lossless, or exact under
  // alpha), "exact" (lossless, every byte: a compositor input) — or null for
  // no copy.
  const roots = [];
  {
    const files = walk(MODELS).filter((f) => !f.startsWith(`${LOD_DIR}/`) && !f.startsWith(`${LITE_DIR}/`));
    const colour = colourImages(MODELS, files);
    const webps = files.filter((f) => /\.webp$/i.test(f));
    roots.push({
      name: "models",
      dir: MODELS,
      out: path.join(MODELS, LOD_DIR),
      files: webps,
      plan: (rel, size) => (size.w > LOD_MAX || size.h > LOD_MAX ? { max: LOD_MAX, mode: colour.has(rel) ? "colour" : "data" } : null),
    });
    const lite = liteImages(MODELS, files);
    roots.push({
      name: "models lite",
      lite: true,
      dir: MODELS,
      out: path.join(MODELS, LITE_DIR),
      files: webps.filter((f) => lite.has(f)),
      // Over 2048 it has a lod2k copy, which is what a client loads; under 512
      // it is not worth a second URL.
      plan: (rel, size) =>
        size.w > LOD_MAX || size.h > LOD_MAX || Math.max(size.w, size.h) < LITE_MIN
          ? null
          : colour.has(rel)
            ? { max: Infinity, mode: "colour" }
            : { max: LITE_DATA_MAX, mode: "data" },
    });
  }
  if (fs.existsSync(path.join(PAINTS, "textures"))) {
    const all = walk(PAINTS).filter((f) => !f.startsWith(`${LOD_DIR}/`) && /\.webp$/i.test(f));
    const normals = scope === "all" ? null : paintNormals(PAINTS);
    const surfaces = gloveSurfaces(PAINTS);
    roots.push({
      name: "paints",
      dir: PAINTS,
      out: path.join(PAINTS, LOD_DIR),
      files: normals ? all.filter((f) => normals.has(f) || surfaces.has(f)) : all,
      plan: (rel, size) => (size.w > LOD_MAX || size.h > LOD_MAX ? { max: LOD_MAX, mode: surfaces.has(rel) ? "exact" : "data" } : null),
    });
  }

  // On the copy's URL, so a copy rebuilt from a changed source is a new URL and
  // an immutable cache entry for the old one cannot be served in its place.
  const tokenOf = (root, st) => `${root.lite ? LITE_REV : LOD_REV}${Math.floor(st.mtimeMs / 1000).toString(36)}${st.size.toString(36)}`;
  const jobs = [];
  for (const root of roots) {
    root.listed = {};
    root.scale = {};
    root.skip = {};
    try {
      const prev = JSON.parse(fs.readFileSync(path.join(root.out, "manifest.json"), "utf8"));
      const ok = prev?.version === 1 && prev.files && typeof prev.files === "object";
      root.prev = ok ? prev.files : {};
      root.prevScale = ok && prev.scale && typeof prev.scale === "object" ? prev.scale : {};
      root.prevSkip = ok && prev.skip && typeof prev.skip === "object" ? prev.skip : {};
    } catch {
      root.prev = {};
      root.prevScale = {};
      root.prevSkip = {};
    }
    for (const rel of root.files) {
      const src = path.join(root.dir, rel);
      let st, size;
      try {
        st = fs.statSync(src);
        // Every header is read, whatever the file weighs: a flat 4096² map is
        // a kilobyte on disk and 85MB on the GPU all the same.
        size = webpSize(headOf(src));
      } catch {
        continue;
      }
      const plan = size && root.plan(rel, size);
      if (!plan) continue;
      jobs.push({ root, rel, src, st, size, plan });
    }
  }

  const writeManifest = (root, listed) => {
    const file = path.join(root.out, "manifest.json");
    const names = Object.keys(listed).sort();
    const skipped = root.lite ? Object.keys(root.skip).sort() : [];
    if (!names.length && !skipped.length) {
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.gz`, { force: true });
      return;
    }
    const doc = root.lite
      ? {
          version: 1,
          files: Object.fromEntries(names.map((n) => [n, listed[n]])),
          scale: Object.fromEntries(names.filter((n) => (root.scale[n] ?? 1) > 1).map((n) => [n, root.scale[n]])),
          // Encoded once and no smaller: not tried again until the source changes.
          skip: Object.fromEntries(skipped.map((n) => [n, root.skip[n]])),
        }
      : { version: 1, size: LOD_MAX, files: Object.fromEntries(names.map((n) => [n, listed[n]])) };
    const body = JSON.stringify(doc);
    try {
      if (fs.readFileSync(file, "utf8") === body) return;
    } catch {
      /* none yet */
    }
    writeAtomic(file, body);
    // nginx sends a .gz without checking it against its original; the
    // precompress step writes a fresh one after this.
    fs.rmSync(`${file}.gz`, { force: true });
  };

  let stdinOk = true;
  const one = async (j) => {
    const { root, rel, src, st, size, plan } = j;
    const t = root.lite ? liteTally : tally;
    const token = tokenOf(root, st);
    const out = path.join(root.out, rel);
    if (root.lite && root.prevSkip[rel] === token) {
      root.skip[rel] = token;
      t.skipped++;
      return;
    }
    try {
      const ost = fs.statSync(out);
      if (root.prev[rel] === token && ost.mtimeMs >= st.mtimeMs && ost.size > 0) {
        root.listed[rel] = token;
        if (root.prevScale[rel] > 1) root.scale[rel] = root.prevScale[rel];
        t.kept++;
        t.full += st.size;
        t.small += ost.size;
        return;
      }
    } catch {
      /* no copy yet */
    }
    // Halved until it fits, so every step needs even edges (see lowResCopy).
    for (let w = size.w, h = size.h; w > plan.max || h > plan.max; w /= 2, h /= 2) {
      if (w % 2 || h % 2) {
        t.odd++;
        return;
      }
    }
    // Short of memory: wait rather than push a game server into swap. Gives up
    // waiting after a minute — one texture at a time is ~350MB.
    for (let waited = 0; memAvailableMB() < 1024 && waited < 60; waited++) await sleep(1000);
    const { stdout } = await run("dwebp", [src, "-pam", "-o", "-"], { encoding: "buffer", maxBuffer: 1 << 30 });
    let img = parsePam(stdout);
    if (!img) throw new Error("dwebp gave no RGBA image");
    const colour = plan.mode === "colour";
    while (img.width > plan.max || img.height > plan.max) img = halve(img, colour);
    const scale = size.w / img.width;
    const { opaque, body } = toPnm(img);
    img = null;
    // A lite copy at full size of a texture with data under alpha would be
    // exact lossless again: the same bytes, give or take, under a second URL.
    if (root.lite && scale === 1 && !colour && !opaque) {
      root.skip[rel] = token;
      t.skipped++;
      return;
    }
    const args = colour
      ? ["-q", String(LOD_COLOUR_Q), "-m", "4", "-sharp_yuv", "-alpha_q", "100", "-exact"]
      : opaque && plan.mode !== "exact"
        ? ["-near_lossless", String(LOD_NEAR_LOSSLESS), "-m", "4"]
        : ["-lossless", "-exact", "-m", "4"];
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmp = `${out}${TMP_SUFFIX}${process.pid}`;
    const pnm = `${tmp}.pnm`;
    try {
      let made = false;
      if (stdinOk) {
        try {
          const p = run("cwebp", ["-quiet", ...args, "-o", tmp, "--", "-"], { maxBuffer: 1 << 20 });
          p.child.stdin.on("error", () => {});
          p.child.stdin.end(body);
          await p;
          made = fs.statSync(tmp).size > 0;
        } catch {
          // A cwebp that reads no stdin: from a file, for the rest of the run.
          stdinOk = false;
        }
      }
      if (!made) {
        fs.writeFileSync(pnm, body);
        await run("cwebp", ["-quiet", ...args, pnm, "-o", tmp], { maxBuffer: 1 << 20 });
      }
      // Rewritten while this one was made: the next run redoes it.
      if (fs.statSync(src).mtimeMs !== st.mtimeMs) throw new Error("source changed during the copy");
      // A lite copy has to earn its URL: one that saves too little is not
      // listed, and not made again until its source changes.
      if (root.lite && fs.statSync(tmp).size > LITE_WORTH * st.size) {
        root.skip[rel] = token;
        t.skipped++;
        return;
      }
      fs.renameSync(tmp, out);
    } finally {
      fs.rmSync(pnm, { force: true });
      fs.rmSync(tmp, { force: true });
    }
    root.listed[rel] = token;
    if (scale > 1) root.scale[rel] = scale;
    t.made++;
    t.full += st.size;
    t.small += fs.statSync(out).size;
  };

  let next = 0, done = 0, active = 0, sinceManifest = 0;
  progress(0, jobs.length, true);
  const worker = async (slot) => {
    while (next < jobs.length) {
      // The extra workers stand down while memory is short.
      if (slot > 0 && active > 0 && memAvailableMB() < 2048) {
        await sleep(2000);
        continue;
      }
      const j = jobs[next++];
      active++;
      try {
        await one(j);
      } catch (e) {
        // Never fatal: the texture is not listed, so it loads at full size.
        console.log(`!!   ${j.root.name}/${j.rel}: ${String(e.message).split("\n")[0]} — no copy`);
        (j.root.lite ? liteTally : tally).failed++;
      }
      active--;
      progress(++done, jobs.length);
      if (done % 50 === 0) console.log(`---   texture copies ${done}/${jobs.length}`);
      // Publish as it goes: clients use what is ready, and a killed run keeps it.
      if ((tally.made || liteTally.made) && ++sinceManifest >= 100) {
        sinceManifest = 0;
        for (const r of roots) {
          // Not reached yet this run but current from the last one: still listed.
          const listed = { ...r.listed };
          for (const q of jobs.slice(next)) {
            if (q.root === r && r.prev[q.rel] === tokenOf(r, q.st) && fs.existsSync(path.join(r.out, q.rel))) {
              listed[q.rel] = r.prev[q.rel];
              if (r.prevScale[q.rel] > 1) r.scale[q.rel] = r.prevScale[q.rel];
            }
          }
          writeManifest(r, listed);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: jobsWanted }, (_, i) => worker(i)));

  for (const root of roots) {
    // A copy nothing lists any more (its source went, shrank, or failed this
    // time) is dead weight — and so are the temp files of a run that was killed.
    for (const rel of walk(root.out)) {
      if (rel === "manifest.json" || rel === "manifest.json.gz" || rel in root.listed) continue;
      fs.rmSync(path.join(root.out, rel), { force: true });
      if (!rel.includes(TMP_SUFFIX)) (root.lite ? liteTally : tally).dropped++;
    }
    writeManifest(root, root.listed);
  }
  progress(jobs.length, jobs.length, true);
  const secs = Math.round((Date.now() - t0) / 1000);
  const pct = tally.full ? Math.round((100 * tally.small) / tally.full) : 0;
  console.log(
    `--- texture sidecars: ${tally.made} made, ${tally.kept} already current` +
      `${tally.failed ? `, ${tally.failed} failed` : ""}${tally.odd ? `, ${tally.odd} with odd sizes left alone` : ""}` +
      `${tally.dropped ? `, ${tally.dropped} stale removed` : ""} — ${mb(tally.full)} of >${LOD_MAX}px textures` +
      ` have ${mb(tally.small)} of ${LOD_MAX}px copies (${pct}%), ${secs}s, ${jobsWanted} at a time`,
  );
  const litePct = liteTally.full ? Math.round((100 * liteTally.small) / liteTally.full) : 0;
  console.log(
    `--- lite copies (agents, gloves): ${liteTally.made} made, ${liteTally.kept} already current` +
      `${liteTally.skipped ? `, ${liteTally.skipped} not worth one` : ""}${liteTally.failed ? `, ${liteTally.failed} failed` : ""}` +
      `${liteTally.odd ? `, ${liteTally.odd} with odd sizes left alone` : ""}${liteTally.dropped ? `, ${liteTally.dropped} stale removed` : ""}` +
      ` — ${mb(liteTally.full)} of textures have ${mb(liteTally.small)} of copies (${litePct}%)`,
  );
}

// ==== gzip =====================================================================
// GLB and JSON only. EXR is zip-compressed inside already (97% at gzip -9, not
// worth a file), PNG/WebP likewise, and audio is range-streamed: nginx answers a
// range request out of the .gz's bytes when the browser accepts gzip, so only
// files that are always fetched whole may have one.
const GZ_EXT = /\.(glb|json)$/i;
const GZ_MIN = 1024;
// Written by the stamp AFTER this pass, so a sibling would always be one run old.
// It is a few hundred bytes the backend reads straight off disk anyway.
const GZ_NEVER = new Set(["extract-version.json"]);
const gzip = promisify(zlib.gzip);

async function cmdGzip() {
  const files = walk(MODELS);
  const have = new Set(files);
  const todo = files.filter((f) => GZ_EXT.test(f) && !GZ_NEVER.has(f));
  const t = { made: 0, kept: 0, raw: 0, packed: 0, dropped: 0 };
  let next = 0, done = 0;
  progress(0, todo.length, true);
  const one = async (rel) => {
    const src = path.join(MODELS, rel);
    const gz = `${src}.gz`;
    const st = fs.statSync(src);
    if (st.size < GZ_MIN) {
      if (have.has(`${rel}.gz`)) fs.rmSync(gz, { force: true });
      return;
    }
    // A .gz no older than its original is the one made from it: it is always
    // written after the original is final, and its own mtime is never set back.
    // That is also the test the Node servers apply before sending one. nginx
    // applies none, which is why the run deletes every .gz before it starts
    // rewriting originals (extract-models.sh, "Precompressed siblings").
    try {
      const gst = fs.statSync(gz);
      if (gst.mtimeMs >= st.mtimeMs) {
        t.kept++;
        t.raw += st.size;
        t.packed += gst.size;
        return;
      }
    } catch {
      /* none yet */
    }
    const body = fs.readFileSync(src);
    const z = await gzip(body, { level: 9 });
    // Not worth a second file under 10% saved.
    if (z.length > body.length * 0.9) {
      fs.rmSync(gz, { force: true });
      return;
    }
    // The original may have been rewritten while this one compressed (only if
    // something else is writing the mount mid-pass); never publish a stale .gz.
    if (fs.statSync(src).mtimeMs !== st.mtimeMs) return;
    writeAtomic(gz, z);
    t.made++;
    t.raw += body.length;
    t.packed += z.length;
  };
  // zlib runs on libuv's pool, so a few files compress at once.
  const worker = async () => {
    while (next < todo.length) {
      const rel = todo[next++];
      try {
        await one(rel);
      } catch (e) {
        console.log(`!!   ${rel}: ${e.message} — no .gz`);
        fs.rmSync(path.join(MODELS, `${rel}.gz`), { force: true });
      }
      progress(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  // Siblings of files that no longer exist, or no longer qualify — and the temp
  // files of an earlier pass (either command) that was killed mid-write.
  for (const rel of files) {
    if (rel.includes(TMP_SUFFIX)) {
      fs.rmSync(path.join(MODELS, rel), { force: true });
      continue;
    }
    if (!rel.endsWith(".gz")) continue;
    const orig = rel.slice(0, -3);
    if (!have.has(orig) || !GZ_EXT.test(orig) || GZ_NEVER.has(orig)) {
      fs.rmSync(path.join(MODELS, rel), { force: true });
      t.dropped++;
    }
  }
  progress(todo.length, todo.length, true);
  console.log(
    `--- gzip siblings: ${t.made} made, ${t.kept} already current${t.dropped ? `, ${t.dropped} stale removed` : ""} —` +
      ` ${mb(t.raw)} -> ${mb(t.packed)} (${t.raw ? Math.round((100 * t.packed) / t.raw) : 0}%)`,
  );
}

// ---- entry ---------------------------------------------------------------------
if (!fs.existsSync(MODELS)) {
  console.log(`!! ${MODELS} does not exist`);
  process.exit(1);
}
if (cmd === "inputs-2048") await cmdInputs2048();
else if (cmd === "gzip") await cmdGzip();
else if (cmd === "texture-sidecars") await cmdTextureSidecars();
else if (cmd === "inputs-webp") await cmdInputsWebp();
else {
  console.log("usage: lighten-assets.mjs <inputs-2048|inputs-webp|gzip|texture-sidecars> --models <dir> [--paints <dir>] [--step <id>]");
  process.exit(1);
}
