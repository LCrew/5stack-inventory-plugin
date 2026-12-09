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
  // Not there (404) is the answer "no case assets on this mount" and is kept.
  // A failed request is not: kept, it opened every case on its picture and
  // in silence for the rest of the session.
  const retry = () => {
    manifest = null;
    return null;
  };
  manifest ??= fetch(withAssetVersion(`${getAssetOrigin()}/models/cases.json`))
    .then((r) => (r.ok ? (r.json() as Promise<CaseManifest>) : r.status >= 500 ? retry() : null))
    .then((m) => (m && typeof m === "object" && m.cases ? m : null))
    .catch(retry);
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
    // A file that is not there (4xx) or will not decode stays silent for the
    // session; a request that failed on the way (offline, a 5xx) is asked
    // again by the next sound — it used to silence that sound for good.
    let final = true;
    const load: Promise<AudioBuffer | null> = fetch(withAssetVersion(`${getAssetOrigin()}/${path}`))
      .then((r) => {
        if (r.ok) return r.arrayBuffer();
        final = r.status < 500;
        throw new Error(String(r.status));
      }, (e) => {
        final = false;
        throw e;
      })
      .then((bytes) => {
        const c = audio();
        // The callback form: Safari's decodeAudioData only gained the promise
        // form late, and this is the one every version has.
        return c ? new Promise<AudioBuffer>((ok, fail) => c.decodeAudioData(bytes, ok, fail)) : null;
      })
      .catch(() => {
        if (!final && buffers.get(path) === load) buffers.delete(path);
        return null;
      });
    b = load;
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

/** Where each decoded sound's first hit is, seconds into it (soundOnset). */
const onsets = new WeakMap<AudioBuffer, number>();
/**
 * Where a sound's FIRST HIT is: the first sample at half its peak, seconds
 * into the file. case_drop_01 opens on a 0.18s rustle before the case hits;
 * started at the touch-down, the thud came that much late.
 */
function soundOnset(buf: AudioBuffer): number {
  let at = onsets.get(buf);
  if (at !== undefined) return at;
  let peak = 0;
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  for (const d of chans) for (let i = 0; i < d.length; i++) peak = Math.max(peak, Math.abs(d[i]));
  at = 0;
  if (peak > 0) {
    let first = Infinity;
    for (const d of chans) {
      for (let i = 0; i < d.length && i < first; i++) {
        if (Math.abs(d[i]) >= peak * 0.5) {
          first = i;
          break;
        }
      }
    }
    if (Number.isFinite(first)) at = first / buf.sampleRate;
  }
  onsets.set(buf, at);
  return at;
}

/**
 * Plays one sound so that its first hit is HEARD at `hitAt` (a
 * performance.now() time, ms): started its lead-in plus the output's latency
 * ahead, on the audio clock. Already late (the first opening, the file still
 * decoding) it starts part-way in, so the hit still lands on the picture;
 * later than the hit itself plus a beat, it is dropped — a thud a second
 * after the case has settled reads as a bug, silence does not.
 */
export async function playCaseSoundAt(name: CaseSound, hitAt: number, gain = 1): Promise<void> {
  const m = await caseManifest();
  const path = m?.sounds[name];
  const c = audio();
  if (!path || !c || caseVolume.value <= 0) return;
  const buf = await buffer(path);
  if (!buf) return;
  const latency = (c.outputLatency || c.baseLatency || 0) * 1000;
  // ms from now until the file must start.
  const lead = hitAt - soundOnset(buf) * 1000 - latency - performance.now();
  if (lead < -(soundOnset(buf) * 1000 + 250)) return;
  const src = c.createBufferSource();
  src.buffer = buf;
  const g = c.createGain();
  g.gain.value = caseVolume.value * gain;
  src.connect(g).connect(c.destination);
  if (lead >= 0) src.start(c.currentTime + lead / 1000);
  else src.start(0, Math.min(buf.duration, -lead / 1000));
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
