<script setup lang="ts">
/**
 * LCrew fork: OPENING ONE CASE, the way CS2 does it.
 *
 * Every number below comes from CS2's own Panorama files
 * (panorama/scripts/popups/popup_capability_decodable.js and its .css/.xml, via
 * SteamDatabase/GameTracking-CS2), not from memory of how it looks:
 *
 *   intro    the case in its scene, the camera easing in (caseStage.ts); a
 *            panel slides up from the bottom (1s ease-in-out) with
 *            "Open and receive one of the following:" and every finish in it.
 *   t=0      Unlock: the panel drops away (0.5s ease-in-out), the camera moves
 *            to its open mark (1.5s) and the lid opens at 0.75s.
 *   t=2.0    The reel. 38 tiles, the winner at index 3, the rest drawn at random
 *            weighted per item by rarity (Mil-Spec 1250, Restricted 250,
 *            Classified 50, Covert 10 — `displayItemWeight`); a ★ item never
 *            appears except as the winner, on a gold card. Two layers scroll
 *            together: small dim blurred tiles (320x224) and, in a window in
 *            the middle, sharp magnified ones (360x270). A 4px #b1af2d bar
 *            marks the centre. The case behind dims and blurs.
 *   t=2.1    The scroll: 6s, cubic-bezier(0.075, 0.82, 0.165, 1), stopping at a
 *            random 10-90% across the winning tile — never dead centre. A
 *            tick plays as each tile passes the marker, read off the reel as
 *            it is drawn (see startTicks) — the game's own fixed 42-step list
 *            (_TickSoundIntervals) ran ahead of and past this reel: 16 ticks
 *            in the first second where 24 tiles fly by, and ticking on to 5s
 *            after the last tile had crossed at ~3.9s (user, 2026-12-04).
 *   t=8.1    The reveal: the popup closes onto the item in 3D, with the reveal
 *            sting for its rarity.
 *
 * A case with no extracted model opens on its picture with the reel 0.1s after
 * the click, as CS2 does for a case it has no model for.
 *
 * The roll is the SERVER's (POST /api/cases/:id/open, which stores the item):
 * the page only learns what it won when the reel needs it, like the game.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Loader2, Volume2, VolumeX, X } from "lucide-vue-next";
import ItemArt from "./ItemArt.vue";
import { fetchCase, openCase, type CaseDetail, type CaseRoll, type CaseSummary, type InventoryItem, type Skin } from "../api";
import {
  caseModelFor,
  caseRareImageFor,
  caseVolume,
  playCaseSound,
  revealSoundFor,
  unlockCaseAudio,
  warmCaseSounds,
} from "../caseAssets";
import { mountCaseStage, type CaseStageHandle } from "../caseStage";
import { useViewerMount } from "../composables/useViewerMount";
import { prefetchView } from "../prefetch";
import { resolveViewerModel } from "../viewerModel";
import { RARITY_META, rarityName, wearTier } from "../itemVisuals";
import { Z } from "../zLayers";

const props = defineProps<{ summary: CaseSummary; compact?: boolean }>();
const emit = defineEmits<{
  (e: "close"): void;
  /** The unboxed item, once it has been revealed (or the popup closed on it). */
  (e: "opened", inst: InventoryItem): void;
  /** For testing: delete what was just unboxed. */
  (e: "discard", inst: InventoryItem): void;
  (e: "notify", message: string, kind: "error" | "success"): void;
}>();

// ---- the case ---------------------------------------------------------------------
const detail = ref<CaseDetail | null>(null);
const loadError = ref<string | null>(null);
type Phase = "intro" | "opening" | "rolling" | "reveal";
const phase = ref<Phase>("intro");

const rootEl = ref<HTMLElement | null>(null);
const stageEl = ref<HTMLElement | null>(null);
let stage: CaseStageHandle | null = null;
/** The case is on screen as its model, not its picture. */
const in3d = ref(false);
const stageReady = ref(false);
/** Unlock is waiting on the case (its list, its model, its room) — not refused. */
const preparing = computed(() => !loadError.value && (!detail.value || !stageReady.value));

const GOLD = "#ffd700";
/** The game's own order: the list starts at the lowest tier and climbs toward
 *  the ★ card at the end. Sorted here too, not just trusted from the server. */
const TIER_ORDER = ["common", "uncommon", "rare", "mythical", "legendary", "ancient", "immortal"];
const tierRank = (r: string) => (r === "special" ? 99 : TIER_ORDER.indexOf(r));
const specialTier = computed(() => detail.value?.tiers.find((t) => t.rarity === "special") ?? null);
const lootTiers = computed(() =>
  (detail.value?.tiers.filter((t) => t.rarity !== "special") ?? []).slice().sort((a, b) => tierRank(a.rarity) - tierRank(b.rarity)),
);
const oddsTiers = computed(() => (detail.value?.tiers ?? []).slice().sort((a, b) => tierRank(a.rarity) - tierRank(b.rarity)));
const showSpecials = ref(false);
/** The case's own "★ Rare Special Item" card, extracted from the game. */
const rareImage = ref<string | null>(null);

/** The tiers' own names, the way the game labels them. */
const TIER_NAME: Record<string, string> = {
  common: "Consumer",
  uncommon: "Industrial",
  rare: "Mil-Spec",
  mythical: "Restricted",
  legendary: "Classified",
  ancient: "Covert",
  immortal: "Contraband",
  special: "★ Rare Special",
};
const TIER_COLOR: Record<string, string> = {
  common: "#b0c3d9",
  uncommon: "#5e98d9",
  rare: "#4b69ff",
  mythical: "#8847ff",
  legendary: "#d32ce6",
  ancient: "#eb4b4b",
  immortal: "#e4ae39",
  special: GOLD,
};
const pct = (p: number) => `${(p * 100).toFixed(p < 0.01 ? 2 : p < 0.1 ? 2 : 1)}%`;

