<script setup lang="ts">
/**
 * A zero-height marker that fires `hit` when it scrolls into view — the bottom
 * of an infinitely scrolling list.
 *
 * Two details make it work where a naive IntersectionObserver doesn't:
 *
 * ROOT. Every grid in this app scrolls inside its own `overflow-y-auto` panel,
 * not the page, so an observer against the viewport would report the sentinel as
 * visible the moment the panel is on screen — the whole list would load at once.
 * The nearest scrollable ancestor is found at mount and used as the root.
 *
 * RE-ARM. IntersectionObserver reports TRANSITIONS. Append a page and the
 * sentinel is very often still on screen (the new rows may not even fill the
 * viewport), so no second callback ever comes and the list stalls one page in.
 * `count` is the parent's current item count: when it changes we re-observe,
 * which delivers a fresh observation of the current state. That makes growth the
 * only thing that can re-trigger a load, so this can't spin — a parent that
 * stops growing simply stops being asked.
 */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { scrollRoot } from "../dom";

const props = withDefaults(
  defineProps<{
    /** Items currently rendered. Changing it re-arms the observer. */
    count: number;
    /** Nothing left to load — stop firing. */
    done?: boolean;
    /** How far ahead of the fold to fire. */
    rootMargin?: string;
    /**
     * A second, much longer look-ahead that is only acted on while the list is
     * AT REST. Growing costs a frame or more of main thread however small the
     * step, so the cheapest growth is one that happens while nobody is
     * scrolling: with this set, a pause tops the list up this far past the
     * fold, and the scroll that follows runs over cards that are already
     * there. `rootMargin` stays the floor for a scroll that outruns it.
     */
    idleMargin?: string;
  }>(),
  { done: false, rootMargin: "500px", idleMargin: "" },
);
const emit = defineEmits<{ hit: [] }>();

const el = ref<HTMLElement | null>(null);
let io: IntersectionObserver | null = null;

let idleIo: IntersectionObserver | null = null;
let root: HTMLElement | null = null;

// "At rest" is no scroll event for this long. Not requestIdleCallback: Safari
// has none, and idle CPU is not the test anyway — a scroll in flight is.
// Longer than useRenderWindow's CATCH_UP_MS, so a top-up at rest is never
// mistaken for a scroll outrunning the window.
const REST_MS = 200;
let lastScroll = 0;
let restTimer: ReturnType<typeof setTimeout> | undefined;
let idleWanted = false;
const onRootScroll = () => (lastScroll = Math.max(lastScroll, performance.now()));
// A list that has just been REPLACED (mounted, or filtered: the count drops) is
// playing its entrance cascade. Topping up under it would take frames from the
// one moment the grid is animating, so that counts as not-at-rest for a while.
const SETTLE_MS = 700;
const holdOff = () => (lastScroll = performance.now() + SETTLE_MS - REST_MS);
function hitWhenAtRest() {
  restTimer = undefined;
  if (!idleWanted || props.done) return;
  const wait = REST_MS - (performance.now() - lastScroll);
  if (wait > 0) restTimer = setTimeout(hitWhenAtRest, wait);
  else emit("hit");
}

function rearm() {
  const node = el.value;
  if (!io || !node || props.done) return;
  io.unobserve(node);
  io.observe(node);
  idleIo?.unobserve(node);
  idleIo?.observe(node);
}

onMounted(() => {
  const node = el.value;
  if (!node) return;
  io = new IntersectionObserver(
    (entries) => {
      if (props.done) return;
      if (entries.some((entry) => entry.isIntersecting)) emit("hit");
    },
    { root: (root = scrollRoot(node)), rootMargin: props.rootMargin },
  );
  io.observe(node);
  if (!props.idleMargin) return;
  holdOff();
  root?.addEventListener("scroll", onRootScroll, { passive: true });
  idleIo = new IntersectionObserver(
    (entries) => {
      // The LAST entry is the current state; a queue of them is history.
      idleWanted = !!entries[entries.length - 1]?.isIntersecting;
      if (idleWanted && restTimer === undefined) restTimer = setTimeout(hitWhenAtRest, REST_MS);
    },
    { root, rootMargin: props.idleMargin },
  );
  idleIo.observe(node);
});

// `nextTick` so the appended rows are in the DOM before we re-measure —
// re-observing against the pre-append layout would just fire again immediately.
watch(
  () => [props.count, props.done] as const,
  ([count], [was]) => {
    if (count < was) holdOff();
    void nextTick(rearm);
  },
);

onBeforeUnmount(() => {
  io?.disconnect();
  idleIo?.disconnect();
  clearTimeout(restTimer);
  root?.removeEventListener("scroll", onRootScroll);
});
</script>

<template>
  <!-- col-span-full: every list this sits in is a grid, and a bare div would
       otherwise take a cell and leave a gap in the last row. -->
  <div ref="el" class="col-span-full h-px w-full" aria-hidden="true"></div>
</template>
