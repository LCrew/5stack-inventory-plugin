// The client half of infinite scrolling — pairs 1:1 with InfiniteSentinel.vue,
// which calls `grow` when the end of the list comes into view.
//
// The catalog lists behind these grids are big (2.2k graffiti, 578 knives, and
// an inventory can be thousands of items) and every tile is a card with
// artwork, so committing the whole list to the DOM at once is what actually
// made these screens feel capped. The window grows a page at a time; nothing is
// ever unreachable.
import { computed, ref, watch, type ComputedRef } from "vue";

/** How many more items each scroll-triggered growth adds. */
export const WINDOW_STEP = 60;

/**
 * How many mount on the FIRST paint of a new list, and the cutoff for the
 * entrance cascade — see `invCellDelay` (grids) and `sheetCellClass` (sheet).
 *
 * Smaller than the growth step, which is the point. Every list change replaces
 * the cards rather than moving them (see invFilterSig), so the whole window is
 * created in one synchronous task — and at 60 image-bearing cards that task is
 * long enough to eat the frames the tab indicator and the cards' own entrance
 * need, which reads as both of them stalling. Roughly a viewport's worth mounts
 * up front and the sentinel tops the rest up over later frames, where there is
 * nothing to compete with.
 */
export const WINDOW_FIRST = 24;

/**
 * The growth step for a grid that is SCROLLED rather than paged through: the
 * inventory. Everything a growth mounts is created, styled and laid out in one
 * frame, so the step sets how long that frame is. On a 600-item inventory, per
 * growth: 60 tiles was 40-58 ms in Chrome and 110-130 ms in headless WebKit;
 * 24 is 18-29 ms and 50-60 ms.
 *
 * Not smaller. WebKit pays a fixed ~35 ms of rendering for ANY growth on top
 * of the script (6, 12 and 24 tiles measured 46, 47 and 55 ms a growth), so
 * below this the hitches get no shorter, only more frequent.
 *
 * It keeps up on its own: the sentinel fires 500px ahead of the fold and
 * re-arms after every growth, so while the end of the list is still in range
 * the grid simply grows again on the next frame.
 */
export const WINDOW_STEP_SMOOTH = 24;

/** Two growths closer together than this mean the scroll is outrunning the
 *  window (a hard flick, a scrollbar drag to the end). Steady scrolling at
 *  3600 px/s asks for a growth every ~230 ms; a growth frame that is itself
 *  slow (100 ms in WebKit) still has to count as back-to-back. */
const CATCH_UP_MS = 150;

/**
 * `reset` is a getter over the FILTER inputs, not the list itself. Watching the
 * list would send you back to the top of the grid every time anything mutated it
 * — a render landing, an equip re-sorting — while changing a filter genuinely
 * should start over at page one.
 *
 * `step` below WINDOW_STEP turns on catch-up: while growths keep arriving
 * closer together than CATCH_UP_MS the step doubles each time, up to
 * WINDOW_STEP, and drops back the moment the window is ahead again. Steady
 * scrolling does not trip it; dragging the scrollbar to the bottom of a big
 * inventory reaches the end about as fast as it did with the fixed big step.
 */
export function useRenderWindow<T>(
  source: ComputedRef<T[]>,
  reset: () => unknown,
  step = WINDOW_STEP,
  first = WINDOW_FIRST,
) {
  const shown = ref(first);
  let lastGrow = -Infinity;
  let nextStep = step;
  watch(reset, () => {
    shown.value = first;
    nextStep = step;
  });
  return {
    items: computed(() => (shown.value >= source.value.length ? source.value : source.value.slice(0, shown.value))),
    done: computed(() => shown.value >= source.value.length),
    grow: () => {
      const now = performance.now();
      nextStep = now - lastGrow < CATCH_UP_MS ? Math.min(Math.max(WINDOW_STEP, step), nextStep * 2) : step;
      lastGrow = now;
      shown.value += nextStep;
    },
    /** Mount at least the first `n` — for a jump to something further down. */
    reveal: (n: number) => {
      if (shown.value < n) shown.value = n;
    },
  };
}
