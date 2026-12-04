// Does `lighten-assets.mjs texture-sidecars` do what it says, and nothing else?
//
// Run: node tools/texture-sidecars-check.mjs      (needs cwebp and dwebp; skips without)
//
// Why this exists
// ---------------
// The step writes onto a mount the INSTALLED plugin reads too. Its whole
// contract is that it only ever adds: an original that changed by a byte, or a
// copy written where the paint chain prunes, is another product broken by this
// one. And a copy is only worth loading if it is the original's own mip 1 —
// box-filtered, colour under zero alpha kept — which a resize tool gets wrong
// silently. So this builds a small mount in a temp dir and checks the files.
//
// The fixtures are 4096x64 strips: over the 2048 limit, and a moment to encode.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "lighten-assets.mjs");
for (const tool of ["cwebp", "dwebp"]) {
  if (spawnSync(tool, ["-version"], { stdio: "ignore" }).error) {
    console.log(`skipped: \`${tool}\` is not installed (the step itself makes no copies without it)`);
    process.exit(0);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sidecars-check-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
const MODELS = path.join(dir, "models");
const PAINTS = path.join(dir, "paints");
fs.mkdirSync(path.join(MODELS, "pets"), { recursive: true });
fs.mkdirSync(path.join(PAINTS, "textures"), { recursive: true });
fs.mkdirSync(path.join(PAINTS, "materials"), { recursive: true });

/** RGBA pixels, w*h*4, from a per-texel function. */
function pixels(w, h, fn) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set(fn(x, y), (y * w + x) * 4);
  return px;
}
/** Lossless, exact WebP — what the extraction itself writes. */
function writeWebp(file, w, h, px) {
  const pam = `${file}.pam`;
  fs.writeFileSync(pam, Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`), px]));
  execFileSync("cwebp", ["-quiet", "-exact", "-lossless", "-q", "100", pam, "-o", file]);
  fs.rmSync(pam);
}
function readWebp(file) {
  const b = execFileSync("dwebp", [file, "-pam", "-o", "-"], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
  const end = b.indexOf("ENDHDR\n");
  const head = b.toString("latin1", 0, end);
  return { w: Number(/WIDTH (\d+)/.exec(head)[1]), h: Number(/HEIGHT (\d+)/.exec(head)[1]), px: b.subarray(end + 7) };
}
/** The 2x2 box filter per channel, rounding half up: mip 1 of a linear texture. */
function mip1(w, h, px) {
  const out = Buffer.alloc((w / 2) * (h / 2) * 4);
  for (let y = 0; y < h / 2; y++)
    for (let x = 0; x < w / 2; x++)
      for (let c = 0; c < 4; c++) {
        const at = (xx, yy) => px[(yy * w + xx) * 4 + c];
        out[(y * (w / 2) + x) * 4 + c] = (at(2 * x, 2 * y) + at(2 * x + 1, 2 * y) + at(2 * x, 2 * y + 1) + at(2 * x + 1, 2 * y + 1) + 2) >> 2;
      }
  return out;
}
const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const tree = (root) => {
  const out = [];
  const rec = (abs, rel) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) rec(path.join(abs, e.name), r);
      else out.push(r);
    }
  };
  rec(root, "");
  return out.sort();
};

const W = 4096, H = 64;
// A normal-map-like gradient with detail in every channel.
const data = pixels(W, H, (x, y) => [(x * 7 + y) & 255, (x >> 3) & 255, (x * 3 + y * 5) & 255, 255]);
// Colour under ZERO alpha: what a custom finish's normal map really is (every
// texel of the Galil AR | Control's has alpha 0), and what a resize throws away.
const hidden = pixels(W, H, (x, y) => [(x * 5) & 255, (y * 37 + x) & 255, 128, 0]);
const colour = pixels(W, H, (x, y) => [128 + Math.round(100 * Math.sin(x / 90)), 90 + ((x + y) >> 5 & 63), 60, 255]);

writeWebp(path.join(MODELS, "gun_normal_aaaa.webp"), W, H, data);
writeWebp(path.join(MODELS, "gun_color_bbbb.webp"), W, H, colour);
writeWebp(path.join(MODELS, "gun_orm_cccc.webp"), W, H, data);
writeWebp(path.join(MODELS, "pets/cat_mask.webp"), W, H, hidden); // no GLB names it: data
writeWebp(path.join(MODELS, "small_dddd.webp"), 2048, H, pixels(2048, H, (x) => [x & 255, 0, 0, 255]));
writeWebp(path.join(MODELS, "odd_eeee.webp"), 4098, H, pixels(4098, H, (x) => [x & 255, 0, 0, 255]));
fs.writeFileSync(path.join(MODELS, "broken_ffff.webp"), Buffer.alloc(8192, 1));
// The ORM is named as base colour by one material and as occlusion by another:
// anything used as data anywhere is data.
const json = Buffer.from(
  JSON.stringify({
    images: [{ uri: "gun_color_bbbb.webp" }, { uri: "gun_normal_aaaa.webp" }, { uri: "gun_orm_cccc.webp" }],
    textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
    materials: [
      { pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 } }, normalTexture: { index: 1 } },
      { pbrMetallicRoughness: { baseColorTexture: { index: 2 } }, occlusionTexture: { index: 2 } },
    ],
  }).padEnd(400, " "),
);
const glb = Buffer.alloc(20);
glb.write("glTF", 0, "latin1");
glb.writeUInt32LE(2, 4);
glb.writeUInt32LE(20 + json.length, 8);
glb.writeUInt32LE(json.length, 12);
glb.write("JSON", 16, "latin1");
fs.writeFileSync(path.join(MODELS, "gun.glb"), Buffer.concat([glb, json]));

writeWebp(path.join(PAINTS, "textures/skin_normal_1111.webp"), W, H, hidden);
writeWebp(path.join(PAINTS, "textures/skin_pattern_2222.webp"), W, H, colour);
fs.writeFileSync(
  path.join(PAINTS, "materials/skin.vcompmat.json"),
  JSON.stringify({
    m_Points: [
      {
        m_vecLooseVariables: [
          { m_strName: "g_tNormal", m_strTextureRuntimeResourcePath: "/textures/skin_normal_1111.webp" },
          { m_strName: "g_tPattern", m_strTextureRuntimeResourcePath: "/textures/skin_pattern_2222.webp" },
        ],
      },
    ],
  }),
);

const before = Object.fromEntries([...tree(MODELS).map((f) => path.join(MODELS, f)), ...tree(PAINTS).map((f) => path.join(PAINTS, f))].map((f) => [f, sha(f)]));
const run = (...extra) =>
  execFileSync("node", [SCRIPT, "texture-sidecars", "--models", MODELS, "--paints", PAINTS, ...extra], { encoding: "utf8", env: { ...process.env, SIDECAR_JOBS: "2" } });

// ---- first run ----------------------------------------------------------------
let out = run();
assert.match(out, /--- texture sidecars: 5 made, 0 already current, 1 with odd sizes left alone/, out);
for (const [f, h] of Object.entries(before)) assert.equal(sha(f), h, `an original changed: ${f}`);
assert.deepEqual(tree(path.join(MODELS, "lod2k")), ["gun_color_bbbb.webp", "gun_normal_aaaa.webp", "gun_orm_cccc.webp", "manifest.json", "pets/cat_mask.webp"]);
assert.deepEqual(tree(path.join(PAINTS, "lod2k")), ["manifest.json", "textures/skin_normal_1111.webp"], "paints: the normal map only");
assert.deepEqual(
  tree(MODELS).filter((f) => !f.startsWith("lod2k/")),
  ["broken_ffff.webp", "gun.glb", "gun_color_bbbb.webp", "gun_normal_aaaa.webp", "gun_orm_cccc.webp", "odd_eeee.webp", "pets/cat_mask.webp", "small_dddd.webp"],
  "nothing written outside lod2k/",
);
assert.deepEqual(tree(path.join(PAINTS, "textures")), ["skin_normal_1111.webp", "skin_pattern_2222.webp"], "nothing written where the paint chain prunes");
console.log("ok   copies only for what is over 2048, in lod2k/, originals byte-identical");

const manifest = JSON.parse(fs.readFileSync(path.join(MODELS, "lod2k/manifest.json"), "utf8"));
assert.equal(manifest.version, 1);
assert.equal(manifest.size, 2048);
assert.deepEqual(Object.keys(manifest.files), ["gun_color_bbbb.webp", "gun_normal_aaaa.webp", "gun_orm_cccc.webp", "pets/cat_mask.webp"]);
for (const token of Object.values(manifest.files)) assert.match(token, /^1[0-9a-z]+$/);
assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(PAINTS, "lod2k/manifest.json"), "utf8")).files), ["textures/skin_normal_1111.webp"]);
console.log("ok   manifests list exactly the copies, by path under their root");

// ---- the pixels ---------------------------------------------------------------
const want = mip1(W, H, data);
for (const name of ["gun_normal_aaaa.webp", "gun_orm_cccc.webp"]) {
  const got = readWebp(path.join(MODELS, "lod2k", name));
  assert.deepEqual([got.w, got.h], [2048, 32]);
  let worst = 0;
  for (let i = 0; i < want.length; i++) worst = Math.max(worst, Math.abs(got.px[i] - want[i]));
  assert(worst <= 2, `${name}: ${worst} levels from the box-filtered mip`);
  // No alpha channel in a copy of an opaque texture: VP8L's alpha_is_used bit.
  const head = fs.readFileSync(path.join(MODELS, "lod2k", name)).subarray(0, 32);
  assert.equal(head.toString("latin1", 12, 16), "VP8L", `${name} is lossless`);
  assert.equal(head[24] & 0x10, 0, `${name} has no alpha`);
}
console.log("ok   a data texture's copy is its mip 1 within 2 levels, lossless format, no alpha added");

for (const file of [path.join(MODELS, "lod2k/pets/cat_mask.webp"), path.join(PAINTS, "lod2k/textures/skin_normal_1111.webp")]) {
  const got = readWebp(file);
  assert.deepEqual([got.w, got.h], [2048, 32]);
  assert(got.px.equals(mip1(W, H, hidden)), `${file}: colour under zero alpha must survive exactly`);
}
console.log("ok   a texture with data under alpha 0 is copied exactly");

const colourHead = fs.readFileSync(path.join(MODELS, "lod2k/gun_color_bbbb.webp")).subarray(0, 16).toString("latin1", 12, 16);
assert.equal(colourHead, "VP8 ", "a texture only ever used as base colour is lossy");
const gotColour = readWebp(path.join(MODELS, "lod2k/gun_color_bbbb.webp"));
assert.deepEqual([gotColour.w, gotColour.h], [2048, 32]);
console.log("ok   colour is lossy; the ORM (colour in one material, occlusion in another) is not");

// ---- incremental ---------------------------------------------------------------
const stamps = () => Object.fromEntries(tree(path.join(MODELS, "lod2k")).map((f) => [f, fs.statSync(path.join(MODELS, "lod2k", f)).mtimeMs]));
const first = stamps();
out = run();
assert.match(out, /--- texture sidecars: 0 made, 5 already current/, out);
assert.deepEqual(stamps(), first, "a second run rewrites nothing");
console.log("ok   a second run makes nothing");

// A source that changes gets a new copy and a new token; the others are kept.
const later = new Date(Date.now() + 5000);
writeWebp(path.join(MODELS, "gun_normal_aaaa.webp"), W, H, hidden);
fs.utimesSync(path.join(MODELS, "gun_normal_aaaa.webp"), later, later);
out = run();
assert.match(out, /--- texture sidecars: 1 made, 4 already current/, out);
const manifest2 = JSON.parse(fs.readFileSync(path.join(MODELS, "lod2k/manifest.json"), "utf8"));
assert.notEqual(manifest2.files["gun_normal_aaaa.webp"], manifest.files["gun_normal_aaaa.webp"], "a rebuilt copy has a new URL token");
assert.equal(manifest2.files["gun_orm_cccc.webp"], manifest.files["gun_orm_cccc.webp"]);
assert(readWebp(path.join(MODELS, "lod2k/gun_normal_aaaa.webp")).px.equals(mip1(W, H, hidden)));
console.log("ok   a changed source is copied again under a new token");

// A source that goes takes its copy and its listing with it. A stale .gz of the
// manifest must not outlive the change (nginx sends one without checking).
fs.rmSync(path.join(MODELS, "gun_orm_cccc.webp"));
fs.writeFileSync(path.join(MODELS, "lod2k/manifest.json.gz"), "stale");
fs.writeFileSync(path.join(MODELS, "lod2k/leftover.webp.lighten-tmp123"), "killed run");
out = run();
assert.match(out, /1 stale removed/, out);
assert.deepEqual(tree(path.join(MODELS, "lod2k")), ["gun_color_bbbb.webp", "gun_normal_aaaa.webp", "manifest.json", "pets/cat_mask.webp"]);
assert(!("gun_orm_cccc.webp" in JSON.parse(fs.readFileSync(path.join(MODELS, "lod2k/manifest.json"), "utf8")).files));
console.log("ok   a removed source takes its copy, its listing and the manifest's stale .gz with it");

// Every paint texture, when asked.
out = run("--paints-scope", "all");
assert.deepEqual(tree(path.join(PAINTS, "lod2k")), ["manifest.json", "textures/skin_normal_1111.webp", "textures/skin_pattern_2222.webp"]);
console.log("ok   --paints-scope all copies the compositor's textures too");

// The paints tree rebuilt from scratch (a CS2 build change): the directory is
// gone, manifest and all, and a run puts back what belongs there.
fs.rmSync(path.join(PAINTS, "lod2k"), { recursive: true });
out = run();
assert.deepEqual(tree(path.join(PAINTS, "lod2k")), ["manifest.json", "textures/skin_normal_1111.webp"]);
console.log("ok   a paints tree rebuilt from scratch gets its copies back");

console.log("\nall texture sidecar checks pass");
