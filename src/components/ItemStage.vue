<script setup lang="ts">
// THE STAGE — one item, looked at. Shared by the focus view and the item modal.
//
// These are the two screens you open to study a single item, and they had drifted
// into two different pictures of it: the modal drew a rarity glow and a masked
// grid behind the model and put its view controls in the top-left corner of the
// pane; focus drew neither, kept its 2D/3D switch up in the header next to the
// item's name, and floated its control bar over the canvas. Same item, same job,
// two layouts — which is how someone learns to distrust both.
//
// The modal's arrangement won because it is the one that belongs to the MODEL
// rather than to the page around it: chrome in the pane's own corners, backdrop
// behind the thing it is lighting. Focus adopting it also fixes the flat, unlit
// background it had.
//
// WHAT IS NOT IN HERE: anything only one caller has. The cost readout, the agent
// pose tabs, the developer cog and the craft's own rendering badge come in
// through slots, positioned by the caller in the pane's coordinate space, so
// this component owns the stage and not the business of either screen.
import { isIndexedSceneKey } from "../indexedScenes";
import { computed, onBeforeUnmount, ref, useSlots, watch } from "vue";
import { isCompact } from "../responsive";
import { gestureFadeStyle, stageGesture } from "../stageGesture";
import { Camera, Loader2 } from "lucide-vue-next";
import PillTabs from "./PillTabs.vue";
import ViewerControls from "./ViewerControls.vue";
import { ACTION_ICON, ACTION_ICON_BOX, ACTION_ICON_VIEWBOX } from "../weaponActionIcons";
import { glowStyle } from "../itemVisuals";
import { choiceValue, choicesVersion } from "../devFlags";
import { viewerEnvironment } from "../viewerEnvironments";
import { loadMark } from "../loadMarks";
import { sceneCamAdjusting } from "../sceneCam";
import SceneCamPad from "./SceneCamPad.vue";
import type { InspectTransport } from "../viewer3d";
import type { StageKey } from "../composables/useViewerStage";

const props = withDefaults(
  defineProps<{
    /** Whether a 3D model exists at all. No model, no switch. */
    available?: boolean;
    /** Something sits along the pane's bottom edge (the editor's crafts
     *  drawer, shut): the bottom chrome rises clear of it. */
    liftBottom?: boolean;
    /** Which view is up. */
    is3d: boolean;
    /** First person — the model in your hands. Only offered for weapons. */
    held?: boolean;
    heldAvailable?: boolean;
    /** The mount is still fetching. */
    busy?: boolean;
    /** Rarity colour, for the glow behind the model. */
    rarity?: string | null;
    /** This pane is the fullscreen element right now. */
    fullscreen?: boolean;
    /**
     * The pane runs to the edges of whatever contains it — the caller pulls it
     * out past its own padding with a negative margin, and this drops the
     * rounding so the corner that shows is the CARD's, not two nested ones.
     *
     * The padding is for text. A render is not text: an inset canvas reads as a
     * picture of a weapon pasted into a page, and the same weapon reaching the
     * edges reads as a window.
     */
    bleed?: boolean;
    /** Passed through to the control bar. */
    stageKeys?: StageKey[];
    edit?: boolean;
    rotate?: boolean;
    inspect?: (() => InspectTransport | null) | null;
    /** Pre-filled issue link. Absent hides the link. */
    reportHref?: string | null;
    /** Offer "save image" — false while there is nothing rendered to save. */
    canSave?: boolean;
  }>(),
  {
    available: true,
    held: false,
    heldAvailable: false,
    busy: false,
    rarity: null,
    fullscreen: false,
    bleed: false,
    stageKeys: () => [],
    edit: false,
    rotate: false,
    inspect: null,
    reportHref: null,
    canSave: false,
  },
);

const emit = defineEmits<{
  (e: "update:is3d", v: boolean): void;
  (e: "update:held", v: boolean): void;
  (e: "inspect-play", on: boolean): void;
  (e: "inspect-seek", t: number): void;
  (e: "save"): void;
}>();

/**
 * The pane itself and the 3D host, handed back to the caller.
 *
 * `useViewerMount` and `useViewerStage` both take GETTERS for their elements, so
 * a caller reads these off the component instance — `host: () => stage.value
 * ?.hostEl` — and nothing has to be passed down as a prop.
 */
