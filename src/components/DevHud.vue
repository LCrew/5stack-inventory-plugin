<script setup lang="ts">
/**
 * Settings.
 *
 * This started as a developer HUD — a list of debug switches that used to be
 * query params you had to know existed — and grew a user half when bloom
 * landed. By 2026-12 it was one long scroll a non-technical owner had to read
 * end to end: thirteen lighting buttons (the 3D scenes twice), three bloom
 * sliders with renderer notes ("csgoskins use 1.2", "LINEAR light"), a switch
 * called "Draw straight to screen" whose hint quoted frame rates, "Motion"
 * (which does nothing on a weapon), and under "Advanced" eighteen diagnostics
 * and seventeen dials. The badge counted switches only, Reset threw away the
 * lighting and the volume without asking, and the sliders wore the wear
 * scale's green-to-red track (usability audit, 2026-12-10).
 *
 * Now it is SETTINGS, in five short sections a user can scan:
 *
 *   · LIGHTING — CS2's own lighting and the PICTURE sceneries. The 3D scenes
 *     are the Scenery deck's (the owner's split, 2026-12-08: the deck shows
 *     3D only, the pictures and CS2 lighting live here). A 3D scene that is
 *     the current pick still shows, as the selected first row, so what is on
 *     screen is always findable here.
 *   · LOOK — Glow Off / Subtle / Strong, and Game colours.
 *   · MOTION — Auto-rotate Never / 3 s / 6 s / 10 s.
 *   · SOUND — weapon sounds and their volume (the first-person bar's slider is
 *     the same stored value).
 *   · PERFORMANCE — the Safari direct-draw switch, in plain words.
 *
 * and DEVELOPER TOOLS, collapsed at the bottom and only for someone who asked
 * for them (`?dev=1`, remembered) or an admin. Everything that makes a correct
 * render look broken on purpose, and every dial, lives there.
 *
 * Every hint a user sees is one plain line. Text is 12px or more on a touch
 * screen, and every control there is at least 40px tall.
 */
import { computed, inject, isRef, onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import { Box, Check, ChevronRight, RotateCcw, X } from "lucide-vue-next";
import {
  CHOICES, FLAGS, NUMBERS, changedSettings, choiceValue, choicesVersion, clearNumber, devToolsOptIn,
  flagValue, flagsVersion, numberValue, numbersVersion, resetSettings, setChoice, setFlag, setNumber,
  type DevChoice, type DevFlag, type DevNumber,
} from "../devFlags";
import { DEFAULT_ENVIRONMENT, LIGHTING_CHOICES, viewerEnvironment, type ViewerEnvironment } from "../viewerEnvironments";
import { loadIndexedScenes } from "../indexedScenes";
import { sceneryCard } from "../sceneryCards";
import { isCoarse } from "../responsive";

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** The app says this user is an admin: Developer tools are offered
     *  without `?dev=1`. Falls back to an injected `settingsAdmin`. */
    admin?: boolean | null;
  }>(),
  { admin: null },
);
const emit = defineEmits<{ (e: "close"): void }>();

const tr = inject<(k: string, f: string, n?: Record<string, unknown>) => string>("tr", (_k, f) => f);
const injectedAdmin = inject<Ref<boolean> | boolean>("settingsAdmin", false);
const isAdmin = computed(() => props.admin ?? (isRef(injectedAdmin) ? injectedAdmin.value : injectedAdmin));
/** Developer tools: asked for with `?dev=1` (devFlags), or an admin. */
const devShown = computed(() => devToolsOptIn.value || isAdmin.value);

// Everything reads through the version refs: localStorage has no reactivity of
// its own, and polling it would be worse than a counter.
const flag = (name: string) => {
  void flagsVersion.value;
  return flagValue(name);
};
const num = (name: string) => {
  void numbersVersion.value;
  return numberValue(name);
};
const pick = (name: string) => {
  void choicesVersion.value;
  return choiceValue(name);
};

/**
 * Most switches are read when the viewer is built, so a live viewer does not
 * see the change. Rather than pretend otherwise, the panel says a reload is
 * pending and offers it. The live ones (`remount: false`) do not set this.
 */