onMounted(async () => {
  void warmCaseSounds();
  void caseRareImageFor(props.summary.def).then((url) => (rareImage.value = url));
  try {
    detail.value = await fetchCase(props.summary.id);
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e);
  }
  await mountStage();
});

// The picture shows while the model loads and stays if it never comes. Unlock
// waits for the stage to settle (model and room up, or given up on) so an
// opening never starts in one mode and finishes in the other.
/** Past caseStage's own wait for the room (ROOM_WAIT_MS, 20s). */
const STAGE_GIVE_UP_MS = 25000;
let stageGen = 0;
async function mountStage() {
  const gen = ++stageGen;
  stage?.dispose();
  stage = null;
  in3d.value = false;
  stageReady.value = false;
  const model = await caseModelFor(props.summary.def);
  if (!model || !stageEl.value) {
    stageReady.value = true;
    return;
  }
  const giveUp = window.setTimeout(() => {
    if (gen === stageGen) stageReady.value = true;
  }, STAGE_GIVE_UP_MS);
  try {
    const h = await mountCaseStage(stageEl.value, model);
    if (gen !== stageGen || phase.value !== "intro" || stageReady.value) {
      h.dispose();
    } else {
      stage = h;
      stage.setInset(lootH.value);
      in3d.value = true;
    }
  } catch {
    // Not on this mount after all, or it would not parse: the picture.
  }
  window.clearTimeout(giveUp);
  if (gen === stageGen) stageReady.value = true;
}

// ---- size ----------------------------------------------------------------------------
// The game draws all of this in 1080p reference pixels; here it scales with the
// pane's height the way Panorama scales with the screen's, so the tiles keep
// the proportion they have in game (a 360px tile is a third of the height).
const paneW = ref(1200);
const paneH = ref(800);
let ro: ResizeObserver | null = null;
onMounted(() => {
  if (!rootEl.value) return;
  // A frame later: the reel's sizes follow from this, and updating inside the
  // observer's own callback is what trips "ResizeObserver loop" in WebKit.
  ro = new ResizeObserver(() =>
    requestAnimationFrame(() => {
      paneW.value = rootEl.value?.clientWidth ?? paneW.value;
      paneH.value = rootEl.value?.clientHeight ?? paneH.value;
    }),
  );
  ro.observe(rootEl.value);
});
const s = computed(() => Math.min(1, Math.max(0.36, Math.min(paneW.value / 1436, paneH.value / 1080))));
/** The contents panel's height: the case is framed in the space above it. */
const lootEl = ref<HTMLElement | null>(null);
const lootH = ref(0);
let lootRo: ResizeObserver | null = null;
onMounted(() => {
  if (!lootEl.value) return;
  lootRo = new ResizeObserver(() => requestAnimationFrame(() => (lootH.value = lootEl.value?.offsetHeight ?? 0)));
  lootRo.observe(lootEl.value);
});
watch([lootH, phase, in3d], () => stage?.setInset(phase.value === "intro" ? lootH.value : 0));
/** The magnifier: a round lens over the middle of the reel, ~2.1 magnified
 *  tiles across (measured off the game's opening), dark inside. */
const lensD = computed(() => 760 * s.value);

// ---- the reel ------------------------------------------------------------------------
interface ReelTile {
  key: string;
  image: string | null;
  rarity: string;
  special: boolean;
}
const N_TILES = 38;
const WIN_INDEX = 3;
/** Per ITEM, by rarity rank — the game's displayItemWeight. */
const DISPLAY_WEIGHT: Record<number, number> = { 1: 30000, 2: 6000, 3: 1250, 4: 250, 5: 50, 6: 10, 7: 10 };

const reel = ref<ReelTile[]>([]);
const reelShown = ref(false);
const scrolling = ref(false);
const slack = ref(0.5);

function fillerPool(): { skin: Skin; weight: number }[] {
  return lootTiers.value.flatMap((t) =>
    t.items.map((skin) => ({ skin, weight: DISPLAY_WEIGHT[RARITY_META[(skin.rarity ?? "").toLowerCase()]?.rank ?? 3] ?? 1250 })),
  );
}

function buildReel(win: Skin | null, roll: CaseRoll) {
  const pool = fillerPool();
  const total = pool.reduce((a, p) => a + p.weight, 0);
  const draw = (): Skin => {
    let r = Math.random() * total;
    for (const p of pool) {
      r -= p.weight;
      if (r <= 0) return p.skin;
    }
    return pool[pool.length - 1].skin;
  };
  const tiles: ReelTile[] = [];
  for (let i = 0; i < N_TILES; i++) {
    if (i === WIN_INDEX) {
      tiles.push(
        roll.special
          ? { key: `w${i}`, image: rareImage.value, rarity: GOLD, special: true }
          : { key: `w${i}`, image: win?.image ?? null, rarity: win?.rarity ?? "#4b69ff", special: false },
      );
    } else {
      const f = draw();
      tiles.push({ key: `f${i}`, image: f.image, rarity: f.rarity ?? "#4b69ff", special: false });
    }
  }
  // Laid out with the game's `flow-children: left`: index 0 at the far right,
  // the scroll starting at the left end and travelling to the winner — the
  // tiles run right to left past the marker.
  reel.value = tiles.reverse();
  // Math.floor(Math.random() * (90 - 10 + 1) + 10) / 100, as the game draws it.
  slack.value = Math.floor(Math.random() * 81 + 10) / 100;
}

