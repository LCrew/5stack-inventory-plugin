// Which 3D scenes this mount has, and the exact name of one asked for by
// pattern.
//
// The vanity-scenes extraction step writes models/scenes/index.json: every
// scene that has a viewer's cut (scripts/scene-lite.mjs). A preset may name its
// map by an fnmatch-style pattern (`*cbble*vanity`) because some vanity
// packages' names are only known on the install that exported them — the
// Cobblestone scene's is in no file this repo tracks. Plain names pass through
// untouched, so a mount that predates the index still shows them.
import { getAssetOrigin } from "./api";

export interface SceneIndexEntry {
  map: string;
  /** The weapon spot's cut — absent when the map has only other cuts (the
   *  Warehouse's weapon cut is too big to publish; its case cut is not). */
  view?: string;
  bytes?: number;
  /** When the cut was made (seconds), from the step (older indexes: absent). */
  rev?: number;
  /** Other spots' cuts, by name (`case`). */
  cuts?: Record<string, { view: string; bytes: number; rev?: number }>;
}

let index: Promise<SceneIndexEntry[]> | null = null;

/** The mount's scene list; empty when the step has not written one. */
export function sceneIndex(): Promise<SceneIndexEntry[]> {
  // UNVERSIONED, revalidated: the scene step is a SCOPED run (⚙ → 3D Models →
  // 3D sceneries) that adds and removes scenes without changing the
  // extraction version, so a versioned — year-long, immutable — copy of this
  // list kept a new scene (Anubis, 2026-12-08) out of the picker until the
  // next full extraction. The server answers the bare URL `no-cache` with an
  // ETag: one small revalidation per page load.
  index ??= fetch(`${getAssetOrigin()}/models/scenes/index.json`, { cache: "no-cache" })
    .then((r) => {
      if (r.ok) return r.json();
      // Not there (404/410) is "no scenes" for this page. Anything else — a
      // 502 while the server restarts — is not an answer: asked again next
      // time, where it used to hide every 3D scene until a reload.
      if (r.status !== 404 && r.status !== 410) index = null;
      return { scenes: [] };
    })
    .then((j: { scenes?: SceneIndexEntry[] }) => (Array.isArray(j?.scenes) ? j.scenes : []))
    .catch(() => {
      index = null; // a network blip is not "no scenes": ask again next time
      return [];
    });
  return index;
}

/**
 * A CUT'S OWN TAG for its URLs (the GLB and its textures): when it was made,
 * or failing that its size. A versioned asset URL is immutable for a year —
 * in the browser and at Cloudflare — and a scoped scene run (⚙ → 3D Models →
 * 3D sceneries) re-cuts a map without changing the extraction version, so a
 * re-cut Cobblestone kept loading the old cut after every reload (user,
 * 2026-12-09). "" when the index does not list it.
 */
export async function sceneCutTag(map: string, cut?: string): Promise<string> {
  const e = (await sceneIndex()).find((s) => s.map === map);
  const c = cut ? e?.cuts?.[cut] : e;
  const t = c?.rev ?? c?.bytes;
  return t ? String(t) : "";
}

/** `url` with a cut's tag (sceneCutTag) as `c=`. */
export function withCutTag(url: string, tag: string): string {
  return tag ? `${url}${url.includes("?") ? "&" : "?"}c=${tag}` : url;
}

/** fnmatch's `*` and `?` (no classes — the presets do not use them). */
export function isScenePattern(name: string): boolean {
  return /[*?]/.test(name);
}

function patternRe(p: string): RegExp {
  return new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

/**
 * The map a preset's `vanity.map` means on this mount: itself when it is a
 * plain name, else the first indexed scene that matches (null when none does —
 * the step has not exported it here yet).
 */
export async function resolveSceneMap(name: string): Promise<string | null> {
  if (!isScenePattern(name)) return name;
  const re = patternRe(name);
  return (await sceneIndex()).find((s) => s.view && re.test(s.map))?.map ?? null;
}
