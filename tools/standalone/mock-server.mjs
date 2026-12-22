// Run the REAL plugin UI on your machine against a fake inventory — no panel,
// no login, no database.
//
// It serves a standalone build of the frontend, answers the signed-in endpoints
// (inventory, loadout, presets, wishlist, prices) itself, answers the knife and
// glove craft catalogs straight from the working tree's backend/src/catalog.ts
// (so a catalog change is visible without deploying a backend), and proxies
// everything else — art, models, paints, sticker bounds, the rest of the
// catalog — to a real backend. Drive it with drive.mjs.
//
//   VITE_INVENTORY_API=http://127.0.0.1:8787 npx vite build --outDir /tmp/inv-dist --emptyOutDir
//   ASSET_HOST=https://inventory.5stack.gg MOCK_INVENTORY=tools/standalone/inventory.example.json \
//     node --experimental-strip-types tools/standalone/mock-server.mjs /tmp/inv-dist
//   open http://127.0.0.1:8787/
//
// MOCK_INVENTORY is a JSON array of
//   { item_id, wear?, seed?, stattrak?, stattrak_count?, nametag?, slot?,
//     stickers?: [{ id, x?, y?, r?, w? } | null] }   (null: an empty slot)
// and item ids come from cs2-lib (see backend/src/catalog.ts getItemIdByName).
// MOCK_LOADOUT is the /api/loadout answer, inline JSON (default []).
// MOCK_CARDS=stub answers every instance card with a 1x1 PNG, so the card
// backfill never runs. Use it to time a COLD 3D open: a backfill bake loads the
// same GLB and composite into the viewer's caches, and the open you then time
// finds them already there.
//
// Editing an item (POST /api/inventory/<id>) is answered here and applied to
// the in-memory inventory, so Save -> card re-bake can be tested; other writes
// are proxied to a backend that will refuse them without a session. Card
// uploads are kept and served back (see the card store below: CARDS_DIR,
// MOCK_CARD_FORMATS).
//
// The shared COMPOSITE STORE is answered here too, in memory and isolated from
// the real backend's: uploads (POST /api/composite/...) are checked the way the
// backend checks them (the filename must be the stem backend/src/compositeStore.ts
// derives from the identity, and an item in MOCK_INVENTORY must composite to
// it), then kept, and reads (/api/composites/...) serve only what was uploaded.
// /api/admin/cache gets fake sizes so the Asset Cache tab renders. GET
// /__mock/composites lists what is stored. MOCK_ADMIN=0 answers every admin
// route, composite upload and weapon outline upload 403.
// MOCK_COMPOSITES=keep also lets a composite this mock does not hold fall
// through to the real backend's store (read only), for timing a store HIT
// on skins someone already opened against the dev mount.
//
// 3D SCENERIES (LCrew fork): /api/admin/vanity-scenes and a minimal
// /api/admin/extract-models are answered here, for the admin card: a fake CS2
// install's vanity packages (MOCK_VANITY_PACKAGES, comma-separated; a default
// list otherwise), a pick kept in memory, and a "run" that takes a few seconds
// and then lists what was picked as extracted. MOCK_SCENE_ALIASES
// (`de_anubis_vanity=de_ancient_night_vanity,...`) adds scenes to the mount's
// models/scenes/index.json that are served from another map's files, for the
// viewer's runtime sceneries (src/indexedScenes.ts).
//
// STICKER CRAFTS (/api/sticker-crafts/...) and the weapon outlines
// (/api/catalog/weapon-outline/...) are answered here too, in memory for one
// run, under the backend's own rules (backend/src/stickerCrafts.ts). The Craft
// Store starts with one craft by "Bob" so there is something to browse; you are
// player "1".
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const cat = await import(join(REPO, "backend/src/catalog.ts"));
const { cardCopyWidth, cardFormatOf, CARD_FORMATS, findCard, readCardAt, storeCard } = await import(join(REPO, "backend/src/cardStore.ts"));
const store = await import(join(REPO, "backend/src/compositeStore.ts"));
const shared = await import(join(REPO, "backend/src/sharedStores.ts"));
const liteStore = await import(join(REPO, "backend/src/compositeLite.ts"));
const crafts = await import(join(REPO, "backend/src/stickerCrafts.ts"));
const caseShop = await import(join(REPO, "backend/src/cases.ts"));
let unboxed = 0;
const codes = await import(join(REPO, "backend/src/inspectDecode.ts"));
const DIST = process.argv[2];
if (!DIST) {
  console.error("usage: node --experimental-strip-types tools/standalone/mock-server.mjs <dist dir>");
  process.exit(2);
}
const UP = (process.env.ASSET_HOST ?? "https://inventory.5stack.gg").replace(/\/$/, "");
const PORT = Number(process.env.PORT ?? 8787);
const LOADOUT = JSON.parse(process.env.MOCK_LOADOUT ?? "[]");
const seed = process.env.MOCK_INVENTORY ? JSON.parse(await readFile(process.env.MOCK_INVENTORY, "utf8")) : [];
const INVENTORY = seed.map((e, n) => ({
  id: String(9000 + n),
  item_id: e.item_id,
  wear: e.wear ?? 0,
  seed: e.seed ?? 1,
  stattrak: !!e.stattrak,
  stattrak_count: e.stattrak_count ?? 0,
  nametag: e.nametag ?? null,
  // null keeps a slot empty, so a gun can have a gap between its stickers.
  stickers: (e.stickers ?? []).map((s) => (s ? { ...cat.getItem(s.id), x: s.x ?? null, y: s.y ?? null, r: s.r ?? 0, w: s.w ?? 0 } : null)),
  patches: [],
  slot: e.slot ?? cat.slotForItem(e.item_id),
  item: cat.getItem(e.item_id),
  equipped: [],
  origin: "crafted",
}));