const stageEl = ref<HTMLElement | null>(null);
const hostEl = ref<HTMLElement | null>(null);
defineExpose({ stageEl, hostEl });

/**
 * THE LAST FRAME, HELD ACROSS A REMOUNT.
 *
 * Putting the weapon in your hands rebuilds the viewer — the arms are a second
 * GLB and the weapon re-parents onto a hand bone, neither of which is a live
 * setter — so the canvas is destroyed and another is built in its place.
 * Between those two the pane is empty, and what the eye sees is the model
 * vanishing, a spinner, then a differently-framed model appearing: a jolt in
 * the middle of what should read as one continuous view.
 *
 * The 2D canvas the viewer blits into can be read at any time, so the frame
 * that was on screen is copied out before it goes and held over the pane until
 * the new one is drawing, then faded. Nothing about the viewer changes; the gap
 * is covered by what was there a moment ago.
 *
 * COPIED CANVAS TO CANVAS, not through a PNG. It was `toDataURL("image/png")`
 * of every canvas in the pane — a full-resolution PNG encode on the main thread
 * at the very moment of the click, twice in Safari (the shared WebGL canvas
 * sits in the pane there too): 50-130 ms before the switch into first person
 * could even begin (Chromium, WebKit, 2026-12-09). A drawImage is a GPU copy
 * of the same pixels.
 */
const frozen = ref(false);
const frozenEl = ref<HTMLCanvasElement | null>(null);
let freezeTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => props.busy,
  (busy) => {
    clearTimeout(freezeTimer);
    if (busy) {
      if (frozen.value) return;
      const out = frozenEl.value;
      if (!out) return;
      // A viewer drawing straight to the screen (`directgl`, Safari's default)
      // keeps nothing in its 2D canvas; this asks it to copy one frame there
      // first. Synchronous, so the frame is in place for the copy below.
      hostEl.value?.dispatchEvent(new Event("cs2-hold-frame"));
      for (const c of hostEl.value?.querySelectorAll("canvas") ?? []) {
        // The blit target is the viewer's 2D canvas. A WebGL canvas answers
        // null here (it has its own context), and without
        // preserveDrawingBuffer it would read back blank anyway.
        if (!c.width || !c.height || !c.getContext("2d")) continue;
        try {
          out.width = c.width;
          out.height = c.height;
          out.getContext("2d")?.drawImage(c, 0, 0);
          frozen.value = true;
        } catch {
          /* a tainted canvas is not worth failing a transition over */
        }
        break;
      }
      return;
    }
    // A beat of overlap: `busy` clears when the mount RESOLVES, and the first
    // frame lands after that.
    freezeTimer = setTimeout(() => {
      frozen.value = false;
      // The copy is a full-resolution frame: give it back once it has faded.
      freezeTimer = setTimeout(() => {
        if (frozen.value || !frozenEl.value) return;
        frozenEl.value.width = 0;
        frozenEl.value.height = 0;
      }, 400);
    }, 140);
  },
);
onBeforeUnmount(() => clearTimeout(freezeTimer));

/**
 * THE 2D ART, WHILE THE MODEL LOADS.
 *
 * Equipping a skin lands on Focus in 3D, and a cold model takes 2.5-5s to
 * come up. For all of it the pane was the empty backdrop and a spinner — a
 * blank stage in the moment the user most wants to see what they just put on
 * (usability audit, 2026-12-10). The item's 2D art is already loaded: it is
 * the picture the 2D tab shows, in the `flat` slot below, kept mounted. So it
 * stands in the model's place until the model is drawing, then fades out
 * over it.
 *
 * NOT DURING A HAND-OVER. A remount with a model already on screen (into
 * first person and back) holds that model's last frame instead (`frozen`
 * above): the art would be a step BACK from the model, then forward again.
 * The art is for a pane with no model in it yet.
 *
 * "fading" keeps it on screen at opacity 0 for the fade, with the same beat
 * of overlap the frozen frame takes — `busy` clears when the mount resolves,
 * and the first frame lands after that.
 */
const artCover = ref<"off" | "on" | "fading">("off");
let coverTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * The model's first frame, heard from the viewer (cs2-viewer-first-frame on
 * the host): the art goes the moment there is a model under it. It used to
 * wait a fixed 140 ms after the mount resolved and then fade for 300 ms, so
 * a model that was ready at once still looked unfinished for 0.44 s (load-time
 * budget, 2026-12-11). FIRST_FRAME_WAIT_MS is only the fallback for a viewer
 * that never says.
 */
