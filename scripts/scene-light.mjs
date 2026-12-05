// How a scene's cut is LIT (scene-lite.mjs calls this; src/vanityLight.ts is
// the shader that reads what it writes).
//
// TWO SOURCES, in order of preference:
//
// 1. CS2's OWN BAKED LIGHTING, when the vanity-scenes step decoded it into
//    SCENE_LIGHT (a folder with a `light.json` naming the files — see
//    DECODED below). A CS2 map keeps, under maps/<map>/lightmaps/:
//      irradiance / directional_irradiance_sh2_dc   the light arriving at a
//          surface (constant SH band): every bounce, the sky, and the direct
//          light of every light baked whole (`directlight` 1);
//      directional_irradiance_sh2_r/_g/_b (or _lum) the linear band: which way
//          that light comes from, so normal maps still shade;
//      direct_light_shadows                         four channels of
//          shadow, one per real-time ("stationary") light: any light that
//          names a channel with `bakedshadowindex`, whatever its
//          `directlight` — Italy's sun is `directlight` 1 on channel 0 and is
//          not in the irradiance (read off the decoded maps, 2026-12-05).
//    A lightmapped surface reads them at its lightmap UV × the world's
//    m_vLightmapUvScale. (ValveResourceFormat: Renderer/World/WorldLoader.cs
//    LoadWorldLightingInfo, Renderer/Shaders/common/lighting.slang.)
//    Here: the constant band becomes one 8-bit texture (square-root encoded,
//    `range` in the extras), the three linear bands one luminance-weighted
//    direction, the shadows a third; scene-lite writes the lightmap UV as
//    TEXCOORD_1.
//
// 2. A LIGHTING COMPUTED HERE, for everything CS2's lightmaps do not cover —
//    which is the whole scene when the step could not decode them, and the
//    props the map lights from probe volumes when it could. Per vertex
//    (`_LIGHT`, four bytes), from rays cast against the scene's own geometry:
//      r  how much of the HIGH sky the vertex sees (cosine-weighted),
//      g  how much of the sky NEAR THE HORIZON,
//      b  how much sunlit ground and wall it sees (the first bounce),
//      a  how open it is to its near surroundings (a crevice is dark).
//    The viewer multiplies those by the scene's sky, sun and bounce colours,
//    so the look is dialled there, not re-extracted. The sun itself is real
//    time in the viewer, under a shadow map.
//
// Either way the real-time lights come from the entity lump: the sun
// (light_environment) and the lamps (light_barn / light_rect / light_omni2).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readExr, readPng, writePng, downscale } from "./scene-images.mjs";

const INCH_M = 0.0254;
/** Source (x, y, z) -> the export's (y, z, x). */
const axes = (v) => [v[1], v[2], v[0]];
const point = (v) => axes(v).map((x) => x * INCH_M);
function forward(angles) {
  const a = Array.isArray(angles) ? angles : String(angles ?? "0 0 0").match(/-?[\d.]+/g)?.map(Number) ?? [0, 0, 0];
  const p = ((a[0] ?? 0) * Math.PI) / 180;
  const y = ((a[1] ?? 0) * Math.PI) / 180;
  return axes([Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)]);
}
const srgb = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const colour = (c, d = [255, 255, 255]) => (Array.isArray(c) && c.length >= 3 ? c : d).slice(0, 3).map((x) => srgb(x / 255));
const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v !== undefined ? Number(v) : d);
const flag = (v, d) => (v === undefined ? d : v === true || v === "true" || v === 1 || v === "1");

/** A colour temperature as sRGB (ValveResourceFormat ColorSpace.ColorTemperatureToSrgb). */
function kelvin(k) {
  const t = k / 100;
  const r = t > 66 ? 329.69873 * (t - 60) ** -0.13320476 : 255;
  const g = t > 66 ? 288.12216 * (t - 60) ** -0.075514846 : 99.4708 * Math.log(t) - 161.11957;
  const b = t < 66 ? 138.51773 * Math.log(t - 10) - 305.0448 : 255;
  return [r, g, b].map((x) => Math.min(255, Math.max(0, Number.isNaN(x) ? 0 : x)));
}

/** A light's shadow channel as a one-hot mask (SceneLight.BakedShadowMask). */
const mask = (i) => [0, 1, 2, 3].map((k) => (k === i ? 1 : 0));