const dirty = ref(false);
function toggle(f: DevFlag) {
  setFlag(f.name, !flagValue(f.name));
  if (f.remount !== false) dirty.value = true;
}
const reload = () => window.location.reload();

// ---- sizes ---------------------------------------------------------------------
// At least 12px of text and 40px of control on a touch screen (the owner's
// phone is the main device); the desktop keeps the denser sizes.
const T = computed(() =>
  isCoarse.value
    ? { label: "text-f13", hint: "text-f12", head: "text-f12", row: "min-h-10", seg: "h-10 text-f12", btn: "h-10 px-3 text-f12" }
    : { label: "text-f12", hint: "text-f11", head: "text-f11", row: "min-h-8", seg: "h-8 text-f11", btn: "h-8 px-2.5 text-f11" },
);

// ---- LIGHTING --------------------------------------------------------------------
const THUMBS = import.meta.glob("../assets/scenery/*.webp", { eager: true, query: "?url", import: "default" }) as Record<string, string>;
const thumbOf = (e: ViewerEnvironment): string | null =>
  THUMBS[`../assets/scenery/${e.key}.webp`] ?? sceneryCard(e.key) ?? e.backdrop?.image ?? null;

/**
 * CS2 lighting, then the pictures: the default first, the rest of its map
 * beside it, then the others as declared. No 3D scene — those are the Scenery
 * deck's. Re-read when runtime sceneries land (they bump the choices).
 */
const lightingRows = computed<ViewerEnvironment[]>(() => {
  void choicesVersion.value;
  const pictures = LIGHTING_CHOICES.filter((e) => e.scenery === "picture");
  const rank = (e: ViewerEnvironment) => (e.key === DEFAULT_ENVIRONMENT ? 0 : e.key.startsWith(DEFAULT_ENVIRONMENT) ? 1 : 2);
  const sorted = pictures.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i).map((x) => x.e);
  return [...LIGHTING_CHOICES.filter((e) => e.key === "cs2"), ...sorted];
});
const envNow = computed(() => pick("env"));
/** The current pick when it is a 3D scene: shown first, selected, so what is
 *  on screen is always visible here even though it is chosen in the deck. */
const scene3d = computed(() => {
  const e = viewerEnvironment(envNow.value);
  return e.key === envNow.value && (e.scenery === "3d" || e.vanity) ? e : null;
});
const pickEnv = (key: string) => setChoice("env", key);

// ---- LOOK ------------------------------------------------------------------------
/**
 * GLOW, as three steps rather than a switch and three sliders. Subtle is the
 * shipped default (bloom on, strength 0.05: the dialled-in set — tiny is the
 * whole trick at this exposure). STRONG is 0.12, picked on the worst case, a
 * white Printstream (2026-12-10): in Italy and in CS2 lighting it glows
 * clearly more than Subtle and the print on the receiver still reads; at 0.15
 * the print starts washing out in CS2 lighting, and at 0.25 the gun is a
 * white blur. Radius and threshold stay where Developer tools put them.
 */
const GLOW_SUBTLE = 0.05;
const GLOW_STRONG = 0.12;
type Glow = "off" | "subtle" | "strong";
const GLOWS: Glow[] = ["off", "subtle", "strong"];
const GLOW_LABEL: Record<Glow, string> = { off: "Off", subtle: "Subtle", strong: "Strong" };
const glow = computed<Glow | null>(() => {
  if (!flag("bloom")) return "off";
  const s = num("bloomstrength");
  if (Math.abs(s - GLOW_SUBTLE) < 0.005) return "subtle";
  if (Math.abs(s - GLOW_STRONG) < 0.005) return "strong";
  return null;
});
function setGlow(g: Glow) {
  setFlag("bloom", g !== "off");
  if (g === "strong") setNumber("bloomstrength", GLOW_STRONG);
  else clearNumber("bloomstrength");
}

// ---- MOTION ----------------------------------------------------------------------
/** Auto-rotate, as the wait before the turntable starts; -1 is never
 *  (viewer3d.ts syncIdleSpin). 6 s is the shipped default. */