const FIRST_FRAME_WAIT_MS = 400;
const ART_FADE_MS = 160;
let frameSeen = false;
function onFirstFrame() {
  frameSeen = true;
  if (artCover.value === "on" && !props.busy) fadeArt();
}
function fadeArt() {
  clearTimeout(coverTimer);
  artCover.value = "fading";
  coverTimer = setTimeout(() => (artCover.value = "off"), ART_FADE_MS + 20);
}
/** The art's fade has ended: the model is all there is (a test rig waits on it). */
function onArtFaded(e: TransitionEvent) {
  if (e.propertyName === "opacity" && artCover.value !== "on") loadMark("stage-clear");
}
watch(
  () => [props.is3d, props.busy, frozen.value] as const,
  ([is3d, busy, held]) => {
    clearTimeout(coverTimer);
    if (!is3d) {
      artCover.value = "off";
      return;
    }
    if (busy && !held) {
      // A new mount: its first frame is still to come.
      frameSeen = false;
      artCover.value = "on";
      return;
    }
    if (artCover.value !== "on") return;
    if (frameSeen) fadeArt();
    else coverTimer = setTimeout(fadeArt, FIRST_FRAME_WAIT_MS);
  },
  { immediate: true },
);
onBeforeUnmount(() => clearTimeout(coverTimer));
const slots = useSlots();

/**
 * A HAND ON THE MODEL — see stageGesture. A drag (a press that has moved a
 * few pixels: a click on the model is not a drag, and flashing the chips on
 * every click reads as flicker), a pinch, or a scroll, on the model's own
 * canvas. Not the controls: pressing Fire is not handling the model.
 *
 * Capture on the pane: the viewer binds its own pointerdown on the canvas's
 * container with capture and may claim the press, and capture at an ancestor
 * hears it first. The release is heard on the window, where it lands even
 * when the pointer left the pane mid-drag.
 */
let gestureOff: ReturnType<typeof setTimeout> | undefined;
const pressed = new Map<number, { x: number; y: number }>();
function gestureNow(on: boolean, linger = 0) {
  clearTimeout(gestureOff);
  if (on) stageGesture.value = true;
  else gestureOff = setTimeout(() => (stageGesture.value = false), linger);
}
const onModel = (e: Event) => props.is3d && !!hostEl.value?.contains(e.target as Node);
function onGestureDown(e: PointerEvent) {
  if (!onModel(e)) return;
  pressed.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pressed.size === 1) {
    window.addEventListener("pointermove", onGestureMove, true);
    window.addEventListener("pointerup", onGestureUp, true);
    window.addEventListener("pointercancel", onGestureUp, true);
  }
}
function onGestureMove(e: PointerEvent) {
  const at = pressed.get(e.pointerId);
  if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 4) gestureNow(true);
}
function onGestureUp(e: PointerEvent) {
  pressed.delete(e.pointerId);
  if (pressed.size) return;
  stopGestureListen();
  if (stageGesture.value) gestureNow(false, 450);
}
function stopGestureListen() {
  window.removeEventListener("pointermove", onGestureMove, true);
  window.removeEventListener("pointerup", onGestureUp, true);
  window.removeEventListener("pointercancel", onGestureUp, true);
}
/** A scroll is a zoom: on while the wheel turns, off a beat after it stops. */
function onGestureWheel(e: WheelEvent) {
  if (!onModel(e)) return;
  gestureNow(true);
  gestureNow(false, 650);
}
watch(stageEl, (el, old) => {
  old?.removeEventListener("pointerdown", onGestureDown, true);
  old?.removeEventListener("wheel", onGestureWheel, true);
  el?.addEventListener("pointerdown", onGestureDown, true);
  el?.addEventListener("wheel", onGestureWheel, { capture: true, passive: true });
});
onBeforeUnmount(() => {
  stopGestureListen();
  clearTimeout(gestureOff);
  stageEl.value?.removeEventListener("pointerdown", onGestureDown, true);
  stageEl.value?.removeEventListener("wheel", onGestureWheel, true);
  stageGesture.value = false;
});


