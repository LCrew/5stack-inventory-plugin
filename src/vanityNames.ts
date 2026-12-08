// LCrew fork: a CS2 vanity package's name as a person reads it —
// de_anubis_vanity → "Anubis", de_ancient_night_vanity → "Ancient (night)".
// For the admin's 3D sceneries card and the presets the viewer makes for a
// scene no preset names (viewerEnvironments.ts, addIndexedScenes). No imports,
// so tools/vanity-scenes-check.ts runs it as it is.

/** Names the generic rule would get wrong. */
const KNOWN: Record<string, string> = {
  dust2: "Dust II",
  cbble: "Cobblestone",
  cobblestone: "Cobblestone",
  italy: "Italy",
  // The scene every case opening is drawn in (CS2's ui_inspect_bkgnd_map
  // default): the panel says what it is for.
  warehouse: "Warehouse (case openings)",
};

/**
 * `de_`, `cs_`, `ar_`, `dz_`, `gd_` (a map's mode prefix) and `_vanity` come
 * off; a trailing `night` (or `day`) becomes "(night)"; the rest is words.
 */
export function vanityMapLabel(map: string): string {
  let core = map.replace(/_vanity$/, "").replace(/^(de|cs|ar|dz|gd|mg|lobby|ui)_/, "");
  if (KNOWN[core]) return KNOWN[core];
  let time = "";
  const t = core.match(/^(.*)_(night|day|dusk|winter|snow)$/);
  if (t) {
    core = t[1];
    time = ` (${t[2]})`;
  }
  const base = KNOWN[core] ?? core.split("_").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  return `${base || map}${time}`;
}
