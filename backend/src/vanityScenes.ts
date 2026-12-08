// LCrew fork: which CS2 vanity scenes the scene extraction exports.
//
// The vanity-scenes step of scripts/extract-models.sh exports the maps named
// in VANITY_MAPS (names or fnmatch patterns) and REMOVES every scene on the
// mount that is not among them (unless VANITY_KEEP_OTHERS=1). Until this, the
// list was the script's default or whatever a developer typed into
// dev-backend.sh; now the admin picks from the packages the CS2 install has
// (⚙ → 3D Models → 3D sceneries), and the backend runs just that step with
// the pick.
//
// Pure helpers only — no fs, no DB — so tools/vanity-scenes-check.ts can run
// them as they are. The routes live in main.ts.

/**
 * The script's own default when nothing is stored: the two scenes the viewer
 * has presets for (Ancient (night), Italy), the Warehouse (the case opening's
 * room), and Cobblestone by pattern (its package name is only known on an
 * install that has it). Patterns are allowed here, never from the panel.
 */
export const DEFAULT_VANITY_SELECTION = [
  "de_ancient_night_vanity",
  "warehouse_vanity",
  "cs_italy_vanity",
  "*cbble*vanity",
  "*cobble*vanity",
];

/** The scene every case opening is drawn in (the script's SCENE_CASE_ONLY):
 *  the panel marks it, because dropping it empties the case room. */
export const CASE_SCENE = "warehouse_vanity";

/** Most a selection may name — a guard on the request body, far above the
 *  dozen or so vanity packages a CS2 install has. */
export const MAX_SELECTION = 64;

/**
 * The vanity packages among a directory listing of game/csgo/maps: every
 * `*vanity*.vpk`, minus the split parts (`<name>_dir.vpk`, `<name>_000.vpk`),
 * as the script's HERE does. Sorted, without the extension.
 */
export function vanityPackages(files: string[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    if (!f.endsWith(".vpk")) continue;
    if (/_(dir|\d{3})\.vpk$/.test(f)) continue;
    const name = f.slice(0, -".vpk".length);
    if (f.includes("vanity") || MAP_SCENES.includes(name)) out.add(name);
  }
  return [...out].sort();
}

/**
 * PLAYABLE MAPS CUT INTO SCENES — maps CS2 ships no vanity scene for, made
 * from the map itself around one of its screenshot cameras (the scene step's
 * synth_spot). Cobblestone has none (user, 2026-12-08); listed here so the
 * pick can hold it, and a scene run does not remove it as unlisted.
 */
export const MAP_SCENES = ["de_cbble"];

/** fnmatch's `*` and `?`, case-insensitive — what the script's fnmatch does
 *  on these names. */
export function matchesVanity(pattern: string, name: string): boolean {
  if (!/[*?]/.test(pattern)) return pattern === name;
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return re.test(name);
}

/**
 * The packages a selection (names and patterns) names on this install, in the
 * install's order. What the panel shows ticked, and what a run exports.
 */
export function resolveVanitySelection(selection: string[], available: string[]): string[] {
  return available.filter((name) => selection.some((p) => matchesVanity(p, name)));
}

/**
 * A selection as the panel sends it: an array of package names this install
 * has, no patterns, no repeats. Rejects anything else with a reason; an empty
 * selection is allowed (it removes every scene on the next scene run).
 */
export function validateVanitySelection(
  body: unknown,
  available: string[],
): { ok: true; selected: string[] } | { ok: false; error: string } {
  if (!Array.isArray(body)) return { ok: false, error: "selected must be a list of vanity package names." };
  if (body.length > MAX_SELECTION) return { ok: false, error: `At most ${MAX_SELECTION} scenes.` };
  const have = new Set(available);
  const out: string[] = [];
  for (const v of body) {
    if (typeof v !== "string" || !/^[a-z0-9_]+$/.test(v)) return { ok: false, error: `Not a package name: ${JSON.stringify(v)}` };
    if (!have.has(v)) return { ok: false, error: `${v} is not a vanity package on this CS2 install.` };
    if (!out.includes(v)) out.push(v);
  }
  return { ok: true, selected: out };
}

/**
 * The stored setting, read back: a JSON list of strings, or the default when
 * it is missing or not that shape (a hand-edited row must not stop a run).
 */
export function parseStoredSelection(raw: string | null | undefined): string[] {
  if (!raw) return DEFAULT_VANITY_SELECTION;
  try {
    const v = JSON.parse(raw) as unknown;
    if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  } catch {
    /* fall through */
  }
  return DEFAULT_VANITY_SELECTION;
}

/**
 * The environment a scene-only run gets on top of a full run's: just the
 * scene step and the texture step that turns its PNGs into lossless WebP (the
 * script's own instructions: `step vanity-scenes,model-textures`). A scoped
 * run never stamps the extraction version (the script's PARTIAL_RUN), so the
 * mount still reads as due whatever full run it was due.
 *
 * An EMPTY pick still names the step: that run removes every scene, which is
 * what unticking them all asks for. VANITY_MAPS cannot be empty (the shell
 * fills an empty one with the default), so it says `none`, which the step
 * reads as no maps.
 */
export function sceneRunEnv(maps: string[]): Record<string, string> {
  return {
    ONLY_STEPS: "vanity-scenes,model-textures",
    VANITY_MAPS: maps.length ? maps.join(",") : "none",
  };
}
