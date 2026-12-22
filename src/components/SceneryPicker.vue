<script setup lang="ts">
// SCENERY: where the item is shown — the viewer's backdrop and lighting, as a
// deck of picture cards rather than a line in the settings panel.
//
// The same choice as the settings panel's "Lighting" (the `env` dev choice):
// picking here writes it, so the two never disagree. One deck: the 3D SCENES
// (CS2's inspect scenes, live — listed only once this mount has exported
// them). The pictures (CS2's own screenshots), CS2's own lighting and the
// studio rigs left the deck (user, 2026-12-08): the settings panel has them.
// The studio rigs
// are not offered anywhere (ViewerEnvironment.scenery). Each card is a screenshot
// of the same AK-47 under that scenery (src/assets/scenery/<key>.webp, taken
// from the live viewer), with what the scenery does to an item marked in its
// corner — 3D for CS2's own inspect scene, a droplet for rain, a snowflake for
// frost — the way the knife and glove rails show each model as a picture.
//
// It sits in the viewer's header next to the settings cog, on both item
// screens, and only in 3D: the flat artwork has no scenery.
//
// For a 3D scene the footer offers "Adjust camera" (SceneCamPad, drawn by the
// stage): turn, tilt and move the scene's camera, then read off the numbers.
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { Box, Check, ChevronDown, Droplets, Image as ImageIcon, Move3d, RotateCcw, Snowflake } from "lucide-vue-next";
import { choiceValue, choicesVersion, setChoice } from "../devFlags";
import { DEFAULT_ENVIRONMENT, SCENERIES, VIEWER_ENVIRONMENTS, presetWeather, viewerEnvironment, type ViewerEnvironment } from "../viewerEnvironments";
import { isScenePattern, resolveSceneMap, sceneIndex } from "../sceneIndex";
import { loadIndexedScenes } from "../indexedScenes";
import { sceneryCard } from "../sceneryCards";
import { sceneCamAdjusting } from "../sceneCam";
import { isCompact } from "../responsive";
import { Z } from "../zLayers";

