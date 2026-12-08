<script setup lang="ts">
// THE SCENE CAMERA PAD: line a 3D scene up behind the item, then read off the
// numbers to make them the scene's default.
//
// Opened from the Scenery picker ("Adjust camera"). While it is up it covers
// the 3D view, so drags move the SCENE's camera instead of turning the item:
//   drag            turn the scene round the item (yaw) and tilt it (pitch)
//   shift + drag    raise / lower the room under the item (lift)
//   scroll          move the scene camera closer / further (distance)
// The offsets live per map in src/sceneCam.ts (localStorage) and the viewer
// applies them live. "Copy" puts the line a preset's `vanity.view` takes on
// the clipboard; "Reset" goes back to the preset's default.
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Check, Copy, Move3d, RotateCcw, X } from "lucide-vue-next";
import { choiceValue, choicesVersion } from "../devFlags";
import { viewerEnvironment, type SceneView } from "../viewerEnvironments";
import {
  activeSceneSpot,
  resetSceneView,
  sceneCamAdjusting,
  sceneCamVersion,
  sceneView,
  sceneViewCode,
  sceneViewEdited,
  sceneViewKey,
  setSceneView,
} from "../sceneCam";
import { resolveSceneMap } from "../sceneIndex";

/** Clear of the control bar, and of a drawer along the pane's bottom edge. */
defineProps<{ lift?: boolean }>();

const env = computed(() => {
  void choicesVersion.value;
  return viewerEnvironment(choiceValue("env"));
});

/** The map the scene behind the item is, once a pattern has been resolved. */
const map = ref<string | null>(null);
const missing = ref(false);
watch(
  () => env.value.vanity?.map,
  async (name) => {
    map.value = null;
    missing.value = false;
    // Not a 3D scenery any more (picked another card): the pad has nothing
    // to adjust.
    if (!name) {
      sceneCamAdjusting.value = false;
      return;
    }
    const m = await resolveSceneMap(name);
    if (env.value.vanity?.map !== name) return;
    map.value = m;
    missing.value = !m;
  },
  { immediate: true },
);

/** The offsets' key: the map, per item slot (the viewer on screen says which
 *  slot its scene is drawn from — the weapon's, the knife's, the gloves'). */
const key = computed(() => (map.value ? sceneViewKey(map.value, activeSceneSpot.value) : null));
const view = computed<SceneView | null>(() => {
  void sceneCamVersion.value;
  if (!key.value) return null;
  // Only the weapon slot has a preset line-up to start from.
  return sceneView(key.value, activeSceneSpot.value && activeSceneSpot.value !== "weapon" ? undefined : env.value.vanity?.view);
});
const edited = computed(() => {
  void sceneCamVersion.value;
  return !!key.value && sceneViewEdited(key.value);
});

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const wrap180 = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

let drag: { x: number; y: number; start: SceneView; lift: boolean } | null = null;
function down(e: PointerEvent) {
  if (!view.value || e.button !== 0) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, start: { ...view.value }, lift: e.shiftKey };
}
function move(e: PointerEvent) {
  if (!drag || !key.value) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  const s = drag.start;
  setSceneView(
    key.value,
    drag.lift
      ? { ...s, lift: +clamp(s.lift - dy * 0.004, -3, 3).toFixed(3) }
      : { ...s, yaw: +wrap180(s.yaw + dx * 0.15).toFixed(2), pitch: +clamp(s.pitch + dy * 0.12, -60, 60).toFixed(2) },
  );
}
function up() {
  drag = null;
}
function wheel(e: WheelEvent) {
  if (!view.value || !key.value) return;
  setSceneView(key.value, { ...view.value, dist: +clamp(view.value.dist * Math.exp(e.deltaY * 0.0012), 0.3, 4).toFixed(3) });
}

const copied = ref(false);
async function copy() {
  if (!view.value || !key.value) return;
  const text = sceneViewCode(key.value, view.value);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // No clipboard permission (an http page, an iframe): select-able text
    // below still has it.
  }
  copied.value = true;
  setTimeout(() => (copied.value = false), 1600);
}
function reset() {
  if (key.value) resetSceneView(key.value);
}
function done() {
  sceneCamAdjusting.value = false;
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") done();
}
onMounted(() => document.addEventListener("keydown", onKey));
onBeforeUnmount(() => document.removeEventListener("keydown", onKey));