const SPINS: { value: number; label: string }[] = [
  { value: -1, label: "Never" },
  { value: 3, label: "3 s" },
  { value: 6, label: "6 s" },
  { value: 10, label: "10 s" },
];
const spinNow = computed(() => num("idlespin"));
const spinCustom = computed(() => !SPINS.some((s) => s.value === spinNow.value));
function setSpin(v: number) {
  if (v === NUMBERS.find((n) => n.name === "idlespin")?.dflt) clearNumber("idlespin");
  else setNumber("idlespin", v);
}

// ---- SOUND -----------------------------------------------------------------------
const volume = computed(() => Math.min(1, Math.max(0, num("fpvvolume"))));
const onVolume = (e: Event) => setNumber("fpvvolume", Math.round((e.target as HTMLInputElement).valueAsNumber * 100) / 100);

const flagSpec = (name: string) => FLAGS.find((f) => f.name === name)!;

// ---- badge, reset ------------------------------------------------------------------
const changedUser = computed(() => {
  void flagsVersion.value;
  void numbersVersion.value;
  void choicesVersion.value;
  return changedSettings("user");
});
const changedDev = computed(() => {
  void flagsVersion.value;
  void numbersVersion.value;
  void choicesVersion.value;
  return changedSettings("developer");
});
/** The header counts everything off its default, developer settings too: a
 *  switch left on should be visible, not rediscovered an hour later. */
const changedAll = computed(() => changedUser.value + changedDev.value);

/** RESET ASKS FIRST, in place — and never touches the lighting (devFlags,
 *  NOT_COUNTED). Developer tools reset from their own section. */
const confirming = ref<"user" | "developer" | null>(null);
function doReset(which: "user" | "developer") {
  resetSettings(which);
  confirming.value = null;
  dirty.value = true;
}

// ---- DEVELOPER TOOLS ------------------------------------------------------------
const devOpen = ref(false);
/**
 * The developer settings, in the groups someone tuning the viewer looks for.
 * By name, so a new dial lands in the right group from its prefix; anything
 * unmatched falls into its registry group.
 */
function devGroupOf(name: string, fallback: string): string {
  if (name === "inspectanim") return "Motion";
  if (name.startsWith("bloom")) return "Glow";
  if (name === "weather" || name.startsWith("rain") || name.startsWith("frost")) return "Weather";
  if (name.startsWith("scene")) return "Scene";
  if (name.startsWith("fpv")) return "First person";
  return fallback === "3D viewer" ? "Viewer" : fallback;
}
const DEV_ORDER = ["Motion", "Glow", "Weather", "Scene", "First person", "Viewer", "Patches", "Diagnostics"];
const devGroups = computed(() => {
  void flagsVersion.value;
  const groups = new Map<string, { flags: DevFlag[]; numbers: DevNumber[]; choices: DevChoice[] }>();
  const at = (g: string) => groups.get(g) ?? (groups.set(g, { flags: [], numbers: [], choices: [] }), groups.get(g)!);
  for (const f of FLAGS) if (f.audience !== "user") at(devGroupOf(f.name, f.group)).flags.push(f);
  // A dial whose switch is off is noise (a bloom slider with bloom off).
  for (const n of NUMBERS) if ((n.audience !== "user" || n.tools) && (!n.requires || flagValue(n.requires))) at(devGroupOf(n.name, n.group)).numbers.push(n);
  for (const c of CHOICES) if (c.audience !== "user") at(devGroupOf(c.name, c.group)).choices.push(c);
  return [...groups.entries()].sort((a, b) => DEV_ORDER.indexOf(a[0]) - DEV_ORDER.indexOf(b[0]));
});
const onDial = (n: DevNumber, e: Event) => setNumber(n.name, (e.target as HTMLInputElement).valueAsNumber);
/** Where a slider's amber fill ends — see `.setting-range` in the stylesheet. */
const fill = (v: number, min: number, max: number) => ({ "--fill": `${Math.round(((v - min) / (max - min || 1)) * 1000) / 10}%` });
const showNumber = (n: DevNumber, v: number) => (n.step >= 1 ? String(Math.round(v)) : v.toFixed(2));

