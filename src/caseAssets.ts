// LCrew fork: what the extraction's `case-assets` step leaves on the mount for
// the case opening, and the opening's sounds.
//
// models/cases.json (written by scripts/extract-models.sh, step case-assets):
//   cases   definition index -> the case's model key (archive path, no .glb)
//   models  model key -> its animation clips, before and after glb-source-space
//   anims   the shared crate animation models that were exported
//   sounds  "tick" | "unlock" | "drop" | "reveal_<rarity>" | "inspect_<kind>"
//           -> a path under the asset origin, e.g. anims/sfx/ui/case/case_unlock_01.wav
//   rareItems  definition index -> the case's "★ Rare Special Item" card
//           (image_unusual_item), e.g. models/cases/default_rare_item.png
//
// Everything here degrades to nothing: no manifest (the step has not run on this
// mount) means every case opens on its picture and in silence, which is also
// what CS2 itself does for a case with no model.
import { ref, watch } from "vue";
import { getAssetOrigin, withAssetVersion } from "./api";

export interface CaseManifest {
  version: number;
  cases: Record<string, string>;
  models: Record<string, { clips: string[]; rawClips?: string[]; nodes?: number }>;
  anims: string[];
  sounds: Record<string, string>;
  rareItems?: Record<string, string>;
  /** model -> material name -> its decal texture (old crates' emblem / side art). */
  decals?: Record<string, Record<string, string>>;
}

let manifest: Promise<CaseManifest | null> | null = null;

export function caseManifest(): Promise<CaseManifest | null> {
  manifest ??= fetch(withAssetVersion(`${getAssetOrigin()}/models/cases.json`))
    .then((r) => (r.ok ? (r.json() as Promise<CaseManifest>) : null))
    .then((m) => (m && typeof m === "object" && m.cases ? m : null))
    .catch(() => null);
  return manifest;
}

/** The case's model key, when the extraction exported one for it. */
export async function caseModelFor(def: number | null | undefined): Promise<string | null> {
  if (def == null) return null;
  const m = await caseManifest();
  return m?.cases[String(def)] ?? null;
}

/** The case's ★ card picture, when the extraction has it. */
export async function caseRareImageFor(def: number | null | undefined): Promise<string | null> {
  if (def == null) return null;
  const path = (await caseManifest())?.rareItems?.[String(def)];
  return path ? withAssetVersion(`${getAssetOrigin()}/${path}`) : null;
}

// ---- sound ----------------------------------------------------------------------
// Web Audio rather than <audio>: the reel ticks 42 times in five seconds, as
// close as 63ms apart, and an element per tick would both lag and pile up. One
// decoded buffer per sound, played as many times as asked.
//
// Its own volume, kept beside the music one rather than sharing it: a quiet
// music-kit preview is a different wish from a quiet case opening. Half by
// default, which is where CS2 mixes these UI events (0.5 / 0.2-0.3).
const VOLUME_KEY = "cs2inv.caseVolume";
function storedVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return localStorage.getItem(VOLUME_KEY) != null && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5;
  } catch {
    return 0.5;
  }
}
export const caseVolume = ref(storedVolume());
watch(caseVolume, (v) => {
  try {
    localStorage.setItem(VOLUME_KEY, String(v));
  } catch {
    /* private mode: the level still holds for this visit */
  }
});

let ctx: AudioContext | null = null;
const buffers = new Map<string, Promise<AudioBuffer | null>>();

function audio(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  ctx = new Ctor();
  return ctx;
}

function buffer(path: string): Promise<AudioBuffer | null> {
  let b = buffers.get(path);
  if (!b) {
    b = fetch(withAssetVersion(`${getAssetOrigin()}/${path}`))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((bytes) => {
        const c = audio();
        // The callback form: Safari's decodeAudioData only gained the promise
        // form late, and this is the one every version has.
        return c ? new Promise<AudioBuffer>((ok, fail) => c.decodeAudioData(bytes, ok, fail)) : null;
      })
      .catch(() => null);
    buffers.set(path, b);
  }
  return b;
}

export type CaseSound =
  | "tick"
  | "unlock"
  | "drop"
  | "reveal_rare"
  | "reveal_mythical"
  | "reveal_legendary"
  | "reveal_ancient"
  | "inspect_weapon"
  | "inspect_knife"
  | "inspect_gloves";

/** Decode the opening's sounds ahead of the click that needs them. */
export async function warmCaseSounds(): Promise<void> {
  const m = await caseManifest();
  if (!m) return;
  await Promise.all(Object.values(m.sounds).map(buffer));
}

/**
 * Must first be called from inside a user gesture (the Unlock click): browsers
 * start an AudioContext suspended and only let a gesture resume it.
 */
export function unlockCaseAudio(): void {
  const c = audio();
  if (c && c.state === "suspended") void c.resume();
}

/** Plays one sound now. Silent when it was never extracted. */
export async function playCaseSound(name: CaseSound, gain = 1): Promise<void> {
  const m = await caseManifest();
  const path = m?.sounds[name];
  const c = audio();
  if (!path || !c || caseVolume.value <= 0) return;
  const buf = await buffer(path);
  if (!buf) return;
  const src = c.createBufferSource();
  src.buffer = buf;
  const g = c.createGain();
  g.gain.value = caseVolume.value * gain;
  src.connect(g).connect(c.destination);
  src.start();
}

/**
 * The reveal sting for a cs2-lib rarity name. CS2's own table, which is one
 * tier off from the event names: Mil-Spec plays the "rare" file, a ★ item the
 * Covert ("ancient") one — there is no separate gold sting.
 */
export function revealSoundFor(rarity: string, special: boolean): CaseSound {
  if (special) return "reveal_ancient";
  switch (rarity) {
    case "mythical":
      return "reveal_mythical";
    case "legendary":
      return "reveal_legendary";
    case "ancient":
    case "immortal":
      return "reveal_ancient";
    default:
      return "reveal_rare";
  }
}

/**
 * The reel's tick schedule, seconds after the scroll starts, copied from CS2's
 * popup_capability_decodable.js (_TickSoundIntervals) — including the 1.351
 * that sits after 1.483 in the game's own list.
 */
export const TICK_SCHEDULE = [
  0.0, 0.063, 0.125, 0.188, 0.25, 0.313, 0.375, 0.438, 0.5, 0.563, 0.625, 0.688, 0.75, 0.813, 0.875, 0.938, 1.0,
  1.063, 1.125, 1.188, 1.25, 1.313, 1.375, 1.483, 1.351, 1.62, 1.701, 1.786, 1.872, 2.003, 2.154, 2.313, 2.466,
  2.615, 2.773, 2.941, 3.104, 3.339, 3.63, 3.953, 4.385, 5.004,
];
