// The 3D sceneries pick (LCrew fork): which vanity packages a CS2 install
// lists, how a stored pick (names and patterns) resolves against them, what
// the panel may store, the environment a scene-only run gets, and the names
// the panel and the viewer show. Pure helpers, run as they are.
import assert from "node:assert/strict";
import {
  DEFAULT_VANITY_SELECTION,
  matchesVanity,
  parseStoredSelection,
  resolveVanitySelection,
  sceneRunEnv,
  validateVanitySelection,
  vanityPackages,
} from "../backend/src/vanityScenes.ts";
import { vanityMapLabel } from "../src/vanityNames.ts";

let checks = 0;
const ok = (name: string, fn: () => void) => {
  fn();
  checks++;
  console.log(`ok   ${name}`);
};

// A listing of game/csgo/maps as an install has it: packages, their split
// parts, ordinary maps, and things that only look like packages.
const LISTING = [
  "de_ancient_night_vanity.vpk",
  "de_anubis_vanity.vpk",
  "de_dust2_vanity.vpk",
  "de_dust2_vanity_dir.vpk",
  "de_dust2_vanity_000.vpk",
  "warehouse_vanity.vpk",
  "cs_italy_vanity.vpk",
  "de_mirage.vpk",
  "de_cbble.vpk",
  "de_cbble_vanity.vpk",
  "de_ancient_night_vanity.vpk.bak",
  "vanity_notes.txt",
];
const HERE = vanityPackages(LISTING);

ok("packages: every *vanity*.vpk and the playable maps cut into scenes (MAP_SCENES), without split parts or other files, sorted", () => {
  assert.deepEqual(HERE, ["cs_italy_vanity", "de_ancient_night_vanity", "de_anubis_vanity", "de_cbble", "de_cbble_vanity", "de_dust2_vanity", "warehouse_vanity"]);
});

ok("patterns: fnmatch * and ?, case-insensitive; plain names exact", () => {
  assert.equal(matchesVanity("*cbble*vanity", "de_cbble_vanity"), true);
  assert.equal(matchesVanity("de_?ust2_vanity", "de_dust2_vanity"), true);
  assert.equal(matchesVanity("*COBBLE*vanity", "de_cobblestone_vanity"), true);
  assert.equal(matchesVanity("de_dust2_vanity", "de_dust2_vanity_dir"), false);
  assert.equal(matchesVanity("de.dust2", "deXdust2"), false);
});

ok("default pick resolves to what the install has, in its order", () => {
  assert.deepEqual(resolveVanitySelection(DEFAULT_VANITY_SELECTION, HERE), [
    "cs_italy_vanity",
    "de_ancient_night_vanity",
    "de_cbble_vanity",
    "warehouse_vanity",
  ]);
});

ok("a stored pick naming a package this install lacks drops it", () => {
  assert.deepEqual(resolveVanitySelection(["de_anubis_vanity", "de_nuke_vanity"], HERE), ["de_anubis_vanity"]);
});

ok("stored setting: JSON list, else the default", () => {
  assert.deepEqual(parseStoredSelection(null), DEFAULT_VANITY_SELECTION);
  assert.deepEqual(parseStoredSelection(""), DEFAULT_VANITY_SELECTION);
  assert.deepEqual(parseStoredSelection("not json"), DEFAULT_VANITY_SELECTION);
  assert.deepEqual(parseStoredSelection('{"a":1}'), DEFAULT_VANITY_SELECTION);
  assert.deepEqual(parseStoredSelection("[1,2]"), DEFAULT_VANITY_SELECTION);
  assert.deepEqual(parseStoredSelection('["de_anubis_vanity"]'), ["de_anubis_vanity"]);
  assert.deepEqual(parseStoredSelection("[]"), []);
});

ok("panel pick: names this install has, deduped; empty allowed", () => {
  assert.deepEqual(validateVanitySelection(["de_anubis_vanity", "warehouse_vanity", "de_anubis_vanity"], HERE), {
    ok: true,
    selected: ["de_anubis_vanity", "warehouse_vanity"],
  });
  assert.deepEqual(validateVanitySelection([], HERE), { ok: true, selected: [] });
});

ok("panel pick: rejects patterns, unknown names, junk and non-lists", () => {
  for (const bad of [["*vanity"], ["de_nuke_vanity"], ["../etc/passwd"], [42], "de_anubis_vanity", null, { a: 1 }]) {
    const r = validateVanitySelection(bad, HERE);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  assert.equal(validateVanitySelection(Array.from({ length: 65 }, () => "de_anubis_vanity"), HERE).ok, false);
});

ok("scene-only run: the scene and texture steps, the pick as VANITY_MAPS", () => {
  assert.deepEqual(sceneRunEnv(["de_anubis_vanity", "warehouse_vanity"]), {
    ONLY_STEPS: "vanity-scenes,model-textures",
    VANITY_MAPS: "de_anubis_vanity,warehouse_vanity",
  });
  // Nothing ticked: the step's `none`, never an empty variable (the shell
  // would fill that with its default list).
  assert.equal(sceneRunEnv([]).VANITY_MAPS, "none");
});

ok("names: mode prefix and _vanity off, time of day in brackets, known ones by hand", () => {
  assert.equal(vanityMapLabel("de_anubis_vanity"), "Anubis");
  assert.equal(vanityMapLabel("de_ancient_night_vanity"), "Ancient (night)");
  assert.equal(vanityMapLabel("cs_italy_vanity"), "Italy");
  assert.equal(vanityMapLabel("warehouse_vanity"), "Warehouse (case openings)");
  assert.equal(vanityMapLabel("de_dust2_vanity"), "Dust II");
  assert.equal(vanityMapLabel("de_cbble_vanity"), "Cobblestone");
  assert.equal(vanityMapLabel("de_cbble_night_vanity"), "Cobblestone (night)");
  assert.equal(vanityMapLabel("sirocco_night_vanity"), "Sirocco (night)");
  assert.equal(vanityMapLabel("de_train_yard_vanity"), "Train Yard");
});

console.log(`\nvanity scenes checks passed (${checks})`);
