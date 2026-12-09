/**
 * Developer flags — one registry, so the HUD and the viewer agree.
 *
 * These started as `?name=1` query params read straight out of localStorage
 * wherever they were needed. That worked while there were two of them. It stops
 * working once there are seven: nothing lists what exists, nothing says what a
 * flag DOES, and finding out means grepping for `debugFlag(` and reading the
 * comment above each call. Turning one on means editing the URL, and turning it
 * off again means remembering you left it on — which is how you end up measuring
 * a run with `?patchboxes=1` still set.
 *
 * So the flags declare themselves here, and the HUD renders the declaration.
 * viewer3d.ts still reads them through the same `debugFlag()` it always did; the
 * only change is that the name has to exist in FLAGS to be listed.
 *
 * STORAGE IS UNCHANGED — `viewer3d.<name>` in localStorage, and `?name=1` still
 * sets it. A shared debug URL from before this file keeps working.
 */
import { ref } from "vue";
import { DEFAULT_ENVIRONMENT, LIGHTING_CHOICES } from "./viewerEnvironments";

export interface DevFlag {
  /** The `?name=1` param and the localStorage suffix. */
  name: string;
  /** What the HUD shows. */
  label: string;
  /** One line: what turning this on actually does. */
  hint: string;
  /** Applies when the switch has never been touched. */
  dflt: boolean;
  /**
   * Whether a live viewer picks this up, or it needs a remount.
   *
   * Most of these are read once at module load or at mount, so flipping them
   * mid-session changes nothing until the model is rebuilt. Saying so in the HUD
   * is the difference between "this toggle is broken" and "reopen the item".
   *
   * ABSENT MEANS "NEEDS A REMOUNT" — the HUD asks `remount !== false`, so a flag
   * that says nothing gets the reload prompt. That is the safe way round: the
   * only cost of an unnecessary prompt is a reload, while a flag wrongly marked
   * live is a control that silently does nothing and no longer admits it. So
   * `remount: false` is a claim about the viewer, and only three of these make
   * it — see the live setters in viewer3d.ts.
   */
  remount?: boolean;
  /** Grouping in the panel. */
  group: "3D viewer" | "Patches" | "Diagnostics";
  /**
   * Who this is for.
   *
   * "user" settings are shown plainly to everyone and are safe to leave in any
   * position — they change how the viewer LOOKS. "developer" ones live behind the
   * Advanced disclosure because most of them make a correct render look broken,
   * which is a support ticket rather than a preference.
   */
  audience?: "user" | "developer";
}