/** One layer's geometry: tile width, its margin, and where it scrolls to. */
function layer(tileW: number) {
  const m = 10 * s.value;
  const tw = tileW * s.value;
  const slot = tw + 2 * m;
  const winAt = N_TILES - 1 - WIN_INDEX; // visual position, from the left
  const x = winAt * slot + m + tw * slack.value;
  return { tw, m, end: paneW.value / 2 - x };
}
const small = computed(() => layer(320));
const big = computed(() => layer(360));
const reelTransform = (l: { end: number }) => (scrolling.value ? `translate3d(${l.end}px,0,0)` : "translate3d(0,0,0)");

// ---- open ------------------------------------------------------------------------------
const result = ref<{ item: InventoryItem; roll: CaseRoll; skin: Skin | null } | null>(null);
let emitted = false;
const timers: number[] = [];
const later = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
const sleep = (ms: number) => new Promise<void>((ok) => later(ms, ok));

function skinFor(id: number): Skin | null {
  for (const t of detail.value?.tiers ?? []) {
    const hit = t.items.find((i) => i.id === id);
    if (hit) return hit;
  }
  return null;
}

async function unlock() {
  if (phase.value !== "intro" || !detail.value) return;
  unlockCaseAudio();
  void playCaseSound("unlock");
  phase.value = "opening";
  stage?.open();
  const started = performance.now();
  let res: { item: InventoryItem; roll: CaseRoll };
  try {
    res = await openCase(props.summary.id);
  } catch (e) {
    emit("notify", e instanceof Error ? e.message : String(e), "error");
    phase.value = "intro";
    void mountStage();
    return;
  }
  result.value = { ...res, skin: skinFor(res.roll.itemId) };
  buildReel(result.value.skin, res.roll);
  warmReveal();
  const reelAt = in3d.value ? 2000 : 100;
  await sleep(Math.max(0, reelAt - (performance.now() - started)));
  reelShown.value = true;
  phase.value = "rolling";
  // A phone gives the room's memory back as the reel covers it (a still
  // stands in): the reveal's model builds next, and the two together were
  // what reloaded the tab on an iPhone (user, 2026-12-09).
  stage?.freeze();
  await nextTick();
  await sleep(100);
  scrolling.value = true;
  startTicks();
  later(PREBUILD_BY_MS, () => void buildReveal());
  later(6000, reveal);
}

/**
 * THE TICK, IN STEP WITH THE REEL: every frame, where the magnified track
 * actually is (its computed transform mid-transition, so whatever the browser
 * draws), and a tick each time a gap between tiles has passed the marker.
 * Never more than one per ~28 ms: in the first fraction of a second tiles
 * cross every 15 ms and stacked clicks only turn to mush.
 */
const magTrack = ref<HTMLElement | null>(null);
let tickRaf = 0;
function startTicks() {
  cancelAnimationFrame(tickRaf);
  const el = magTrack.value;
  if (!el) return;
  const { tw, m } = big.value;
  const slot = tw + 2 * m;
  // The track's own x under the marker (the pane's centre) at translate 0.
  const c0 = paneW.value / 2;
  // The winner's slot, from the left (see layer): the reel stops inside it,
  // so crossing into it is the last tick.
  const winSlot = N_TILES - 1 - WIN_INDEX;
  let passed = Math.floor(c0 / slot);
  let lastPlay = -1e9;
  const step = (now: number) => {
    if (!scrolling.value) return;
    const tx = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41;
    const k = Math.floor((c0 - tx) / slot);
    if (k > passed) {
      passed = k;
      if (now - lastPlay > 28) {
        lastPlay = now;
        void playCaseSound("tick", 0.6);
      }
      // No tick left to keep in step: the reveal's model can build now.
      if (k >= winSlot) void buildReveal();
    }
    tickRaf = requestAnimationFrame(step);
  };
  tickRaf = requestAnimationFrame(step);
}

// ---- reveal ------------------------------------------------------------------------------
const revealEl = ref<HTMLElement | null>(null);
/** The 3D model is up; until then (or if it never comes) the picture shows. */
const revealReady = ref(false);
const revealViewer = useViewerMount({
  label: "case reveal",
  host: () => revealEl.value,
  onError: () => {
    revealReady.value = false;
    revealLoading.value = false;
  },
});

async function reveal() {
  const r = result.value;
  if (!r) return;
  // Built during the reel: back to drawing, and resetCamera starts the
  // turntable's wait over (it would otherwise count from the build).
  const ready = revealViewer.current();
  if (ready) {
    ready.setSuspended(false);
    ready.resetCamera();
  }
  phase.value = "reveal";
  reelShown.value = false;
  scrolling.value = false;
  stage?.dispose();
  stage = null;
  void playCaseSound(revealSoundFor(r.roll.rarity, r.roll.special));
  const type = r.item.item?.type ?? r.skin?.type;
  later(250, () => void playCaseSound(type === "melee" ? "inspect_knife" : type === "glove" ? "inspect_gloves" : "inspect_weapon", 0.8));
  markOpened();
  // Still building (its files are slow), or not started: the picture and the
  // loading pill stand in until it is up, as before.
  await buildReveal();
}