const THUMBS = import.meta.glob("../assets/scenery/*.webp", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
// A scene no card was shipped for: the one this browser shot the first time
// the scene was up (src/sceneryCards.ts), else the preset's photograph.
const thumbOf = (e: ViewerEnvironment): string | null =>
  THUMBS[`../assets/scenery/${e.key}.webp`] ?? sceneryCard(e.key) ?? e.backdrop?.image ?? null;

/** A scenery with no screenshot yet (a scene this build has not shot): its
 *  own key light over the dark card, so the deck has no blank holes. */
function fallbackBg(e: ViewerEnvironment): string {
  const c = e.colors?.key ?? 0x8899aa;
  const rgb = `${(c >> 16) & 255}, ${(c >> 8) & 255}, ${c & 255}`;
  return `radial-gradient(70% 80% at 50% 35%, rgba(${rgb}, 0.35), rgba(${rgb}, 0.06) 60%, rgba(0,0,0,0) 100%), linear-gradient(180deg, #1b2330, #0d1117)`;
}

interface Effect {
  key: "3d" | "rain" | "frost";
  label: string;
}
function effectsOf(e: ViewerEnvironment): Effect[] {
  const out: Effect[] = [];
  const w = presetWeather(e);
  if (e.vanity) out.push({ key: "3d", label: "CS2's own inspect scene, in 3D" });
  if (w.rain) out.push({ key: "rain", label: "Rain — the weapon gets wet, with droplets" });
  if (w.frost) out.push({ key: "frost", label: "Frost — the weapon frosts over" });
  return out;
}

const current = computed(() => {
  void choicesVersion.value;
  return choiceValue("env");
});
// SCENERIES, not just VIEWER_ENVIRONMENTS: it also holds the scenes made at
// runtime for maps no preset names (src/indexedScenes.ts).
const currentEnv = computed(() => {
  void choicesVersion.value;
  return VIEWER_ENVIRONMENTS.find((e) => e.key === current.value) ?? SCENERIES.find((e) => e.key === current.value) ?? SCENERIES[0];
});
const currentWeather = computed(() => presetWeather(currentEnv.value));
/**
 * WHAT IS ON SCREEN WHEN IT IS NOT IN THE DECK. The deck holds the 3D scenes
 * only; a picture or CS2's own lighting is picked in Settings. With one of
 * those up, the deck showed no selection at all, and nothing said where the
 * current look had come from (usability audit, 2026-12-10).
 */
const currentIs3d = computed(() => currentEnv.value.scenery === "3d" || !!currentEnv.value.vanity);
const currentNote = computed(() => {
  const e = currentEnv.value;
  return `${e.label}${e.scenery === "picture" ? " (picture)" : ""}`;
});
/** The way back from a 3D scene to the default look, without a trip to Settings. */
const defaultEnv = viewerEnvironment(DEFAULT_ENVIRONMENT);
/**
 * The 3D scenes this mount has exported (models/scenes/index.json): a card for
 * a scene the server does not have would open onto nothing. Asked when the
 * panel first opens; until the answer, only the current pick shows.
 */
const onMount = ref<Set<string> | null>(null);
async function checkScenes() {
  // First, a scenery for every exported scene no preset names — so the loop
  // below finds them on the mount like the rest.
  await loadIndexedScenes();
  const index = await sceneIndex();
  const have = new Set<string>();
  for (const e of SCENERIES) {
    const m = e.vanity?.map;
    if (!m) continue;
    const found = isScenePattern(m) ? await resolveSceneMap(m) : index.some((s) => s.map === m && s.view) ? m : null;
    if (found) have.add(e.key);
  }
  onMount.value = have;
}
// Asked as the button appears rather than when the deck opens: the decks
// follow from the answer, and a deck that filled in after opening would jump.
void checkScenes();
/** Two decks: the 3D scenes this mount has (and the current pick, until the
 *  index answers), and each one's picture, in the same order. A mount with no
 *  3D scene exported at all gets every picture instead of an empty deck. */
const groups = computed(() => {
  // Re-read when the runtime sceneries land (they bump the choices).
  void choicesVersion.value;
  // 3D SCENES ONLY (user, 2026-12-08): the pictures — CS2's screenshots — left
  // the deck; they and CS2's own lighting are still in the settings panel.
  const scenes = SCENERIES.filter((e) => e.scenery === "3d" && (e.key === current.value || onMount.value?.has(e.key)));
  return [{ key: "3d", title: "3D scenes", note: "CS2's inspect scenes, live", cards: scenes }].filter((g) => g.cards.length);
});

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const panel = ref<HTMLElement | null>(null);
const box = ref<{ left: number; top: number; width: number; max: number } | null>(null);
const acc = ref("");

/** Three cards across where there is room; two on a narrow screen. */
const PANEL_W = 572;
const GAP = 6;
/** Below this the pane has no room for a deck beside the item's name, and
 *  the deck goes back to spanning the screen (a phone). */
const MIN_IN_PANE = 300;

/** The card the button sits in: the first ancestor that clips. */
function clippingBox(el: HTMLElement): DOMRect | null {
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    const o = getComputedStyle(a).overflowX;
    if (o !== "visible") return a.getBoundingClientRect();
  }
  return null;
}

/**
 * WHERE THE DECK GOES: inside the pane, right of the item's name.
 *
 * It hung from the button's right edge and opened 572px leftward, which on
 * the Mac's Focus view ran out of the 3D pane, over the item's name and onto
 * the slot rail (usability audit, shot mac-40-scenery-open). It now starts at
 * the left edge of the header's controls (the name is to their left) and runs
 * no further right than the pane does, as wide as that allows up to three
 * cards across. A pane too narrow for that (a phone) gets the old placement:
 * the width of the screen, where a deck over the name costs nothing because
 * the deck is all there is to look at.
 */
function place() {
  const el = root.value;
  if (!el) return;
  const r = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const pane = clippingBox(el);
  const controls = el.parentElement?.getBoundingClientRect();
  const left = Math.max(8, (pane?.left ?? 0) + 8, controls?.left ?? r.left);
  const right = Math.min(vw - 8, (pane?.right ?? vw) - 8);
  const max = Math.max(220, window.innerHeight - r.bottom - GAP - 16);
  if (right - left >= MIN_IN_PANE) {
    box.value = { left, top: r.bottom + GAP, width: Math.min(PANEL_W, right - left), max };
    return;
  }
  const width = Math.min(PANEL_W, vw - 16);
  box.value = { left: Math.max(8, Math.min(r.right - width, vw - width - 8)), top: r.bottom + GAP, width, max };
}

function onDocPointerDown(e: PointerEvent) {
  const t = e.target as Node;
  if (root.value?.contains(t) || panel.value?.contains(t)) return;
  open.value = false;
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") open.value = false;
}

watch(open, async (o) => {
  if (o) {
    if (!onMount.value) void checkScenes();
    acc.value = getComputedStyle(root.value!).getPropertyValue("--acc").trim();
    place();
    await nextTick();
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
  } else stop();
});
function stop() {
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  document.removeEventListener("keydown", onKey);
  window.removeEventListener("resize", place);
  window.removeEventListener("scroll", place, true);
}
onBeforeUnmount(stop);