export const FLAGS: DevFlag[] = [
  {
    name: "charmquads",
    label: "Authored charm surfaces",
    hint: "Use the model's own KeychainMarkup quads: they seat the UNPLACED charm's default spot and bound where a drag may go. A dragged charm goes wherever you point on the body inside that box. Off drops both, which is where default charms used to float.",
    dflt: true,
    remount: true,
    group: "3D viewer",
    audience: "developer",
  },
  {
    name: "pricelog",
    label: "Log the price path",
    hint: "Prints one console line per step of the price pipeline — what was armed, what request went out, what came back and whether it was kept. The figure and its readings arrive from three different calls, and when one of them goes missing this says which.",
    dflt: false,
    group: "3D viewer",
    audience: "developer",
  },
  {
    name: "fpvhud",
    label: "Viewmodel readout",
    hint: "Draws the copyable line of first-person dials over the model. It is a tuning instrument — the numbers only mean anything while you are dialling the pose in — so it is off unless you are. Needs a remount: the readout is built with the first-person rig.",
    dflt: false,
    remount: true,
    group: "3D viewer",
    audience: "developer",
  },
  {
    name: "charmmap",
    label: "Show the charm quads",
    hint: "Paint the game's authored charm surfaces on the weapon (debug). They no longer restrict a drag — placement is free inside their bounding box — but they seat the unplaced default, and this shows whether they sit on the rendered mesh.",
    dflt: false,
    remount: true,
    group: "3D viewer",
    audience: "developer",
  },
  {
    name: "patchboxes",
    label: "Patch footprints",
    hint: "Paint every patch position as a flat colour instead of its art — slot 1 red, 2 green, 3 blue.",
    dflt: false,
    remount: true,
    group: "Patches",
  },
  {
    name: "patchflipv",
    label: "Flip patch V",
    hint: "Mirror patch offsets vertically. Off matches the shader; on is the comparison.",
    dflt: false,
    remount: true,
    group: "Patches",
  },
  {
    name: "uvdecal",
    label: "UV-space stickers",
    hint: "Cut stickers out of TEXCOORD_1 rather than projecting them. On is how the game does it.",
    dflt: true,
    remount: true,
    group: "3D viewer",
  },
  {
    name: "bloom",
    label: "Glow",
    // ONE PLAIN LINE for every hint a user sees (usability audit, 2026-12-10):
    // the settings panel is read by someone choosing how a skin looks, not by
    // someone tuning the renderer. The why lives in these comments.
    hint: "A soft glow on the brightest parts of a skin.",
    dflt: true,
    // Live: the viewer builds and frees the composer on the switch. Stated as
    // `false` rather than left out, because ABSENT MEANS "needs a remount" — the
    // HUD reads `remount !== false` — and the three sliders under this one were
    // always live, so a group where the dials moved and the switch above them
    // asked you to reopen the item was the whole complaint.
    remount: false,
    group: "3D viewer",
    audience: "user",
  },
  {
    name: "cs2grade",
    label: "Game colours",
    // CS2's own tone curve and colour grading for each scene, read from the
    // game's files: the darks the game keeps and its softer highlights. Off is
    // a neutral curve. Item cards are always rendered without it.
    hint: "Colour each scene the way the game does. Off: plain, neutral colours.",
    dflt: true,
    // Live, like Bloom: the viewer reads it every frame through its composer.
    remount: false,
    group: "3D viewer",
    audience: "user",
  },
  {
    name: "directgl",
    label: "Faster 3D in Safari",
    // What it does: show the 3D view's own canvas instead of copying every
    // frame into the page. On by default in Safari, where that copy is slow
    // (12-20fps against a steady 60 on an M3 Pro); off elsewhere, where the
    // copy costs nothing. The label says what a user gets from it.
    hint: "Draws the 3D view straight to the screen. On by default in Safari.",
    // Safari, and every browser on an iPhone (all of them are WebKit, and all
    // of them say Apple here). Chrome and Firefox keep the copy.
    dflt: typeof navigator !== "undefined" && navigator.vendor === "Apple Computer, Inc.",
    group: "3D viewer",
    audience: "user",
  },
  {
    name: "inspectanim",
    label: "Motion",
    hint: "Play a model's own inspect animation in the 3D viewer instead of turning it on a turntable — where it has one, which measurement says is nowhere in the weapon tree: every weapon's inspect clip is a single static keyframe. Item cards are always rendered from the still pose.",
    dflt: true,
    // DEVELOPER TOOLS since 2026-12-10: on a weapon it does nothing (its own
    // hint says so), and a switch that does nothing is the first thing a
    // non-technical user stops trusting the panel over.
    // Live: the clip drives the camera and the light rig, never the mesh, so the
    // viewer makes and unmakes a mixer instead of being rebuilt. Explicit for the
    // same reason as bloom above — absent reads as "needs a remount".
    remount: false,
    group: "3D viewer",
    audience: "developer",
  },
  {
    name: "notwist",
    label: "Disable the twist solver",
    hint: "Stop distributing forearm roll onto the _TWIST helper bones. A diagnostic: if a wrung-out arm looks the SAME with this on, the solver is not what is wringing it.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "dualside",
    label: "Dual Berettas side by side",
    hint: "Lay the two pistols out parallel, one above the other, instead of the icon's tent the game's inspect and Apply Sticker screens show. The old layout, kept for comparison; cards always bake the tent.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "pivotdot",
    label: "Show the orbit pivot",
    hint: "Draw a dot at the point a drag rotates around, through the model. If it is not sitting on the item, that is why dragging feels like it is swinging the model rather than turning it.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "fpvsound",
    label: "Weapon sounds",
    // The weapon's own sounds in first person — the shot, the mag out and in,
    // the bolt — at the moments the game's animation asks for them.
    hint: "Shots, reloads and the bolt, in first person.",
    dflt: true,
    // Live: the flag is read at the moment a cue fires, nothing is built on it.
    remount: false,
    group: "3D viewer",
    audience: "user",
  },
  {
    name: "perf",
    label: "Perf HUD",
    hint: "Frame-time split, skinned mesh count and mount cost, drawn over the model.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "stickerlog",
    label: "Sticker drag log",
    hint: "Console trace of what a press hit, by how much it missed, and each rebuild's cost.",
    dflt: false,
    group: "Diagnostics",
  },
  {
    name: "nameplateprobe",
    label: "Name plate probe",
    hint: "Dump the measured seating of the engraved name plate.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "compositeverify",
    label: "Verify composites",
    hint: "Re-check the shared composite store against a freshly built texture.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "prefetchlog",
    label: "Prefetch log",
    hint: "Console trace of every 3D prefetch, and whether the viewer used what it fetched.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "noprefetch",
    label: "No prefetch",
    hint: "Never fetch a 3D view before it opens, to time a cold open.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "fulltex",
    label: "Full-size textures",
    hint: "Load every texture as extracted, never its 2048 copy. Reload the page after switching.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
  {
    name: "lodlog",
    label: "Texture detail log",
    hint: "Console trace of every swap from a 2048 texture copy to its original, and back. Reload the page after switching.",
    dflt: false,
    remount: true,
    group: "Diagnostics",
  },
];

/**
 * A numeric knob, for values that get DIALLED rather than switched.
 *
 * Separate from DevFlag because the UI is different (a slider, with a live
 * readout) and so is the intent: a flag answers "which code path", a number
 * answers "how much". They share the localStorage convention so a debug URL
 * behaves the same for both.
 */
export interface DevNumber {
  name: string;
  label: string;
  hint: string;
  dflt: number;
  min: number;
  max: number;
  step: number;
  group: DevFlag["group"];
  /** Only shown when this flag is on — a bloom slider is noise with bloom off. */
  requires?: string;
  /** See DevFlag.audience. */
  audience?: "user" | "developer";
  /**
   * A USER setting that Developer tools also draw as a dial. Bloom strength is
   * the one: the Settings panel's Glow (Off / Subtle / Strong) writes it, so it
   * is the user's — counted and reset with their settings — and the dial is
   * still there for whoever is tuning the glow by hand.
   */
  tools?: boolean;
}

export const NUMBERS: DevNumber[] = [
  // Defaults are the dialled-in set, not three's. The useful range turned out to
  // be the bottom of the slider, so the maxima are tightened and the steps are
  // fine — a 0-2 range at 0.05 steps gave strength exactly one notch of travel
  // between "nothing" and "too much".
  {
    name: "bloomstrength",
    label: "Bloom strength",
    hint: "How much the glow adds. Tiny is the whole trick: csgoskins use 1.2, which at our exposure turns a bright slide solid white.",
    dflt: 0.05, min: 0, max: 0.5, step: 0.01,
    group: "3D viewer", requires: "bloom", audience: "user", tools: true,
  },
  {
    name: "bloomradius",
    label: "Bloom radius",
    hint: "How far the glow spreads.",
    dflt: 0.3, min: 0, max: 1.5, step: 0.05,
    group: "3D viewer", requires: "bloom", audience: "developer",
  },
  {
    name: "bloomthreshold",
    label: "Bloom threshold",
    hint: "How bright a pixel must be to glow, in LINEAR light. Low (~0.2) blooms almost everything a little, which is what reads as the material being luminous; ~1.0 means 'brighter than white' and picks out only specular hits.",
    dflt: 0.18, min: 0, max: 1.5, step: 0.02,
    group: "3D viewer", requires: "bloom", audience: "developer",
  },
  // The level of the first-person sounds. ONE DIAL, TWO HANDLES: this knob and
  // the slider beside the fire button in the viewer bar read and write the same
  // stored value, so neither can disagree with what is actually playing. Gated
  // on the sounds flag for the same reason the bloom knobs are gated on bloom.
  // A FIFTH by default — the game's shot samples are authored hot, mixed to sit
  // under a game's own bus, and a first press at full level in a quiet room is a
  // flinch, not a preview. 0.2 is audible on laptop speakers and does not make
  // anyone reach for the system volume; the slider is right there for louder.
  {
    name: "fpvvolume",
    label: "Volume",
    hint: "Same as the volume slider in first person.",
    dflt: 0.2, min: 0, max: 1, step: 0.05,
    group: "3D viewer", requires: "fpvsound", audience: "user",
  },
  // First-person tuning. Developer-audience: these TRIM a pose that is already
  // right, and a viewer with no arms in it would show six sliders that move
  // nothing.
  //
  // THE DEFAULTS BELOW ARE THE SHIPPED POSE, dialled in by hand against the
  // real thing and then written down here — yaw -7, pitch -12, offset
  // (0.06, 0.01, 0.12), FOV 54. They are not neutral values waiting to be
  // found; zeroing them puts the weapon back to the raw clip framing, which
  // sits too central and too level to read as a viewmodel.
  //
  // WHY FOV IS 54 AND NOT CS2'S 68: `viewmodel_fov` is roughly a HORIZONTAL
  // measure at 4:3 and three's `fov` is VERTICAL. 68 there works out near 54
  // here — feeding 68 straight in is nearly 100 degrees across, which is what
  // made the weapon look stretched.
  {
    name: "fpvfov",
    label: "Viewmodel FOV",
    hint: "Vertical field of view for the first-person camera, in degrees, letterboxed to 16:9 so it means the same thing whatever shape the pane is. CS2's viewmodel_fov is a HORIZONTAL angle measured at 4:3 and does not transfer directly: its 54-68 range works out as 44-54 here. Larger is wider and distorts more — 68 here is nearly 100 degrees across, which is what made the weapon look stretched. Guns only: knives have Knife viewmodel FOV.",
    dflt: 54, min: 30, max: 90, step: 1,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvknifefov",
    label: "Knife viewmodel FOV",
    hint: "The first-person field of view for KNIVES, in the same vertical degrees as Viewmodel FOV. Knives have their own because the gun framing was tuned at 54, and at 54 a knife held at the clip's own eye reads smaller than in game; 46 is about CS2's default viewmodel_fov of 60.",
    dflt: 46, min: 30, max: 90, step: 1,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvknifepitch",
    label: "Knife viewmodel tilt",
    hint: "Tips the first-person camera for KNIVES down (-) or up (+), in degrees. Down lifts the hands in the frame. Knives take none of the gun dials (yaw, pitch, offsets, shift): they keep the clip's own eye, tipped by this.",
    dflt: -3, min: -30, max: 30, step: 0.5,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvx",
    label: "Viewmodel offset X",
    hint: "Moves the eye right (+) or left (-), in metres, along the camera's own axis. Knives ignore it: they keep the clip's own eye, tipped by Knife viewmodel tilt.",
    dflt: 0.06, min: -1, max: 1, step: 0.01,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvy",
    label: "Viewmodel offset Y",
    hint: "Raises (+) or lowers (-) the eye, in metres, along the camera's own up axis. Knives ignore it: they keep the clip's own eye, tipped by Knife viewmodel tilt.",
    dflt: 0.01, min: -1, max: 1, step: 0.01,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvz",
    label: "Viewmodel offset Z",
    hint: "Moves the eye along its own view axis, in metres. Forward (+) is the safe direction: the arms are cut at the shoulder, and pulling BACK drags those cuts into shot. Knives ignore it and keep the clip's own eye (see fpvKnife in viewer3d.ts).",
    dflt: 0.12, min: -1.5, max: 1.5, step: 0.01,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvyaw",
    label: "Viewmodel yaw",
    hint: "Turns the first-person view left or right, in degrees, FROM the framing the viewer works out for itself. Zero is that framing — these dials trim it, they no longer have to find it. Knives ignore it: they keep the clip's own eye, tipped by Knife viewmodel tilt.",
    dflt: -7, min: -180, max: 180, step: 1,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvpitch",
    label: "Viewmodel pitch",
    hint: "Tilts the first-person camera up (+) or down (-), in degrees. Knives ignore it: they keep the clip's own eye, tipped by Knife viewmodel tilt.",
    dflt: -12, min: -90, max: 90, step: 1,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvshiftx",
    label: "Viewmodel frame X",
    hint: "Slides the whole first-person PICTURE across its frame, as a fraction of the frame's width. Positive moves the weapon right. This moves the image, not the eye — the pose, the perspective and the scale are untouched, which is why it is the dial for composition and the offsets above are the dials for the pose. Knives ignore it and stay centred (see fpvKnife in viewer3d.ts).",
    dflt: 0.1, min: -0.5, max: 0.5, step: 0.01,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "fpvshifty",
    label: "Viewmodel frame Y",
    hint: "Slides the first-person picture down (+) or up (-) its frame, as a fraction of the frame's height. Down is what seats the weapon in the corner instead of leaving it floating mid-air. Knives ignore it (see fpvKnife in viewer3d.ts).",
    dflt: 0.12, min: -0.5, max: 0.5, step: 0.01,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "idlespin",
    label: "Auto-rotate",
    // How long the item sits still before the turntable starts; any drag
    // restarts the wait. Zero spins immediately, as it always used to — the
    // point of a wait is that the first look at a skin is a still one.
    // NEGATIVE IS NEVER (2026-12-10): the settings panel offers Never / 3 s /
    // 6 s / 10 s, and "never" is -1 (viewer3d.ts syncIdleSpin).
    hint: "Turn the item slowly once it has been still for a while.",
    dflt: 6, min: -1, max: 30, step: 1,
    group: "3D viewer", audience: "user",
  },
  // CS2's weapon rain (src/weaponWeather.ts), on presets that rain. Developer
  // dials: the game sets both from C++, and these are what to tune them by.
  {
    name: "rainwet",
    label: "Rain wetness",
    hint: "How wet the weapon is — the shader's g_flRainExposureToSkyWetness × the map's wetness scale. 1 is a weapon that has been out in the rain long enough to soak (the game ramps to it while the weapon is under open sky); 0 is dry. Above 1 more droplets stand at once.",
    dflt: 1, min: 0, max: 1.5, step: 0.05,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "rainspeed",
    label: "Rain timer speed",
    hint: "How fast the droplets' life cycle runs: seconds of the shader's rain timer per real second. 0 freezes them. At 1 a droplet lives about a minute on Ancient (night), whose light rain cycles slowly; raise it to watch them come and go.",
    dflt: 1, min: 0, max: 20, step: 0.5,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "rainglint",
    label: "Rain glint",
    hint: "An extra lamp over your shoulder that only the raindrops (and faintly the wet film) catch, so they read in a dim scene. Not in the game. 0 turns it off.",
    dflt: 1.5, min: 0, max: 6, step: 0.1,
    group: "3D viewer", audience: "developer",
  },
  // CS2's weapon frost (src/weaponWeather.ts), on presets that frost. Also
  // developer dials, for the same reason: g_vFrostState is set from C++. A
  // map whose entities carry a frost amount uses that until one is set here.
  {
    name: "frostamount",
    label: "Frost amount",
    hint: "How far the frost has grown — the shader's g_vFrostState.x (frostCur), held steady. Below about 1 it clings to edges, print and the upper faces; about 2.2 covers the weapon. 0 is no frost.",
    dflt: 1.6, min: 0, max: 3, step: 0.05,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "frostglaze",
    label: "Frost glaze",
    hint: "0 is crystalline frost; 1 is glazed ice — smoother and glossier, and much less of it on smooth paint (the shader's g_vFrostState.w).",
    dflt: 0, min: 0, max: 1, step: 0.05,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "scenesway",
    label: "Scene sway",
    hint: "How much a 3D scene behind the item moves as you turn it. The room holds still and the item turns; this lets it drift a few degrees with you for depth. 0 holds it dead still.",
    dflt: 1, min: 0, max: 3, step: 0.1,
    group: "3D viewer", audience: "developer",
  },
  {
    name: "sceneblur",
    label: "Scene blur",
    hint: "Depth of field on a 3D scene behind the item, against the default. 0 is pin sharp.",
    dflt: 1, min: 0, max: 3, step: 0.1,
    group: "3D viewer", audience: "developer",
  },
];

const key = (name: string) => `viewer3d.${name}`;

/**
 * THE FIRST-PERSON POSE, RESET ONCE.
 *
 * The six viewmodel dials are stored like every other setting — and while
 * free-look was on, DRAGGING wrote them. That is what the gesture was for, but
 * it means anyone who ever moved the view is pinned to wherever they let go,
 * and the shipped pose (yaw -7, pitch -12, offset 0.06/0.01/0.12) can never
 * reach them: a stored value always beats a default.
 *
 * So the pose carries a version. Bump it and every browser drops its stored
 * dials exactly once, landing on whatever this build ships. Bump it again the
 * next time the shipped pose changes; do NOT bump it for anything else, because
 * this throws away a deliberate setting along with a stale one.
 */
const FPV_POSE_VERSION = "3";
// v3 adds the frame-shift pair: the first-person frame changed shape twice
// today (letterboxed 16:9, then the full pane), and dials tuned against either
// earlier frame land the weapon somewhere else in the current one. The shipped
// defaults ARE the tuned pose; stored leftovers from the tuning sessions are
// what a reset clears.
const FPV_DIALS = ["fpvyaw", "fpvpitch", "fpvfov", "fpvx", "fpvy", "fpvz", "fpvshiftx", "fpvshifty", "fpvknifefov", "fpvknifepitch"];
try {
  if (localStorage.getItem(key("fpvpose")) !== FPV_POSE_VERSION) {
    for (const n of FPV_DIALS) localStorage.removeItem(key(n));
    localStorage.setItem(key("fpvpose"), FPV_POSE_VERSION);
  }
} catch {
  // A browser with storage denied has nothing stored to reset.
}

/** Bumped on every write, so the HUD re-renders without polling storage. */
export const flagsVersion = ref(0);

export function flagValue(name: string): boolean {
  const flag = FLAGS.find((f) => f.name === name);
  try {
    const stored = localStorage.getItem(key(name));
    return stored === null ? !!flag?.dflt : stored === "1";
  } catch {
    return !!flag?.dflt;
  }
}

export function setFlag(name: string, on: boolean): void {
  try {
    localStorage.setItem(key(name), on ? "1" : "0");
  } catch {
    /* private mode — the flag just doesn't stick */
  }
  flagsVersion.value++;
}

/**
 * A setting that PICKS ONE OF SEVERAL, for values that are neither a switch nor
 * a dial.
 *
 * The third kind, and the reason it needs its own shape rather than being
 * squeezed into the other two: a flag answers "which code path", a number
 * answers "how much", and this answers "which one" — an enum with labels and its
 * own per-option hint. Encoding four lighting rigs as three booleans would make
 * two of the eight combinations meaningless and the picker unrepresentable.
 *
 * Shares the same `viewer3d.<name>` localStorage convention, so `?name=studio`
 * in a debug URL works exactly like it does for the other two.
 */
export interface DevChoice {
  name: string;
  label: string;
  hint: string;
  dflt: string;
  options: { value: string; label: string; hint?: string }[];
  group: DevFlag["group"];
  /** See DevFlag.remount — and note the picker only prints the note, so leaving
   *  it out here reads as "live" rather than as "needs a remount". State it. */
  remount?: boolean;
  audience?: "user" | "developer";
}

export const CHOICES: DevChoice[] = [
  {
    name: "env",
    label: "Lighting",
    // Which rig the viewer lights an item under: CS2's own lighting, or a
    // scenery with its light (the Scenery button over the viewer picks the 3D
    // ones). Item CARDS are baked under the server's rig (Studio unless it
    // names another), whatever this says — a card is cached against its
    // render key, so a preset baked into one could never be told apart from a
    // bug.
    hint: "Where the item is shown, and the light it is shown in.",
    dflt: DEFAULT_ENVIRONMENT,
    // CS2 lighting and the sceneries: a stored studio rig from an older build
    // falls back to the default (choiceValue validates against these).
    options: LIGHTING_CHOICES.map((e) => ({ value: e.key, label: e.label, hint: e.hint })),
    // Live: a preset is five intensities and an env rotation, and the viewer
    // re-assigns them on the lights it already has. It was remount-gated only
    // because the rig was read once at mount, which made picking a preset update
    // this hint and leave the render pixel for pixel identical.
    remount: false,
    group: "3D viewer",
    audience: "user",
  },
  {
    name: "weather",
    label: "Weather",
    hint: "What CS2 weather the weapon wears. Preset: whatever the lighting preset has (rain on Ancient (night), frost on Cobblestone). The rest force it on any preset — for judging the rain or the frost under other light, or both at once.",
    dflt: "preset",
    options: [
      { value: "preset", label: "Preset" },
      { value: "clear", label: "Clear" },
      { value: "rain", label: "Rain" },
      { value: "frost", label: "Frost" },
      { value: "both", label: "Rain and frost" },
    ],
    remount: false,
    group: "3D viewer",
    audience: "developer",
  },
];

/** Bumped on every choice write, so the HUD re-renders and the viewer re-reads. */
export const choicesVersion = ref(0);

export function choiceValue(name: string): string {
  const spec = CHOICES.find((c) => c.name === name);
  const dflt = spec?.dflt ?? "";
  try {
    const stored = localStorage.getItem(key(name));
    // Validated against the declared options, not just returned: a value from a
    // build that offered a preset this one dropped has to fall back rather than
    // reach the renderer as an unknown key.
    if (stored && spec?.options.some((o) => o.value === stored)) return stored;
    return dflt;
  } catch {
    return dflt;
  }
}

/**
 * More options for a choice, found at runtime — LCrew fork: the 3D scenes the
 * mount has that no preset names (viewerEnvironments.ts addIndexedScenes).
 * A stored value naming one stops failing choiceValue's validation from here
 * on, and the bump tells every live viewer and picker to re-read.
 */
export function addChoiceOptions(name: string, options: DevChoice["options"]): void {
  const spec = CHOICES.find((c) => c.name === name);
  if (!spec) return;
  let added = false;
  for (const o of options) {
    if (spec.options.some((x) => x.value === o.value)) continue;
    spec.options.push(o);
    added = true;
  }
  if (added) choicesVersion.value++;
}

export function setChoice(name: string, v: string): void {
  try {
    localStorage.setItem(key(name), v);
  } catch {
    /* private mode — the value just does not stick */
  }
  choicesVersion.value++;
}

export const userChoices = (): DevChoice[] => CHOICES.filter((c) => c.audience === "user");
export const devChoices = (): DevChoice[] => CHOICES.filter((c) => c.audience !== "user");

/**
 * WHO A SETTING IS FOR, as the panel splits them: "user" is the Settings
 * panel itself, everything else is Developer tools. Absent means developer —
 * the safe way round, as with DevFlag.audience.
 */
export type Audience = "user" | "developer";
const audienceOf = (x: { audience?: Audience }): Audience => (x.audience === "user" ? "user" : "developer");

/**
 * THE LIGHTING PICK IS NOT A SETTING HERE. It is the scenery — chosen from
 * the Scenery deck as much as from this panel — and a Reset that threw the
 * user's chosen scene away along with a stray switch was the complaint
 * (usability audit, 2026-12-10). It is not counted on the badge either: a
 * picked scene is a choice, not something left on by accident.
 */
const NOT_COUNTED = new Set(["env"]);

/**
 * Back to defaults, for one audience — forget their stored answers.
 *
 * Was one `resetFlags()` that cleared EVERYTHING: the lighting, the volume,
 * every diagnostic, with no confirmation. Now the Settings panel's Reset
 * clears the user's settings and the developer section's Reset clears its
 * own, and neither touches the lighting.
 */
export function resetSettings(audience: Audience): void {
  const drop = (name: string) => {
    try {
      localStorage.removeItem(key(name));
    } catch {
      /* ignore */
    }
  };
  for (const n of NUMBERS) if (audienceOf(n) === audience) drop(n.name);
  numbersVersion.value++;
  for (const f of FLAGS) if (audienceOf(f) === audience) drop(f.name);
  flagsVersion.value++;
  for (const c of CHOICES) if (audienceOf(c) === audience && !NOT_COUNTED.has(c.name)) drop(c.name);
  choicesVersion.value++;
}

/**
 * How many settings are off their default — flags, numbers and choices, the
 * lighting excepted (NOT_COUNTED). What the badge on the cog shows.
 *
 * It counted switches only, so a volume turned up, a slower turntable or a
 * forced weather were all "0 changed" (usability audit, 2026-12-10). A number
 * compares by value, not by being stored: the volume slider writes the
 * default back as a stored value and that is not a change.
 */
export function changedSettings(audience?: Audience): number {
  const mine = (x: { audience?: Audience }) => !audience || audienceOf(x) === audience;
  let n = 0;
  for (const f of FLAGS) if (mine(f) && flagValue(f.name) !== f.dflt) n++;
  for (const x of NUMBERS) if (mine(x) && Math.abs(numberValue(x.name) - x.dflt) > 1e-9) n++;
  for (const c of CHOICES) if (mine(c) && !NOT_COUNTED.has(c.name) && choiceValue(c.name) !== c.dflt) n++;
  return n;
}

/** Forget a stored number: it reads its default again. */
export function clearNumber(name: string): void {
  try {
    localStorage.removeItem(key(name));
  } catch {
    /* ignore */
  }
  numbersVersion.value++;
}

/**
 * DEVELOPER TOOLS ARE OPT-IN: `?dev=1` once, and the browser remembers it;
 * `?dev=0` forgets it. (Or the app says the user is an admin — the panel's
 * `admin` prop.) The diagnostics and the dials make a correct render look
 * broken on purpose, and the owner's own audit found them mixed in with the
 * settings a non-technical user is meant to touch.
 */
const DEV_TOOLS_KEY = "cs2inv.devTools";
function readDevToolsOptIn(): boolean {
  try {
    const q = new URLSearchParams(location.search).get("dev");
    if (q === "1") localStorage.setItem(DEV_TOOLS_KEY, "1");
    else if (q === "0") localStorage.removeItem(DEV_TOOLS_KEY);
    return localStorage.getItem(DEV_TOOLS_KEY) === "1";
  } catch {
    return false;
  }
}
export const devToolsOptIn = ref(readDevToolsOptIn());

/** Bumped on every numeric write, so a slider re-renders and the viewer re-reads. */
export const numbersVersion = ref(0);

export function numberValue(name: string): number {
  const spec = NUMBERS.find((n) => n.name === name);
  const dflt = spec?.dflt ?? 0;
  try {
    const stored = localStorage.getItem(key(name));
    if (stored === null) return dflt;
    const v = Number(stored);
    return Number.isFinite(v) ? v : dflt;
  } catch {
    return dflt;
  }
}

/** Whether a number has been set (stored), rather than sitting at its default. */
export function numberIsSet(name: string): boolean {
  try {
    return localStorage.getItem(key(name)) !== null;
  } catch {
    return false;
  }
}

export function setNumber(name: string, v: number): void {
  try {
    localStorage.setItem(key(name), String(v));
  } catch {
    /* private mode — the value just doesn't stick */
  }
  numbersVersion.value++;
}

/** Everything a normal user is offered, in declaration order. */
export const userFlags = (): DevFlag[] => FLAGS.filter((f) => f.audience === "user");
export const userNumbers = (): DevNumber[] => NUMBERS.filter((n) => n.audience === "user");
/** Everything behind Advanced — the default for anything that does not say. */
export const devFlags = (): DevFlag[] => FLAGS.filter((f) => f.audience !== "user");
export const devNumbers = (): DevNumber[] => NUMBERS.filter((n) => n.audience !== "user");

/** Flags currently differing from their default. The admin console's count;
 *  the settings badge counts more than switches (changedSettings). */
export const activeFlags = (): DevFlag[] => FLAGS.filter((f) => flagValue(f.name) !== f.dflt);

/**
 * The developer-cog gate USED TO LIVE HERE and is deliberately gone.
 *
 * It answered "should the cog be shown at all", which mattered while everything
 * behind it was a diagnostic that could make a correct render look broken. The
 * panel now separates user settings (bloom) from those diagnostics itself, so the
 * cog is always offered and the gate moved down a level — see DevHud.
 *
 * `isDevHost()` went with it: nothing else asked.
 */