/**
 * THE WON ITEM, READY BY THE REVEAL. The server's answer, and with it the item,
 * its float and its pattern, comes back ~0.1-0.3s after Unlock; the reveal is
 * ~8s later. What the 3D view needs follows from the item alone, so:
 *
 *   at the roll   its files are fetched (prefetchView, as pressing View in 3D
 *                 does: the GLB, its textures, the paint, the composite's
 *                 sources for this float and pattern) — network only, nothing
 *                 the lid or the reel can feel;
 *   last tick     once the reel has crossed into the winning tile (startTicks),
 *                 or PREBUILD_BY_MS into the scroll at the latest, the viewer
 *                 builds out of sight (parse, composite, uploads), draws its
 *                 first frame and stops drawing until the reveal shows it.
 *
 * Not built straight away: the build is main-thread and GPU work with tasks of
 * 50-270ms (Chromium, M-series Mac), and the reel's ticks are played from the
 * main thread's frames as tiles cross (startTicks). Built from the roll on,
 * those frames were held up to 270ms in the fast part of the reel; from the
 * last tile there is nothing left to keep in step. (The reel itself is a CSS
 * transition the compositor runs.) The last tile comes ~3.4-5s into the 6s
 * scroll, later the smaller the random stop offset, and the build there took
 * ~1s. Measured in a cold browser on the dev backend's files: the model was up
 * 0.0-0.1s after the reveal, against 3.4-3.5s (Chromium) and 6.4-7.2s (WebKit)
 * when the reveal started all of it (user, 2026-12-08: "the outcome is already
 * known before the animation has even started playing").
 */
const PREBUILD_BY_MS = 4500;

function warmReveal() {
  const r = result.value;
  if (r?.skin) prefetchView({ item: r.skin, wear: r.item.wear, seed: r.item.seed }, "open");
}

let revealBuild: Promise<void> | null = null;
function buildReveal(): Promise<void> {
  const r = result.value;
  if (!r) return Promise.resolve();
  if (revealBuild) return revealBuild;
  revealBuild = (async () => {
    const skin = r.skin;
    const t = skin ? await resolveViewerModel(skin) : null;
    if (!t || !skin || result.value !== r) return;
    revealLoading.value = true;
    await revealViewer.mount(
      t.model,
      () => ({
      kind: t.kind,
      paintMaterial: skin.paintMaterial,
      legacyPaint: skin.legacyPaint,
      wear: r.item.wear ?? undefined,
      seed: r.item.seed ?? undefined,
      stattrak: r.item.stattrak ? { count: r.item.stattrak_count ?? 0 } : null,
      // Full-pane, so zooming in never clips, but FITTED to the picture's box
      // (frameBox) the way the econ art fills its frame — the model takes over at
      // the size the picture had. Lighting, no scene behind it.
      frame: "fit",
      frameBox: { ...revealBoxPx.value },
      noBackdrop: true,
      // CS2's own inspect light, whatever scenery the item screens are set
      // to: an unboxing is shown the way the game shows it, not lit by a
      // street in Italy or wet from Ancient's rain (user, 2026-12-08).
      environment: "cs2",
      }),
      (h) => {
        revealReady.value = true;
        revealLoading.value = false;
        // Built ahead of the reveal: its first frame is drawn (the uploads and
        // programs are done); hold it there until the reveal shows it.
        if (phase.value !== "reveal") h.setSuspended(true);
      },
    );
  })();
  return revealBuild;
}
/** "Loading 3D model…" while the reveal's model builds — Spotlight's pill. */
const revealLoading = ref(false);
/** The picture's box, which the 3D takes over: 4:3 like the econ art. */
const revealBoxPx = computed(() => {
  const w = Math.min(760, paneW.value * 0.78, (paneH.value * 0.6) / 0.75);
  return { width: w, height: w * 0.75 };
});
const revealBox = computed(() => ({ width: `${revealBoxPx.value.width}px`, height: `${revealBoxPx.value.height}px` }));

/**
 * DISCARD ASKS FIRST. It deleted the item you had just won the moment it was
 * pressed, from a button sitting right beside Close, with no confirm and no
 * undo (usability audit, 2026-12-10). It is now on the other side of the bar,
 * by "Added to your inventory", and pressing it turns that spot into "Delete
 * this item? Delete / Keep" — the delete is the second press, on purpose.
 */
const confirmDiscard = ref(false);
function discard() {
  const r = result.value;
  if (!r) return;
  confirmDiscard.value = false;
  emit("discard", r.item);
  again();
}

function markOpened() {
  if (emitted || !result.value) return;
  emitted = true;
  emit("opened", result.value.item);
}

function again() {
  confirmDiscard.value = false;
  revealViewer.teardown();
  revealBuild = null;
  revealReady.value = false;
  revealLoading.value = false;
  result.value = null;
  emitted = false;
  reel.value = [];
  showSpecials.value = false;
  phase.value = "intro";
  void mountStage();
}

function close() {
  // Mid-roll the item is already yours (the server stored it): it lands in the
  // inventory even if you didn't stay for the reveal.
  markOpened();
  emit("close");
}

function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && (phase.value === "intro" || phase.value === "reveal")) close();
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  timers.forEach(clearTimeout);
  cancelAnimationFrame(tickRaf);
  ro?.disconnect();
  lootRo?.disconnect();
  stage?.dispose();
  revealViewer.teardown();
  markOpened();
});
watch(
  () => props.summary.id,
  () => again(),
);