/**
 * The real-time lights. `baked`: CS2's lightmaps are in use, so a light baked
 * whole into them (`directlight` 1) is left out, and a stationary one is shaded
 * under its own shadow channel. Without them every light is real time.
 */
function sceneLights(entities, baked) {
  const out = { lamps: [] };
  for (const e of entities) {
    const cls = String(e.classname ?? "");
    if (!/^light_(environment|omni2|barn|rect)$/.test(cls) || !flag(e.enabled, true)) continue;
    const isSun = cls === "light_environment";
    // light_environment bakes by default; the "light2" family is dynamic by default.
    const direct = num(e.directlight, isSun ? 1 : 2);
    if (direct === 0) continue;
    // A baked shadow channel makes a light stationary: real time, under
    // that channel — `directlight` 1 or 3 alike.
    const index = num(e.bakedshadowindex ?? e.bakelightindex, -1);
    const shadow = baked && index >= 0 && index < 4 ? index : -1;
    const bakedWhole = baked && direct === 1 && shadow < 0;
    if (isSun) {
      const f = forward(e.angles);
      const k = num(e.brightness, 1) * num(e.brightnessscale, 1);
      // A sun baked whole into the lightmaps (`sunBaked`) still has to light
      // what has no lightmap: the viewer shades those from it.
      out[bakedWhole ? "sunBaked" : "sun"] = { dir: f.map((x) => -x), color: colour(e.color).map((c) => c * k), mask: mask(shadow) };
      continue;
    }
    if (bakedWhole) continue;
    if (!Array.isArray(e.origin)) continue;
    const tint = num(e.colormode, 0) !== 0 ? colour(kelvin(num(e.colortemperature, 6600))) : colour(e.color);
    // The engine reads the exposure value only (SceneLight.FromEntityProperties):
    // the brightness 100 units out is 2^brightness.
    const k = 2 ** num(e.brightness, 0) * num(e.brightnessscale, 1);
    const lamp = {
      name: String(e.targetname ?? ""),
      kind: cls.slice(6),
      at: point(e.origin),
      color: tint.map((c) => +(c * k).toFixed(5)),
      range: +(num(e.range, 512) * INCH_M).toFixed(3),
      ...(shadow >= 0 ? { mask: mask(shadow) } : {}),
      ...(direct === 1 ? { static: true } : {}),
    };
    const size = Array.isArray(e.size_params) ? e.size_params : null;
    if (cls === "light_barn") {
      // A frustum from a near plane 1/z out, half as wide as x (and y) there;
      // its edge softened over soft_x of the way in.
      const half = size && size[2] > 0 ? (Math.atan(Math.max(size[0], size[1]) * size[2]) * 180) / Math.PI : 45;
      lamp.dir = forward(e.angles);
      lamp.outer = +Math.min(89, half * 1.15).toFixed(2);
      lamp.inner = +(half * (1 - 0.8 * Math.min(1, num(e.soft_x, 0.25)))).toFixed(2);
    } else if (cls === "light_rect") {
      // A panel: the half-space in front of it.
      lamp.dir = forward(e.angles);
      lamp.outer = 89;
      lamp.inner = 35;
    } else if (num(e.outer_angle, 180) < 179) {
      lamp.dir = forward(e.angles);
      lamp.outer = num(e.outer_angle, 180);
      lamp.inner = num(e.inner_angle, lamp.outer * 0.5);
    }
    out.lamps.push(lamp);
  }
  return out;
}

// ---- Rays against the scene ---------------------------------------------------------------