/** The two ways of looking at the MODEL, once you are looking at the model. */
const HELD_TABS = ["weapon", "held"] as const;
const HELD_LABEL: Record<string, string> = {
  weapon: "The weapon on its own",
  held: "First person — the weapon in your hands (V)",
};
const heldOn = computed(() => (props.held ? "held" : "weapon"));

const iconBox = (k: string) => ACTION_ICON_BOX[k as keyof typeof ACTION_ICON_BOX] ?? ACTION_ICON_VIEWBOX;
const iconMarkup = (k: string) => ACTION_ICON[k as keyof typeof ACTION_ICON] ?? "";

/**
 * WHERE THE PANE'S OWN CHROME SITS.
 *
 * A bleeding pane's edge IS the card's edge, so chrome pinned to it lands in
 * the card's padding — the held toggle ended up flush against the border with
 * the item's name inset 32px above it. Bleeding therefore re-states the padding
 * the pane was pulled out of, and everything lines up with the text again.
 */
const chromeTL = computed(() => (props.bleed ? (isCompact.value ? "left-4 top-3" : "left-8 top-5") : "left-0 top-0"));
// Lifted: above a 36px lip along the bottom edge (liftBottom), with the usual gap.
const chromeBC = computed(() => (props.liftBottom ? "bottom-11" : props.bleed ? (isCompact.value ? "bottom-3" : "bottom-4") : "bottom-2"));
/** The whole bottom row's box: the same bottom edge, and the sides the corner
 *  chrome used to be pinned to. */
const chromeBottom = computed(() => [chromeBC.value, props.bleed && !isCompact.value && !props.liftBottom ? "inset-x-8" : "inset-x-4"]);

/**
 * THE BOTTOM ROW: report · control bar · weapon/first-person + camera.
 *
 * Three things used to be pinned independently — the link to the bottom-left
 * corner, the bar to the centre, the switch and the camera to the bottom-right
 * corner — and nothing kept them apart. The bar grows with what the item
 * supports (first person adds four actions and a volume), and on the Mac's
 * Focus view Inspect, Deploy and Mute ended up under the switch; on the phone
 * Deploy, the volume and the editor's "Show the other side" did (usability
 * audit, 2026-12-10, shots c-fpv-bar / mac-51-fpv / m-phone-bars).
 *
 * Now they are one grid, and a grid's cells cannot overlap:
 *   · ONE ROW when the bar fits centred with each side group in its half —
 *     `1fr auto 1fr`, the bar in the middle column. Same picture as before
 *     wherever there was room for it.
 *   · TWO ROWS otherwise: the link and the switch on a row of their own, the
 *     bar under them across the full width — and the bar itself wraps by
 *     group if even that is too narrow (ViewerControls), which on a phone in
 *     first person puts the actions on a second line.
 * Measured rather than guessed from a breakpoint: what has to fit changes with
 * the item, the mode and the pane, not just the screen.
 */
const bottomEl = ref<HTMLElement | null>(null);
const leftEl = ref<HTMLElement | null>(null);
const rightEl = ref<HTMLElement | null>(null);
const barCmp = ref<{ naturalWidth: () => number; $el: HTMLElement } | null>(null);
const stackBottom = ref(false);
/** The grid's column gap, in px — `gap-x-2`. */
const BOTTOM_GAP = 8;
function measureBottom() {
  const box = bottomEl.value;
  if (!box) return;
  const side = Math.max(leftEl.value?.offsetWidth ?? 0, rightEl.value?.offsetWidth ?? 0);
  const bar = barCmp.value?.naturalWidth() ?? 0;
  stackBottom.value = bar > 0 && bar + 2 * side + 2 * BOTTOM_GAP > box.clientWidth;
}
/**
 * Re-measured a frame later, not inside the observer: switching the row to two
 * lines resizes the very elements being observed, and doing it in the callback
 * makes the browser report a ResizeObserver loop as a page error.
 */
let measureRaf = 0;
const bottomRO =
  typeof ResizeObserver === "undefined"
    ? null
    : new ResizeObserver(() => {
        cancelAnimationFrame(measureRaf);
        measureRaf = requestAnimationFrame(measureBottom);
      });
