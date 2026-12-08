// LCrew fork: a Scenery card for a 3D scene no bundled card was shot for.
//
// The deck's cards are pictures (src/assets/scenery/<key>.webp) shot from the
// live viewer for the scenes a preset was written for. A scene the admin had
// extracted later (⚙ → 3D Models → 3D sceneries: Anubis, Dust II, …) has none
// until a build ships one, and its card was a blank gradient (user,
// 2026-12-08). The first time such a scene is up behind an item, the viewer
// shoots the frame into this store (viewer3d.ts captureSceneryCard), and the
// deck shows it from then on. Per browser, in localStorage: a 480×300 WebP is
// ~20 kB.

const PREFIX = "cs2inv.sceneryCard.";
/** The card's size: the bundled cards'. */
export const SCENERY_CARD = { width: 480, height: 300 };

export function sceneryCard(key: string): string | null {
  try {
    return localStorage.getItem(PREFIX + key);
  } catch {
    return null;
  }
}

export function hasSceneryCard(key: string): boolean {
  return sceneryCard(key) !== null;
}

export function saveSceneryCard(key: string, dataUrl: string): void {
  try {
    localStorage.setItem(PREFIX + key, dataUrl);
  } catch {
    /* storage full or off: the card stays a gradient */
  }
}
