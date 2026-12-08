// Does `lighten-assets.mjs inputs-webp` do what it says, and nothing else?
//
// Run: node tools/inputs-webp-check.mjs      (needs cwebp and dwebp; skips without)
//
// The step writes into the composite-input bundles the INSTALLED plugin reads
// too, and its whole contract is that it only adds: every PNG and every
// existing meta.json field byte for byte as they were, a `.webp` beside a PNG
// only when it decodes to that PNG's exact RGBA — RGB under zero alpha
// included, which is what ao's noPaint and masks' regions are — and a listing
// that survives composite-inputs rewriting meta.json on every run. So this
// builds two small bundles in a temp dir and checks the files.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lighten-assets.mjs");
for (const tool of ["cwebp", "dwebp"]) {
  if (spawnSync(tool, ["-version"], { stdio: "ignore" }).error) {
    console.log(`skipped: \`${tool}\` is not installed (the step itself makes no copies without it)`);
    process.exit(0);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inputs-webp-check-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
const MODELS = path.join(dir, "models");
const HD = path.join(MODELS, "gun.inputs.hd");
const LEGACY = path.join(MODELS, "gun.inputs");
fs.mkdirSync(HD, { recursive: true });
fs.mkdirSync(LEGACY, { recursive: true });

// ---- fixtures ------------------------------------------------------------------
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return (b) => {
    let c = 0xffffffff;
    for (const x of b) c = t[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();
const chunk = (name, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(CRC(body));
  return Buffer.concat([len, body, crc]);
};
/** An 8-bit PNG of colour type 6 (RGBA) or 2 (RGB) — what the CLI writes. */
function writePng(file, w, h, rgba, type = 6) {
  const ch = type === 6 ? 4 : 3;
  const raw = Buffer.alloc((w * ch + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < ch; c++) raw[y * (w * ch + 1) + 1 + x * ch + c] = rgba[(y * w + x) * 4 + c];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = type;
  fs.writeFileSync(
    file,
    Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]),
  );
}
function pixels(w, h, fn) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(fn(x, y), (y * w + x) * 4);
  return px;
}
function readWebp(file) {
  const b = execFileSync("dwebp", [file, "-pam", "-o", "-"], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
  const end = b.indexOf("ENDHDR\n");
  return b.subarray(end + 7);
}
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const readMeta = (d) => JSON.parse(fs.readFileSync(path.join(d, "meta.json"), "utf8"));

const W = 512, H = 256;
// ao: cavity and AO in RG, noPaint in A — 0 over most of it, with RGB that the
// compositor reads there all the same.
const ao = pixels(W, H, (x, y) => [(x * 3 + y) & 255, (y * 5) & 255, (x ^ y) & 255, x > 400 ? 255 : 0]);
// masks: regions in RGB under an alpha of 0 everywhere.
const masks = pixels(W, H, (x, y) => [x < 200 ? 255 : 0, y < 100 ? 255 : 0, (x + y) & 128 ? 255 : 0, 0]);
// metalness: R roughness, G metalness, fully opaque.
const metal = pixels(W, H, (x, y) => [(x >> 1) & 255, y & 255, 0, 255]);
const color = pixels(W, H, (x, y) => [128 + Math.round(90 * Math.sin(x / 40)), 90 + (((x + y) >> 4) & 63), 60, y > 30 ? 255 : 128]);
const colorSmall = pixels(W / 2, H / 2, (x, y) => [x & 255, y & 255, 77, 255 - (x & 7)]);

writePng(path.join(HD, "ao.png"), W, H, ao);
writePng(path.join(HD, "masks.png"), W, H, masks);
writePng(path.join(HD, "metalness.png"), W, H, metal, 2);
writePng(path.join(HD, "color.png"), W, H, color);
writePng(path.join(HD, "color.2048.png"), W / 2, H / 2, colorSmall);
fs.writeFileSync(path.join(HD, "position.exr"), Buffer.alloc(64, 7));
const hdMeta = {
  textures: { ao: "ao.png", color: "color.png", masks: "masks.png", metalness: "metalness.png", position: "position.exr" },
  separateChannels: true,
  uvScale: 0.772,
  weaponLength: 37.3,
  textures2048: { color: "color.2048.png" },
};
fs.writeFileSync(path.join(HD, "meta.json"), JSON.stringify(hdMeta));
// A legacy bundle: a tiny map, and one that is not a PNG this pass can read
// (not listed: the client keeps loading the PNG name it always had).
writePng(path.join(LEGACY, "ao.png"), 2, 2, Buffer.from([1, 2, 3, 0, 4, 5, 6, 255, 7, 8, 9, 0, 10, 11, 12, 255]));
fs.writeFileSync(path.join(LEGACY, "color.png"), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(64, 3)]));
const legacyMeta = { textures: { ao: "ao.png", color: "color.png" }, uvScale: 0.5 };
fs.writeFileSync(path.join(LEGACY, "meta.json"), JSON.stringify(legacyMeta));
fs.writeFileSync(path.join(MODELS, "gun.glb"), Buffer.alloc(32, 9));

const pngs = ["ao.png", "masks.png", "metalness.png", "color.png", "color.2048.png"].map((f) => path.join(HD, f));
const before = Object.fromEntries([...pngs, path.join(HD, "position.exr"), path.join(LEGACY, "ao.png"), path.join(LEGACY, "color.png"), path.join(MODELS, "gun.glb")].map((f) => [f, sha(f)]));
const run = () => execFileSync("node", [SCRIPT, "inputs-webp", "--models", MODELS], { encoding: "utf8", env: { ...process.env, CORES: "2" } });

// ---- first run ----------------------------------------------------------------
let out = run();
assert.match(out, /--- WebP composite inputs: 6 made, 0 already current, 1 failed /, out);
for (const [f, h] of Object.entries(before)) assert.equal(sha(f), h, `${f} changed`);

let meta = readMeta(HD);
// Every field that was there, exactly as it was; one new field.
for (const [k, v] of Object.entries(hdMeta)) assert.deepEqual(meta[k], v, `meta.json ${k} changed`);
assert.deepEqual(Object.keys(meta).sort(), [...Object.keys(hdMeta), "webp"].sort());
assert.deepEqual(meta.webp, {
  "ao.png": { file: "ao.webp", alpha: true },
  "color.2048.png": { file: "color.2048.webp", alpha: true },
  "color.png": { file: "color.webp", alpha: true },
  "masks.png": { file: "masks.webp", alpha: true },
  "metalness.png": { file: "metalness.webp", alpha: false },
});
// The decode IS the PNG's pixels, RGB under zero alpha and all. (metalness was
// written as RGB; its decode is the same texels with alpha 255.)
assert.ok(readWebp(path.join(HD, "ao.webp")).equals(ao), "ao.webp is not ao.png's pixels");
assert.ok(readWebp(path.join(HD, "masks.webp")).equals(masks), "masks.webp lost the RGB under zero alpha");
assert.ok(readWebp(path.join(HD, "metalness.webp")).equals(metal), "metalness.webp is not metalness.png's pixels");
assert.ok(readWebp(path.join(HD, "color.webp")).equals(color), "color.webp is not color.png's pixels");
assert.ok(readWebp(path.join(HD, "color.2048.webp")).equals(colorSmall), "color.2048.webp is not its PNG's pixels");
for (const f of ["ao", "masks", "metalness", "color", "color.2048"]) {
  assert.ok(fs.statSync(path.join(HD, `${f}.webp`)).size < fs.statSync(path.join(HD, `${f}.png`)).size, `${f}.webp is not smaller`);
}
// The legacy bundle: its readable map listed, the unreadable one not.
const lm = readMeta(LEGACY);
for (const [k, v] of Object.entries(legacyMeta)) assert.deepEqual(lm[k], v, `legacy meta.json ${k} changed`);
assert.deepEqual(lm.webp, { "ao.png": { file: "ao.webp", alpha: true } });
assert.ok(readWebp(path.join(LEGACY, "ao.webp")).equals(Buffer.from([1, 2, 3, 0, 4, 5, 6, 255, 7, 8, 9, 0, 10, 11, 12, 255])), "a tiny map lost its RGB under zero alpha");
assert.deepEqual(fs.readdirSync(LEGACY).sort(), ["ao.png", "ao.webp", "color.png", "meta.json", "webp-src.json"]);
// No temp file left anywhere.
const leftovers = (d) => fs.readdirSync(d).filter((f) => f.includes(".lighten-tmp"));
assert.deepEqual([...leftovers(HD), ...leftovers(LEGACY)], []);

// ---- a re-run re-encodes nothing ---------------------------------------------------
const mtimes = Object.fromEntries(fs.readdirSync(HD).map((f) => [f, fs.statSync(path.join(HD, f)).mtimeMs]));
out = run();
assert.match(out, /0 made, 6 already current/, out);
for (const [f, t] of Object.entries(mtimes)) assert.equal(fs.statSync(path.join(HD, f)).mtimeMs, t, `${f} rewritten on a no-op run`);

// ---- composite-inputs rewrites meta.json (no webp field): listed again, nothing re-made
fs.writeFileSync(path.join(HD, "meta.json"), JSON.stringify(hdMeta));
out = run();
assert.match(out, /0 made, 6 already current/, out);
assert.deepEqual(readMeta(HD).webp, meta.webp);

// ---- a changed input is re-made; a dropped one is unlisted and deleted ------------
const color2 = pixels(W, H, (x, y) => [(x * 9) & 255, (y * 3) & 255, 200, (x & 1) * 255]);
writePng(path.join(HD, "color.png"), W, H, color2);
const dropped = { ...hdMeta, textures: { ...hdMeta.textures } };
delete dropped.textures.masks;
fs.writeFileSync(path.join(HD, "meta.json"), JSON.stringify(dropped));
out = run();
assert.match(out, /1 made, 4 already current/, out);
meta = readMeta(HD);
assert.ok(readWebp(path.join(HD, "color.webp")).equals(color2), "color.webp was not rebuilt from the new color.png");
assert.equal(meta.webp["masks.png"], undefined);
assert.equal(fs.existsSync(path.join(HD, "masks.webp")), false, "masks.webp outlived its listing");
assert.ok(fs.existsSync(path.join(HD, "masks.png")), "the PNG itself must never be touched");

console.log("inputs-webp checks passed");