const fmt = (n: number, d: number) => (n >= 0 ? "+" : "−") + Math.abs(n).toFixed(d);
</script>

<template>
  <!-- Over the 3D view (z 6: above the canvas and its vignette, under the
       header chrome) and taking its pointer: drags here move the scene, not
       the item. -->
  <div
    class="absolute inset-0 z-[6] touch-none select-none"
    style="cursor: grab; box-shadow: inset 0 0 0 2px hsl(var(--tac-amber, 33 94% 58%) / 0.55)"
    @pointerdown="down"
    @pointermove="move"
    @pointerup="up"
    @pointercancel="up"
    @wheel.prevent="wheel"
  >
    <div
      class="absolute flex flex-col gap-2 rounded-xl px-3.5 py-2.5"
      :style="{ bottom: lift ? '108px' : '64px' }"
      style="left: 50%; transform: translateX(-50%); max-width: calc(100% - 24px); background: rgba(8, 12, 18, 0.86); box-shadow: inset 0 0 0 1px rgba(255,255,255,0.1), 0 8px 24px rgba(0,0,0,0.45); cursor: default"
      @pointerdown.stop
      @wheel.stop
    >
      <div class="flex items-center gap-2 text-f11 uppercase tracking-cs2" style="color: #f3f5f7">
        <Move3d class="h-3.5 w-3.5 flex-none" style="color: hsl(var(--tac-amber, 33 94% 58%))" />
        <span class="font-semibold">Scene camera</span>
        <span class="truncate normal-case tracking-normal" style="color: #9aa4ae">{{ env.label }}<template v-if="map"> · {{ map }}</template></span>
      </div>
      <template v-if="view">
        <div class="grid grid-cols-4 gap-3 font-mono text-f11" style="color: #e8edf2">
          <div><div class="text-muted-foreground">YAW</div>{{ fmt(view.yaw, 1) }}°</div>
          <div><div class="text-muted-foreground">PITCH</div>{{ fmt(view.pitch, 1) }}°</div>
          <div><div class="text-muted-foreground">DISTANCE</div>{{ view.dist.toFixed(2) }}×</div>
          <div><div class="text-muted-foreground">LIFT</div>{{ fmt(view.lift, 2) }} m</div>
        </div>
        <div class="text-f11" style="color: #9aa4ae">Drag to turn and tilt · Shift + drag to raise or lower · Scroll to move closer</div>
        <code class="truncate rounded px-1.5 py-1 font-mono text-f11" style="background: rgba(0,0,0,0.4); color: #c9d3dc; user-select: all; -webkit-user-select: all">{{ sceneViewCode(key!, view) }}</code>
      </template>
      <div v-else-if="missing" class="text-f11" style="color: #9aa4ae">This scenery's 3D scene is not on this server yet — run the scenes extraction step.</div>
      <div v-else class="text-f11" style="color: #9aa4ae">Loading the scene…</div>
      <div class="flex items-center justify-end gap-1.5">
        <button
          v-if="view"
          class="flex h-7 items-center gap-1.5 rounded-md bg-muted px-2.5 text-f11 uppercase tracking-cs2 text-foreground transition-all hover:brightness-125 active:scale-95"
          @click="copy"
        >
          <Check v-if="copied" class="h-3.5 w-3.5" style="color: #6fd08c" />
          <Copy v-else class="h-3.5 w-3.5" />
          {{ copied ? "Copied" : "Copy numbers" }}
        </button>
        <button
          v-if="view && edited"
          class="flex h-7 items-center gap-1.5 rounded-md bg-muted px-2.5 text-f11 uppercase tracking-cs2 text-foreground transition-all hover:brightness-125 active:scale-95"
          @click="reset"
        >
          <RotateCcw class="h-3.5 w-3.5" /> Reset
        </button>
        <button
          class="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-f11 uppercase tracking-cs2 transition-all hover:brightness-110 active:scale-95"
          style="background: hsl(var(--tac-amber, 33 94% 58%)); color: #111"
          @click="done"
        >
          <X class="h-3.5 w-3.5" /> Done
        </button>
      </div>
    </div>
  </div>
</template>
