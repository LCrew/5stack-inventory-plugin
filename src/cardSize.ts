// Stored cards at the size they are drawn.
//
// A card on the server (GET /api/renders/<key>) is as wide as the 3D crop it
// was baked from, 1000-1800px, and a grid draws it 60-330 CSS pixels wide. The
// backend also serves it at a few fixed widths (`?w=`, CARD_WIDTHS and
// readCardAt in backend/src/cardStore.ts), and ItemArt asks for the narrowest
// one that covers its box at the screen's pixel ratio.
//
// WHY NOT srcset. The width descriptors in a srcset have to be the files' real
// widths, because the browser divides by them to get the picture's intrinsic
// size, and that is what lays out an <img> under `max-w-full max-h-full`, the
// way nearly every card is drawn. A card's real width is not known here (each
// is cropped to its own model), and a card narrower than the copy asked for is
// served as it is: a 255px charm offered as `384w` in a 160px box lays out at
// 106px instead of filling it. A plain `src` chosen from the box keeps the
// intrinsic size the file's own, which is never smaller than the box, so the
// picture fills exactly what it filled before.
//
// The key, renderUrlFor and renderKeyFor are untouched: uploads and the "is it
// baked?" probe keep using the card's own URL.

/** The widths the backend makes, narrowest first. Must match CARD_WIDTHS in
 *  backend/src/cardStore.ts (tools/card-size-check.ts). */
export const CARD_WIDTHS: readonly number[] = [256, 384, 512, 768];

/** A card the server stores, the only kind of URL that takes `?w=`: not an
 *  object URL of a bake made in this tab, not catalog art under /images. */
export function isStoredCardUrl(url: string | null | undefined): boolean {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return false;
  return /\/api\/renders\/[\w.-]+\.(png|webp)$/.test(url.split(/[?#]/, 1)[0]);
}

/**
 * The copy to ask for, for a card drawn in a box `cssWidth` CSS pixels wide at
 * pixel ratio `dpr`: the narrowest width that covers it, or 0 for the stored
 * card itself (a box wider than every copy, or one with no width).
 */
export function cardWidthFor(cssWidth: number, dpr: number): number {
  if (!(cssWidth > 0)) return 0;
  const need = Math.ceil(cssWidth * (dpr > 0 ? dpr : 1));
  return CARD_WIDTHS.find((w) => w >= need) ?? 0;
}

/** Order for "only ever up": the stored card (0) is the widest of all. */
export const cardWidthRank = (width: number) => (width === 0 ? Infinity : width);

/** `url` without its `w`: the stored card itself. Anything else is returned as
 *  it is, so another URL's own `w=` is never touched. */
export function unsizedCardUrl(url: string): string {
  if (!isStoredCardUrl(url)) return url;
  return url.replace(/([?&])w=\d+(&|$)/, (_m, lead: string, tail: string) => (tail ? lead : ""));
}

/**
 * `url` asking for the copy `width` pixels wide, after whatever query it has
 * (`?t=<bake stamp>&w=384`). Unchanged for width 0 and for any URL that is not
 * a stored card.
 */
export function sizedCardUrl(url: string, width: number): string {
  if (!width || !isStoredCardUrl(url)) return url;
  const bare = unsizedCardUrl(url);
  return `${bare}${bare.includes("?") ? "&" : "?"}w=${width}`;
}

/**
 * The CSS width card pictures are drawn at under `root`: the box of the first
 * card picture there (ItemArt's <img>, or a deck's face, both marked
 * `data-card-art`), 0 when there is none. For warming a list's pictures before
 * it is shown: the tiles about to appear are the size of the ones on screen.
 */
export function cardBoxWidthIn(root: ParentNode | null | undefined): number {
  const img = root?.querySelector?.("[data-card-art]");
  return img?.parentElement?.clientWidth ?? 0;
}

/** The URL a list's picture will be asked for, for warming it ahead: see
 *  cardBoxWidthIn. */
export function cardUrlForBoxIn(url: string, root: ParentNode | null | undefined): string {
  return sizedCardUrl(url, cardWidthFor(cardBoxWidthIn(root), globalThis.devicePixelRatio || 1));
}

// ---- one ResizeObserver for every card box ----------------------------------
// A grid is hundreds of boxes; one observer reports them all after layout, in
// one callback, with no layout read of its own.

type Watch = { listeners: Set<(cssWidth: number) => void>; last: number | null };
const watched = new Map<Element, Watch>();
let observer: ResizeObserver | null = null;

/**
 * Call `listener` with `box`'s content width now (if it has been measured) and
 * whenever it changes. Returns the unsubscribe. Without ResizeObserver it is
 * told 0 once, which asks for the stored card.
 */
export function observeCardBox(box: Element, listener: (cssWidth: number) => void): () => void {
  if (typeof ResizeObserver === "undefined") {
    listener(0);
    return () => {};
  }
  observer ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const w = watched.get(entry.target);
      if (!w) continue;
      w.last = entry.contentRect.width;
      for (const fn of [...w.listeners]) fn(w.last);
    }
  });
  let w = watched.get(box);
  if (!w) {
    w = { listeners: new Set(), last: null };
    watched.set(box, w);
    observer.observe(box);
  } else if (w.last !== null) {
    listener(w.last);
  }
  w.listeners.add(listener);
  const mine = w;
  return () => {
    mine.listeners.delete(listener);
    if (!mine.listeners.size && watched.get(box) === mine) {
      watched.delete(box);
      observer?.unobserve(box);
    }
  };
}
