// The 3D scene's camera offsets, per map — what the Scenery picker's
// "Adjust camera" pad edits and the viewer reads.
//
// Every scene opens on the game's own camera for its item spot (vanityScene.ts).
// These are offsets from it (SceneView): kept per map in localStorage so a
// developer can line a scene up, read the numbers off the pad and hand them
// over to become the preset's `vanity.view` default. Reset puts the preset's
// default back.
import { ref } from "vue";
import { SCENE_VIEW_ZERO, type SceneView } from "./viewerEnvironments";

const KEY = "cs2inv.sceneCam";

function load(): Record<string, SceneView> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

let saved: Record<string, SceneView> = load();

/** Bumped on every change; viewers watch it (or listen for the event). */
export const sceneCamVersion = ref(0);
/** Is the pad up? One at a time, app-wide: the stage showing a scene draws it. */
export const sceneCamAdjusting = ref(false);
/**
 * The game's item slot the scene on screen is drawn from ("" = the weapon's,
 * "knife", "gloves" — vanityScene.ts VanitySpot), set by the viewer showing
 * it. Each slot keeps its own offsets: a line-up made behind a rifle means
 * nothing at the glove slot a metre away.
 */
export const activeSceneSpot = ref("");
/** The key offsets for `map` at `spot` are kept under. */
export const sceneViewKey = (map: string, spot?: string) => (spot && spot !== "weapon" ? `${map}#${spot}` : map);

const EVENT = "cs2inv:scenecam";

/** The offsets in force for `map`: the user's, else the preset's default. */
export function sceneView(map: string, dflt?: Partial<SceneView>): SceneView {
  return { ...SCENE_VIEW_ZERO, ...dflt, ...saved[map] };
}

/** Has the user moved this map's camera off the preset's default? */
export function sceneViewEdited(map: string): boolean {
  return !!saved[map];
}

export function setSceneView(map: string, v: SceneView): void {
  saved = { ...saved, [map]: { yaw: v.yaw, pitch: v.pitch, dist: v.dist, lift: v.lift } };
  persist();
}

export function resetSceneView(map: string): void {
  const { [map]: _gone, ...rest } = saved;
  saved = rest;
  persist();
}

function persist() {
  try {
    if (Object.keys(saved).length) localStorage.setItem(KEY, JSON.stringify(saved));
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode: the session still has it */
  }
  sceneCamVersion.value++;
  window.dispatchEvent(new Event(EVENT));
}

/** Call `cb` whenever any map's offsets change. Returns the unsubscribe. */
export function onSceneViewChange(cb: () => void): () => void {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}

/** The numbers as the pad prints them, and as a preset's `view` takes them. */
export function formatSceneView(v: SceneView): string {
  return `yaw ${v.yaw.toFixed(1)}°, pitch ${v.pitch.toFixed(1)}°, distance ${v.dist.toFixed(2)}×, lift ${v.lift.toFixed(2)} m`;
}
export function sceneViewCode(map: string, v: SceneView): string {
  return `${map}: view: { yaw: ${+v.yaw.toFixed(1)}, pitch: ${+v.pitch.toFixed(1)}, dist: ${+v.dist.toFixed(2)}, lift: ${+v.lift.toFixed(2)} }`;
}