/** A bounding-volume hierarchy over triangles, for any-hit and nearest-hit rays. */
class Bvh {
  constructor(tris /* Float32Array, 9 per triangle */) {
    const n = tris.length / 9;
    this.tris = tris;
    this.n = n;
    const cx = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < 3; c++) cx[i * 3 + c] = (tris[i * 9 + c] + tris[i * 9 + 3 + c] + tris[i * 9 + 6 + c]) / 3;
    }
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    // Nodes: 6 floats of bounds; a leaf holds [start, -count], an inner node [left, right].
    const cap = Math.max(1, 2 * Math.ceil(n / 2) + 1);
    this.bounds = new Float32Array(cap * 6);
    this.link = new Int32Array(cap * 2);
    let nodes = 0;
    const stack = [[0, n, nodes++]];
    while (stack.length) {
      const [start, end, id] = stack.pop();
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let k = start; k < end; k++) {
        const t = order[k] * 9;
        for (let v = 0; v < 9; v += 3) {
          const x = tris[t + v], y = tris[t + v + 1], z = tris[t + v + 2];
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (z < z0) z0 = z;
          if (z > z1) z1 = z;
        }
        const c = order[k] * 3;
        if (cx[c] < cx0) cx0 = cx[c];
        if (cx[c] > cx1) cx1 = cx[c];
        if (cx[c + 1] < cy0) cy0 = cx[c + 1];
        if (cx[c + 1] > cy1) cy1 = cx[c + 1];
        if (cx[c + 2] < cz0) cz0 = cx[c + 2];
        if (cx[c + 2] > cz1) cz1 = cx[c + 2];
      }
      this.bounds.set([x0, y0, z0, x1, y1, z1], id * 6);
      const count = end - start;
      const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
      const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
      const extent = Math.max(ex, ey, ez);
      if (count <= 6 || !(extent > 1e-6)) {
        this.link[id * 2] = start;
        this.link[id * 2 + 1] = -count;
        continue;
      }
      // Split at the middle of the centroids' extent (Hoare partition).
      const mid = [cx0 + ex / 2, cy0 + ey / 2, cz0 + ez / 2][axis];
      let i = start;
      let j = end - 1;
      while (i <= j) {
        if (cx[order[i] * 3 + axis] < mid) i++;
        else {
          const t = order[i];
          order[i] = order[j];
          order[j] = t;
          j--;
        }
      }
      if (i === start || i === end) i = start + (count >> 1);
      const left = nodes++;
      const right = nodes++;
      this.link[id * 2] = left;
      this.link[id * 2 + 1] = right;
      stack.push([start, i, left], [i, end, right]);
    }
    this.order = order;
    this.stack = new Int32Array(128);
  }

  /** The distance to the nearest hit within tmax (and its triangle in
   *  `this.hit`), or -1. `any`: stop at the first hit found. */
  cast(ox, oy, oz, dx, dy, dz, tmax, any) {
    const { bounds, link, order, tris, stack } = this;
    const ix = 1 / (dx || 1e-12), iy = 1 / (dy || 1e-12), iz = 1 / (dz || 1e-12);
    let best = tmax;
    let found = -1;
    let sp = 0;
    stack[sp++] = 0;
    while (sp) {
      const id = stack[--sp];
      const b = id * 6;
      let t0 = (bounds[b] - ox) * ix, t1 = (bounds[b + 3] - ox) * ix;
      let lo = t0 < t1 ? t0 : t1, hi = t0 < t1 ? t1 : t0;
      t0 = (bounds[b + 1] - oy) * iy;
      t1 = (bounds[b + 4] - oy) * iy;
      lo = Math.max(lo, t0 < t1 ? t0 : t1);
      hi = Math.min(hi, t0 < t1 ? t1 : t0);
      t0 = (bounds[b + 2] - oz) * iz;
      t1 = (bounds[b + 5] - oz) * iz;
      lo = Math.max(lo, t0 < t1 ? t0 : t1);
      hi = Math.min(hi, t0 < t1 ? t1 : t0);
      if (hi < 0 || lo > hi || lo > best) continue;
      const a = link[id * 2];
      const c = link[id * 2 + 1];
      if (c >= 0) {
        stack[sp++] = a;
        stack[sp++] = c;
        continue;
      }
      for (let k = a; k < a - c; k++) {
        const t = order[k] * 9;
        // Möller–Trumbore, either side.
        const ax = tris[t], ay = tris[t + 1], az = tris[t + 2];
        const e1x = tris[t + 3] - ax, e1y = tris[t + 4] - ay, e1z = tris[t + 5] - az;
        const e2x = tris[t + 6] - ax, e2y = tris[t + 7] - ay, e2z = tris[t + 8] - az;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-12 && det < 1e-12) continue;
        const inv = 1 / det;
        const sx = ox - ax, sy = oy - ay, sz = oz - az;
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const d = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (d > 1e-4 && d < best) {
          best = d;
          found = order[k];
          if (any) {
            this.hit = found;
            return d;
          }
        }
      }
    }
    this.hit = found;
    return found < 0 ? -1 : best;
  }
}

