// A byte budget for textures that are only INPUTS to something else.
//
// The paint and glove compositors read a dozen source textures per finish,
// render two or three targets from them, and never sample the sources again
// unless the same weapon is recomposited (a wear or pattern drag, another skin
// of the same gun). Their caches were plain Maps that lived for the session:
// every weapon ever opened left its masks, AO, pattern and position map on the
// GPU. Measured over 15 different items in the editor, that was the larger
// half of 2.3GB of live textures, and on a phone it is what reloads the tab.
//
// So: the same promise cache, least-recently-used first, with the GPU copy
// disposed once the total passes a budget.
//
// WHY THIS IS SAFE WITHOUT A REFERENCE COUNT. texture.dispose() frees the GL
// object and nothing else — three keeps the Texture and its image, and uploads
// it again the next time something samples it. A texture evicted while a
// composite still holds it therefore costs that composite one re-upload; it
// cannot render wrong. What a count would add is avoiding that re-upload, and
// `begin`/`trim` do that for the case that matters: nothing a composite
// touched since it began is evicted when it ends, so a wear drag — the same
// inputs, composite after composite — never re-uploads. The budget is what may
// stay resident BESIDES that (one projected 4096 finish reads ~550MB on its own).
type Texture = import("three").Texture;

// three's FloatType / HalfFloatType, spelled out so this module needs no three import.
const FLOAT = 1015;
const HALF_FLOAT = 1016;

/** Estimated GPU bytes for a texture: level 0, plus the mip chain if it has one. */
export function textureBytes(t: Texture | null | undefined): number {
  const img = t?.image as { width?: number; height?: number } | null | undefined;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!t || !w || !h) return 0;
  const texel = t.type === FLOAT ? 16 : t.type === HALF_FLOAT ? 8 : 4;
  return Math.round(w * h * texel * (t.generateMipmaps ? 4 / 3 : 1));
}

interface Entry {
  promise: Promise<Texture | null>;
  bytes: number;
  /** The `begin()` that last touched it. */
  use: number;
}

const budgets = new Set<TextureLru>();

/** Promise cache of input textures, disposed least-recently-used first past `budget` bytes. */
export class TextureLru {
  private entries = new Map<string, Entry>();
  private total = 0;
  private use = 0;
  private budget: number;
  private onDrop: ((key: string) => void) | undefined;

  /** `onDrop` hears every key that leaves the cache, for a caller keeping a
   *  second index of the same textures (the sticker loader's sync map). */
  constructor(budget: number, onDrop?: (key: string) => void) {
    this.budget = budget;
    this.onDrop = onDrop;
    budgets.add(this);
  }

  get(key: string): Promise<Texture | null> | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, e);
    e.use = this.use;
    return e.promise;
  }

  set(key: string, promise: Promise<Texture | null>): void {
    this.drop(key, false);
    const e: Entry = { promise, bytes: 0, use: this.use };
    this.entries.set(key, e);
    const settle = (t: Texture | null) => {
      // Dropped (or replaced) while it loaded: whoever asked still gets the
      // texture, and it is theirs alone — nothing here will dispose it.
      if (this.entries.get(key) !== e) return;
      // A FAILED LOAD IS NOT KEPT. It used to stay as a resolved null, and
      // with no bytes it was also the one thing `trim` never evicts (it reads
      // a zero as "still loading") — so a texture that failed once, on a blip
      // or mid-extraction, failed for the rest of the session, and every
      // composite after drew its fallback. Whoever is already waiting gets the
      // null; the next ask fetches again.
      if (!t) {
        this.drop(key, false);
        return;
      }
      e.bytes = textureBytes(t);
      this.total += e.bytes;
    };
    void promise.then(settle, () => settle(null));
  }

  /** Forget an entry without freeing its texture's GPU copy. */
  delete(key: string): void {
    this.drop(key, false);
  }

  /** A snapshot of the keys and promises held, oldest first. */
  list(): [string, Promise<Texture | null>][] {
    return [...this.entries].map(([k, e]) => [k, e.promise]);
  }

  /** Estimated bytes held on the GPU right now. */
  bytes(): number {
    return this.total;
  }

  /** Mark the start of a piece of work. Hand the result to `trim` when it ends. */
  begin(): number {
    return ++this.use;
  }

  /**
   * Dispose least-recently-used textures until what is left, besides the
   * textures touched since `since` (a `begin()` result), fits the budget. The
   * work that just finished can therefore run again without a single upload.
   */
  trim(since = Infinity): void {
    // The budget is for everything ELSE: what the finished work used is kept
    // whole, or the alternation a pattern drag makes (a small proxy composite
    // per tick, the full one at rest, each with its own copies of the weapon's
    // inputs) would evict one set every time it ran the other.
    let spare = 0;
    for (const e of this.entries.values()) if (e.use < since) spare += e.bytes;
    if (spare <= this.budget) return;
    for (const [key, e] of [...this.entries]) {
      if (spare <= this.budget) break;
      // Still loading entries have no bytes yet and are in use by definition.
      if (e.use >= since || !e.bytes) continue;
      spare -= e.bytes;
      this.drop(key, true);
    }
  }

  /** Dispose everything that has loaded. */
  clear(): void {
    for (const [key, e] of [...this.entries]) if (e.bytes) this.drop(key, true);
  }

  private drop(key: string, dispose: boolean): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.entries.delete(key);
    this.total -= e.bytes;
    this.onDrop?.(key);
    if (dispose) void e.promise.then((t) => t?.dispose(), () => {});
  }
}

/** Free every budgeted input texture. For a phone that has gone idle: the next
 *  composite re-reads its inputs from the browser's cache. */
export function releaseInputTextures(): void {
  for (const b of budgets) b.clear();
}

/** Bring every input cache back inside its budget, the last composite's inputs
 *  included. For when the last viewer closes: what `trim` spared was for a
 *  wear or pattern drag in a viewer that is no longer there. */
export function trimInputTextures(): void {
  for (const b of budgets) b.trim();
}

const COARSE_POINTER = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const MB = 1024 * 1024;

/** What a compositor's input cache may keep resident between composites. A
 *  phone keeps only the inputs of the composite it last ran. */
export const inputBudget = (desktopMB: number): number => (COARSE_POINTER ? 0 : desktopMB * MB);