// The card store, through the backend's own cardStore.ts: a PNG upload is
// transcoded to WebP when cwebp is installed, and a card is answered in
// whichever format is stored. CARDS_DIR keeps it (as inst-<id>.png|.webp) for
// the next run, which is how "a card stored as PNG by an older client still
// shows" is checked; without it the store is a temp dir, gone on exit.
const CARDS_DIR = process.env.CARDS_DIR || (await mkdtemp(join(tmpdir(), "mock-cards-")));
if (!process.env.CARDS_DIR) {
  process.on("exit", () => rmSync(CARDS_DIR, { recursive: true, force: true }));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(0));
}
await mkdir(CARDS_DIR, { recursive: true });
// MOCK_CARD_FORMATS plays an older or a broken backend:
//   png          one from before WebP cards: no `cardFormats` on the catalog,
//                PNG uploads stored as they come, WebP refused (400)
//   refuse-webp  one that advertises WebP but refuses it anyway
const CARD_MODE = process.env.MOCK_CARD_FORMATS ?? "";
/** gen -> Map<file, Buffer>: the in-memory composite store. */
const COMPOSITES = new Map();
const ADMIN = process.env.MOCK_ADMIN !== "0";
// ---- 3D sceneries (see the header) ----
const vanityShop = await import(join(REPO, "backend/src/vanityScenes.ts"));
const VANITY_HERE = vanityShop.vanityPackages(
  (process.env.MOCK_VANITY_PACKAGES ?? "cs_italy_vanity,de_ancient_night_vanity,de_anubis_vanity,de_dust2_vanity,de_cbble_vanity,warehouse_vanity")
    .split(",")
    .map((m) => `${m.trim()}.vpk`),
);
let vanityStored = null;
const vanityExtracted = new Map([["cs_italy_vanity", 14_337_664], ["de_ancient_night_vanity", 34_831_012], ["warehouse_vanity", 56_686_812]]);
let vanityRun = null;
let vanityLast = { state: "idle", startedAt: null, finishedAt: null, error: null };
const SCENE_ALIASES = Object.fromEntries(
  (process.env.MOCK_SCENE_ALIASES ?? "").split(",").filter(Boolean).map((p) => p.split("=").map((s) => s.trim())),
);
/** Sticker Crafts, in memory for one run, kept the way the backend keeps them:
 *  a sticker is its id and placement, its name and art looked up on the way out. */
