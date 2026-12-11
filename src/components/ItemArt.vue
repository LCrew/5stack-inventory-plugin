<script setup lang="ts">
// THE one way an item's picture renders. Crafted instances show their baked
// true render (3D snapshot incl. paint, wear, seed, stickers, charm); when
// the bake doesn't exist yet the catalog art shows immediately and a bake is
// queued in the background (App provides the canonical helpers — no view
// gets to invent its own fallback chain, that's how the tiles drifted apart).
// Catalogue items share App's stored-card/model fallback where available.
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import type { InventoryItem, Skin } from "../api";
import { cardWidthFor, cardWidthRank, isStoredCardUrl, observeCardBox, sizedCardUrl } from "../cardSize";

const props = defineProps<{
  inst?: InventoryItem | null;
  image?: string | null;
  /** Catalogue items can use App's shared stored-card/model fallback. */
  catalog?: Skin | null;
}>();

const art = inject<{
  renderSrc: (i: InventoryItem) => string;
  onRenderError: (e: Event, i: InventoryItem) => void;
} | null>("itemArt", null);

const catalogArt = inject<{
  src: (item: Skin) => string | undefined;
  onError: (e: Event, item: Skin) => void;
} | null>("catalogArt", null);

/** The picture's own URL: what every caller and the fallback chain know it as. */
const base = computed(() => {
  if (props.inst && art) return art.renderSrc(props.inst);
  if (props.catalog && catalogArt) return catalogArt.src(props.catalog);
  return props.image ?? undefined;
});
const storedCard = computed(() => isStoredCardUrl(base.value));

// A card stored on the server is asked for at the width of the box it is drawn
// in (`?w=`, see src/cardSize.ts for why this is a measured `src` and not a
// srcset). Null until the box has been measured, and the <img> has no src until
// then: ResizeObserver reports after layout and before paint, so that is the
// same frame, and a lazy image does not start before layout anyway. 0 is the
// stored card itself.
const width = ref<number | null>(null);
const imgEl = ref<HTMLImageElement | null>(null);
// After a failed load the picture is whatever the error path put there (the
// catalog art, then the fresh bake). A box that grows must not swap that for
// another request for the same missing card.
let failedFor: string | undefined;

const src = computed(() => {
  const url = base.value;
  if (!url || !storedCard.value) return url;
  return width.value === null ? undefined : sizedCardUrl(url, width.value);
});

function measured(cssWidth: number) {
  // A box with no width says nothing yet (not laid out, or collapsed around
  // a picture that has no src); see the fallback in `watchBox`.
  if (!(cssWidth > 0)) return;
  const w = cardWidthFor(cssWidth, window.devicePixelRatio || 1);
  if (width.value === null) {
    width.value = w;
    return;
  }
  // Only ever up: a narrower copy than the one on screen is a second download
  // of a picture that is already there.
  if (failedFor === base.value || cardWidthRank(w) <= cardWidthRank(width.value)) return;
  width.value = w;
}

// Watched while the picture is a stored card (it can become one, or stop being
// one: a bake in this tab swaps in its object URL).
let unwatch: (() => void) | null = null;
let settle = 0;
function watchBox(box: Element | null) {
  unwatch?.();
  unwatch = null;
  cancelAnimationFrame(settle);
  if (!box) return;
  unwatch = observeCardBox(box, measured);
  // A box that stays at no width never reports (ResizeObserver only reports a
  // size it has not reported before, starting from none): one that is laid out
  // but shrink-wraps this picture. That gets the stored card, as before. One
  // that is not laid out at all (display: none) is left to report when it is.
  settle = requestAnimationFrame(() => {
    settle = requestAnimationFrame(() => {
      if (width.value === null && box.isConnected && box.getClientRects().length && !box.clientWidth) width.value = 0;
    });
  });
}
watch(
  () => (storedCard.value ? imgEl.value?.parentElement ?? null : null),
  (box, was) => {
    if (box !== was) watchBox(box);
  },
  { flush: "post" },
);
onBeforeUnmount(() => watchBox(null));

// A failed image is hidden, and that inline style belongs to the ELEMENT, not
// to the URL that failed — Vue keeps the same <img> when `src` changes. So a
// cell whose catalog path 404'd stayed invisible after it was handed working
// art (a visitor's pet, swapped to its catalog card). Whatever loads is shown.
function onLoad(e: Event) {
  (e.target as HTMLImageElement).style.visibility = "";
}
function onError(e: Event) {
  // A copy fails exactly when its card does (the server answers a copy it
  // cannot make with the card itself), so this is the card's own error path.
  if (storedCard.value) failedFor = base.value;
  if (props.inst && art) {
    art.onRenderError(e, props.inst);
  } else if (props.catalog && catalogArt) {
    catalogArt.onError(e, props.catalog);
  } else {
    // Catalog art 404 — blank beats a broken-image glyph.
    (e.target as HTMLImageElement).style.visibility = "hidden";
  }
}
</script>

<template>
  <!-- decoding="async": this is the art in every card of every long grid, so a
       fast scroll decodes dozens at once. Synchronous decode does that on the
       main thread, inside the scroll frames.
       draggable="false": the cards this sits in are the things you drag (a
       loadout cell to reorder, a picker tile to equip). An <img> is draggable
       by default, so grabbing the picture dragged the bare picture instead of
       the card, and in Spotlight the swap preview then replaced that <img>
       mid-drag, which loses `dragend` (Chrome and WebKit both): the grid stayed
       stuck in its dashed, half-faded drag state.
       data-card-art: where a list finds the size its pictures are drawn at,
       to warm the right copies before it shows them (cardBoxWidthIn). -->
  <img
    v-if="base"
    ref="imgEl"
    :src="src"
    alt=""
    data-card-art
    draggable="false"
    loading="lazy"
    decoding="async"
    @load="onLoad"
    @error="onError"
  />
</template>
