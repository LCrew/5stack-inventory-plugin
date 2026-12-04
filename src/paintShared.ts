// The few pieces of the paint pipeline that the app needs BEFORE any 3D is on
// screen: where paint assets live, Valve's seed stream and what a seed draws
// from it (for a weapon and for a glove), and the pattern scan's grid size.
//
// They were part of paintComposite.ts and gloveCompositeModern.ts, and that is
// the problem this file solves: the craft form's pattern rails (gunPattern.ts,
// glovePattern.ts) and App.vue each needed one small synchronous function from
// them, and a static import of one function is a static import of the module —
// both compositors, their shaders and compositeStore (~200 kB, 56 kB gzip) in
// the first-paint bundle of a page that may never open a 3D view. With these
// here the compositors are reached only by `import()` (and by the viewer chunk,
// which is itself lazy).
//
// The modules they came from re-export every name, so the compositors' own
// callers (viewer3d, the pattern scan, the sticker board…) import what they
// always did. Moved verbatim — the stream has to match the game bit for bit.
import { getAssetOrigin, withAssetVersion } from "./api";
import type { PaintDef } from "./paintComposite";

// ---- Asset plumbing ------------------------------------------------------------
// Paint-chain data is served ONLY from our own mirror under /paints, populated
// by the model extractor from the instance's own CS2 install. There is
// deliberately no third-party fallback: a miss is a real error (the mount is
// unpopulated or the extraction is behind), and it must surface as one rather
// than being papered over by someone else's CDN.
// Resolved per call, not captured at module load: the origin is only known once
// /catalog has landed, and an operator can point it at the shared CDN.
const paintBase = () => `${getAssetOrigin()}/paints`;

export class PaintAssetMissing extends Error {
  constructor(readonly path: string) {
    super(`paint asset not mirrored: ${path} — run the model extraction (Settings -> Extract models)`);
    this.name = "PaintAssetMissing";
  }
}

export async function paintFetch(path: string): Promise<Response> {
  // Versioned: these are the MATERIALS, whose filenames are fixed by cs2-lib
  // and so cannot self-version. See withAssetVersion.
  // Callers immediately .json() the result, so a 404 has to throw here or it
  // surfaces as an unrelated JSON parse error.
  const res = await fetch(withAssetVersion(paintBase() + path)).catch(() => {
    throw new PaintAssetMissing(path);
  });
  if (!res.ok) throw new PaintAssetMissing(path);
  return res;
}

// Versioned, despite the hash in the filename. That hash is over the ARCHIVE
// PATH, not the contents — so when a CS2 update rewrites a texture's bytes
// without moving it, the name is byte-identical and a client caching it
// `immutable` for a year would keep the stale one forever.
//
// Item ICONS are genuinely different and stay unversioned: their hash is
// cs2-lib's, taken over the image contents, so the filename already changes
// whenever the art does.
//
// The cost is re-fetching the paint textures once per completed extraction,
// which is rare and lazy. The alternative — hashing each texture's bytes at
// write time so names are truly content-addressed — is better and would also
// fix the skip-existing resume being able to keep a stale file, but it is a
// real refactor rather than a correctness patch.
export function paintTextureUrl(path: string): string {
  return withAssetVersion(paintBase() + path);
}

// ---- Does the seed move the pattern? -------------------------------------------
/**
 * Can the pattern index move this finish's artwork at all?
 *
 * The seed is not a knob the shader reads: it seeds a PRNG that draws the
 * pattern's offset and rotation out of envelopes the vcompmat declares (see
 * seededVisuals). A finish that declares those envelopes as a single value —
 * every style 0 solid, every style 3 anodized, and most style 6 custom
 * paintjobs, whose placement is authored rather than random — has already
 * decided where its artwork sits, and no pattern will move it.
 *
 * Worth answering BEFORE offering to browse a thousand of them: it costs one
 * already-cached JSON fetch, and it is the difference between a control that
 * does nothing and a control that says so.
 *
 * Narrower than "the seed does nothing". The same draw also places the wear and
 * grunge masks (again, seededVisuals), and those envelopes are never flat — so
 * on a worn item the pattern still shuffles the scratches. Say "fixed pattern",
 * not "no effect".
 */
export function seedMovesPattern(def: PaintDef): boolean {
  const flat = (r: [number, number]) => r[0] === r[1];
  return !(flat(def.offsetX) && flat(def.offsetY) && flat(def.rotation));
}

// ---- Valve's CUniformRandomStream (vstdlib ran1) --------------------------------
// The seed → pattern placement pipeline must match the game bit-for-bit or
// Case Hardened / Fade / Marble Fade seeds render the wrong pattern.
const NTAB = 32;
const IA = 16807;
const IM = 2147483647;
const IQ = 127773;
const IR = 2836;
const NDIV = 1 + (IM - 1) / NTAB;
const AM = 1.0 / IM;
const RNMX = 1.0 - 1.2e-7;