/** Cosine-weighted directions about +Y, stratified. */
function hemisphere(count) {
  const out = [];
  const rings = Math.round(Math.sqrt(count));
  for (let i = 0; i < count; i++) {
    const u = (Math.floor(i / rings) + 0.5) / Math.ceil(count / rings);
    const v = ((i % rings) + 0.5) / rings;
    const r = Math.sqrt(u);
    const phi = 2 * Math.PI * v + u * 2.4;
    out.push([r * Math.cos(phi), Math.sqrt(Math.max(0, 1 - u)), r * Math.sin(phi)]);
  }
  return out;
}

// ---- The decoded CS2 lighting (written by the vanity-scenes step) -------------------------

/**
 * DECODED: `<SCENE_LIGHT>/light.json`, written by the vanity-scenes step from
 * what the CLI decoded:
 *   { "uvScale": [x, y],                          world m_vLightmapUvScale
 *     "lightmaps": { "irradiance": "<file>",      .exr (or .png)
 *                    "directionR": "...", "directionG": "...", "directionB": "...",
 *                    "direction": "...",          a single SH direction (…_sh2_lum)
 *                    "directionAhd": "...",       the pre-SH directional irradiance
 *                    "shadows": "<file>" },
 *     "sky": { "equirect": "<file>" | "faces": [6 files], "brightness": n, "tint": [r,g,b], "yaw": degrees } }
 * Any of it may be missing: what is not there is computed (see the header).
 */