onBeforeUnmount(() => cancelAnimationFrame(measureRaf));
watch(
  () => [bottomEl.value, leftEl.value, rightEl.value, barCmp.value?.$el] as const,
  (els) => {
    bottomRO?.disconnect();
    for (const el of els) if (el instanceof HTMLElement) bottomRO?.observe(el);
    measureBottom();
  },
  { flush: "post" },
);
onBeforeUnmount(() => bottomRO?.disconnect());
const bottomGrid = computed(() =>
  stackBottom.value
    ? { gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gridTemplateAreas: '"left right" "bar bar"' }
    : { gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr)", gridTemplateAreas: '"left bar right"' },
);

/**
 * "Report a problem" ON ITS OWN DARK CHIP. It was 9px of 45%-grey text over
 * the picture, which over a sunlit wall is no text at all (audit, shots
 * mac-34-focus-3d-hover / m-orbit-zoom). The chip is solid enough to read on
 * any scene and small enough not to matter; it fades while the model is
 * being handled (stageGesture).
 */
const REPORT_LINK =
  "touch-hit block whitespace-nowrap rounded-md px-2 py-1 text-f10 uppercase tracking-cs2 text-foreground/85 transition-[color,opacity] duration-200 hover:text-foreground hover:underline underline-offset-2";
const CHIP_BG = { background: "rgba(9, 9, 11, 0.84)", boxShadow: "inset 0 0 0 1px rgba(255, 255, 255, 0.08)" };

/**
 * The 3D view's backdrop, in CSS, from the first frame.
 *
 * The viewer paints its backdrop (the CS2 haze, or a scene photo) on its own
 * canvas, and the canvas has nothing to show until the model loads. Until then
 * the pane was the dark card with the rarity glow, and it jumped to a light grey
 * haze the moment the model landed. This puts the same picture behind the host,
 * so the canvas paints over what is already there.
 *
 * The haze stops are read off the live canvas (top to bottom; it does not vary
 * across), not taken from the gradient viewer3d paints — that one goes through
 * the rig's exposure on the way to the screen.
 */
const DAYLIGHT_HAZE =
  "linear-gradient(180deg, #737e85 0%, #7e898f 10%, #8a939a 20%, #949da3 30%, #a1aaae 42%, #9fa5a6 50%, #9d9e9b 60%, #92928d 70%, #87857f 80%, #7a776f 90%, #706b62 100%)";
/** Is the scenery up a 3D scene — the only kind the camera pad adjusts. */
const sceneryIs3d = computed(() => {
  void choicesVersion.value;
  return !!viewerEnvironment(choiceValue("env")).vanity;
});
const WINTER_HAZE = "linear-gradient(180deg, #6f7c88 0%, #9ba6af 42%, #9fa6ac 60%, #777e85 100%)";
const backdropStyle = computed(() => {
  void choicesVersion.value;
  const env = viewerEnvironment(choiceValue("env"));
  // A 3D SCENERY OPENS ON BLACK (user, 2026-12-08): the scene's wireframe
  // rises out of it, then the scene. No photograph first.
  let stored: string | null = null;
  try {
    stored = localStorage.getItem("viewer3d.env");
  } catch {
    /* no storage */
  }
  // A scene no preset names reads as the default until the scene index has
  // loaded: its stored key says it is 3D already.
  if (env.vanity || isIndexedSceneKey(stored)) return { background: "#05070a" };
  // The winter haze (Cobblestone with no scene yet): the cold plate's own
  // stops, so the pane does not jump from the warm haze when the canvas paints.
  if (env.daylight === "winter") return { background: WINTER_HAZE };
  if (env.daylight) return { background: DAYLIGHT_HAZE };
  if (env.backdrop) return { background: `center / cover no-repeat url("${env.backdrop.image}")` };
  return null;
});
</script>

