// LCrew fork: WEAPON CASE OPENINGS.
//
// Every weapon case in the game, what it holds, and the roll that opens one.
// The data is cs2-lib's (the same economy the rest of the catalog reads), and so
// is the roll itself: `unlockContainer` picks the item and gives it a float in
// that finish's own range, a pattern and a StatTrak flip, the way the game does.
//
// The one thing taken out of its hands is the ODDS. cs2-lib weighs every tier
// 1:5 against the one below, the rare special included, which puts a knife at
// 0.13%. Valve's published figures (Perfect World's 2017 disclosure, still the
// only official ones) have the special at 2:5 of Covert, not 1:5:
//
//   Mil-Spec 79.923  Restricted 15.985  Classified 3.197  Covert 0.639  ★ 0.256
//
// Weights 1 : 0.2 : 0.04 : 0.008 : 0.0032 reproduce those to the third decimal,
// so that is what computeOdds hands back, generalised to whatever tiers a case
// actually has (some older ones start lower than Mil-Spec).
//
// The roll happens HERE, on the server, rather than in the page: the page only
// learns what it won once it has asked, the way the game's own client does.
import { CS2ContainerType, CS2Economy } from "@ianlucas/cs2-lib";
import { paintedListing, type CatalogSkin } from "./catalog.ts";

type Item = ReturnType<typeof CS2Economy.getById>;

/** One case on the shelf. Small: the grid needs a picture and a name. */
export interface CaseSummary {
  id: number;
  /** The item definition index: the key the extraction's case manifest uses. */
  def: number | null;
  name: string;
  image: string | null;
  rarity: string;
  /** How many finishes it holds, not counting the rare special pool. */
  count: number;
  /** Has a ★ Rare Special Item (a knife or gloves pool). */
  special: boolean;
  /** The key it takes, when it takes one. */
  key: { id: number; name: string; image: string | null } | null;
}

export interface CaseTier {
  /** cs2-lib's rarity name — "rare" (Mil-Spec) … "ancient" (Covert), or "special". */
  rarity: string;
  /** Chance of landing in this tier, 0..1. */
  chance: number;
  items: CatalogSkin[];
}

export interface CaseDetail extends CaseSummary {
  /** Lowest tier first, rising toward the rare special pool, which is last —
   *  the order the game lists a case's contents in. */
  tiers: CaseTier[];
  /** Chance that a StatTrak-able drop comes out StatTrak, 0..1. */
  statTrakChance: number;
}

export interface CaseRoll {
  itemId: number;
  rarity: string;
  special: boolean;
  wear: number | null;
  seed: number | null;
  statTrak: boolean;
}

/** Valve's weights, tier by tier: see the header. */
export function valveOdds(rarities: string[]): number[] {
  const out: number[] = [];
  let w = 1;
  rarities.forEach((r, i) => {
    if (r === "special") {
      out.push((i === 0 ? 1 : out[i - 1]) * 0.4);
      return;
    }
    out.push(w);
    w /= 5;
  });
  return out;
}

const isWeaponCase = (i: Item) =>
  i.type === "case" && i.containerType === CS2ContainerType.WeaponCase && (i.contentIds?.length ?? 0) > 0;

function keyOf(c: Item): CaseSummary["key"] {
  const id = c.keyIds?.[0];
  if (id === undefined) return null;
  try {
    const k = CS2Economy.getById(id);
    return { id: k.id, name: k.name.replace(/^Key \| /, ""), image: k.imagePath ?? null };
  } catch {
    return null;
  }
}

function summary(c: Item): CaseSummary {
  return {
    id: c.id,
    def: c.definitionIndex ?? null,
    // cs2-lib's English names carry the inventory's "Container | " prefix.
    name: c.name.replace(/^Container \| /, ""),
    image: c.imagePath ?? null,
    rarity: c.rarityColor as string,
    count: c.contentIds?.length ?? 0,
    special: (c.specialIds?.length ?? 0) > 0,
    key: keyOf(c),
  };
}

let shelf: CaseSummary[] | null = null;

/** Every weapon case, newest first (definition index is release order). */
export function listCases(): CaseSummary[] {
  shelf ??= CS2Economy.itemsAsArray
    .filter(isWeaponCase)
    .map(summary)
    .sort((a, b) => (b.def ?? 0) - (a.def ?? 0));
  return shelf;
}

function weaponCase(id: number): Item | null {
  try {
    const c = CS2Economy.getById(id);
    return isWeaponCase(c) ? c : null;
  } catch {
    return null;
  }
}

/** One case's contents by tier, with each tier's chance. */
export function getCase(id: number): CaseDetail | null {
  const c = weaponCase(id);
  if (!c) return null;
  const odds = c.listUnlockableItems({ computeOdds: valveOdds });
  const tiers = new Map<string, CaseTier>();
  for (const u of odds) {
    let t = tiers.get(u.rarity);
    if (!t) {
      t = { rarity: u.rarity, chance: 0, items: [] };
      tiers.set(u.rarity, t);
    }
    t.chance += u.chance;
    try {
      t.items.push(paintedListing(CS2Economy.getById(u.id)));
    } catch {
      // An id cs2-lib lists but cannot resolve: leave it off the list.
    }
  }
  // listUnlockableItems walks the tiers lowest first, which is the game's
  // order too; the rare special goes after everything.
  const ordered = [...tiers.values()];
  const special = ordered.findIndex((t) => t.rarity === "special");
  if (special >= 0) ordered.push(...ordered.splice(special, 1));
  const st = odds.find((u) => u.statTrakChance > 0)?.statTrakChance ?? 0;
  return { ...summary(c), tiers: ordered, statTrakChance: st };
}

/** Open one: the item, its float, pattern and StatTrak. Null for an unknown case. */
export function rollCase(id: number): CaseRoll | null {
  const c = weaponCase(id);
  if (!c) return null;
  const u = c.unlockContainer({ computeOdds: valveOdds });
  return {
    itemId: u.id,
    rarity: u.rarity,
    special: u.special,
    wear: u.attributes.wear ?? null,
    seed: u.attributes.seed ?? null,
    statTrak: u.attributes.statTrak !== undefined,
  };
}