// Exported for gloveCompositeModern: a glove's RANDOM_ROLL mutator draws from
// the same stream, just in its own order.
export class UniformRandomStream {
  private idum: number;
  private iy = 0;
  private iv = new Array<number>(NTAB);
  constructor(seed: number) {
    this.idum = seed < 0 ? seed : -seed;
  }
  private next(): number {
    let j: number, k: number;
    if (this.idum <= 0 || !this.iy) {
      this.idum = -this.idum < 1 ? 1 : -this.idum;
      for (j = NTAB + 7; j >= 0; j--) {
        k = Math.trunc(this.idum / IQ);
        this.idum = Math.trunc(IA * (this.idum - k * IQ) - IR * k);
        if (this.idum < 0) this.idum += IM;
        if (j < NTAB) this.iv[j] = this.idum;
      }
      this.iy = this.iv[0];
    }
    k = Math.trunc(this.idum / IQ);
    this.idum = Math.trunc(IA * (this.idum - k * IQ) - IR * k);
    if (this.idum < 0) this.idum += IM;
    j = Math.trunc(this.iy / NDIV) & (NTAB - 1);
    this.iy = this.iv[j];
    this.iv[j] = this.idum;
    return this.iy;
  }
  randomFloat(low = 0, high = 1): number {
    let fl = AM * this.next();
    if (fl > RNMX) fl = RNMX;
    return fl * (high - low) + low;
  }
}

export interface SeededVisuals {
  patternOffsetX: number;
  patternOffsetY: number;
  patternRot: number;
  wearScale: number;
  wearOffsetX: number;
  wearOffsetY: number;
  wearRot: number;
  grungeScale: number;
  grungeOffsetX: number;
  grungeOffsetY: number;
  grungeRot: number;
  /** def.extraRolls, drawn from the same stream after the standard eleven. */
  extra: Record<string, number[]>;
}
// Exact call order from CCSWeaponVisualsDataProcessor::SetVisualsData, then
// whatever the vcompmat's own roll list adds (def.extraRolls).
export function seededVisuals(def: PaintDef, seed: number): SeededVisuals {
  const rs = new UniformRandomStream(seed);
  const sv: Omit<SeededVisuals, "extra"> = {
    patternOffsetX: rs.randomFloat(def.offsetX[0], def.offsetX[1]),
    patternOffsetY: rs.randomFloat(def.offsetY[0], def.offsetY[1]),
    patternRot: rs.randomFloat(def.rotation[0], def.rotation[1]),
    wearScale: rs.randomFloat(1.6, 1.8),
    wearOffsetX: rs.randomFloat(0, 1),
    wearOffsetY: rs.randomFloat(0, 1),
    wearRot: rs.randomFloat(0, 360),
    grungeScale: rs.randomFloat(1.6, 1.8),
    grungeOffsetX: rs.randomFloat(0, 1),
    grungeOffsetY: rs.randomFloat(0, 1),
    grungeRot: rs.randomFloat(0, 360),
  };
  const extra: Record<string, number[]> = {};
  for (const roll of def.extraRolls ?? []) extra[roll.name] = roll.bounds.map(([lo, hi]) => rs.randomFloat(lo, hi));
  return { ...sv, extra };
}

// ---- A glove finish's rolls (see gloveRolls in gloveCompositeModern.ts) --------
/** One RANDOM_ROLL entry: a loose variable and the range each component is
 *  drawn from (one for `.x`, two for `.xy`). */
export interface GloveRoll {
  name: string;
  bounds: [number, number][];
}

/** The values a pattern rolls, by variable name, drawn in the finish's order. */
export function gloveRolled(def: { rolls: GloveRoll[] }, seed: number): Map<string, number[]> {
  const rs = new UniformRandomStream(seed);
  return new Map(def.rolls.map((r) => [r.name, r.bounds.map(([lo, hi]) => rs.randomFloat(lo, hi))]));
}

/** Does the pattern change anything on this finish at all? */
export function gloveSeedMoves(def: { rolls: GloveRoll[] }): boolean {
  return def.rolls.some((r) => r.bounds.some(([lo, hi]) => lo !== hi));
}

// ---- The pattern scan's read-back grid -------------------------------------------
/**
 * Texel grid the pattern scan reads back at (patternScan.ts), and so the size
 * `ViewerHandle.paintUvWeights` must be asked for. Here, not there: App.vue
 * needs the number to ask the open viewer for weights, and patternScan.ts
 * imports both compositors.
 */
export const SCAN_READ_SIZE = 128;
