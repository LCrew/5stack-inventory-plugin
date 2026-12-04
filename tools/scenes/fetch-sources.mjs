// A scene's SOURCES from a models mount, for cutting it on a developer's
// machine (tools/scenes/step-local.sh): the full world GLB the vanity-scenes
// step published, its report, and every texture the GLB names — flat, as on
// the mount.
//   node tools/scenes/fetch-sources.mjs <map> <local models root> <mount origin>
// A scene is 0.4–0.7 GB of lossless textures.
import fs from "node:fs";
import path from "node:path";

const [map, root, origin] = process.argv.slice(2);
if (!origin) {
  console.error("usage: fetch-sources.mjs <map> <local models root> <mount origin, e.g. https://panel.example>");
  process.exit(2);
}
const HOST = `${origin.replace(/\/$/, "")}/models/`;
fs.mkdirSync(path.join(root, "scenes"), { recursive: true });
const glbPath = path.join(root, "scenes", `${map}.glb`);
for (const f of [`${map}.glb`, `${map}.json`]) {
  const dst = path.join(root, "scenes", f);
  if (f.endsWith(".glb") && fs.existsSync(dst)) continue;
  const r = await fetch(`${HOST}scenes/${f}`);
  if (!r.ok) throw new Error(`${HOST}scenes/${f}: HTTP ${r.status}`);
  fs.writeFileSync(dst, Buffer.from(await r.arrayBuffer()));
}
// Only the GLB's JSON chunk is read.
const fd = fs.openSync(glbPath, "r");
const head = Buffer.alloc(20);
fs.readSync(fd, head, 0, 20, 0);
const json = Buffer.alloc(head.readUInt32LE(12));
fs.readSync(fd, json, 0, json.length, 20);
fs.closeSync(fd);
const names = [...new Set((JSON.parse(json.toString("utf8")).images ?? []).map((i) => i.uri).filter(Boolean))];
let done = 0;
let bytes = 0;
const missing = [];
const queue = names.slice();
async function worker() {
  for (;;) {
    const n = queue.pop();
    if (!n) return;
    const dst = path.join(root, n);
    if (fs.existsSync(dst) && fs.statSync(dst).size > 0) {
      done++;
      bytes += fs.statSync(dst).size;
      continue;
    }
    try {
      const r = await fetch(HOST + encodeURIComponent(n));
      if (!r.ok) {
        missing.push(`${n} ${r.status}`);
        continue;
      }
      const b = Buffer.from(await r.arrayBuffer());
      fs.writeFileSync(dst, b);
      done++;
      bytes += b.length;
    } catch (e) {
      missing.push(`${n} ${e.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 10 }, worker));
console.log(`${map}: ${done}/${names.length} textures, ${(bytes / 1e6).toFixed(1)} MB; missing ${missing.length}`, missing.slice(0, 10));