function onKey(e: KeyboardEvent) {
  if (props.open && e.key === "Escape") emit("close");
}
onMounted(() => window.addEventListener("keydown", onKey));
onUnmounted(() => window.removeEventListener("keydown", onKey));
// The runtime sceneries (a 3D scene no preset names), so a stored one reads
// as itself rather than as the default until the deck happened to load them.
watch(
  () => props.open,
  (o) => {
    if (o) void loadIndexedScenes();
    else confirming.value = null;
  },
  { immediate: true },
);
</script>

<template>
  <!-- NO POSITIONING OF ITS OWN — the caller supplies it.
       This started as `position: fixed` and never appeared, because a fixed
       element is contained by the nearest transformed ancestor rather than the
       viewport, and the host panel had several between here and the document.
       ViewerSettingsButton teleports this to <body> and pins it under the cog,
       where `fixed` finally means what it says; this element still positions
       nothing, and the caller is still the only one that knows where it goes. -->
  <!-- OPAQUE: it floats over a lit 3D model, and every label in it was
       competing with whatever moved underneath. -->
  <div v-if="open" class="w-full rounded-lg border border-border bg-background shadow-xl">
    <div class="flex items-center gap-2 border-b border-border py-2 pl-3 pr-2">
      <span class="font-semibold uppercase tracking-cs2 text-foreground" :class="T.head">{{ tr('inventory.devhud.heading', 'Settings') }}</span>
      <span
        v-if="changedAll"
        class="rounded bg-[color:var(--acc)]/15 px-1.5 py-0.5 font-mono text-[color:var(--acc)]"
        :class="T.hint"
      >{{ tr('inventory.devhud.changed', '{count} changed', { count: changedAll }) }}</span>
      <button
        class="ml-auto grid place-items-center rounded text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
        :class="isCoarse ? 'h-10 w-10' : 'h-7 w-7'"
        :title="tr('inventory.devhud.reset', 'Reset settings')"
        :aria-label="tr('inventory.devhud.reset', 'Reset settings')"
        :disabled="!changedUser"
        @click="confirming = confirming === 'user' ? null : 'user'"
      ><RotateCcw class="h-4 w-4" /></button>
      <button
        class="grid place-items-center rounded text-muted-foreground transition-colors hover:text-foreground"
        :class="isCoarse ? 'h-10 w-10' : 'h-7 w-7'"
        :title="tr('inventory.devhud.close', 'Close (Esc)')"
        :aria-label="tr('inventory.devhud.close', 'Close (Esc)')"
        @click="emit('close')"
      ><X class="h-4 w-4" /></button>
    </div>

    <!-- RESET, ASKED. In place, under the header it came from: a dialog over a
         popover is one layer too many, and nothing happens until "Reset". -->
    <div v-if="confirming === 'user'" class="flex flex-wrap items-center gap-2 border-b border-border bg-secondary/40 px-3 py-2">
      <span class="min-w-0 flex-1 text-foreground" :class="T.label">{{ tr('inventory.devhud.reset_ask', 'Reset settings? Lighting stays.') }}</span>
      <button class="rounded-md border border-[color:var(--acc)]/50 bg-[color:var(--acc)]/15 font-semibold uppercase tracking-cs1 text-[color:var(--acc)]" :class="T.btn" @click="doReset('user')">
        {{ tr('inventory.devhud.reset_yes', 'Reset') }}
      </button>
      <button class="rounded-md border border-border uppercase tracking-cs1 text-muted-foreground hover:text-foreground" :class="T.btn" @click="confirming = null">
        {{ tr('inventory.devhud.cancel', 'Cancel') }}
      </button>
    </div>

    <!-- The cap is the CALLER's: only the thing pinning the panel can measure
         how much room is left below it. -->
    <div class="overflow-y-auto px-3 pb-3" :style="{ maxHeight: 'var(--devhud-max, 60vh)' }">
      <!-- LIGHTING -->
      <section class="pt-3">
        <h3 class="mb-1.5 uppercase tracking-cs2 text-muted-foreground" :class="T.head">{{ tr('inventory.devhud.lighting', 'Lighting') }}</h3>
        <div class="flex flex-col gap-1" role="radiogroup" :aria-label="tr('inventory.devhud.lighting', 'Lighting')">
          <!-- The 3D scene on screen, chosen in the Scenery deck: shown, and
               selected, but not offered — picking another row leaves it. -->
          <div
            v-if="scene3d"
            class="flex items-center gap-2.5 rounded-md px-1.5 py-1 ring-1 ring-inset ring-[color:var(--acc)]/60"
            :class="T.row"
            role="radio"
            aria-checked="true"
          >
            <span class="h-7 w-11 flex-none rounded bg-cover bg-center" :style="thumbOf(scene3d) ? { backgroundImage: `url(&quot;${thumbOf(scene3d)}&quot;)` } : { background: '#1b2330' }"></span>
            <span class="min-w-0 flex-1 truncate text-foreground" :class="T.label">
              {{ scene3d.label }} <span class="text-muted-foreground">— {{ tr('inventory.devhud.from_scenery', 'from Scenery') }}</span>
            </span>
            <Box class="h-3.5 w-3.5 flex-none text-muted-foreground" />
            <Check class="h-4 w-4 flex-none text-[color:var(--acc)]" />
          </div>
          <button
            v-for="e in lightingRows"
            :key="e.key"
            type="button"
            role="radio"
            :aria-checked="envNow === e.key"
            class="flex items-center gap-2.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-secondary/60"
            :class="[T.row, envNow === e.key && 'bg-secondary/60 ring-1 ring-inset ring-[color:var(--acc)]/60']"
            @click="pickEnv(e.key)"
          >
            <span class="h-7 w-11 flex-none rounded bg-cover bg-center" :style="thumbOf(e) ? { backgroundImage: `url(&quot;${thumbOf(e)}&quot;)` } : { background: '#1b2330' }"></span>
            <span class="min-w-0 flex-1 truncate" :class="[T.label, envNow === e.key ? 'text-foreground' : 'text-foreground/85']">{{ e.label }}</span>
            <span v-if="e.key === DEFAULT_ENVIRONMENT" class="flex-none rounded border border-border px-1 uppercase tracking-cs1 text-muted-foreground" :class="T.hint">{{ tr('inventory.devhud.default', 'default') }}</span>
            <Check v-if="envNow === e.key" class="h-4 w-4 flex-none text-[color:var(--acc)]" />
          </button>
        </div>
        <p class="mt-1.5 text-muted-foreground" :class="T.hint">{{ tr('inventory.devhud.scenes_note', '3D scenes: use the Scenery button.') }}</p>
      </section>

      <!-- LOOK -->
      <section class="pt-4">
        <h3 class="mb-1.5 uppercase tracking-cs2 text-muted-foreground" :class="T.head">{{ tr('inventory.devhud.look', 'Look') }}</h3>
        <div class="flex items-center gap-3" :class="T.row">
          <span class="min-w-0 flex-1 text-foreground" :class="T.label">{{ tr('inventory.devhud.glow', 'Glow') }}</span>
          <div class="flex flex-none rounded-md bg-muted p-0.5" role="radiogroup" :aria-label="tr('inventory.devhud.glow', 'Glow')">
            <button
              v-for="g in GLOWS"
              :key="g"
              type="button"
              role="radio"
              :aria-checked="glow === g"
              class="rounded px-2.5 uppercase tracking-cs1 transition-colors"
              :class="[T.seg, glow === g ? 'bg-background text-[color:var(--acc)] shadow' : 'text-muted-foreground hover:text-foreground']"
              @click="setGlow(g)"
            >{{ GLOW_LABEL[g] }}</button>
          </div>
        </div>
        <p v-if="glow === null" class="text-muted-foreground" :class="T.hint">{{ tr('inventory.devhud.glow_custom', 'Custom glow, set in Developer tools.') }}</p>

        <button type="button" role="switch" :aria-checked="flag('cs2grade')" class="mt-1 flex w-full items-center gap-3 rounded-md py-1 text-left" :class="T.row" @click="toggle(flagSpec('cs2grade'))">
          <span class="min-w-0 flex-1">
            <span class="block text-foreground" :class="T.label">{{ flagSpec('cs2grade').label }}</span>
            <span class="block leading-snug text-muted-foreground" :class="T.hint">{{ flagSpec('cs2grade').hint }}</span>
          </span>
          <span class="relative h-6 w-10 flex-none rounded-full transition-colors" :class="flag('cs2grade') ? 'bg-[#e0a92e]' : 'bg-muted'">
            <span class="absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform" :class="flag('cs2grade') && 'translate-x-4'"></span>
          </span>
        </button>
      </section>

      <!-- MOTION -->
      <section class="pt-4">
        <h3 class="mb-1.5 uppercase tracking-cs2 text-muted-foreground" :class="T.head">{{ tr('inventory.devhud.motion', 'Motion') }}</h3>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5" :class="T.row">
          <span class="min-w-0 flex-1 text-foreground" :class="T.label">{{ tr('inventory.devhud.autorotate', 'Auto-rotate') }}</span>
          <div class="flex flex-none rounded-md bg-muted p-0.5" role="radiogroup" :aria-label="tr('inventory.devhud.autorotate', 'Auto-rotate')">
            <button
              v-for="s in SPINS"
              :key="s.value"
              type="button"
              role="radio"
              :aria-checked="spinNow === s.value"
              class="whitespace-nowrap rounded px-2 transition-colors"
              :class="[T.seg, spinNow === s.value ? 'bg-background text-[color:var(--acc)] shadow' : 'text-muted-foreground hover:text-foreground']"
              @click="setSpin(s.value)"
            >{{ s.label }}</button>
          </div>
        </div>
        <p class="text-muted-foreground" :class="T.hint">
          {{ spinCustom ? tr('inventory.devhud.autorotate_custom', 'Now after {s} s, set in Developer tools.', { s: spinNow }) : tr('inventory.devhud.autorotate_hint', 'How long the item sits still before it starts to turn.') }}
        </p>
      </section>

      <!-- SOUND -->
      <section class="pt-4">
        <h3 class="mb-1.5 uppercase tracking-cs2 text-muted-foreground" :class="T.head">{{ tr('inventory.devhud.sound', 'Sound') }}</h3>
        <button type="button" role="switch" :aria-checked="flag('fpvsound')" class="flex w-full items-center gap-3 rounded-md py-1 text-left" :class="T.row" @click="toggle(flagSpec('fpvsound'))">
          <span class="min-w-0 flex-1">
            <span class="block text-foreground" :class="T.label">{{ flagSpec('fpvsound').label }}</span>
            <span class="block leading-snug text-muted-foreground" :class="T.hint">{{ flagSpec('fpvsound').hint }}</span>
          </span>
          <span class="relative h-6 w-10 flex-none rounded-full transition-colors" :class="flag('fpvsound') ? 'bg-[#e0a92e]' : 'bg-muted'">
            <span class="absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform" :class="flag('fpvsound') && 'translate-x-4'"></span>
          </span>
        </button>
        <!-- The same stored value as the first-person bar's slider. -->
        <label v-if="flag('fpvsound')" class="flex items-center gap-3" :class="T.row">
          <span class="w-16 flex-none text-foreground" :class="T.label">{{ tr('inventory.devhud.volume', 'Volume') }}</span>
          <input
            type="range"
            class="setting-range min-w-0 flex-1"
            min="0"
            max="1"
            step="0.05"
            :value="volume"
            :style="fill(volume, 0, 1)"
            :aria-label="tr('inventory.devhud.volume', 'Volume')"
            @input="onVolume"
          />
          <span class="w-10 flex-none text-right font-mono text-[color:var(--acc)]" :class="T.hint">{{ Math.round(volume * 100) }}%</span>
        </label>
      </section>

      <!-- PERFORMANCE -->
      <section class="pt-4">
        <h3 class="mb-1.5 uppercase tracking-cs2 text-muted-foreground" :class="T.head">{{ tr('inventory.devhud.performance', 'Performance') }}</h3>
        <button type="button" role="switch" :aria-checked="flag('directgl')" class="flex w-full items-center gap-3 rounded-md py-1 text-left" :class="T.row" @click="toggle(flagSpec('directgl'))">
          <span class="min-w-0 flex-1">
            <span class="block text-foreground" :class="T.label">{{ flagSpec('directgl').label }}</span>
            <span class="block leading-snug text-muted-foreground" :class="T.hint">{{ flagSpec('directgl').hint }}</span>
          </span>
          <span class="relative h-6 w-10 flex-none rounded-full transition-colors" :class="flag('directgl') ? 'bg-[#e0a92e]' : 'bg-muted'">
            <span class="absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform" :class="flag('directgl') && 'translate-x-4'"></span>
          </span>
        </button>
      </section>

      <!-- Developer settings left changed, with the section hidden (an earlier
           build showed them to everyone): counted on the badge, so they get a
           way out here too. -->
      <div v-if="!devShown && changedDev" class="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-secondary/40 px-2.5 py-2">
        <span class="min-w-0 flex-1 text-muted-foreground" :class="T.hint">{{
          changedDev === 1
            ? tr('inventory.devhud.dev_changed_one', 'A developer setting is changed.')
            : tr('inventory.devhud.dev_changed', '{count} developer settings changed.', { count: changedDev })
        }}</span>
        <button class="rounded-md border border-border uppercase tracking-cs1 text-foreground hover:border-[color:var(--acc)]/60" :class="T.btn" @click="confirming = 'developer'">
          {{ tr('inventory.devhud.reset_them', 'Reset them') }}
        </button>
      </div>
      <div v-if="!devShown && confirming === 'developer'" class="mt-2 flex flex-wrap items-center gap-2 px-1">
        <span class="min-w-0 flex-1 text-foreground" :class="T.label">{{ tr('inventory.devhud.dev_reset_ask', 'Reset developer settings?') }}</span>
        <button class="rounded-md border border-[color:var(--acc)]/50 bg-[color:var(--acc)]/15 font-semibold uppercase tracking-cs1 text-[color:var(--acc)]" :class="T.btn" @click="doReset('developer')">{{ tr('inventory.devhud.reset_yes', 'Reset') }}</button>
        <button class="rounded-md border border-border uppercase tracking-cs1 text-muted-foreground hover:text-foreground" :class="T.btn" @click="confirming = null">{{ tr('inventory.devhud.cancel', 'Cancel') }}</button>
      </div>

      <!-- DEVELOPER TOOLS. Collapsed, and only for someone who asked. -->
      <section v-if="devShown" class="mt-4 border-t border-border pt-2">
        <button
          class="flex w-full items-center gap-1.5 rounded px-0.5 text-left uppercase tracking-cs2 text-muted-foreground transition-colors hover:text-foreground"
          :class="[T.row, T.head]"
          :aria-expanded="devOpen"
          @click="devOpen = !devOpen"
        >
          <ChevronRight class="h-3.5 w-3.5 transition-transform" :class="devOpen && 'rotate-90'" />
          {{ tr('inventory.devhud.dev_tools', 'Developer tools') }}
          <span v-if="changedDev" class="ml-1 rounded bg-[color:var(--acc)]/15 px-1.5 font-mono normal-case tracking-normal text-[color:var(--acc)]">{{ changedDev }}</span>
        </button>
        <div v-if="devOpen" class="pt-1">
          <div class="flex flex-wrap items-center gap-2 pb-2">
            <p class="min-w-0 flex-1 text-muted-foreground" :class="T.hint">
              {{ tr('inventory.devhud.dev_note', 'Diagnostics and dials. Some draw the model wrong on purpose.') }}
            </p>
            <button
              v-if="confirming !== 'developer'"
              class="rounded-md border border-border uppercase tracking-cs1 text-muted-foreground hover:text-foreground disabled:opacity-40"
              :class="T.btn"
              :disabled="!changedDev"
              @click="confirming = 'developer'"
            >{{ tr('inventory.devhud.dev_reset', 'Reset these') }}</button>
            <template v-else>
              <button class="rounded-md border border-[color:var(--acc)]/50 bg-[color:var(--acc)]/15 font-semibold uppercase tracking-cs1 text-[color:var(--acc)]" :class="T.btn" @click="doReset('developer')">{{ tr('inventory.devhud.reset_yes', 'Reset') }}</button>
              <button class="rounded-md border border-border uppercase tracking-cs1 text-muted-foreground hover:text-foreground" :class="T.btn" @click="confirming = null">{{ tr('inventory.devhud.cancel', 'Cancel') }}</button>
            </template>
          </div>

          <div v-for="[name, g] in devGroups" :key="name" class="mb-3 last:mb-0">
            <div class="pb-1 uppercase tracking-cs1 text-muted-foreground/80" :class="T.hint">{{ name }}</div>
            <!-- Choices (the weather) as segmented buttons, like the user's. -->
            <div v-for="c in g.choices" :key="c.name" class="py-1">
              <span class="block text-foreground" :class="T.label">{{ c.label }}</span>
              <div class="mt-1 flex flex-wrap gap-1">
                <button
                  v-for="o in c.options"
                  :key="o.value"
                  type="button"
                  class="rounded border px-2 transition-colors"
                  :class="[T.seg, pick(c.name) === o.value ? 'border-[color:var(--acc)] text-[color:var(--acc)]' : 'border-border/60 text-muted-foreground hover:text-foreground']"
                  :aria-pressed="pick(c.name) === o.value"
                  @click="setChoice(c.name, o.value)"
                >{{ o.label }}</button>
              </div>
              <span class="mt-0.5 block leading-snug text-muted-foreground" :class="T.hint">{{ c.hint }}</span>
            </div>
            <button
              v-for="f in g.flags"
              :key="f.name"
              type="button"
              role="switch"
              :aria-checked="flag(f.name)"
              class="flex w-full items-start gap-3 rounded-md py-1.5 text-left transition-colors hover:bg-secondary/40"
              @click="toggle(f)"
            >
              <span class="min-w-0 flex-1">
                <span class="block" :class="[T.label, flag(f.name) !== f.dflt ? 'text-[color:var(--acc)]' : 'text-foreground']">{{ f.label }}</span>
                <span class="block leading-snug text-muted-foreground" :class="T.hint">{{ f.hint }}</span>
              </span>
              <span class="relative mt-0.5 h-5 w-9 flex-none rounded-full transition-colors" :class="flag(f.name) ? 'bg-[#e0a92e]' : 'bg-muted'">
                <span class="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform" :class="flag(f.name) && 'translate-x-4'"></span>
              </span>
            </button>
            <div v-for="n in g.numbers" :key="n.name" class="py-1.5">
              <div class="flex items-baseline gap-2">
                <span class="min-w-0 flex-1" :class="[T.label, Math.abs(num(n.name) - n.dflt) > 1e-9 ? 'text-[color:var(--acc)]' : 'text-foreground']">{{ n.label }}</span>
                <span class="flex-none font-mono text-[color:var(--acc)]" :class="T.hint">{{ showNumber(n, num(n.name)) }}</span>
              </div>
              <input
                type="range"
                class="setting-range mt-1 w-full"
                :min="n.min"
                :max="n.max"
                :step="n.step"
                :value="num(n.name)"
                :style="fill(num(n.name), n.min, n.max)"
                :aria-label="n.label"
                @input="onDial(n, $event)"
              />
              <span class="block leading-snug text-muted-foreground" :class="T.hint">{{ n.hint }}</span>
            </div>
          </div>
        </div>
      </section>
    </div>

    <div v-if="dirty" class="flex items-center gap-2 border-t border-border px-3 py-2">
      <span class="flex-1 text-muted-foreground" :class="T.hint">{{ tr('inventory.devhud.reload_note', 'Some changes show after a reload.') }}</span>
      <button
        class="rounded-md border border-[color:var(--acc)]/45 bg-[color:var(--acc)]/12 uppercase tracking-cs1 text-[color:var(--acc)]"
        :class="T.btn"
        @click="reload()"
      >{{ tr('inventory.devhud.reload', 'Reload') }}</button>
    </div>
  </div>
</template>