/**
 * A card the pointer rests on: its 3D scene starts building (viewer3d
 * prewarmScene, kept a while after), so the pick that follows finds it built
 * or partway — a build is ~1.7 s of work in WebKit even from the HTTP cache,
 * and the pick used to start it. Not on a phone (a scene is 100-280 MB) and
 * not for the scenery already on.
 */
let warmTimer: ReturnType<typeof setTimeout> | undefined;
/** How long a scene warmed by a hover alone stays built: enough to pick it,
 *  short because a pointer going down the deck builds one per card. */
const HOVER_LINGER_MS = 60_000;
const stopWarm = () => clearTimeout(warmTimer);
function warmScenery(e: ViewerEnvironment) {
  clearTimeout(warmTimer);
  if (e.key === current.value || (!e.vanity && e.scenery !== "3d") || matchMedia("(pointer: coarse)").matches) return;
  warmTimer = setTimeout(() => {
    void import("../viewer3dLazy")
      .then((m) => m.viewer3d())
      .then((v) => v.prewarmScene(e.key, "weapon", HOVER_LINGER_MS))
      .catch(() => {});
  }, 120);
}
onBeforeUnmount(stopWarm);
function pick(e: ViewerEnvironment) {
  setChoice("env", e.key);
  // A 3D scene's camera pad belongs to the scene it was opened on.
  if (!e.vanity) sceneCamAdjusting.value = false;
  open.value = false;
}
function adjust() {
  sceneCamAdjusting.value = true;
  open.value = false;
}
function backToDefault() {
  pick(defaultEnv);
}

const AMBER = "hsl(var(--tac-amber, 33 94% 58%)";
</script>