// ---- what the reveal says ------------------------------------------------------------------
const wonName = computed(() => {
  const r = result.value;
  if (!r) return "";
  const base = r.item.item?.name ?? r.skin?.name ?? "";
  if (!r.item.stattrak) return base;
  // The game's order: "★ StatTrak™ Karambit | Doppler", "StatTrak™ AK-47 | Redline".
  return base.startsWith("★ ") ? `★ StatTrak™ ${base.slice(2)}` : `StatTrak™ ${base}`;
});
const wonRarity = computed(() => result.value?.item.item?.rarity ?? result.value?.skin?.rarity ?? "#4b69ff");
const wonWear = computed(() => {
  const w = result.value?.item.wear;
  return w == null ? null : { tier: wearTier(w), float: String(w) };
});
const volumeOn = computed(() => caseVolume.value > 0);
let lastVolume = 0.5;
function toggleMute() {
  if (caseVolume.value > 0) {
    lastVolume = caseVolume.value;
    caseVolume.value = 0;
  } else {
    caseVolume.value = lastVolume || 0.5;
  }
}
</script>

<template>
  <div
    ref="rootEl"
    class="case-pop absolute inset-0 overflow-hidden"
    :style="{ zIndex: Z.previewStage, '--s': s }"
    role="dialog"
    aria-modal="true"
    :aria-label="summary.name"
  >
    <!-- ============ the case ============ -->
    <div class="case-stage absolute inset-0" :class="{ 'case-stage--dim': phase === 'rolling' }">
      <div ref="stageEl" class="absolute inset-0" />
      <!-- THE PICTURE FADES INTO THE MODEL. It was removed the instant the 3D
           case was up, so the case jumped from the picture to the model (shot
           m-case1); the canvas already fades in over 0.4s (case-reveal-in), and
           the picture now fades out over the same beat beneath it. -->
      <Transition leave-active-class="transition-opacity duration-500 ease-out" leave-to-class="opacity-0">
      <div
        v-if="!in3d && phase !== 'reveal'"
        class="absolute inset-x-0 top-0 grid place-items-center p-10"
        :style="{ bottom: phase === 'intro' ? `${lootH}px` : '0px', transition: 'bottom 0.5s ease-in-out' }"
      >
        <img
          v-if="summary.image"
          :src="summary.image"
          alt=""
          draggable="false"
          class="case-picture max-h-full object-contain"
          style="max-width: min(560px, 80%)"
          :class="{ 'case-picture--open': phase === 'opening' }"
        />
      </div>
      </Transition>
    </div>

    <!-- ============ header ============ -->
    <div class="absolute inset-x-0 top-0 z-[5] flex items-center gap-3 px-5 py-3">
      <div class="min-w-0">
        <div class="truncate font-semibold uppercase tracking-cs2 text-foreground" :class="compact ? 'text-f13' : 'text-base'">{{ summary.name }}</div>
        <div v-if="summary.key" class="truncate text-f10 uppercase tracking-cs1 text-muted-foreground">Requires {{ summary.key.name }}</div>
      </div>
      <div class="ml-auto flex items-center gap-2">
        <button
          class="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors hover:text-foreground"
          :title="volumeOn ? 'Mute case sounds' : 'Unmute case sounds'"
          @click="toggleMute"
        >
          <Volume2 v-if="volumeOn" class="h-4 w-4" /><VolumeX v-else class="h-4 w-4" />
        </button>
        <input v-model.number="caseVolume" type="range" min="0" max="1" step="0.05" class="hidden w-20 accent-[#e0a24a] sm:block" title="Case sound volume" />
        <button
          v-if="phase === 'intro' || phase === 'reveal'"
          class="grid h-8 w-8 place-items-center rounded-md border border-border/60 text-muted-foreground transition-colors hover:text-foreground"
          title="Close"
          @click="close"
        >
          <X class="h-4 w-4" />
        </button>
      </div>
    </div>

    <!-- ============ the reel ============ -->
    <!-- The game's two scrolling lists: small dim blurred tiles across the
         width, and over the middle a round LENS (dark inside) showing the same
         reel magnified and sharp. Both stop together, the marker inside the
         lens. -->
    <div v-if="reel.length" class="case-reel absolute inset-x-0 top-1/2 z-[4]" :class="{ 'case-reel--hidden': !reelShown }" :style="{ height: `${lensD}px` }">
      <div class="case-reel__outer" :style="{ height: `${small.tw * 0.7 + 20 * s}px`, '--lens': `${lensD / 2}px` }">
        <div class="case-reel__track" :class="{ 'case-reel__track--go': scrolling }" :style="{ transform: reelTransform(small) }">
          <div
            v-for="t in reel"
            :key="t.key"
            class="case-tile"
            :class="t.special && 'case-tile--special'"
            :style="{ width: `${small.tw}px`, height: `${small.tw * 0.7}px`, margin: `0 ${small.m}px`, '--r': t.rarity }"
          >
            <div class="case-tile__tint" />
            <div class="case-tile__bar" />
            <img v-if="t.image" :src="t.image" alt="" draggable="false" class="case-tile__art" />
            <div v-else-if="t.special" class="case-tile__star">★</div>
          </div>
        </div>
      </div>
      <div class="case-reel__lens" :style="{ width: `${lensD}px`, height: `${lensD}px` }" />
      <div class="case-reel__mag" :style="{ height: `${lensD}px`, '--lens': `${lensD / 2}px` }">
        <div ref="magTrack" class="case-reel__track" :class="{ 'case-reel__track--go': scrolling }" :style="{ transform: reelTransform(big) }">
          <div
            v-for="t in reel"
            :key="t.key"
            class="case-tile case-tile--mag"
            :class="t.special && 'case-tile--special'"
            :style="{ width: `${big.tw}px`, height: `${big.tw * 0.75}px`, margin: `0 ${big.m}px`, '--r': t.rarity }"
          >
            <div class="case-tile__tint" />
            <div class="case-tile__bar" />
            <img v-if="t.image" :src="t.image" alt="" draggable="false" class="case-tile__art" />
            <div v-else-if="t.special" class="case-tile__star">★</div>
          </div>
        </div>
      </div>
      <div class="case-reel__marker" :style="{ height: `${268 * s}px`, width: `${Math.max(2, 4 * s)}px` }" />
    </div>

    <!-- ============ what's inside + Unlock ============ -->
    <div ref="lootEl" class="case-loot absolute inset-x-0 bottom-0 z-[3]" :class="{ 'case-loot--away': phase !== 'intro' }">
      <div class="flex flex-col gap-3" :class="compact ? 'px-3 pb-3' : 'px-12 pb-6'">
        <div class="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 pt-3">
          <span class="text-base text-foreground">Open and receive one of the following:</span>
        </div>
        <!-- The odds per tier, lowest first like the list: Valve's published
             figures, which is what the server rolls with. -->
        <div v-if="detail" class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-f10 uppercase tracking-cs1 text-muted-foreground">
          <span v-for="t in oddsTiers" :key="t.rarity" class="flex items-center gap-1">
            <span class="h-2 w-2 rounded-full" :style="{ background: TIER_COLOR[t.rarity] ?? '#888' }" />
            {{ TIER_NAME[t.rarity] ?? t.rarity }} <span class="font-mono normal-case tracking-normal text-foreground/80">{{ pct(t.chance) }}</span>
          </span>
          <span v-if="detail.statTrakChance" class="font-mono normal-case tracking-normal">· StatTrak™ {{ pct(detail.statTrakChance) }}</span>
        </div>
        <div class="case-loot__list" :style="{ maxHeight: compact ? '30vh' : '24vh' }">
          <div v-if="loadError" class="py-6 text-center text-f13 text-muted-foreground">
            {{ loadError === "unknown case" || /404/.test(loadError) ? "This backend has no case openings yet." : loadError }}
          </div>
          <div v-else-if="!detail" class="grid place-items-center py-6 text-muted-foreground"><Loader2 class="h-4 w-4 animate-spin" /></div>
          <template v-else>
            <template v-for="t in lootTiers" :key="t.rarity">
              <div v-for="it in t.items" :key="it.id" class="case-loot__tile" :title="it.name">
                <ItemArt :image="it.image" class="case-loot__art" />
                <span class="case-loot__name">{{ it.name }}</span>
                <span class="case-loot__bar" :style="{ background: it.rarity }" />
              </div>
            </template>
            <!-- The game's own ★ card (image_unusual_item), last, after the
                 highest tier. Opens onto the knives/gloves it stands for. -->
            <button
              v-if="specialTier"
              class="case-loot__tile case-loot__tile--special"
              :title="showSpecials ? 'Hide the rare special items' : 'Show the rare special items'"
              @click="showSpecials = !showSpecials"
            >
              <img v-if="rareImage" :src="rareImage" alt="" draggable="false" class="case-loot__art" />
              <span v-else class="case-loot__star">★</span>
              <span class="case-loot__name">★ Rare Special Item ★</span>
              <span class="case-loot__bar" :style="{ background: GOLD }" />
            </button>
            <template v-if="showSpecials && specialTier">
              <div v-for="it in specialTier.items" :key="`s${it.id}`" class="case-loot__tile" :title="it.name">
                <ItemArt :image="it.image" class="case-loot__art" />
                <span class="case-loot__name">{{ it.name }}</span>
                <span class="case-loot__bar" :style="{ background: it.rarity }" />
              </div>
            </template>
          </template>
        </div>
        <div v-if="specialTier" class="text-center text-f11 text-muted-foreground">or an Exceedingly Rare Special Item!</div>
        <div class="flex items-center justify-end gap-3">
          <div v-if="summary.key" class="mr-auto flex min-w-0 items-center gap-2 text-f11 text-muted-foreground">
            <img v-if="summary.key.image" :src="summary.key.image" alt="" draggable="false" class="h-8 w-auto" />
            <span class="truncate">Use {{ summary.key.name }}</span>
          </div>
          <!-- The site's primary action (tac-cta), as Save and Equip are.
               SAYS WHY IT WAITS: it sat greyed out for ~4s while the case and
               its room loaded, with nothing on it to say so, which reads as
               "you can't" rather than "in a moment" (usability audit). -->
          <button
            class="tac-cta flex h-9 items-center gap-1.5 rounded-md border border-transparent px-5 text-f11 font-bold uppercase tracking-wider disabled:cursor-not-allowed disabled:opacity-40"
            :disabled="!detail || !!loadError || !stageReady"
            :title="preparing ? 'Getting the case ready' : undefined"
            @click="unlock"
          >
            <Loader2 v-if="preparing" class="h-3.5 w-3.5 animate-spin" />
            {{ preparing ? "Preparing…" : "Unlock Container" }}
          </button>
        </div>
      </div>
    </div>

    <!-- ============ the reveal ============ -->
    <!-- The picture sits in a box in the middle; the model fills the whole pane
         (so zooming never clips) but starts fitted to that box, with no scene
         behind it, so the 3D takes over at the size the picture had. -->
    <!-- In the DOM from the moment the roll is known, out of sight until the
         reveal: the model builds into it while the reel runs (buildReveal). -->
    <div v-if="result" class="case-reveal absolute inset-0 z-[6]" :class="phase === 'reveal' ? 'case-reveal--on' : 'case-reveal--waiting'">
      <div class="absolute inset-0" :style="{ background: `radial-gradient(55% 50% at 50% 50%, color-mix(in srgb, ${wonRarity} 22%, transparent), transparent 70%)` }" />
      <!-- The model: the whole pane, framed to the picture's box. -->
      <div ref="revealEl" class="absolute inset-0 transition-opacity duration-500" :style="{ opacity: revealReady ? 1 : 0 }" />
      <div class="pointer-events-none absolute" :style="{ ...revealBox, left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }">
        <div v-if="!revealReady" class="absolute inset-0 grid place-items-center">
          <ItemArt :image="result.skin?.image ?? result.item.item?.image" class="h-full w-full object-contain" />
        </div>
        <div v-if="revealLoading" class="pointer-events-none absolute inset-x-0 z-[3] flex justify-center" style="top: 100%">
          <span class="flex items-center gap-2 rounded-full border border-border/60 bg-background/80 px-3 py-1.5 text-f10 uppercase tracking-cs2 text-muted-foreground backdrop-blur">
            <Loader2 class="h-3.5 w-3.5 animate-spin text-[color:var(--acc)]" />
            Loading 3D model…
          </span>
        </div>
      </div>
      <div class="absolute left-0 right-0 top-0 z-[2] px-5 py-3">
        <div class="font-semibold text-foreground" :class="compact ? 'text-base' : 'text-xl'">{{ wonName }}</div>
        <div class="mt-1 h-1 w-40 rounded-full" :style="{ background: wonRarity }" />
        <div class="mt-1.5 flex flex-wrap gap-x-3 text-f11 uppercase tracking-cs1 text-muted-foreground">
          <span :style="{ color: wonRarity }">{{ result.roll.special ? "★ " : "" }}{{ rarityName(wonRarity) }}</span>
          <span v-if="wonWear">{{ wonWear.tier }} <span class="font-mono normal-case tracking-normal">{{ wonWear.float }}</span></span>
          <span v-if="result.item.seed != null">Pattern <span class="font-mono">{{ result.item.seed }}</span></span>
          <span>{{ summary.name }}</span>
        </div>
      </div>
      <div class="absolute inset-x-0 bottom-0 z-[2] flex flex-wrap items-center justify-end gap-2 px-5 py-4">
        <!-- LEFT: what happened, and (for testing) taking it back — asked
             first, and on the far side of the bar from Close. -->
        <div class="mr-auto flex min-w-0 flex-wrap items-center gap-2">
          <template v-if="!confirmDiscard">
            <span class="text-f11 text-muted-foreground">Added to your inventory.</span>
            <button
              class="case-discard flex h-9 items-center rounded-md border border-border/60 px-3 text-f11 uppercase tracking-wider text-muted-foreground transition-colors"
              title="Delete this unboxed item from your inventory"
              @click="confirmDiscard = true"
            >Discard…</button>
          </template>
          <template v-else>
            <span class="text-f11 text-foreground">Delete {{ wonName }} from your inventory?</span>
            <button
              class="flex h-9 items-center rounded-md border px-3 text-f11 font-semibold uppercase tracking-wider transition-colors"
              style="border-color: rgba(235, 75, 75, 0.6); color: #eb4b4b; background: rgba(235, 75, 75, 0.1)"
              @click="discard"
            >Delete</button>
            <button
              class="flex h-9 items-center rounded-md border border-border px-3 text-f11 font-semibold uppercase tracking-wider text-foreground transition-colors"
              @click="confirmDiscard = false"
            >Keep it</button>
          </template>
        </div>
        <button
          class="flex h-9 items-center rounded-md border border-transparent px-4 text-f11 font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
          @click="close"
        >Close</button>
        <button
          class="tac-cta flex h-9 items-center gap-1.5 rounded-md border border-transparent px-4 text-f11 font-bold uppercase tracking-wider"
          @click="again"
        >Open another</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.case-pop {
  background:
    radial-gradient(120% 80% at 50% 35%, rgba(70, 78, 92, 0.35), transparent 60%),
    linear-gradient(180deg, #14171c 0%, #0b0d10 100%);
}
/* The case dims and blurs behind the reel (popup-inspect-modelpanel_darken_blur). */
.case-stage {
  transition: filter 1s ease-in-out;
}
.case-stage--dim {
  filter: brightness(0.45) blur(6px);
}
.case-stage :deep(canvas) {
  animation: case-reveal-in 0.4s ease-out both;
}
.case-picture {
  animation: case-arrive 0.7s cubic-bezier(0.2, 0.8, 0.3, 1) both;
  filter: drop-shadow(0 18px 30px rgba(0, 0, 0, 0.6));
}
.case-picture--open {
  animation: case-jolt 0.4s ease-out both;
}
@keyframes case-arrive {
  0% { transform: translateY(-40%) scale(0.92); opacity: 0; }
  60% { transform: translateY(3%) scale(1); opacity: 1; }
  100% { transform: translateY(0) scale(1); }
}
@keyframes case-jolt {
  0%, 100% { transform: rotate(0) scale(1); }
  25% { transform: rotate(-2deg) scale(1.03); }
  50% { transform: rotate(1.5deg) scale(1.03); }
  75% { transform: rotate(-0.8deg) scale(1.01); }
}

/* ---- the reel ---- */
.case-reel {
  transform: translateY(-50%);
}
/* Appearing is instant in the game (no transition on the base class);
   only going away takes the .25s collapse. */
.case-reel--hidden {
  opacity: 0;
  transform: translateY(-50%) scaleY(0);
  transition: transform 0.25s ease-in, opacity 0.1s ease-in;
}
.case-reel__outer,
.case-reel__mag {
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  overflow: hidden;
  display: flex;
  align-items: center;
}
/* The small list runs the width and fades out at both ends; it is cut away
   inside the lens, where the magnified list shows instead. */
.case-reel__outer {
  -webkit-mask-image:
    radial-gradient(circle at 50% 50%, transparent calc(var(--lens) - 1px), #000 var(--lens)),
    linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%);
  -webkit-mask-composite: source-in;
  mask-image:
    radial-gradient(circle at 50% 50%, transparent calc(var(--lens) - 1px), #000 var(--lens)),
    linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%);
  mask-composite: intersect;
}
/* The lens itself: a dark disc with a soft rim, behind the magnified tiles. */
.case-reel__lens {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.5);
  box-shadow:
    inset 0 0 calc(60px * var(--s)) rgba(0, 0, 0, 0.55),
    0 0 0 1px rgba(255, 255, 255, 0.06);
}
/* The magnified list shows only through the lens. */
.case-reel__mag {
  -webkit-mask-image: radial-gradient(circle at 50% 50%, #000 calc(var(--lens) - 1.5px), transparent var(--lens));
  mask-image: radial-gradient(circle at 50% 50%, #000 calc(var(--lens) - 1.5px), transparent var(--lens));
}
.case-reel__track {
  display: flex;
  align-items: center;
  will-change: transform;
}
.case-reel__track--go {
  transition: transform 6s cubic-bezier(0.075, 0.82, 0.165, 1);
}
.case-tile {
  position: relative;
  flex: none;
  overflow: hidden;
  background: radial-gradient(circle at 50% 50%, rgba(145, 145, 145, 0.75), rgba(100, 100, 110, 0.75));
  filter: brightness(0.5) blur(calc(3px * var(--s)));
}
.case-tile--mag {
  filter: none;
  border: 1px solid rgb(68, 68, 68);
  border-radius: 2px;
}
.case-tile__tint {
  position: absolute;
  inset: auto 0 0 0;
  height: 40%;
  background: linear-gradient(0deg, color-mix(in srgb, var(--r) 57%, black), transparent);
}
.case-tile__bar {
  position: absolute;
  inset: auto 0 0 0;
  height: calc(12px * var(--s));
  background: radial-gradient(ellipse at 50% 50%, var(--r), color-mix(in srgb, var(--r) 78%, black));
  box-shadow: rgba(65, 65, 65, 0.25) -2px -2px 4px 4px;
  z-index: 2;
}
.case-tile__art {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  z-index: 1;
}
.case-tile__star {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: #ffd700;
  font-size: calc(110px * var(--s));
  line-height: 1;
  text-shadow: 0 0 calc(24px * var(--s)) rgba(255, 215, 0, 0.6);
}
.case-tile__star span {
  margin-top: calc(6px * var(--s));
  font-size: calc(16px * var(--s));
  letter-spacing: 0.12em;
  text-transform: uppercase;
  text-shadow: none;
}
.case-reel__marker {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  background: #b1af2d;
  box-shadow: rgba(65, 65, 65, 0.25) -2px -2px 4px 4px;
  z-index: 3;
}

/* ---- what's inside ---- */
.case-loot {
  background-color: rgba(0, 0, 0, 0.4);
  transform: translateY(0);
  transition: transform 1s ease-in-out;
  animation: case-loot-up 1s ease-in-out both;
}
.case-loot--away {
  transform: translateY(100%);
  transition: transform 0.5s ease-in-out;
}
@keyframes case-loot-up {
  from { transform: translateY(100%); }
  to { transform: translateY(0); }
}
.case-loot--away {
  animation: none;
}
.case-loot__list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(128px, 1fr));
  gap: 6px;
  overflow-y: auto;
  padding-top: 12px;
  border-top: 1px solid rgba(255, 255, 255, 0.25);
}
.case-loot__tile {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  height: 108px;
  padding: 6px 6px 10px;
  overflow: hidden;
  border-radius: 2px;
  background: radial-gradient(circle at 50% 40%, rgba(120, 120, 128, 0.35), rgba(40, 42, 48, 0.6));
  text-align: center;
}
.case-loot__art {
  min-height: 0;
  flex: 1;
  width: 100%;
  object-fit: contain;
}
.case-loot__name {
  width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 11px;
  color: rgba(255, 255, 255, 0.85);
}
.case-loot__bar {
  position: absolute;
  inset: auto 0 0 0;
  height: 4px;
}
.case-loot__tile--special {
  background: radial-gradient(circle at 50% 40%, rgba(255, 215, 0, 0.28), rgba(60, 48, 10, 0.7));
  cursor: pointer;
}
.case-loot__star {
  flex: 1;
  display: grid;
  place-items: center;
  font-size: 44px;
  color: #ffd700;
  text-shadow: 0 0 18px rgba(255, 215, 0, 0.55);
}
.case-discard:hover {
  border-color: rgba(235, 75, 75, 0.6);
  color: #eb4b4b;
}
.case-reveal {
  background: linear-gradient(180deg, #14171c 0%, #0b0d10 100%);
}
/* Hidden, not removed: still laid out, so the viewer building into it has its
   real size. Hidden elements take no clicks. */
.case-reveal--waiting {
  visibility: hidden;
}
.case-reveal--on {
  animation: case-reveal-in 0.35s ease-out both;
}
@keyframes case-reveal-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
</style>
