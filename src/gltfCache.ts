// The parsed-glTF cache: who is using each parse, what it costs on the GPU, and
// when it is freed.
//
// It was a 12-entry LRU that dropped its oldest reference and left the rest to
// the garbage collector. A parse is mostly textures — a knife is ~80MB of them
// on the GPU, a rifle with a 4096 normal map more — and the collector has no
// idea a 200-byte Texture object is holding 85MB of video memory, so evicted
// parses stayed resident for as long as it pleased. Fifteen different items in
// the editor left ~1GB of model textures live; on a phone that reloads the tab.
//
// Disposing on eviction was not done because nothing knew whether a parse was
// still on screen: a viewer clones the cached scene, and the clone shares the
// parse's geometries, materials and textures. So this module adds the two
// things that makes it safe:
//
//  1. A LEASE per user. Every viewer (and case stage) that builds from a parse
//     holds it until it is disposed. A parse somebody holds is never freed and
//     never leaves the cache, so a second viewer of the same model always
//     shares it instead of parsing a duplicate.
//
//  2. An OWNERSHIP list, taken the moment the parse resolves and before any
//     viewer has seen it: the textures and geometries the loader itself made.
//     Freeing a parse disposes exactly those. It does NOT walk the materials
//     again at that point, because by then they are not pristine: the glove
//     path writes its composite's render targets straight onto the shared
//     materials, and those belong to the composite, which frees them itself.
//     Materials are not disposed at all — they hold no GPU memory of their own,
//     and disposing one drops its compiled program, which the next open of the
//     same weapon would then have to link again.
//
// Everything else that looks like it shares a parse does not, and was checked:
// posed geometry (posedCache) is a clone with its own buffers; paint, glove and
// agent-patch composites render into their own targets and are released by the
// viewer; sticker, charm and decal textures come from their own loaders;
// src/prefetch.ts holds bytes, never textures.
//
// The cache is bounded by BYTES as well as by count, since count says little:
// twelve knives and twelve rifles differ by a gigabyte.
import { textureBytes } from "./textureBudget";

type Texture = import("three").Texture;
type BufferGeometry = import("three").BufferGeometry;
type Object3D = import("three").Object3D;

interface Parse {
  scene: Object3D;
  scenes?: Object3D[];
}

interface Entry<T> {
  promise: Promise<T>;
  /** Leases outstanding. */
  refs: number;
  /** Estimated GPU bytes of `owned`; 0 until the parse resolves. */
  bytes: number;
  owned: { textures: Texture[]; geometries: BufferGeometry[] } | null;
  /** Told when the parse is freed. */
  onFree?: () => void;
}

/**
 * The leases one viewer holds. `release` gives them all back, once; a lease
 * taken after that (a load that was still in flight when the viewer was
 * disposed) is given back at once.
 */
export interface ParseHold {
  add(release: () => void): void;
  release(): void;
}

export function parseHold(): ParseHold {
  let held: Array<() => void> | null = [];
  return {
    add(release) {
      if (held) held.push(release);
      else release();
    },
    release() {
      const list = held;
      held = null;
      for (const r of list ?? []) r();
    },
  };
}

/** What a parse itself created, read off its scenes while they are pristine. */
function ownedBy(parse: Parse): { textures: Texture[]; geometries: BufferGeometry[] } {
  const textures = new Set<Texture>();
  const geometries = new Set<BufferGeometry>();
  for (const scene of parse.scenes?.length ? parse.scenes : [parse.scene]) {
    scene?.traverse((o) => {
      const mesh = o as import("three").Mesh;
      if (mesh.geometry) geometries.add(mesh.geometry);
      const mats = mesh.material;
      for (const m of Array.isArray(mats) ? mats : mats ? [mats] : []) {
        const rec = m as unknown as Record<string, unknown>;
        for (const k of Object.keys(rec)) {
          const v = rec[k] as Texture | null;
          if (v && v.isTexture) textures.add(v);
        }
      }
    });
  }
  return { textures: [...textures], geometries: [...geometries] };
}