const ME = "1";
const isSticker = (id) => cat.getItem(id)?.type === "sticker";
const stickerOut = (s) => ({ ...s, name: cat.getItem(s.id)?.name ?? "Sticker", image: cat.getItem(s.id)?.image ?? null });
const weaponNameOf = (model) => cat.getWeapons().find((w) => w.model === model)?.name ?? null;
const MAT = { board: { stickers: [], groups: [] } };
/** id -> { steamId, author, name, stickers, useModel, previewKey, usePreviewKey, previewV, publishedAt, votes, savedAt } */
const CRAFTS = new Map([
  ["seed-bob", {
    steamId: "2",
    author: { name: "Bob", avatar: "https://avatars.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg" },
    name: "Bob's duo",
    stickers: [{ id: 1944, x: -3, y: 0, rot: -10, wear: 0 }, { id: 6387, x: 3, y: 1, rot: 12, wear: 0 }],
    useModel: null, previewKey: null, usePreviewKey: null, previewV: 0,
    publishedAt: "2026-10-20T10:00:00.000Z",
    votes: new Map([["3", 1], ["4", 1], ["5", -1]]),
    savedAt: 1,
  }],
]);
/** Craft pictures: key -> Buffer. */
const PICTURES = new Map();
/** Weapon outlines: model -> outline. */
const OUTLINES = new Map();
const tally = (c) => {
  const vs = [...c.votes.values()];
  const ups = vs.filter((v) => v === 1).length;
  const downs = vs.filter((v) => v === -1).length;
  return { ups, downs, score: ups - downs };
};
const craftOut = (id, c) => ({
  id, name: c.name, savedAt: c.savedAt, stickers: c.stickers.map(stickerOut),
  previewKey: c.previewKey, previewV: c.previewV,
  useCase: c.useModel ? { model: c.useModel, weapon: weaponNameOf(c.useModel) ?? c.useModel, imageKey: c.usePreviewKey } : null,
});
const readBody = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
};
const status = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
// The same identity check the backend's upload route makes: the signed-in user
// (everything in MOCK_INVENTORY) owns an item that composites to this tuple.
const ownsComposite = (id) =>
  INVENTORY.some(
    (r) =>
      !!r.item &&
      String(r.item.model) === id.model &&
      r.item.paintMaterial === id.material &&
      !!r.item.legacyPaint === id.legacy &&
      store.compositeWear(r.wear) === store.compositeWear(id.wear) &&
      store.compositeSeed(r.seed) === store.compositeSeed(id.seed),
  );
