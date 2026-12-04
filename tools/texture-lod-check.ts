// Does src/textureLod.ts keep its two promises?
//
// Run: node --experimental-strip-types tools/texture-lod-check.ts
//
// Why this exists
// ---------------
// The viewer loads a 2048 copy of each big texture and swaps the original in on
// a close zoom. Both halves fail quietly:
//
//   - the SIDECAR half decides which file a loader fetches. Naming a copy the
//     mount does not have is a weapon with no normal map; not naming one that
//     is there is 45MB nobody needed. And a mount with no manifest must behave
//     exactly as it did before any of this existed.
//   - the DETAIL half swaps the image under a live Texture. Getting the
//     bookkeeping wrong is a texture drawn from a closed bitmap (black), an
//     original that is never given back (85MB a texture, for the session), or
//     one viewer's close taking the detail away from another that still wants it.
//
// So both are driven here against a fake network and fake textures.
import {
  FULL_AT,
  loadSidecars,
  registerLod,
  setSidecarOrigin,
  sidecarFailed,
  sidecarsListed,
  sidecarUrl,
  uvPerWorld,
  watchLod,
} from "../src/textureLod.ts";

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
    failures++;
  } else {
    console.log(`ok   ${label}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 1. Sidecars -----------------------------------------------------------
const requests: string[] = [];
const answers: Record<string, () => Response> = {
  "https://a.test/models/lod2k/manifest.json": () =>
    new Response(JSON.stringify({ version: 1, size: 2048, files: { "gun_normal_1a2b.webp": "1abc", "pets/cat one.webp": "1def" } }), {
      headers: { "content-type": "application/json" },
    }),
  // No paints manifest: an extraction rebuilt that tree and the directory went with it.
  "https://a.test/paints/lod2k/manifest.json": () => new Response('{"error":"not found"}', { status: 404 }),
  // A host page whose SPA fallback answers a missing file with its index.
  "https://spa.test/models/lod2k/manifest.json": () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
  // A manifest from some later, different layout is not guessed at.
  "https://v2.test/models/lod2k/manifest.json": () =>
    new Response(JSON.stringify({ version: 2, files: { "gun_normal_1a2b.webp": "x" } }), { headers: { "content-type": "application/json" } }),
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  requests.push(url);
  const answer = answers[url];
  if (!answer) throw new Error(`network down for ${url}`);
  return answer();
}) as typeof fetch;

let origin = "https://a.test";
setSidecarOrigin(() => origin);

const normal = "https://a.test/models/gun_normal_1a2b.webp?v=41-1-2";
check("before the manifest is read, a texture has no copy", sidecarUrl(normal), null);
check("...and whether the mount has any is not known", sidecarsListed("models"), undefined);
await Promise.all([loadSidecars("models"), loadSidecars("models"), loadSidecars("paints")]);
check("the manifest is fetched once, unversioned", requests.filter((r) => r.includes("/models/")), ["https://a.test/models/lod2k/manifest.json"]);
check("a listed texture loads from its copy, stamp kept, token added", sidecarUrl(normal), "https://a.test/models/lod2k/gun_normal_1a2b.webp?v=41-1-2&s=1abc");
check("...with no stamp too", sidecarUrl("https://a.test/models/gun_normal_1a2b.webp"), "https://a.test/models/lod2k/gun_normal_1a2b.webp?s=1abc");
check(
  "a path in a subfolder, percent-encoded as the loader spelled it",
  sidecarUrl("https://a.test/models/pets/cat%20one.webp?v=9"),
  "https://a.test/models/lod2k/pets/cat%20one.webp?v=9&s=1def",
);
check("an unlisted texture has none", sidecarUrl("https://a.test/models/gun_color_ffff.webp?v=41-1-2"), null);
check("a property of Object is not a listing", sidecarUrl("https://a.test/models/constructor?v=1"), null);
check("another host's file has none", sidecarUrl("https://cdn.test/models/gun_normal_1a2b.webp"), null);
check("a file outside models/ and paints/ has none", sidecarUrl("https://a.test/images/gun_normal_1a2b.webp"), null);
check("models has copies", sidecarsListed("models"), true);
check("a root whose manifest is a 404 has none", [sidecarsListed("paints"), sidecarUrl("https://a.test/paints/textures/x.webp?v=1")], [false, null]);
sidecarFailed(normal);
check("a copy that failed to load is not offered again", sidecarUrl(normal), null);

origin = "https://spa.test";
await loadSidecars("models");
check("an HTML answer is no manifest", [sidecarsListed("models"), sidecarUrl("https://spa.test/models/gun_normal_1a2b.webp")], [false, null]);
origin = "https://v2.test";
await loadSidecars("models");
check("an unknown manifest version is no manifest", sidecarsListed("models"), false);
origin = "https://down.test";
await loadSidecars("models");
check("a manifest that cannot be fetched is no manifest", sidecarsListed("models"), false);
origin = "https://a.test";

// ---- 2. Detail on demand ---------------------------------------------------
interface FakeSource {
  data: { width: number; closed: boolean; close(): void } | null;
}
const source = (width: number): FakeSource => {
  const data = { width, closed: false, close: () => void (data.closed = true) };
  return { data };
};
class FakeTexture {
  isTexture = true;
  disposed = 0;
  updates = 0;
  source: FakeSource;
  constructor(src: FakeSource) {
    this.source = src;
  }
  dispose() {
    this.disposed++;
  }
  set needsUpdate(on: boolean) {
    if (on) this.updates++;
  }
}
/** One triangle, 1x1 in the world and 1x1 in UV, scaled by `scale`: a 2048
 *  copy on it has 2048/scale texels per world unit. */
function mesh(scale: number, maps: Record<string, FakeTexture>) {
  const attr = (v: number[][]) => ({ count: v.length, getX: (i: number) => v[i][0], getY: (i: number) => v[i][1], getZ: (i: number) => v[i][2] ?? 0 });
  return {
    geometry: {
      index: null,
      attributes: { position: attr([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), uv: attr([[0, 0], [1, 0], [0, 1]]) },
    },
    material: { name: "body", ...maps },
    matrixWorld: { elements: [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 1] },
  };
}
type Meshes = Parameters<typeof watchLod>[1];
const asTextures = (...t: FakeTexture[]) => t as unknown as Parameters<typeof registerLod>[0];

const low = source(2048);
const high = source(4096);
const normalMap = new FakeTexture(low);
const aoMap = new FakeTexture(low); // a clone: same image, another sampler
const plain = new FakeTexture(source(1024));
let loads = 0;
let release: (() => void) | null = null;
registerLod(asTextures(normalMap, aoMap), "https://a.test/models/gun_normal_1a2b.webp", () => {
  loads++;
  return new Promise((resolve) => {
    release = () => resolve(high as never);
  });
});
const meshes = [mesh(2, { normalMap, aoMap, map: plain })] as unknown as Meshes;

check("UV per world unit of the fake mesh", uvPerWorld(meshes), 0.5);
check("no watch where nothing came from a copy", watchLod(null, [mesh(1, { map: plain })] as unknown as Meshes), null);

const a = watchLod(null, meshes)!;
const b = watchLod(null, meshes)!;
check("a watch finds the texture once, however many slots hold it", a.state().textures, 1);
check("texels of the copy per world unit", a.state().texelsPerWorld, 1024);
a.check(1024 * FULL_AT * 0.99);
check("under the threshold nothing is asked for", loads, 0);
a.check(1024 * FULL_AT * 1.01);
a.check(1024 * 3);
b.check(1024 * 3);
check("past it the original is asked for once, by however many viewers", loads, 1);
check("...and the copy is still what is drawn while it loads", [normalMap.source === low, a.state().loading], [true, 1]);
release!();
await sleep(120);
check("then every texture sharing the image is switched to the original", [normalMap.source === high, aoMap.source === high], [true, true]);
check("...each disposed once (the GPU copy of the 2048) and marked for upload", [normalMap.disposed, normalMap.updates, aoMap.disposed], [1, 1, 1]);
check("the unrelated texture was never touched", [plain.disposed, plain.updates], [0, 0]);
check("the copy's pixels are kept for the way back", low.data?.closed, false);
a.dispose();
check("one viewer closing leaves it to the other", [normalMap.source === high, high.data?.closed], [true, false]);
b.dispose();
check("the last one closing puts the copy back and closes the original", [normalMap.source === low, aoMap.source === low, high.data], [true, true, null]);
b.dispose();
check("disposing twice does nothing more", normalMap.disposed, 2);

// A viewer that closes while its original is still downloading.
const low2 = source(2048);
const high2 = source(4096);
const high2data = high2.data!;
const tex2 = new FakeTexture(low2);
let release2: (() => void) | null = null;
registerLod(asTextures(tex2), "https://a.test/models/other.webp", () => new Promise((resolve) => (release2 = () => resolve(high2 as never))));
const c = watchLod(null, [mesh(1, { normalMap: tex2 })] as unknown as Meshes)!;
c.raise();
c.dispose();
release2!();
await sleep(120);
check("an original that arrives for nobody is closed, not shown", [tex2.source === low2, high2data.closed, tex2.disposed], [true, true, 0]);

// An original that will not load: the copy stays, and it is not asked for again.
const tex3 = new FakeTexture(source(2048));
let tries = 0;
registerLod(asTextures(tex3), "https://a.test/models/gone.webp", () => {
  tries++;
  return Promise.reject(new Error("404"));
});
const d = watchLod(null, [mesh(1, { normalMap: tex3 })] as unknown as Meshes)!;
d.raise();
await sleep(20);
d.dispose();
const e = watchLod(null, [mesh(1, { normalMap: tex3 })] as unknown as Meshes)!;
e.raise();
await sleep(20);
check("a missing original is asked for once and the copy stays", [tries, tex3.disposed], [1, 0]);
e.dispose();

// A parse the glTF cache freed while its original was on its way: the cache
// closed the copy and unhooked it (gltfCache free()), so there is nothing to swap.
const low4 = source(2048);
const high4 = source(4096);
const high4data = high4.data!;
const tex4 = new FakeTexture(low4);
let release4: (() => void) | null = null;
registerLod(asTextures(tex4), "https://a.test/models/freed.webp", () => new Promise((resolve) => (release4 = () => resolve(high4 as never))));
const f = watchLod(null, [mesh(1, { normalMap: tex4 })] as unknown as Meshes)!;
f.raise();
low4.data = null;
release4!();
await sleep(120);
check("an original for a freed parse is closed, not attached", [tex4.source === low4, high4data.closed], [true, true]);
f.dispose();

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall texture LOD checks pass");