export class ParseCache<T extends Parse> {
  private entries = new Map<string, Entry<T>>();
  private maxEntries: number;
  private budget: number;

  constructor(maxEntries: number, budgetBytes: number) {
    this.maxEntries = maxEntries;
    this.budget = budgetBytes;
  }

  /**
   * The parse for `key`, made by `make` on a miss, held by `hold` until that is
   * released. The lease is taken before this returns, not when the parse
   * resolves, so nothing can free the parse in between. `onFree` (the first
   * caller's) runs when the parse is freed.
   */
  lease(key: string, make: () => Promise<T>, hold: ParseHold, onFree?: () => void): Promise<T> {
    let entry = this.entries.get(key);
    if (entry) {
      // Refresh LRU order.
      this.entries.delete(key);
      this.entries.set(key, entry);
    } else {
      const made: Entry<T> = { promise: make(), refs: 0, bytes: 0, owned: null, onFree };
      entry = made;
      this.entries.set(key, made);
      made.promise.then(
        (parse) => {
          made.owned = ownedBy(parse);
          // Textures cloned from one image share its Source, and the GPU copy.
          const sources = new Set<unknown>();
          for (const t of made.owned.textures) {
            if (sources.has(t.source)) continue;
            sources.add(t.source);
            made.bytes += textureBytes(t);
          }
          this.settle();
        },
        // A rejected parse must not sit in the cache poisoning every later mount.
        () => {
          if (this.entries.get(key) === made) this.entries.delete(key);
        },
      );
    }
    const leased = entry;
    leased.refs++;
    let given = false;
    hold.add(() => {
      if (given) return;
      given = true;
      leased.refs--;
      this.settle();
    });
    this.settle();
    return leased.promise;
  }

  /** Free every parse nobody holds, the most recent one too — for a phone
   *  about to need its memory for something else (a case opening). */
  trimIdle(): void {
    for (const [key, e] of [...this.entries]) {
      if (e.refs > 0 || !e.owned) continue;
      this.entries.delete(key);
      free(e.owned);
      e.owned = null;
      e.onFree?.();
    }
  }

  /** Whether a parse for `key` is cached (resolved or still parsing). */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Estimated GPU bytes of every parse held, in use or not. For diagnostics. */
  bytes(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.bytes;
    return n;
  }

  /**
   * Free least-recently-used parses nobody holds until the cache is within its
   * count and its byte budget. The most recent parse always stays, whatever it
   * weighs, so closing a viewer and reopening the same item is instant.
   */
  private settle(): void {
    let total = this.bytes();
    if (this.entries.size <= this.maxEntries && total <= this.budget) return;
    const keys = [...this.entries.keys()];
    const newest = keys[keys.length - 1];
    for (const key of keys) {
      if (this.entries.size <= this.maxEntries && total <= this.budget) return;
      const e = this.entries.get(key)!;
      // In use, still parsing (its lease is about to be used), or the one to keep.
      if (e.refs > 0 || !e.owned || key === newest) continue;
      this.entries.delete(key);
      total -= e.bytes;
      free(e.owned);
      e.owned = null;
      e.onFree?.();
    }
  }
}

function free(owned: { textures: Texture[]; geometries: BufferGeometry[] }): void {
  for (const g of owned.geometries) g.dispose();
  for (const t of owned.textures) t.dispose();
  // The decoded pixels too. three keeps each texture's image so it can upload
  // again after a dispose; here nothing ever will, and a 4096 ImageBitmap is
  // 64MB that the collector is in no hurry to take back. The image is unhooked
  // from its Source first, so if something did still draw with one of these
  // textures three would skip the upload (and say so) rather than throw on a
  // closed bitmap.
  for (const t of owned.textures) {
    const source = t.source as { data: unknown } | undefined;
    const img = source?.data as { close?: () => void } | null | undefined;
    if (!source || !img) continue;
    source.data = null;
    try {
      img.close?.();
    } catch {
      /* not a bitmap, or already closed */
    }
  }
}