// 1x1 transparent PNG — see MOCK_CARDS.
const STUB_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const json = (res, body) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const PROXIED = ["/api/", "/images/", "/models/", "/paints/", "/renders/", "/composites/", "/anims/", "/music/"];

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (p === "/api/catalog/skins") {
      const slot = url.searchParams.get("slot");
      if (slot === "knife") return json(res, { base: null, skins: cat.getKnives() });
      if (slot === "gloves") return json(res, { base: null, skins: cat.getGloves() });
    }
    // The attachment pickers' search, from the working tree's catalog like the
    // knife and glove sheets above — so a change to what it returns (the
    // capsule label, a facet) shows here before any backend is deployed.
    const attach = { "/api/catalog/stickers": "sticker", "/api/catalog/charms": "charm", "/api/catalog/patches": "patch" }[p];
    if (attach) {
      const q = Object.fromEntries(url.searchParams);
      const limit = Number(q.limit);
      return json(res, cat.searchAttachments({
        kind: attach, q: q.q ?? "", group: q.group ?? "", collection: q.collection ?? "", rarity: q.rarity ?? "",
        sort: ["default", "rarity", "name"].includes(q.sort) ? q.sort : undefined,
        dir: q.dir === "asc" || q.dir === "desc" ? q.dir : undefined,
        offset: Math.max(0, Math.floor(Number(q.offset)) || 0),
        limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      }));
    }
    // Made-up but stable prices, so price labels and sorts have something to show.
    if (p === "/api/prices")
      return json(res, { enabled: true, source: "steam", ready: true, window: "7d", listings: 1, sourceDate: null, syncedAt: null });
    if (p === "/api/prices/stock") {
      const slot = url.searchParams.get("slot");
      const list = slot === "knife" ? cat.getKnives() : slot === "gloves" ? cat.getGloves() : [];
      const prices = {};
      for (const s of list) prices[s.id] = { value: 100 + (s.id % 900), window: "7d", marketHashName: s.name, wearTier: 1 };
      return json(res, { ready: true, window: "7d", prices });
    }
    const edit = req.method === "POST" && p.match(/^\/api\/inventory\/(\d+)$/);
    if (edit) {
      const row = INVENTORY.find((r) => r.id === edit[1]);
      if (!row) return json(res, { error: "not found" });
      const body = JSON.parse(await new Promise((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b || "{}")); }));
      for (const k of ["wear", "seed", "stattrak", "stattrak_count", "nametag"]) if (k in body) row[k] = body[k];
      if (Array.isArray(body.stickers)) {
        row.stickers = body.stickers.map((sp) =>
          sp && sp.id ? { ...cat.getItem(sp.id), x: sp.x ?? null, y: sp.y ?? null, r: sp.r ?? 0, w: sp.w ?? 0 } : null,
        );
      }
      return json(res, row);
    }
    // The catalog's `cardFormats` is what tells a client it may upload WebP
    // cards; an old backend (MOCK_CARD_FORMATS=png) doesn't send it.
    if (p === "/api/catalog") {
      const body = await (await fetch(UP + req.url)).json();
      if (CARD_MODE === "png") delete body.cardFormats;
      else body.cardFormats = [...CARD_FORMATS];
      return json(res, body);
    }
    // Card store, the way a backend WITHOUT card_look keys it: one file per
    // instance whatever its stickers — the case where a stale card can win.
    // Validated by magic bytes like the real one; an old backend refused
    // anything but a PNG with exactly this answer.
    const up = req.method === "POST" && p.match(/^\/api\/render\/(\d+)$/);
    if (up) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const format = cardFormatOf(body);
      if (!format || (CARD_MODE && format !== "png")) {
        console.log(`card ${up[1]}: refused ${format ?? "unknown"} upload, ${body.length} bytes`);
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "bad render" }));
      }
      const key = `inst-${up[1]}.png`;
      if (CARD_MODE === "png") {
        await writeFile(join(CARDS_DIR, key), body);
        await rm(join(CARDS_DIR, `inst-${up[1]}.webp`), { force: true });
      } else {
        await storeCard(CARDS_DIR, key, body);
      }
      const stored = await findCard(CARDS_DIR, key);
      console.log(`card ${up[1]}: got ${format} ${body.length} bytes, stored ${stored.type} ${(await stat(stored.file)).size} bytes`);
      return json(res, { ok: true });
    }
    // `?w=` through the backend's own copies (readCardAt), kept beside the
    // cards in CARDS_DIR, so a grid here asks for and gets what it would there.
    const card = p.match(/^\/api\/renders\/inst-(\d+)-/);
    const stored = card && (await readCardAt(CARDS_DIR, `inst-${card[1]}.png`, cardCopyWidth(url.searchParams.get("w") ?? undefined)));
    if (stored) {
      res.writeHead(200, { "content-type": stored.type });
      return res.end(stored.body);
    }
    // ---- composite store (see the header) ----
    if (p.startsWith("/api/admin/") && !ADMIN) return status(res, 403, { error: "Only administrators can manage caches." });
    if (p === "/api/admin/cache") {
      let files = 0;
      let bytes = 0;
      for (const g of COMPOSITES.values()) for (const b of g.values()) (files++, (bytes += b.length));
      const z = { files: 0, bytes: 0 };
      const cards = (await readdir(CARDS_DIR).catch(() => [])).filter((n) => !n.startsWith(".")).length;
      return json(res, { renders: { files: cards, bytes: 0 }, paints: z, images: z, models: z, composites: { files, bytes }, music: z, parts: {} });
    }
    if (p === "/api/admin/extract-models" && req.method === "GET") {
      const live = !!vanityRun;
      return json(res, {
        available: true,
        state: live ? "running" : "succeeded",
        scope: live ? "vanity-scenes" : null,
        startedAt: live ? vanityRun.startedAt : "2026-12-08T10:00:00Z",
        finishedAt: live ? null : "2026-12-08T10:30:00Z",
        log: live ? "--- TRIAL: exporting inspect scenes…" : "",
        logBytes: 0,
        progress: live ? { steps: [{ name: "vanity-scenes", state: "running" }], at: new Date().toISOString() } : null,
        blocked: null,
        autoExtractWaiting: false,
        extracted: true,
        stale: false,
      });
    }
    if (p === "/api/admin/vanity-scenes" && req.method === "GET") {
      const selection = vanityStored ?? vanityShop.DEFAULT_VANITY_SELECTION;
      return json(res, {
        available: VANITY_HERE.map((map) => ({ map, bytes: 200_000_000 })),
        selected: vanityShop.resolveVanitySelection(selection, VANITY_HERE),
        custom: vanityStored !== null,
        caseScene: vanityShop.CASE_SCENE,
        extracted: [...vanityExtracted].map(([map, bytes]) => ({ map, bytes, cuts: ["weapon"] })),
        running: !!vanityRun,
        scope: vanityRun ? "vanity-scenes" : null,
        blocked: null,
        lastRun: vanityLast,
      });
    }
    if (p === "/api/admin/vanity-scenes" && req.method === "PUT") {
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      const v = vanityShop.validateVanitySelection(body.selected, VANITY_HERE);
      if (!v.ok) return status(res, 400, { error: v.error });
      vanityStored = v.selected;
      return json(res, { selected: v.selected });
    }
    if (p === "/api/admin/vanity-scenes/extract" && req.method === "POST") {
      if (vanityRun) return status(res, 409, { error: "Extraction is already running." });
      const maps = vanityShop.resolveVanitySelection(vanityStored ?? vanityShop.DEFAULT_VANITY_SELECTION, VANITY_HERE);
      vanityRun = { startedAt: new Date().toISOString(), env: vanityShop.sceneRunEnv(maps) };
      console.log("mock scene run:", JSON.stringify(vanityRun.env));
      setTimeout(() => {
        vanityLast = { state: "succeeded", startedAt: vanityRun.startedAt, finishedAt: new Date().toISOString(), error: null };
        vanityExtracted.clear();
        for (const m of maps) vanityExtracted.set(m, 40_000_000);
        vanityRun = null;
      }, Number(process.env.MOCK_VANITY_RUN_MS ?? 6000));
      return json(res, { started: true, maps });
    }
    if (p === "/models/scenes/index.json" && Object.keys(SCENE_ALIASES).length) {
      const r = await fetch(`${UP}/models/scenes/index.json${url.search}`);
      const j = r.ok ? await r.json() : { scenes: [] };
      for (const [alias, real] of Object.entries(SCENE_ALIASES)) {
        const src = (j.scenes ?? []).find((e) => e.map === real);
        if (src?.view) j.scenes.push({ map: alias, view: `models/scenes/${alias}.view.glb`, bytes: src.bytes });
      }
      return json(res, j);
    }
    const alias = p.match(/^\/models\/scenes\/([^/.]+)\.view\.glb$/);
    if (alias && SCENE_ALIASES[alias[1]]) {
      const r = await fetch(`${UP}/models/scenes/${SCENE_ALIASES[alias[1]]}.view.glb${url.search}`);
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "model/gltf-binary" });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (p === "/__mock/composites") {
      const out = [];
      for (const [gen, g] of COMPOSITES) for (const [file, b] of g) out.push({ gen, file, bytes: b.length });
      return json(res, out);
    }
    const cup = req.method === "POST" && p.match(/^\/api\/composite\/([^/]+)\/([^/]+)$/);
    if (cup) {
      const gen = decodeURIComponent(cup[1]);
      const file = decodeURIComponent(cup[2]);
      const q = Object.fromEntries(url.searchParams);
      const body = await readBody(req);
      const magic = body.subarray(0, 4).toString("latin1");
      const ext = magic === "\x89PNG" ? "png" : magic === "RIFF" && body.subarray(8, 12).toString("latin1") === "WEBP" ? "webp" : null;
      const id = {
        model: q.model ?? "",
        legacy: q.legacy === "1",
        material: q.material ?? "",
        wear: Number(q.wear),
        seed: Number(q.seed),
        cap: Number(q.cap),
      };
      if (!ext || !["albedo", "rm", "normal"].includes(q.kind) || ![1024, 2048, 4096].includes(id.cap))
        return status(res, 400, { error: "bad composite" });
      // The backend names the file itself: the stem from the identity, the
      // extension from the bytes (Safari sends a PNG under a .webp name). A
      // client whose STEM differs would never hit, so the mock refuses that
      // outright where the backend only echoes its own name back.
      const name = `${store.compositeStem(id)}.${q.kind}.${ext}`;
      if (file.replace(/\.(webp|png)$/, "") !== name.replace(/\.(webp|png)$/, "")) {
        console.log(`[mock] composite KEY DRIFT: client ${file} vs backend ${name}`);
        return status(res, 400, { error: `key drift: the backend names it ${name}` });
      }
      if (!ADMIN) return status(res, 403, { error: shared.SHARED_WRITE_REFUSAL, admin_only: true });
      if (!ownsComposite(id)) return status(res, 403, { error: "not your item" });
      const g = COMPOSITES.get(gen) ?? new Map();
      COMPOSITES.set(gen, g);
      if (g.has(name)) return json(res, { ok: true, file: name, existed: true });
      g.set(name, body);
      console.log(`[mock] composite stored ${gen}/${name} ${(body.length / 1048576).toFixed(2)}MB`);
      return json(res, { ok: true, file: name });
    }
    const cget = p.match(/^\/(?:api\/)?composites\/([^/]+)\/([^/]+)$/);
    if (cget) {
      // A lite copy (backend/src/compositeLite.ts) is made on its first ask
      // from the stored map, with the backend's own code — here at once, where
      // the backend answers that first ask with a 404.
      const lite = liteStore.LITE_FILE_RE.exec(decodeURIComponent(cget[2]));
      const gmap = COMPOSITES.get(decodeURIComponent(cget[1]));
      if (lite && gmap && !gmap.has(decodeURIComponent(cget[2])) && process.env.MOCK_LITE !== "0") {
        const exact = ["webp", "png"].map((x) => `${lite[1]}.${lite[2]}.${x}`).find((f) => gmap.has(f));
        if (exact) {
          const dir = await mkdtemp(join(tmpdir(), "mock-lite-"));
          try {
            await writeFile(join(dir, exact), gmap.get(exact));
            if (await liteStore.makeCompositeLite(join(dir, exact), join(dir, "out.webp"), lite[2])) gmap.set(decodeURIComponent(cget[2]), await readFile(join(dir, "out.webp")));
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      }
      const b = COMPOSITES.get(decodeURIComponent(cget[1]))?.get(decodeURIComponent(cget[2]));
      if (b) {
        res.writeHead(200, { "content-type": cget[2].endsWith(".webp") ? "image/webp" : "image/png" });
        return res.end(req.method === "HEAD" ? undefined : b);
      }
      // A miss is a 404 unless MOCK_COMPOSITES=keep, which reads it through
      // from the real backend's store below (see the header).
      if (process.env.MOCK_COMPOSITES !== "keep") return status(res, 404, { error: "not found" });
    }
    if (card && process.env.MOCK_CARDS === "stub") {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(STUB_PNG);
    }
    // Sticker Crafts — see the header.
    const outlineAt = p.match(/^\/api\/catalog\/weapon-outline\/([^/]+)$/);
    if (outlineAt) {
      const model = decodeURIComponent(outlineAt[1]);
      if (req.method === "PUT") {
        if (!ADMIN) return status(res, 403, { error: shared.SHARED_WRITE_REFUSAL, admin_only: true });
        const o = crafts.normOutline(JSON.parse((await readBody(req)).toString() || "null"), model);
        if (!o || !weaponNameOf(model)) return status(res, 400, { error: "That isn't a weapon outline." });
        OUTLINES.set(model, o);
        return json(res, { ok: true });
      }
      return OUTLINES.has(model) ? json(res, { outline: OUTLINES.get(model) }) : status(res, 404, { error: "not traced yet" });
    }
    if (p.startsWith("/api/sticker-crafts")) {
      const raw = req.method === "PUT" || req.method === "POST" ? await readBody(req) : null;
      const body = () => JSON.parse(raw?.toString() || "null");
      if (p === "/api/sticker-crafts" && req.method === "GET") {
        const mine = [...CRAFTS].filter(([, c]) => c.steamId === ME).sort((a, b) => b[1].savedAt - a[1].savedAt);
        return json(res, {
          board: { stickers: MAT.board.stickers.map((s) => ({ ...stickerOut(s), uid: s.uid, group: s.group, craft: s.craft })), groups: MAT.board.groups },
          crafts: mine.map(([id, c]) => ({ ...craftOut(id, c), ...(c.publishedAt ? { published: true, ...tally(c) } : {}) })),
        });
      }
      if (p === "/api/sticker-crafts/board" && req.method === "PUT") {
        MAT.board = crafts.normBoard(body(), isSticker);
        return json(res, { ok: true });
      }
      if (p === "/api/sticker-crafts/import" && req.method === "POST") {
        const read = codes.readInspectCode(body()?.code);
        const made = read.ok ? cat.craftFromCode(read.code) : null;
        const reason = !read.ok ? read.reason : !made ? "not-a-gun" : !made.stickers.length ? "no-stickers" : null;
        return reason ? status(res, 400, { error: reason, reason }) : json(res, made);
      }
      const pic = p.match(/^\/api\/sticker-crafts\/crafts\/([^/]+)\/picture\/(top|use)$/);
      if (pic && req.method === "PUT") {
        const c = CRAFTS.get(pic[1]);
        if (!c || c.steamId !== ME) return status(res, 404, { error: "Save the craft before its picture." });
        if (!cardFormatOf(raw)) return status(res, 400, { error: "That isn't a PNG or WebP picture." });
        const key = `${pic[1]}-${pic[2]}-${Date.now().toString(16).padStart(16, "0").slice(-16)}.png`;
        PICTURES.set(key, raw);
        if (pic[2] === "top") Object.assign(c, { previewKey: key, previewV: Number(url.searchParams.get("v")) || 0 });
        else c.usePreviewKey = key;
        return json(res, { key });
      }
      const shown = p.match(/^\/api\/sticker-crafts\/pictures\/([^/]+)$/);
      if (shown) {
        const buf = PICTURES.get(shown[1]);
        if (!buf) return status(res, 404, { error: "not found" });
        res.writeHead(200, { "content-type": cardFormatOf(buf) === "webp" ? "image/webp" : "image/png" });
        return res.end(buf);
      }
      const one = p.match(/^\/api\/sticker-crafts\/crafts\/([^/]+)$/);
      if (one) {
        const id = decodeURIComponent(one[1]);
        const had = CRAFTS.get(id);
        if (had && had.steamId !== ME) return status(res, 409, { error: "That craft isn't yours." });
        if (req.method === "DELETE") {
          CRAFTS.delete(id);
          return json(res, { ok: true });
        }
        const b = body() ?? {};
        const stickers = crafts.normCraftStickers(b.stickers, isSticker);
        if (!stickers) return status(res, 400, { error: "A craft is 1 to 5 stickers." });
        CRAFTS.set(id, {
          ...(had ?? { steamId: ME, author: { name: "You (mock)", avatar: null }, previewKey: null, usePreviewKey: null, previewV: 0, publishedAt: null, votes: new Map() }),
          name: crafts.cleanName(b.name, "Sticker craft"),
          stickers,
          useModel: typeof b.useModel === "string" && weaponNameOf(b.useModel) ? b.useModel : null,
          savedAt: Date.now(),
        });
        return json(res, { ok: true });
      }
      if (p === "/api/sticker-crafts/store" && req.method === "GET") {
        const count = Number(url.searchParams.get("count")) || 0;
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        let items = [...CRAFTS]
          .filter(([, c]) => c.publishedAt && (!count || c.stickers.length === count) && (!q || c.name.toLowerCase().includes(q)))
          .map(([id, c]) => ({ ...craftOut(id, c), author: { steamId: c.steamId, ...c.author }, ...tally(c), myVote: c.votes.get(ME) ?? 0, mine: c.steamId === ME, publishedAt: c.publishedAt }));
        items = url.searchParams.get("sort") === "new"
          ? items.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
          : items.sort((a, b) => b.score - a.score || b.publishedAt.localeCompare(a.publishedAt));
        return json(res, { items });
      }
      const st = p.match(/^\/api\/sticker-crafts\/store\/([^/]+)(\/vote)?$/);
      if (st) {
        const c = CRAFTS.get(decodeURIComponent(st[1]));
        if (st[2]) {
          const v = body()?.vote;
          if (!c?.publishedAt || c.steamId === ME) return status(res, 400, { error: "That craft isn't in the store, or it's your own." });
          if (v === 0) c.votes.delete(ME);
          else c.votes.set(ME, v);
          return json(res, { ...tally(c), myVote: c.votes.get(ME) ?? 0 });
        }
        if (!c || c.steamId !== ME) return status(res, 404, { error: "Save the craft before publishing it." });
        c.publishedAt = req.method === "PUT" ? (c.publishedAt ?? new Date().toISOString()) : null;
        return json(res, { ok: true });
      }
      return status(res, 404, { error: "not found" });
    }
    // Case openings, answered from backend/src/cases.ts itself: the same shelf,
    // contents and odds the backend serves. An opening lands in the in-memory
    // inventory like a craft would.
    if (p === "/api/cases") return json(res, caseShop.listCases());
    // Discarding an unboxed item (and any delete): gone from the in-memory list.
    const del = req.method === "DELETE" && p.match(/^\/api\/inventory\/(\d+)$/);
    if (del) {
      const at = INVENTORY.findIndex((r) => r.id === del[1]);
      if (at >= 0) INVENTORY.splice(at, 1);
      return json(res, { ok: true });
    }
    const caseRoute = p.match(/^\/api\/cases\/(\d+)(\/open)?$/);
    if (caseRoute && !caseRoute[2]) {
      const c = caseShop.getCase(Number(caseRoute[1]));
      return c ? json(res, c) : status(res, 404, { error: "unknown case" });
    }
    if (caseRoute && req.method === "POST") {
      const roll = caseShop.rollCase(Number(caseRoute[1]));
      if (!roll) return status(res, 404, { error: "unknown case" });
      const row = {
        id: String(9500 + unboxed++),
        item_id: roll.itemId,
        wear: roll.wear ?? 0,
        seed: roll.seed ?? 1,
        stattrak: roll.statTrak,
        stattrak_count: 0,
        nametag: null,
        stickers: [],
        patches: [],
        slot: cat.slotForItem(roll.itemId),
        item: cat.getItem(roll.itemId),
        equipped: [],
        origin: "unboxed",
      };
      INVENTORY.unshift(row);
      return json(res, { item: row, roll });
    }
    if (p === "/api/loadout") return json(res, LOADOUT);
    if (p === "/api/inventory") return json(res, INVENTORY);
    if (p === "/api/wishlist" || p === "/api/loadout/presets") return json(res, []);
    if (PROXIED.some((pre) => p.startsWith(pre))) {
      const r = await fetch(UP + req.url, { method: req.method === "HEAD" ? "HEAD" : "GET" });
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/octet-stream" });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    // The panel normally provides Vue through Federation's shared scope; a
    // standalone page has to put it where shared-globals.ts looks.
    if (p === "/vue.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return res.end(await readFile(join(REPO, "node_modules/vue/dist/vue.esm-browser.prod.js")));
    }
    // The app routes in the address bar (/items, /admin…), so a reload lands
    // on one of those: answer every extension-less path with the app itself.
    if (p === "/" || p === "/index.html" || !extname(p)) {
      const html = (await readFile(join(DIST, "index.html"), "utf8")).replace(
        "<head>",
        '<head><script type="module">import * as vue from "/vue.js"; globalThis.__5stack_shared__ = { vue };</script>',
      );
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(html);
    }
    const file = join(DIST, p);
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(data);
  } catch (e) {
    // A proxied body that fails mid-read has already sent its head: writing a
    // second one threw ERR_HTTP_HEADERS_SENT and took the whole mock down.
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(404);
    res.end(String(e));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`mock app on http://127.0.0.1:${PORT}/ (assets from ${UP})`));