<template>
  <!-- The cog's shell (bg-muted p-1, h-8 overall) so the header row reads as
       one strip of controls. -->
  <div ref="root" class="relative inline-flex items-center rounded-lg bg-muted p-1">
    <button
      class="relative flex h-6 items-center gap-1.5 rounded-md px-2 text-f11 uppercase tracking-cs2 transition-all active:scale-95"
      :class="open ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'"
      :style="open ? { background: `${AMBER} / 0.12)`, boxShadow: `inset 0 0 0 1px ${AMBER} / 0.45), 0 0 12px ${AMBER} / 0.25)` } : {}"
      :title="`Scenery — ${currentEnv.label}`"
      aria-haspopup="dialog"
      :aria-expanded="open"
      data-role="scenery-toggle"
      @click="open = !open"
    >
      <ImageIcon class="h-3.5 w-3.5 flex-none" />
      <span v-if="!isCompact">Scenery</span>
      <Droplets v-if="currentWeather.rain" class="h-3 w-3 flex-none" style="color: #7cc4ff" />
      <Snowflake v-if="currentWeather.frost" class="h-3 w-3 flex-none" style="color: #cfe9ff" />
      <ChevronDown class="h-3 w-3 flex-none transition-transform" :style="open ? { transform: 'rotate(180deg)' } : {}" />
    </button>

    <!-- To <body>, like the cog's panel: the header lives in a card that clips.
         Placed by inline style (position too): the plugin's utilities are scoped
         to what is INSIDE a [data-5stack-plugin] element, so a class on this
         element itself is not guaranteed to apply. -->
    <Teleport to="body">
      <div
        v-if="open && box"
        ref="panel"
        data-5stack-plugin
        data-cs2-inventory
        role="dialog"
        aria-label="Scenery"
        :style="{ position: 'fixed', left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, zIndex: Z.popover, '--acc': acc }"
      >
        <div class="origin-top-right animate-menu-in flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-2xl" :style="{ maxHeight: `${box.max}px` }">
          <div class="flex items-baseline justify-between gap-3 border-b border-border px-4 py-2.5">
            <span class="text-f11 font-semibold uppercase tracking-cs2 text-foreground">Scenery</span>
            <span class="truncate text-f11 text-muted-foreground">Where the item is shown</span>
          </div>
          <!-- Not a 3D scene on screen: say what is, and where it is picked. -->
          <div v-if="!currentIs3d" class="flex items-center gap-2 border-b border-border bg-secondary/30 px-4 py-2 text-f11 text-muted-foreground">
            <span class="min-w-0 truncate">Now: <span class="text-foreground">{{ currentNote }}</span> — change in Settings</span>
          </div>
          <div class="overflow-y-auto p-3">
            <template v-for="(g, gi) in groups" :key="g.key">
            <div class="flex items-baseline justify-between gap-3 px-0.5 pb-1.5" :class="gi ? 'pt-3' : ''">
              <span class="text-f11 font-semibold uppercase tracking-cs2 text-muted-foreground">{{ g.title }}</span>
              <span class="truncate text-f11 text-muted-foreground">{{ g.note }}</span>
            </div>
            <div class="grid gap-2.5" :style="{ gridTemplateColumns: `repeat(${box.width < 500 ? 2 : 3}, minmax(0, 1fr))` }">
              <button
                v-for="e in g.cards"
                :key="e.key"
                class="group relative overflow-hidden rounded-lg text-left transition-transform active:scale-95"
                :style="{
                  aspectRatio: '16 / 10',
                  background: thumbOf(e) ? `#0d1117 center / cover no-repeat url(&quot;${thumbOf(e)}&quot;)` : fallbackBg(e),
                  boxShadow: e.key === current
                    ? `inset 0 0 0 2px ${AMBER} / 0.9), 0 0 14px ${AMBER} / 0.3)`
                    : 'inset 0 0 0 1px rgba(255,255,255,0.08)',
                }"
                :title="e.hint"
                :aria-pressed="e.key === current"
                :data-scenery="e.key"
                @click="pick(e)"
                @pointerenter="warmScenery(e)"
                @pointerleave="stopWarm"
                @focus="warmScenery(e)"
                @blur="stopWarm"
              >
                <!-- Bottom shade for the name; lifts a little on hover. -->
                <span
                  class="pointer-events-none absolute inset-0 transition-opacity group-hover:opacity-80"
                  style="background: linear-gradient(180deg, rgba(0,0,0,0) 45%, rgba(0,0,0,0.78) 100%)"
                ></span>
                <!-- The current scene, marked: the amber ring alone was easy to
                     miss on a bright card. -->
                <span
                  v-if="e.key === current"
                  class="absolute left-1.5 top-1.5 grid h-5 w-5 place-items-center rounded-full"
                  :style="{ background: `${AMBER} / 0.95)`, boxShadow: '0 1px 4px rgba(0,0,0,0.6)' }"
                  aria-hidden="true"
                >
                  <Check class="h-3.5 w-3.5" style="color: #111" />
                </span>
                <!-- What the scenery does: top-right, one chip per effect. -->
                <span v-if="effectsOf(e).length" class="absolute right-1.5 top-1.5 flex gap-1">
                  <span
                    v-for="fx in effectsOf(e)"
                    :key="fx.key"
                    class="grid h-5 min-w-5 place-items-center rounded-md px-1"
                    style="background: rgba(8, 12, 18, 0.72); box-shadow: inset 0 0 0 1px rgba(255,255,255,0.12)"
                    :title="fx.label"
                  >
                    <Box v-if="fx.key === '3d'" class="h-3 w-3" style="color: #e8edf2" />
                    <Droplets v-else-if="fx.key === 'rain'" class="h-3 w-3" style="color: #7cc4ff" />
                    <Snowflake v-else class="h-3 w-3" style="color: #cfe9ff" />
                  </span>
                </span>
                <span class="absolute inset-x-2 bottom-1.5 truncate text-f11 font-semibold uppercase tracking-cs2" style="color: #f3f5f7; text-shadow: 0 1px 2px rgba(0,0,0,0.8)">
                  {{ e.label }}
                </span>
              </button>
            </div>
            </template>
          </div>
          <!-- A 3D scene's camera: line it up, then hand over the numbers. -->
          <div v-if="currentEnv.vanity" class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border px-4 py-2.5">
            <span class="min-w-0 flex-1 basis-40 truncate text-f11 text-muted-foreground">Scene camera for {{ currentEnv.label }}</span>
            <button
              class="flex h-8 flex-none items-center gap-1.5 rounded-md bg-muted px-2.5 text-f11 uppercase tracking-cs2 text-foreground transition-all hover:brightness-125 active:scale-95"
              @click="adjust"
            >
              <Move3d class="h-3.5 w-3.5" />
              Adjust camera
            </button>
            <!-- Out of 3D, back to the look the app opens with. -->
            <button
              class="flex h-8 flex-none items-center gap-1.5 rounded-md border border-border px-2.5 text-f11 uppercase tracking-cs2 text-muted-foreground transition-colors hover:text-foreground active:scale-95"
              @click="backToDefault"
            >
              <RotateCcw class="h-3.5 w-3.5" />
              Back to the default ({{ defaultEnv.label }})
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>