function readDecoded(dir) {
  const file = dir ? path.join(dir, "light.json") : "";
  if (!file || !fs.existsSync(file)) return null;
  try {
    return { dir, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    console.error(`scene-light: ${file}: ${e.message} — computing the lighting instead`);
    return null;
  }
}

/** An image as interleaved floats: { width, height, channels, data }. */
function readImage(file) {
  if (/\.exr$/i.test(file)) {
    const e = readExr(file);
    const names = ["R", "G", "B", "A"].filter((c) => e.channels[c]);
    const data = new Float32Array(e.width * e.height * names.length);
    names.forEach((c, k) => {
      const src = e.channels[c];
      for (let i = 0; i < src.length; i++) data[i * names.length + k] = src[i];
    });
    return { width: e.width, height: e.height, channels: names.length, data, hdr: true };
  }
  const p = readPng(file);
  const data = new Float32Array(p.data.length);
  for (let i = 0; i < data.length; i++) data[i] = p.data[i] / 255;
  return { width: p.width, height: p.height, channels: p.channels, data, hdr: false };
}

/** Write 8-bit pixels as a WebP beside the cut's textures; returns its bytes. */
function writeWebp(dst, width, height, channels, data, q, lossless = false) {
  const png = `${dst}.png`;
  writePng(png, width, height, channels, data);
  execFileSync("cwebp", ["-quiet", ...(lossless ? ["-lossless", "-exact"] : ["-q", String(q), "-sharp_yuv", "-alpha_q", "100"]), png, "-o", dst]);
  fs.unlinkSync(png);
  return fs.statSync(dst).size;
}

const MAX_LIGHTMAP = Number(process.env.SCENE_MAX_LIGHTMAP ?? 2048);

/**
 * The lightmaps as the viewer reads them. The irradiance is HDR: its square
 * root over `range` in 8 bits (a step of 1/65025 of the range in the dark,
 * where banding would show).
 */
function encodeLightmaps(decoded, outDir, uriPrefix, tag) {
  const lm = decoded.lightmaps ?? {};
  const at = (name) => (lm[name] ? path.join(decoded.dir, lm[name]) : null);
  if (!at("irradiance") || !fs.existsSync(at("irradiance"))) return null;
  const out = {};
  let bytes = 0;
  const irr = readImage(at("irradiance"));
  const factor = Math.max(1, Math.ceil(Math.max(irr.width, irr.height) / MAX_LIGHTMAP));
  const small = (img) => {
    const d = downscale(img.data, img.width, img.height, img.channels, factor);
    return { ...img, ...d };
  };
  {
    const s = small(irr);
    // The range: the brightest texel but for a sliver of outliers.
    const lum = new Float32Array(s.width * s.height);
    for (let i = 0; i < lum.length; i++) lum[i] = Math.max(s.data[i * s.channels], s.data[i * s.channels + 1], s.data[i * s.channels + 2]);
    const sorted = Float32Array.from(lum).sort();
    const range = Math.max(1e-3, sorted[Math.floor(sorted.length * 0.9995)] || 1);
    const px = new Uint8Array(s.width * s.height * 3);
    for (let i = 0; i < lum.length; i++) {
      for (let c = 0; c < 3; c++) px[i * 3 + c] = Math.round(Math.sqrt(Math.min(1, Math.max(0, s.data[i * s.channels + c]) / range)) * 255);
    }
    const name = `${tag}lm_irradiance.webp`;
    bytes += writeWebp(path.join(outDir, name), s.width, s.height, 3, px, 92);
    out.irradiance = { uri: uriPrefix + name, range: +range.toFixed(4), size: [s.width, s.height] };
    // ONE direction for the three channels, weighted by how much light each
    // carries: (band × its constant) summed over the luminance-weighted
    // constant. Stored as it arrives (0..1 for -1..1), in the export's axes:
    // lighting.slang UnpackLightmapSHLinear turns the packed band into world
    // space as (-z, -x, y), and Source's (x, y, z) is the export's (y, z, x).
    const bands = ["directionR", "directionG", "directionB"].map(at);
    const single = at("direction");
    const haveBands = bands.every((f) => f && fs.existsSync(f));
    const ahd = at("directionAhd");
    if (ahd && fs.existsSync(ahd)) {
      // CS2's DIRECTIONAL IRRADIANCE (lightmap game version 1-2): xy the
      // dominant direction in tangent space, z the share that arrives from
      // all round — not an SH band, so stored as the CLI decoded it and
      // shaded as the game does (src/vanityLight.ts, ComputeLightmapShading).
      const img = readImage(ahd);
      const f = Math.max(1, Math.ceil(Math.max(img.width, img.height) / MAX_LIGHTMAP));
      const d = downscale(img.data, img.width, img.height, img.channels, f);
      const px = new Uint8Array(d.width * d.height * 3);
      for (let i = 0; i < d.width * d.height; i++) {
        for (let c = 0; c < 3; c++) px[i * 3 + c] = Math.round(Math.min(1, Math.max(0, d.data[i * img.channels + c])) * 255);
      }
      const dname = `${tag}lm_direction.webp`;
      bytes += writeWebp(path.join(outDir, dname), d.width, d.height, 3, px, 92);
      out.direction = { uri: uriPrefix + dname, format: "ahd" };
    } else if (haveBands || (single && fs.existsSync(single))) {
      const imgs = (haveBands ? bands : [single, single, single]).map((f, k, all) => (k && f === all[0] ? null : small(readImage(f))));
      const img = (k) => imgs[k] ?? imgs[0];
      const W = [0.2126, 0.7152, 0.0722];
      const dir = new Uint8Array(s.width * s.height * 3);
      for (let i = 0; i < lum.length; i++) {
        let x = 0, y = 0, z = 0, total = 1e-6;
        for (let c = 0; c < 3; c++) {
          const b = img(c);
          const w = W[c] * Math.max(0, s.data[i * s.channels + c]);
          x += (b.data[i * b.channels] * 2 - 1) * w;
          y += (b.data[i * b.channels + 1] * 2 - 1) * w;
          z += (b.data[i * b.channels + 2] * 2 - 1) * w;
          total += w;
        }
        // packed (x, y, z) -> Source world (-z, -x, y) -> export (y, z, x) of that.
        const world = [-z / total, -x / total, y / total];
        const exp = [world[1], world[2], world[0]];
        for (let c = 0; c < 3; c++) dir[i * 3 + c] = Math.round(Math.min(1, Math.max(0, exp[c] * 0.5 + 0.5)) * 255);
      }
      const dname = `${tag}lm_direction.webp`;
      bytes += writeWebp(path.join(outDir, dname), s.width, s.height, 3, dir, 92);
      out.direction = { uri: uriPrefix + dname, format: "sh" };
    }
  }
  if (at("shadows") && fs.existsSync(at("shadows"))) {
    const sh = readImage(at("shadows"));
    const f = Math.max(1, Math.ceil(Math.max(sh.width, sh.height) / MAX_LIGHTMAP));
    const d = downscale(sh.data, sh.width, sh.height, sh.channels, f);
    const px = new Uint8Array(d.width * d.height * 4);
    for (let i = 0; i < d.width * d.height; i++) {
      for (let c = 0; c < 4; c++) px[i * 4 + c] = c < sh.channels ? Math.round(Math.min(1, Math.max(0, d.data[i * sh.channels + c])) * 255) : 0;
    }
    const name = `${tag}lm_shadows.webp`;
    // Lossless: a shadow's edge is the picture, and alpha must not drag the
    // colour channels down with it (-exact).
    bytes += writeWebp(path.join(outDir, name), d.width, d.height, 4, px, 100, true);
    out.shadows = { uri: uriPrefix + name };
  }
  return { out, bytes, uvScale: Array.isArray(decoded.uvScale) ? decoded.uvScale.map((x) => (x > 0 ? x : 1)) : [1, 1] };
}

/** The decoded sky as one equirectangular WebP (square-root encoded). */
function encodeSky(decoded, outDir, uriPrefix, tag) {
  const sky = decoded.sky;
  if (!sky) return null;
  const W = Number(process.env.SCENE_SKY_W ?? 2048);
  const H = W / 2;
  let sample;
  if (sky.equirect && fs.existsSync(path.join(decoded.dir, sky.equirect))) {
    const img = readImage(path.join(decoded.dir, sky.equirect));
    if (img.width !== img.height * 2) {
      // A cube written as a cross or a strip, not a lat-long: not read here.
      console.error(`scene-light: ${sky.equirect} is ${img.width}x${img.height}, not a 2:1 lat-long — the sky is painted instead`);
      return null;
    }
    // The CLI's lat-long: Source's +X at the centre, +Z up.
    sample = (d) => {
      const u = (Math.atan2(d[1], d[0]) / (2 * Math.PI) + 0.5) * img.width;
      const v = (Math.acos(Math.min(1, Math.max(-1, d[2]))) / Math.PI) * img.height;
      const i = (Math.min(img.height - 1, Math.floor(v)) * img.width + (Math.floor(u) % img.width)) * img.channels;
      return [img.data[i], img.data[i + 1], img.data[i + 2]];
    };
  } else if (Array.isArray(sky.faces) && sky.faces.length === 6 && sky.faces.every((f) => fs.existsSync(path.join(decoded.dir, f)))) {
    // Faces in the order +X -X +Y -Y +Z -Z (the cube map's own).
    const faces = sky.faces.map((f) => readImage(path.join(decoded.dir, f)));
    sample = (d) => {
      const ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
      let f, u, v, m;
      if (ax >= ay && ax >= az) [f, u, v, m] = d[0] > 0 ? [0, -d[2], -d[1], ax] : [1, d[2], -d[1], ax];
      else if (ay >= az) [f, u, v, m] = d[1] > 0 ? [2, d[0], d[2], ay] : [3, d[0], -d[2], ay];
      else [f, u, v, m] = d[2] > 0 ? [4, d[0], -d[1], az] : [5, -d[0], -d[1], az];
      const img = faces[f];
      const x = Math.min(img.width - 1, Math.floor(((u / m) * 0.5 + 0.5) * img.width));
      const y = Math.min(img.height - 1, Math.floor(((v / m) * 0.5 + 0.5) * img.height));
      const i = (y * img.width + x) * img.channels;
      return [img.data[i], img.data[i + 1], img.data[i + 2]];
    };
  } else return null;
  const k = num(sky.brightness, 1);
  const hdr = new Float32Array(W * H * 3);
  let peak = 1e-3;
  for (let y = 0; y < H; y++) {
    const polar = ((y + 0.5) / H) * Math.PI;
    for (let x = 0; x < W; x++) {
      // The viewer's lookup: u = atan2(z, x) / 2π + 0.5 in the export's
      // axes; the export's (x, y, z) is Source's (y, z, x).
      const az = ((x + 0.5) / W - 0.5) * 2 * Math.PI;
      const e = [Math.sin(polar) * Math.cos(az), Math.cos(polar), Math.sin(polar) * Math.sin(az)];
      const c = sample([e[2], e[0], e[1]]);
      for (let ch = 0; ch < 3; ch++) {
        const val = Math.max(0, c[ch] * k);
        hdr[(y * W + x) * 3 + ch] = val;
        if (val > peak) peak = val;
      }
    }
  }
  // The sun's disc would take the whole range: the sky is kept, the disc clips.
  const range = Math.min(peak, 16);
  const px = new Uint8Array(W * H * 3);
  for (let i = 0; i < px.length; i++) px[i] = Math.round(Math.sqrt(Math.min(1, hdr[i] / range)) * 255);
  const name = `${tag}sky.webp`;
  const bytes = writeWebp(path.join(outDir, name), W, H, 3, px, 88);
  return { out: { uri: uriPrefix + name, range: +range.toFixed(4), ...(sky.tint ? { tint: sky.tint } : {}), ...(sky.yaw ? { yaw: sky.yaw / 360 } : {}) }, bytes };
}

// ---- What scene-lite talks to -------------------------------------------------------------

/**
 * `dir`: the step's decoded lighting, or "" for none. `tag`: a prefix for the
 * files this writes (two cuts of a scene share a folder).
 */
export function loadSceneLight(dir, { entities, outDir, uriPrefix, tag = "" }) {
  const decoded = readDecoded(dir);
  const maps = decoded ? encodeLightmaps(decoded, outDir, uriPrefix, tag) : null;
  const sky = decoded ? encodeSky(decoded, outDir, uriPrefix, tag) : null;
  const lights = sceneLights(entities, !!maps);
  // The computed light: what the lightmaps do not cover.
  const RAYS = Number(process.env.SCENE_LIGHT_RAYS ?? 24);
  const REACH = Number(process.env.SCENE_LIGHT_REACH_M ?? 40);
  const NEAR = 1.5;
  const LIFTS = [Number(process.env.SCENE_LIGHT_LIFT_M ?? 0.3), 0.04];
  const compute = process.env.SCENE_LIGHT_COMPUTE !== "0";
  const occluders = [];
  let occluderFloats = 0;
  const jobs = [];
  const sunDir = lights.sun?.dir ?? null;

  return {
    lightmap: !!maps,
    uvScale: maps?.uvScale ?? [1, 1],
    computes: compute,
    /** Geometry that blocks light: world-space triangles (9 floats each). */
    addOccluder(tris) {
      if (!compute || !tris.length) return;
      occluders.push(tris);
      occluderFloats += tris.length;
    },
    /** Ask for a computed light on these vertices; `buf` (4 bytes a vertex)
     *  is filled in finish(). */
    vertexLight(positions, normals, buf) {
      if (!compute) return false;
      jobs.push({ positions, normals, buf });
      return true;
    },
    finish() {
      let seconds = 0;
      let vertices = 0;
      if (compute && jobs.length) {
        const t0 = Date.now();
        const all = new Float32Array(occluderFloats);
        let o = 0;
        for (const t of occluders) {
          all.set(t, o);
          o += t.length;
        }
        const bvh = new Bvh(all);
        const dirs = hemisphere(RAYS);
        // Shared between the vertices that sit on one spot with one normal
        // (a seam's two sides, an aggregate's repeats).
        const seen = new Map();
        const triNormalY = (t) => {
          const a = t * 9;
          const e1 = [all[a + 3] - all[a], all[a + 4] - all[a + 1], all[a + 5] - all[a + 2]];
          const e2 = [all[a + 6] - all[a], all[a + 7] - all[a + 1], all[a + 8] - all[a + 2]];
          const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
          const l = Math.hypot(n[0], n[1], n[2]) || 1;
          return n.map((x) => x / l);
        };
        for (const job of jobs) {
          const { positions: p, normals: nrm, buf } = job;
          const n = p.length / 3;
          vertices += n;
          for (let i = 0; i < n; i++) {
            let nx = nrm ? nrm[i * 3] : 0, ny = nrm ? nrm[i * 3 + 1] : 1, nz = nrm ? nrm[i * 3 + 2] : 0;
            const nl = Math.hypot(nx, ny, nz) || 1;
            nx /= nl;
            ny /= nl;
            nz /= nl;
            const key = `${Math.round(p[i * 3] * 50)},${Math.round(p[i * 3 + 1] * 50)},${Math.round(p[i * 3 + 2] * 50)},${Math.round(nx * 4)},${Math.round(ny * 4)},${Math.round(nz * 4)}`;
            let v = seen.get(key);
            if (v === undefined) {
              // A frame about the normal.
              const up = Math.abs(ny) < 0.9 ? [0, 1, 0] : [1, 0, 0];
              let tx = up[1] * nz - up[2] * ny, ty = up[2] * nx - up[0] * nz, tz = up[0] * ny - up[1] * nx;
              const tl = Math.hypot(tx, ty, tz) || 1;
              tx /= tl;
              ty /= tl;
              tz /= tl;
              const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
              // From a step off the surface, and from right on it — and the
              // more open of the two: a vertex of a large wall often sits
              // behind a shutter or inside a sill (clear from a step out),
              // or a step out lands inside the post standing before it
              // (clear from the surface). Either darkness would be smeared
              // across the whole wall.
              let high = 0, low = 0, bounce = 0, open = -1;
              for (const lift of LIFTS) {
                const ox = p[i * 3] + nx * lift, oy = p[i * 3 + 1] + ny * lift, oz = p[i * 3 + 2] + nz * lift;
                let h = 0, l = 0, bn = 0, op = 0;
                for (const d of dirs) {
                  const dx = tx * d[0] + nx * d[1] + bx * d[2];
                  const dy = ty * d[0] + ny * d[1] + by * d[2];
                  const dz = tz * d[0] + nz * d[1] + bz * d[2];
                  const t = bvh.cast(ox, oy, oz, dx, dy, dz, REACH, false);
                  if (t < 0) {
                    op++;
                    // Below the horizon and nothing there: the ground beyond
                    // the cut, which is neither sky nor shade.
                    if (dy > 0.35) h++;
                    else if (dy > -0.05) l++;
                    else bn += 0.5;
                    continue;
                  }
                  if (t > NEAR) op++;
                  if (sunDir) {
                    // What it hit: is that in the sun, and facing it?
                    const hn = triNormalY(bvh.hit);
                    let facing = hn[0] * sunDir[0] + hn[1] * sunDir[1] + hn[2] * sunDir[2];
                    // Seen from this side.
                    if (hn[0] * dx + hn[1] * dy + hn[2] * dz > 0) facing = -facing;
                    if (facing > 0.05) {
                      const hx = ox + dx * t - dx * 0.03, hy = oy + dy * t - dy * 0.03, hz = oz + dz * t - dz * 0.03;
                      if (bvh.cast(hx, hy, hz, sunDir[0], sunDir[1], sunDir[2], REACH * 2, true) < 0) bn += facing;
                    }
                  }
                }
                if (op > open) [high, low, bounce, open] = [h, l, bn, op];
                // Wide open already: the second look would not change it.
                if (op >= RAYS * 0.8) break;
              }
              const q = (x) => Math.round(Math.sqrt(Math.min(1, x / RAYS)) * 255);
              v = (q(high) | (q(low) << 8) | (q(bounce) << 16) | (q(open) << 24)) >>> 0;
              seen.set(key, v);
            }
            buf.writeUInt32LE(v, i * 4);
          }
        }
        seconds = (Date.now() - t0) / 1000;
      }
      const extras = {
        ...(maps ? maps.out : {}),
        ...(compute && jobs.length ? { computed: { rays: RAYS, reachMetres: REACH } } : {}),
        ...Object.fromEntries(
          ["sun", "sunBaked"].filter((k) => lights[k]).map((k) => [k, { ...lights[k], dir: lights[k].dir.map((x) => +x.toFixed(5)), color: lights[k].color.map((x) => +x.toFixed(5)) }]),
        ),
        lamps: lights.lamps,
        ...(sky ? { sky: sky.out } : {}),
      };
      return {
        extras,
        summary: {
          source: maps ? "cs2 lightmaps" + (jobs.length ? " + computed for the rest" : "") : "computed",
          bytes: (maps?.bytes ?? 0) + (sky?.bytes ?? 0),
          lightmap: maps?.out.irradiance?.size ?? null,
          sky: !!sky,
          sun: lights.sun ? "real time" : lights.sunBaked ? "baked" : "none",
          lamps: lights.lamps.length,
          computedVertices: vertices,
          computedSeconds: +seconds.toFixed(1),
          occluderTriangles: occluderFloats / 9,
        },
      };
    },
  };
}
