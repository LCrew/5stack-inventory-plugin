// Image in/out for scene-lite.mjs, with nothing but Node: the float images the
// Source 2 Viewer CLI decodes a map's baked lighting to (OpenEXR), the 8-bit
// ones (PNG) — and PNG out, which `cwebp` then turns into what the browser gets.
//
// Only what the CLI writes is read: scanline EXR, uncompressed or ZIP/ZIPS,
// HALF or FLOAT channels; non-interlaced 8-bit PNG (grey, RGB, RGBA, with or
// without alpha).
import fs from "node:fs";
import zlib from "node:zlib";

// ---- OpenEXR ---------------------------------------------------------------------------

const HALF_TABLE = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    t[h] = s * (e === 0 ? m * 2 ** -24 : e === 31 ? (m ? NaN : Infinity) : (1 + m / 1024) * 2 ** (e - 15));
  }
  return t;
})();

/**
 * A scanline EXR as { width, height, channels: { R, G, B, A: Float32Array } }
 * (whichever of them the file has), top row first.
 */
export function readExr(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32LE(0) !== 20000630) throw new Error(`${file}: not an EXR`);
  const flags = b.readUInt32LE(4);
  if (flags & 0x1a00) throw new Error(`${file}: tiled, deep or multi-part EXR (flags ${flags.toString(16)})`);
  let o = 8;
  const str = () => {
    const e = b.indexOf(0, o);
    const s = b.toString("latin1", o, e);
    o = e + 1;
    return s;
  };
  const head = {};
  for (;;) {
    const name = str();
    if (!name) break;
    const type = str();
    const size = b.readUInt32LE(o);
    o += 4;
    head[name] = { type, at: o, size };
    o += size;
  }
  const chans = [];
  {
    let p = head.channels.at;
    const end = p + head.channels.size - 1;
    while (p < end) {
      const e = b.indexOf(0, p);
      const name = b.toString("latin1", p, e);
      p = e + 1;
      chans.push({ name, type: b.readUInt32LE(p), xs: b.readUInt32LE(p + 8), ys: b.readUInt32LE(p + 12) });
      p += 16;
    }
  }
  if (chans.some((c) => c.xs !== 1 || c.ys !== 1)) throw new Error(`${file}: subsampled channels`);
  const compression = b.readUInt8(head.compression.at);
  if (![0, 2, 3].includes(compression)) throw new Error(`${file}: EXR compression ${compression} is not read here (none, ZIPS, ZIP are)`);
  const dw = head.dataWindow.at;
  const [x0, y0, x1, y1] = [0, 4, 8, 12].map((k) => b.readInt32LE(dw + k));
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  const perBlock = compression === 3 ? 16 : 1;
  const blocks = Math.ceil(height / perBlock);
  const size = (c) => (c.type === 1 ? 2 : 4);
  const rowBytes = chans.reduce((n, c) => n + size(c) * width, 0);
  const out = Object.fromEntries(chans.map((c) => [c.name, new Float32Array(width * height)]));
  for (let i = 0; i < blocks; i++) {
    const at = Number(b.readBigUInt64LE(o + i * 8));
    const y = b.readInt32LE(at) - y0;
    const len = b.readUInt32LE(at + 4);
    const rows = Math.min(perBlock, height - y);
    let data = b.subarray(at + 8, at + 8 + len);
    if (compression && len < rowBytes * rows) {
      const z = zlib.inflateSync(data);
      // EXR's predictor, then its byte de-interleave.
      for (let k = 1; k < z.length; k++) z[k] = (z[k - 1] + z[k] - 128) & 0xff;
      data = Buffer.alloc(z.length);
      const half = (z.length + 1) >> 1;
      for (let k = 0, a = 0, c = half; k < z.length; ) {
        data[k++] = z[a++];
        if (k < z.length) data[k++] = z[c++];
      }
    }
    let p = 0;
    for (let r = 0; r < rows; r++) {
      for (const c of chans) {
        const dst = out[c.name];
        const base = (y + r) * width;
        if (c.type === 1) for (let x = 0; x < width; x++, p += 2) dst[base + x] = HALF_TABLE[data.readUInt16LE(p)];
        else if (c.type === 2) for (let x = 0; x < width; x++, p += 4) dst[base + x] = data.readFloatLE(p);
        else for (let x = 0; x < width; x++, p += 4) dst[base + x] = data.readUInt32LE(p);
      }
    }
  }
  return { width, height, channels: out };
}

// ---- PNG -------------------------------------------------------------------------------

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An 8-bit PNG as { width, height, channels (1..4), data: Uint8Array }. */
export function readPng(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file}: not a PNG`);
  let o = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let palette = null;
  const idat = [];
  while (o < b.length) {
    const len = b.readUInt32BE(o);
    const type = b.toString("latin1", o + 4, o + 8);
    const body = b.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) throw new Error(`${file}: only 8-bit, non-interlaced PNG is read here`);
      channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[body[9]];
      if (body[9] === 3) palette = true;
    } else if (type === "PLTE") palette = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[dst + x - channels] : 0;
      const up = y ? data[dst + x - stride] : 0;
      const c = x >= channels && y ? data[dst + x - stride - channels] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += up;
      else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      data[dst + x] = v;
    }
  }
  if (palette && palette !== true) {
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) rgb.set(palette.subarray(data[i] * 3, data[i] * 3 + 3), i * 3);
    return { width, height, channels: 3, data: rgb };
  }
  return { width, height, channels, data };
}

/** Write 8-bit pixels (1, 3 or 4 channels) as a PNG. */
export function writePng(file, width, height, channels, data) {
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = { 1: 0, 3: 2, 4: 6 }[channels];
  fs.writeFileSync(
    file,
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 3 })), chunk("IEND", Buffer.alloc(0))]),
  );
}

/** Box-filter a float image (channels interleaved) down by an integer factor. */
export function downscale(src, width, height, channels, factor) {
  if (factor <= 1) return { data: src, width, height };
  const w = Math.floor(width / factor);
  const h = Math.floor(height / factor);
  const out = new Float32Array(w * h * channels);
  const inv = 1 / (factor * factor);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < channels; c++) {
        let s = 0;
        for (let j = 0; j < factor; j++) for (let i = 0; i < factor; i++) s += src[((y * factor + j) * width + x * factor + i) * channels + c];
        out[(y * w + x) * channels + c] = s * inv;
      }
    }
  }
  return { data: out, width: w, height: h };
}