<template>
  <!-- min-h so the pane has a height before anything is in it: the canvas is
       height:100%, and against a flex-sized (indefinite) host it would fall back
       to its drawing-buffer height and grow the column. -->
  <!-- overflow-hidden CLIPS THE GLOW. It is a blurred `absolute inset-0`, and a
       30px blur paints well outside the box that owns it — which is why the
       rarity light was washing across the spec column and the card's own padding
       instead of lighting the model. rounded so the clip follows a corner rather
       than cutting a square out of the card. -->
  <div
    ref="stageEl"
    class="relative flex min-h-[320px] w-full flex-1 items-center justify-center overflow-hidden"
    :class="[fullscreen && 'bg-background', !bleed && 'rounded-xl']"
  >
    <!-- The rarity glow, then a grid that fades out before it reaches the edges.
         Both sit behind everything (no z), both are pointer-transparent: they
         are lighting, not surface. A fullscreen pane composites against the
         browser's own backdrop rather than the panel, which is why the explicit
         background above matters — without it these two float over black. -->
    <span v-if="rarity" class="pointer-events-none absolute inset-0" :style="glowStyle(rarity, 0.3)"></span>
    <span
      class="pointer-events-none absolute inset-0 z-[1] opacity-[0.045]"
      style="background-image: linear-gradient(rgba(255,255,255,0.7) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.7) 1px, transparent 1px); background-size: 44px 44px; -webkit-mask-image: radial-gradient(ellipse at center, black 25%, transparent 72%); mask-image: radial-gradient(ellipse at center, black 25%, transparent 72%)"
    ></span>

    <!-- The 3D backdrop, there before the canvas has anything to paint (see
         backdropStyle). Over the glow and the grid, which the canvas covers
         anyway once it draws. -->
    <span v-if="is3d && backdropStyle" class="pointer-events-none absolute inset-0 z-[1]" :style="backdropStyle"></span>

    <!-- The flat artwork. Kept mounted under `v-show` so a 2D↔3D flip does not
         re-run its own enter transition every time — and so it is there to
         stand in for a model that is still loading (artCover): over the host
         then, and fading out once the model draws. -->
    <div
      v-show="!is3d || artCover !== 'off'"
      class="flex h-full w-full items-center justify-center"
      :class="is3d ? 'pointer-events-none absolute inset-0 z-[3] transition-opacity duration-150' : 'relative z-[2]'"
      :style="is3d && artCover === 'fading' ? { opacity: 0 } : undefined"
      @transitionend.self="onArtFaded"
    >
      <slot name="flat" />
    </div>

    <!-- absolute, not h-full — see the note on min-h above. -->
    <div v-show="is3d" ref="hostEl" class="absolute inset-0 z-[2]" @cs2-viewer-first-frame="onFirstFrame"></div>
    <!-- The held frame, over the gap. `object-contain` so a pane that resized
         mid-swap shows the old frame at its own shape rather than stretched. -->
    <Transition enter-active-class="transition-opacity duration-150" leave-active-class="transition-opacity duration-200" leave-to-class="opacity-0">
      <canvas v-show="is3d && frozen" ref="frozenEl" aria-hidden="true" class="pointer-events-none absolute inset-0 z-[3] h-full w-full object-contain" />
    </Transition>
    <!-- Loading. Over the 2D art (artCover) it is a small chip along the
         bottom, where the control bar will be — the art is the picture now,
         and a spinner over the middle of it would cover the item. With no art
         to show, the spinner in the middle as before. -->
    <div v-if="is3d && busy && !frozen && !slots.flat" class="absolute inset-0 z-[3] grid place-items-center">
      <div class="over-art flex flex-col items-center gap-3 text-muted-foreground">
        <Loader2 class="h-6 w-6 animate-spin text-[color:var(--acc)]" />
        <span class="text-f11 uppercase tracking-cs2">Loading 3D model…</span>
      </div>
    </div>
    <div v-else-if="is3d && busy && !frozen" class="pointer-events-none absolute inset-x-0 z-[4] flex justify-center" :class="chromeBC">
      <span class="flex items-center gap-2 rounded-full px-3 py-1.5 text-f10 uppercase tracking-cs2 text-foreground/80" :style="CHIP_BG">
        <Loader2 class="h-3.5 w-3.5 animate-spin text-[color:var(--acc)]" />
        Loading 3D model…
      </span>
    </div>

    <!-- The pane's top-left corner, for whatever the caller floats there. The
         held toggle used to live here; it sits with the other viewer controls
         at the bottom now — it is a control on the VIEW, and the corner over
         the model is where the item's own name and price are. -->
    <div v-if="$slots.tools" class="absolute z-[5] flex items-center gap-1.5" :class="chromeTL">
      <slot name="tools" />
    </div>

    <!-- Anything else the caller wants in the pane, in its coordinate space. -->
    <slot name="chrome" />

    <!-- The Scenery picker's "Adjust camera": drags here move a 3D scene's
         camera instead of the item, until Done (SceneCamPad). -->
    <SceneCamPad v-if="is3d && !busy && sceneCamAdjusting && sceneryIs3d" :lift="liftBottom" />

    <!-- THE VIGNETTE, and it is CSS rather than a shader pass.
         A frame reads as photographed rather than rendered largely because its
         corners fall off, and the cheapest honest way to do that is one
         gradient over the canvas: no pass, no render target, nothing in the
         way of the model. skincraft ship exactly this — their shader carries a
         vignette that is compiled in and never enabled, while the one you
         actually see is a CSS overlay at 0.6. The stop table is theirs; the
         mid-stops are what stop it banding on a flat sky.
         3D only: the flat artwork is a cut-out on a card and darkening its
         corners just dirties the card. -->
    <span
      v-if="is3d"
      class="pointer-events-none absolute inset-0 z-[4]"
      style="background: radial-gradient(ellipse at center, rgba(0,0,0,0) 0%, rgba(0,0,0,0.02) 25%, rgba(0,0,0,0.08) 50%, rgba(0,0,0,0.22) 75%, rgba(0,0,0,0.38) 90%, rgba(0,0,0,0.48) 95%, rgba(0,0,0,0.6) 100%)"
    ></span>

    <!-- THE BOTTOM ROW (see measureBottom): what you do WITH the picture —
         report it — on the left, how you move it in the middle, which picture
         it is and taking one of it on the right. One grid, so the three can
         never sit on each other; two rows when one cannot hold them.
         Pointer-transparent between the groups: the empty stretches of the
         row are stage, and a drag there turns the model.
         ABOVE the vignette (z-5 against its z-4): the corners it darkens are
         exactly where these sit, and the bar read dimmer than it is. -->
    <div
      v-if="is3d && (reportHref || !busy)"
      ref="bottomEl"
      class="pointer-events-none absolute z-[5] grid items-end gap-x-2 gap-y-2"
      :class="chromeBottom"
      :style="bottomGrid"
    >
      <div class="flex min-w-0 items-end justify-start" style="grid-area: left">
        <a
          v-if="reportHref"
          ref="leftEl"
          :href="reportHref"
          target="_blank"
          rel="noopener noreferrer"
          class="pointer-events-auto"
          :class="REPORT_LINK"
          :style="[CHIP_BG, gestureFadeStyle(stageGesture)]"
          title="Open a GitHub issue pre-filled with this item's details"
        >
          Report a problem
        </a>
      </div>

      <!-- How you move the picture. Recedes to 70% until hovered so it reads
           as chrome rather than as part of the item. -->
      <ViewerControls
        v-if="!busy"
        ref="barCmp"
        variant="overlay"
        :edit="edit"
        :rotate="rotate"
        :inspect="inspect"
        :stage="stageKeys"
        class="pointer-events-auto min-w-0 justify-self-center"
        style="grid-area: bar"
        @inspect-play="(on) => emit('inspect-play', on)"
        @inspect-seek="(t) => emit('inspect-seek', t)"
      />

      <!-- Which picture, and taking one of it. Deliberately not in the bar —
           the bar grows and shrinks with what the item supports (a charm adds
           a control, an agent adds a pose), and anything sharing its row moved
           every time. At the row's right end these two stay where the hand
           learned they are.

           SAVE IS A CAMERA, not the words "save image" in the corner: same
           height as the toggle beside it, reads at a glance, and a control that
           comes and goes no longer shifts a line of text around. -->
      <div class="flex min-w-0 items-end justify-end" style="grid-area: right">
        <div v-if="!busy && ((available && heldAvailable) || canSave)" ref="rightEl" class="pointer-events-auto flex flex-none items-center gap-2">
          <PillTabs
            v-if="available && heldAvailable"
            :items="HELD_TABS"
            :item-key="(k) => k"
            :item-title="(k) => HELD_LABEL[k]"
            :active="heldOn"
            button-class="relative z-[1] flex items-center rounded-md px-2 py-1 transition-colors"
            @select="(k) => emit('update:held', k === 'held')"
          >
            <template #default="{ item: k }">
              <svg class="h-4 w-4" :viewBox="iconBox(k)" fill="currentColor" aria-hidden="true" v-html="iconMarkup(k)" />
            </template>
          </PillTabs>
          <button
            v-if="canSave"
            class="grid h-8 w-8 place-items-center rounded-lg bg-muted text-muted-foreground transition-colors hover:text-foreground"
            title="Save this view as a PNG"
            @click="emit('save')"
          >
            <Camera class="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>

  </div>
</template>
