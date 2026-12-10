import ancientNight from "./assets/backdrops/ancient-night.jpg?url";
import cobblestoneWinter from "./assets/backdrops/cobblestone-winter.jpg?url";
import italyAlley from "./assets/backdrops/italy-alley.jpg?url";
import italyStreet from "./assets/backdrops/italy-street.jpg?url";
import { vanityMapLabel } from "./vanityNames";

/**
 * A 3D scene's camera, relative to the game's own camera on the item: turned
 * `yaw` degrees round the item (+ = to the right), tilted `pitch` degrees
 * (+ = looking down from higher), `dist` × as far away, and the room `lift`
 * metres lower under the item (+ = the item floats higher in it).
 */
export interface SceneView {
  yaw: number;
  pitch: number;
  dist: number;
  lift: number;
}
export const SCENE_VIEW_ZERO: SceneView = { yaw: 0, pitch: 0, dist: 1, lift: 0 };

// Named lighting rigs for the 3D viewer.
//
// A skin does not look like one thing. A fade reads differently in a bright
// showcase than under the flat light of a map, and which one is "right" is the
// argument the community actually has — so this makes the rig a setting rather
// than a constant.
//
// WHY THIS IS SO SMALL: `ViewerOpts.lighting` already existed, as a calibration
// hook for tools/shadertest, and nothing in production ever passed it. Every
// number here goes through that same seam. No light is added, moved, renamed or
// restructured, which matters because the inspect-motion code rotates the rig as
// a group at render time and references those lights by name.
//
// `studio` IS the calibrated default, value for value — see the long comment
// above the rig in viewer3d.ts for how those five numbers were closed against
// both the CDN weapon targets and a charm against csgoskins. It is spelled out
// rather than left as an absent override so that "which rig am I looking at" has
// an answer on every preset including the default one, and so a future re-tune
// changes one table instead of hunting `?? 0.35` literals.

/** The five intensities `ViewerOpts.lighting` accepts, plus where the HDRI faces. */
export interface ViewerEnvironment {
  key: string;
  label: string;
  /** One line, shown under the picker. Says what it is FOR, not what it does. */
  hint: string;
  lighting: { env: number; key: number; rim: number; ambient: number; spot: number };
  /**
   * Y rotation of the environment map, in radians.
   *
   * The HDRI is a real place, so this decides where the sun and the bright sky
   * sit in every reflection — it is the difference between a highlight raking
   * across a slide and sitting flat on it. 3.8 is what csgoskins use and what the
   * default was calibrated against.
   */
  envRotation: number;
  /**
   * A BAKED CS2 SCENE, if this rig is one.
   *
   * The panorama under `/anims/env/<map>.jpg` — see scripts/extract-map-envs.mjs
   * and tools/shadertest/envbake.ts. When present the viewer lights the item
   * with it and draws it behind the model; when absent (the four studio rigs)
   * the shared HDRI does the lighting and nothing is drawn behind.
   *
   * A missing file is not an error: the viewer keeps the HDRI and the item
   * still renders, which is the right answer for an instance whose extraction
   * has not run yet.
   */
  scene?: string;
  /**
   * The BACKDROP, as a picture.
   *
   * `scene` is an equirect panorama and it is the right shape for lighting —
   * but the viewer only ever shows a ~42 degree slice of it, so a 4096-wide
   * sphere hands about 480 pixels to a 1400-pixel pane and the wall behind the
   * weapon looks blocky. This is that same view rendered directly at full
   * resolution, from the camera CS2 itself frames a weapon with in that scene.
   */
  plate?: string;
  /** Tone-mapping exposure. Absent = the renderer's calibrated 0.75. */
  exposure?: number;
  /**
   * CS2's OWN COLOUR GRADING for this scene (CS2_GRADES): the map's tone
   * curve and colour correction, applied to the item — and to a 3D scene —
   * in place of three's Neutral curve. Absent (the studio rigs) = Neutral.
   * A live-viewer setting only ("Game colour grading"); card bakes keep
   * Neutral, so a grid never mixes the two.
   */
  grade?: GradeKey;
  /**
   * Lamp colours, 0xRRGGBB. Absent = the csgoskins-calibrated set: a peach key,
   * a cool rim and a pink overhead spot (see the rig in viewer3d.ts).
   */
  colors?: { key?: number; rim?: number; spot?: number };
  /**
   * DAYLIGHT, generated rather than shipped — the look of CS2's own inspect.
   *
   * The game shows an item in front of the main menu's map scene: overcast,
   * neutral daylight with a pale blue-grey haze behind. The studio rigs all
   * reflect venice_sunset, whose warm sky plus the peach and pink lamps casts
   * whites pink and blacks maroon — measured on Blackbook against an in-game
   * screenshot, the white print came out hue 332 where the game's is neutral.
   * With this set the item is lit by a procedural overcast sky instead, and a
   * matching haze is drawn behind it in live viewers (never on a card bake).
   *
   * `"winter"`: the same, cold — an overcast winter sky over snow, and a
   * blue-grey haze. What a vanity preset with no photograph (Cobblestone)
   * stands in until its 3D scene is up, or for good on a mount without one.
   */
  daylight?: boolean | "winter";
  /**
   * A LIVE VIEWER'S BALANCE, under the HDR reflections (viewer3d.ts,
   * envRangeFor and prefilterRanged): the environment's DIFFUSE light ×
   * `diffuse` — the roughest prefiltered levels; its reflections untouched —
   * and the key lamp at `key` instead of `lighting.key`. Less even fill and
   * more of a sun, so a dark material keeps a shadow side. Never on a card
   * bake: a card store baked under this rig (a server's BAKE_ENVIRONMENT)
   * keeps `lighting` and the 8-bit sky, and its cached cards stay right.
   */
  hdrBalance?: { diffuse: number; key: number };
  /**
   * A PHOTOGRAPH of a CS2 scene to stand the item in — a screenshot taken in
   * game, shipped with the bundle (src/assets/backdrops). It is drawn behind the
   * model in live viewers, blurred like the game's own out-of-focus backdrop,
   * and it also LIGHTS the item: the reflections are built from the same image
   * (getBackdropEnv), so a knife in a night jungle mirrors blue night rather
   * than the studio's sunset. `blur` is the mip level the backdrop is drawn at.
   */
  backdrop?: { image: string; blur?: number };
  /**
   * CS2's OWN INSPECT SCENE, in 3D (src/vanityScene.ts): the map's vanity
   * scene, as the vanity-scenes extraction step exports it, drawn behind the
   * item through a perspective camera that follows the orbit, with the item
   * at the scene's own item marker. Its reflections light the item. The
   * `backdrop` photograph stands in until the scene has loaded, and stays if
   * this mount has no viewer scene for the map. A preset with no photograph
   * stands a generated haze in instead (`daylight`, see cs2Scene).
   *
   * `map` is the vanity package's name, or an fnmatch-style pattern
   * (`*cbble*vanity`) resolved against models/scenes/index.json — for a map
   * whose exact name is only known on the install that exported it
   * (src/sceneIndex.ts).
   *
   * `rain`: the item is wet — CS2's weapon rain (src/weaponWeather.ts).
   * `frost`: the item is frosted — CS2's weapon frost (same module).
   * `env`: the environment intensity under the scene's own reflections (they
   * are HDR, unlike a photograph's, so the photograph's number does not
   * carry over).
   * `view`: the scene camera's default offsets from the game's own camera —
   * what the Scenery picker's "Adjust camera" pad edits (src/sceneCam.ts).
   */
  vanity?: {
    map: string;
    rain?: boolean;
    frost?: boolean;
    env: number;
    view?: Partial<SceneView>;
    /**
     * The weapon's key and rim in the scene, × what the scene's own sun and
     * the slot's item lamp put on it (VanityScene.itemLight; 1 when unset).
     * Without a scene up, `lighting` as everywhere.
     */
    lamps?: { key?: number; rim?: number };
  };
  /**
   * CS2's WEATHER on the item, whatever stands behind it — a photograph's
   * preset wears it too (src/weaponWeather.ts). A `vanity` preset's own
   * `rain` / `frost` say the same for a 3D scene.
   */
  weather?: { rain?: boolean; frost?: boolean };
  /**
   * A SCENERY: offered in the settings panel's Lighting (LIGHTING_CHOICES),
   * and in the Scenery picker when it is a 3D scene this mount has or that
   * scene's picture (pictureOf) — "picture", CS2's own screenshot of a map
   * standing still behind the item, or "3d", CS2's own inspect scene in 3D.
   * Presets without it are kept for card bakes (BAKE_ENVIRONMENT) and the test
   * tools, not offered (the user's call, 2026-12-04: only the pictures and the
   * 3D scenes) — except "cs2", CS2's own lighting, which the settings panel
   * offers again (2026-12-08).
   */
  scenery?: "picture" | "3d";
}

/** The weather a preset puts on the item (ViewerEnvironment.weather / vanity). */
export function presetWeather(e: ViewerEnvironment): { rain: boolean; frost: boolean } {
  return { rain: !!(e.weather?.rain ?? e.vanity?.rain), frost: !!(e.weather?.frost ?? e.vanity?.frost) };
}

/** A bundled backdrop's URL, made absolute against this bundle — a bare
 *  "/assets/x.jpg" would otherwise resolve against the PANEL's host. */
const bundled = (url: string) => new URL(url, import.meta.url).href;

/**
 * CS2's OWN VANITY SCENES, as environments.
 *
 * Every map ships a `<map>_vanity.vpk` — the diorama the game shows behind your
 * character and your items — and each one is baked into a panorama from the
 * scene's own `csgo_item_previewmodel` marker: the exact spot the game displays
 * an item at, lit by that map's own sky. So "show me this knife on Mirage" is
 * not a stylised backdrop, it is where the game would put it.
 *
 * The lighting numbers are deliberately flatter than the studio rigs: the
 * panorama IS the light here, so the artificial lamps step back and let it do
 * the work rather than double-lighting the model from two directions at once.
 */
const MAP_SCENES: { map: string; label: string; hint: string }[] = [
  { map: "de_mirage", label: "Mirage", hint: "The A-site courtyard, mid-morning — warm stone and a hard sun." },
  { map: "de_dust2", label: "Dust II", hint: "Bright sand and a pale sky. Flattens dark finishes; the one most people picture." },
  { map: "de_inferno", label: "Inferno", hint: "Close walls and warm brick — soft light, little sky." },
  { map: "de_nuke", label: "Nuke", hint: "Cold concrete and steel under an overcast sky." },
  { map: "de_ancient", label: "Ancient", hint: "Jungle green, heavily shaded — reads dark, and shows emissives." },
  { map: "de_ancient_night", label: "Ancient (night)", hint: "The same site after dark: almost no fill, only what glows." },
  { map: "de_anubis", label: "Anubis", hint: "Sunlit sandstone by the water — strong bounce from below." },
  { map: "de_overpass", label: "Overpass", hint: "Grey daylight under concrete. Neutral, close to a studio rig." },
  { map: "de_train", label: "Train", hint: "Overcast yard light with cold steel around the item." },
  { map: "de_vertigo", label: "Vertigo", hint: "Open sky at altitude — bright above, dark below." },
  { map: "de_cache", label: "Cache", hint: "Industrial daylight, strong sun, hard shadows." },
  { map: "cs_office", label: "Office", hint: "Interior fluorescents and snow through the windows." },
  { map: "cs_italy", label: "Italy", hint: "Warm plaster and afternoon sun." },
  { map: "ar_baggage", label: "Baggage", hint: "Interior hangar light, even and neutral." },
  { map: "warehouse", label: "Warehouse", hint: "The training scene — flat, even, and very neutral." },
];

const mapEnvironment = ({ map, label, hint }: (typeof MAP_SCENES)[number]): ViewerEnvironment => ({
  key: `map:${map}`,
  label,
  hint,
  /**
   * Env-led, and turned UP.
   *
   * The scene carries the light here, so the lamps only shape highlights — but
   * the panorama is an LDR JPEG, where the sun is 1.0 like everything else,
   * while the studio HDRI carries a sun several times brighter than white.
   * Matching its numbers left every map rig looking like dusk. The environment
   * is scaled to make up the range, and the key light keeps a little presence
   * so the model still has a direction to it.
   */
  lighting: { env: 2.4, key: 0.8, rim: 0.45, ambient: 0.14, spot: 0.6 },
  // The panorama is a real place with the sun where the map's sun is, so it
  // starts unrotated — turning it would move the sun off the buildings casting
  // the shadows in the picture.
  envRotation: 0,
  scene: `/anims/env/${map}.jpg`,
  plate: `/anims/env/${map}.plate.jpg`,
});

/**
 * THE canonical rig. Card bakes and the /admin/tests sweep pin to this one and
 * ignore the user's choice — a baked card is cached forever against its render
 * key, so a preset baked into it would give everyone a grid of cards lit
 * differently with no way to tell why. Exactly the argument that already forces
 * bloom off for bakes.
 *
 * SEPARATE from DEFAULT_ENVIRONMENT below, and it has to stay that way. These
 * were one constant until the viewer default moved to Showcase; moving the pin
 * with it would have re-baked new cards under Showcase while every card already
 * on disk kept its Studio lighting — and the render key carries the extraction
 * version, not the rig, so nothing would ever invalidate the old ones. The grid
 * would be permanently half-lit one way and half the other, which reads as a
 * rendering bug rather than a settings change.
 */
export const BAKE_ENVIRONMENT = "studio";

/**
 * What a LIVE viewer opens under when the user has not picked: Italy, CS2's
 * own sunlit street — bright, even daylight to see a skin by. The LCrew fork
 * offers only sceneries (ViewerEnvironment.scenery), so the default is one.
 * (Upstream opens on Showcase; this fork opened on the CS2 haze until the
 * studio rigs left the list, 2026-12-04.)
 */
export const DEFAULT_ENVIRONMENT = "cs2-italy";

/**
 * CS2's POST-PROCESSING, per scene — the last step between the game's linear
 * light and the screen, read out of the game's own files.
 *
 * The inventory inspect is drawn in the main menu's vanity map
 * (panorama/scripts/inspect.vts loads `<ui_inspect_bkgnd_map>_vanity` into a
 * MapItemPreviewPanel), so the item is graded by that map's master
 * post_processing_volume. Its .vpost is three layers, in this order (as
 * ValveResourceFormat's renderer runs them, post_processing.frag.slang):
 *
 *   1. exposure × 2^bias, then × 2.8, clamped at the white point (2^whiteStops);
 *   2. the "Uncharted" filmic curve, H(x) = (x(Ax + CB) + DE) / (x(Ax + B) + DF) − E/F,
 *      over H(white) — `curve` is [A shoulder, B linear strength, C linear
 *      angle, D toe strength, E toe numerator, F toe denominator];
 *   3. sRGB encode, then a 32³ colour-correction LUT on the encoded value.
 *
 * THE LUTS ARE PER-CHANNEL CURVES. Measured over all 32³ entries: Italy's is
 * exactly one curve applied to R, G and B alike; Ancient's is within 0.9 of
 * a level on average (5 at worst); Cobblestone's within 1 (its three curves
 * differ — a faint cool tint). So `lut` is the cube's grey diagonal: 32 values
 * (one curve for all three channels) or three rows of 32 — a hundred numbers
 * instead of a 96 kB cube, and the shader reads a 32-texel strip.
 *
 * `gain` IS OURS, NOT THE GAME'S. The rigs' lamps are not in the game's light
 * units, and every exposure in this file was dialled in under three's Neutral
 * curve against in-game screenshots. `gain` scales the viewer's exposure so
 * mid-grey (18%) lands where Neutral put it — a weighted least-squares fit
 * around mid-grey, sRGB levels — so those calibrations hold and only the
 * curve's SHAPE changes: darks the game keeps (Neutral's toe crushes them —
 * 0.03 linear reads 33-43 in the game, 17 under Neutral), and the highlights'
 * roll-off (Italy: 0.7 → 189 against 212; the inspect curve clips instead).
 */
export type GradeKey = "inspect" | "italy" | "ancient" | "cobble";
export interface Grade {
  curve: [number, number, number, number, number, number];
  whiteStops: number;
  bias: number;
  gain: number;
  /** 32 sRGB levels for all three channels, or one row of 32 per channel; null = identity. */
  lut: number[] | [number[], number[], number[]] | null;
}
export const CS2_GRADES: Record<GradeKey, Grade> = {
  /** lighting/postprocessing/inpsect_weapon.vpost (sic) and basepostprocess.vpost: near-linear, a hard clip at the white point; identity LUT. */
  inspect: {
    curve: [0, 0.001, 0.001, 1, 1, 1],
    whiteStops: 1.5,
    bias: 0,
    gain: 0.8247,
    lut: null,
  },
  /** lighting/postprocessing/cs_italy_s2_prefab/cs_italy_vanity_postprocess.vpost — cs_italy_vanity's master volume (auto exposure 0.85-1.2). */
  italy: {
    curve: [0.15, 0.5, 0.1, 0.2, 0.02, 0.3],
    whiteStops: 4,
    bias: 0,
    gain: 0.8566,
    lut: [0, 0, 0, 1, 16, 29, 40, 52, 63, 73, 84, 94, 104, 114, 124, 134, 143, 153, 162, 172, 181, 190, 199, 208, 217, 226, 235, 244, 253, 255, 255, 255],
  },
  /** lighting/postprocessing/de_ancient_prefab/de_ancient_vanity_postprocess_v2.vpost — de_ancient(_night)_vanity's master volume (exposure 1.0). */
  ancient: {
    curve: [0.15, 0.5, 0.1, 0.2, 0.02, 0.3],
    whiteStops: 4,
    bias: 0,
    gain: 1.1173,
    lut: [
      [0, 0, 7, 14, 22, 29, 37, 45, 54, 62, 70, 79, 88, 97, 106, 115, 125, 134, 144, 153, 162, 172, 181, 190, 199, 208, 217, 225, 234, 243, 251, 255],
      [0, 0, 7, 14, 22, 30, 37, 45, 54, 62, 70, 79, 88, 97, 106, 115, 125, 134, 144, 153, 162, 172, 181, 190, 199, 208, 217, 225, 234, 243, 251, 255],
      [0, 0, 7, 14, 22, 30, 37, 45, 54, 62, 70, 79, 88, 97, 106, 115, 125, 134, 144, 153, 162, 172, 181, 190, 199, 208, 217, 225, 234, 243, 251, 255],
    ],
  },
  /** lighting/postprocessing/de_cbble_prefab.vpost — de_cbble's own (no Cobblestone vanity map yet); exposure bias -0.4288. */
  cobble: {
    curve: [0.3136, 0.4364, 0.0765, 0.4165, 0, 0.3704],
    whiteStops: 4.100305,
    bias: -0.4288,
    gain: 1.0253,
    lut: [
      [3, 12, 20, 29, 37, 46, 54, 62, 70, 78, 86, 94, 101, 109, 116, 124, 131, 138, 145, 153, 160, 168, 175, 182, 190, 198, 206, 214, 222, 230, 239, 249],
      [3, 11, 19, 28, 36, 44, 52, 60, 67, 75, 83, 90, 97, 105, 112, 119, 126, 133, 140, 147, 154, 161, 168, 175, 182, 190, 197, 205, 212, 220, 227, 236],
      [3, 12, 21, 30, 38, 47, 55, 64, 72, 80, 88, 96, 104, 112, 119, 127, 134, 142, 149, 157, 165, 172, 180, 188, 196, 204, 212, 220, 229, 238, 249, 255],
    ],
  },
};

/** The CS2 rig's lamps, exposure and colours — shared by its scene variants. */
const CS2_LIGHT = {
  lighting: { env: 2.1, key: 0.8, rim: 0.35, ambient: 0.28, spot: 0.35 },
  envRotation: 0,
  exposure: 1.25,
  // The inspect's own post (inpsect_weapon.vpost): near-linear, hard clip.
  grade: "inspect" as GradeKey,
  colors: { key: 0xfff5ec, rim: 0xe8eeff, spot: 0xffffff },
};

/**
 * CS2 SCENES: the CS2 rig standing in a real map instead of the painted haze.
 *
 * Each is a screenshot taken in game with the HUD off (the FPS counter and build
 * line cropped away), drawn behind the item and turned into its reflections —
 * see ViewerEnvironment.backdrop. The depth of field is BAKED IN (Gaussian,
 * radius 7 at 1600px): a mip bias strong enough to match the game's blur reads
 * as blocky, so the shader only adds a touch on top. The lamps start as the CS2 rig's; `tune`
 * overrides them per scene, closed against in-game inspects in that scene.
 *
 * THE PHOTOGRAPH IS OPTIONAL (`image` null): there is none for every map
 * yet, and a broken image is worse than none. Such a preset stands a
 * generated haze in for it — `tune.haze`, the CS2 daylight
 * or its winter variant (ViewerEnvironment.daylight) — which lights the item
 * and stands behind it until the scene is up, and is what the pane shows
 * before the canvas paints.
 */
type SceneTuneOpts = Partial<Pick<ViewerEnvironment, "exposure" | "colors" | "weather" | "grade">> & {
  lighting?: Partial<ViewerEnvironment["lighting"]>;
  /** The photograph's mip blur (ViewerEnvironment.backdrop.blur); 0.8 when unset. */
  blur?: number;
};
function cs2Scene(
  key: string,
  label: string,
  hint: string,
  image: string | null,
  tune: SceneTuneOpts & { vanity?: ViewerEnvironment["vanity"]; haze?: true | "winter" } = {},
): ViewerEnvironment {
  return {
    key,
    label,
    hint,
    ...CS2_LIGHT,
    lighting: { ...CS2_LIGHT.lighting, ...tune.lighting },
    exposure: tune.exposure ?? CS2_LIGHT.exposure,
    grade: tune.grade ?? CS2_LIGHT.grade,
    colors: { ...CS2_LIGHT.colors, ...tune.colors },
    ...(image ? { backdrop: { image: bundled(image), blur: tune.blur ?? 0.8 } } : { daylight: tune.haze ?? true }),
    ...(tune.vanity ? { vanity: tune.vanity } : {}),
    ...(tune.weather ? { weather: tune.weather } : {}),
    scenery: tune.vanity ? "3d" : "picture",
  };
}

/**
 * THE ANCIENT (NIGHT) CAMERA: the user's line-up on the 3D scene, from the
 * game's own camera (Scenery → Adjust camera, 2026-12-04) — turned 84.5° round
 * the weapon and tilted 5.7° up. The picture is shot from here.
 */
export const ANCIENT_NIGHT_VIEW: SceneView = { yaw: 84.5, pitch: -5.7, dist: 1, lift: 0 };

/**
 * A PICTURE: CS2's OWN SCREENSHOT of the map — the play menu's
 * panorama/images/map_icons/screenshots/1080p/<map>*.png, decoded by the
 * scenery-shots extraction step (models/scenery/shots/) — with a light
 * Gaussian blur baked in (ffmpeg gblur sigma 2.2 at 1920×1080). The game
 * rendered it, so it has everything a render of our 3D export lacks: CS2's
 * baked lighting, its sky, its glass, full-resolution textures. Instant, and
 * nothing to load but one ~150 kB JPEG.
 *
 * Shot from a 3D scene instead (as Ancient (night) and Italy were at first,
 * 2026-12-04): the user found those flat and low-poly next to the game. The
 * recipe stays for a scene with no screenshot: the "· 3D" preset with
 * `?sceneitem=0&sceneblur=0`, the pane stretched over a 1920×1044 window, the
 * canvas alone in the shot, then the same blur.
 *
 * The picture carries its blur: the viewer adds only a touch on top (a
 * photograph's 0.8 would double it).
 */
const PLATE_BLUR = 0.35;

const ANCIENT_NIGHT_LIGHT = {
  grade: "ancient" as GradeKey,
  // Lifted for the game's own night screenshot (darker than the render it
  // replaced, and the reflections are built from it): the skin still reads,
  // the scene stays night.
  lighting: { env: 2.6, key: 1.05, ambient: 0.38 },
  exposure: 1.38,
  colors: { key: 0xc9d8ff, rim: 0xb8c8ff, spot: 0xdbe4ff },
};
/** THE ITALY CAMERA: the user's line-up (Scenery → Adjust camera,
 *  2026-12-05) — in close, at 0.3 of the game's distance, tilted 8.9° up the
 *  street to the corner house. */
export const ITALY_VIEW: SceneView = { yaw: -1.8, pitch: -8.9, dist: 0.3, lift: 0 };
const ITALY_LIGHT = {
  grade: "italy" as GradeKey,
  lighting: { env: 2.7, key: 1.0, ambient: 0.34 },
  exposure: 1.4,
  colors: { key: 0xffe9d6 },
};
/** Cobblestone's winter dusk (its screenshot): a low sun warming the stone
 *  pink, the snow and the shade under a pale blue sky — a warm key, a cool rim. */
const COBBLESTONE_LIGHT = {
  grade: "cobble" as GradeKey,
  lighting: { env: 2.2, ambient: 0.3 },
  exposure: 1.25,
  colors: { key: 0xffe8df, rim: 0xd6e2ff, spot: 0xfff2ee },
};

export const VIEWER_ENVIRONMENTS: ViewerEnvironment[] = [
  {
    key: "cs2",
    label: "CS2 lighting",
    hint: "Bright, neutral daylight with the main-menu haze behind — how the game's own inspect shows an item.",
    ...CS2_LIGHT,
    daylight: true,
    // Its painted sky's fill is several times the lamps on a face turned to
    // the camera (~1.05 against ~0.28 for a grey card), so dark leather and
    // black polymer read pale and evenly lit (visual audit, 2026-12-10). A
    // quarter of the fill goes and the key makes up the lit side: measured,
    // the dark gloves' shaded 10th percentile 12-14% darker, their mean and
    // the agent's within 3-6%, the Asiimov's white ~7% down; the metal's
    // reflections untouched.
    hdrBalance: { diffuse: 0.75, key: 2 },
  },
  cs2Scene(
    "cs2-ancient-night",
    "Ancient (night)",
    "Ancient after dark, in the rain — moonlit ruins and a wet weapon.",
    ancientNight,
    // CS2's own screenshot de_ancient_night_3 (see PLATE_BLUR): ruins, palms
    // and a warm-lit doorway at night — the mood of the inspect scene's own
    // view (Ancient (night) · 3D, on ANCIENT_NIGHT_VIEW). Still, as the user
    // asked: the weapon turns, the scene does not. The weapon wears CS2's
    // rain.
    //
    // Moonlight: the lamps go cool and the darks lift a little — in game the
    // white print reads blue-grey here and black leather as slate, not black.
    { ...ANCIENT_NIGHT_LIGHT, blur: PLATE_BLUR, weather: { rain: true } },
  ),
  cs2Scene(
    "cs2-cobblestone",
    "Cobblestone",
    "Cobblestone in winter — snow on the castle steps under a pink dusk, and a frosted weapon.",
    // CS2's own screenshot de_cbble (see PLATE_BLUR), from the build that
    // brought Cobblestone back as a winter map (2026-11-17): snow on the
    // steps, the round tower and the keep under a pink-blue dusk.
    cobblestoneWinter,
    // The weapon wears CS2's frost (src/weaponWeather.ts), its own texture
    // (models/weather/frost.png, the weather-assets step).
    { ...COBBLESTONE_LIGHT, blur: PLATE_BLUR, weather: { frost: true } },
  ),
  cs2Scene(
    "cs2-italy",
    "Italy",
    "A sunlit street corner under a soft pink sky — warm plaster and cobbles; bright and even.",
    italyStreet,
    // CS2's own screenshot cs_italy (see PLATE_BLUR): the same street corner
    // the inspect scene's camera sees (Italy · 3D), lit by the game.
    //
    // A bright street: in game even black leather reads warm grey-brown here.
    { ...ITALY_LIGHT, blur: PLATE_BLUR },
  ),
  cs2Scene(
    "cs2-italy-alley",
    "Italy (alley)",
    "A shaded archway and stairs — soft indirect light, green plaster and warm stone.",
    italyAlley,
    // Shade: softer than the street — less sun, more bounce.
    { lighting: { env: 2.5, key: 0.6, ambient: 0.32 }, exposure: 1.35, grade: "italy" },
  ),
  {
    key: "studio",
    label: "Studio",
    hint: "The calibrated rig every card is baked under. Neutral, and the one to judge a finish by.",
    lighting: { env: 0.8, key: 1.15, rim: 0.35, ambient: 0.12, spot: 1.2 },
    envRotation: 3.8,
  },
  {
    key: "showcase",
    label: "Showcase",
    hint: "Brighter, with a harder overhead spot — flatters chrome and gems, and blows out a pale finish.",
    lighting: { env: 1.05, key: 1.45, rim: 0.55, ambient: 0.16, spot: 1.9 },
    envRotation: 3.8,
  },
  {
    key: "warm",
    label: "Warm",
    hint: "Low sun raking across the item. Strong rim, weak fill — reads the way a skin does on a sunlit map.",
    lighting: { env: 0.7, key: 1.25, rim: 0.8, ambient: 0.1, spot: 0.7 },
    // A quarter turn off the default so the bright side of the HDRI comes in
    // from the side rather than over the shoulder, which is what makes a rake.
    envRotation: 2.2,
  },
  {
    key: "dark",
    label: "Dark",
    hint: "Almost no fill. Only what is genuinely emissive or specular survives — where glitter and holo actually show.",
    lighting: { env: 0.32, key: 0.55, rim: 0.28, ambient: 0.04, spot: 0.9 },
    envRotation: 3.8,
  },
  // CS2's inspect scenes in 3D (src/vanityScene.ts): the game's own scene
  // behind the item, live. Heavier than a picture (a scene download, a second
  // render pass), and listed only once this mount has exported the scene.
  // Scenery → Adjust camera lines one up.
  cs2Scene(
    "cs2-ancient-night-3d",
    "Ancient (night) · 3D",
    "CS2's own Ancient (night) inspect scene, live in 3D, in the rain.",
    ancientNight,
    {
      ...ANCIENT_NIGHT_LIGHT,
      // The weapon in the scene's own light (VanityScene.itemLight): the
      // moon, and the slot's item lamp behind and above it as a rim — 0.75 of
      // it, or the magazine's edge clips at this exposure. The reflections a
      // little over the scene's own (env 1.6), so a dark finish still reads
      // at night.
      // No `view`: the scene opens on the game's own camera for the item's
      // slot (the user asked for the game's spot, 2026-12-08). The earlier
      // line-up the picture was shot from is ANCIENT_NIGHT_VIEW.
      vanity: { map: "de_ancient_night_vanity", rain: true, env: 1.6, lamps: { rim: 0.75 } },
    },
  ),
  cs2Scene(
    "cs2-cobblestone-3d",
    "Cobblestone · 3D",
    "CS2's Cobblestone, live in 3D — the queen's statue on Bombsite B under the castle towers — with frost.",
    null,
    {
      ...COBBLESTONE_LIGHT,
      haze: "winter",
      // A pattern: the package's exact name is only known once a build that
      // has it is exported (src/sceneIndex.ts).
      // Either a vanity scene a later build ships, or the one cut from the map
      // itself (de_cbble, the scene step's synth_spot) — the first found.
      vanity: { map: "*cbble*", frost: true, env: 1.3 },
    },
  ),
  cs2Scene(
    "cs2-italy-3d",
    "Italy · 3D",
    "CS2's own Italy inspect scene, live in 3D.",
    italyStreet,
    // The weapon in the scene's own light (VanityScene.itemLight): the late
    // sun from over the camera's left shoulder, the item lamp's rim on its top
    // edges — as bright as they light the street — and the scene's
    // reflections a touch over its own (env 1.2).
    // The game's own camera, as Ancient (night) · 3D (ITALY_VIEW was the
    // earlier close-in line-up).
    { ...ITALY_LIGHT, vanity: { map: "cs_italy_vanity", env: 1.2 } },
  ),
  // The CS2 map scenes are PARKED, not removed: the bakes are not yet good
  // enough to stand behind (flat-albedo lighting reads as CS:GO, the lightmap
  // application is still being worked out), and an entry here is a promise the
  // picker makes to every instance. Re-enable when the bake earns it.
  // ...MAP_SCENES.map(mapEnvironment),
];
void mapEnvironment;

/** Every scenery: the pictures and the 3D scenes. */
export const SCENERIES: ViewerEnvironment[] = VIEWER_ENVIRONMENTS.filter((e) => e.scenery);

/**
 * What the settings panel's Lighting offers: CS2's own lighting (the haze rig,
 * no map behind the item) and every scenery. The Scenery picker in the
 * viewer's header shows fewer — the 3D scenes and their pictures, see
 * pictureOf — and CS2 lighting is picked here (user, 2026-12-08).
 */
export const LIGHTING_CHOICES: ViewerEnvironment[] = VIEWER_ENVIRONMENTS.filter((e) => e.key === "cs2" || e.scenery);

/** A 3D scene's picture: the same map's screenshot preset, keyed without
 *  the "-3d" (cs2-italy-3d → cs2-italy). */
export function pictureOf(scene: ViewerEnvironment): ViewerEnvironment | null {
  if (scene.scenery !== "3d" || !scene.key.endsWith("-3d")) return null;
  const key = scene.key.slice(0, -3);
  return VIEWER_ENVIRONMENTS.find((e) => e.key === key && e.scenery === "picture") ?? null;
}

/**
 * 3D SCENES NO PRESET NAMES (LCrew fork): a map the admin had the scene step
 * export (⚙ → 3D Models → 3D sceneries — Anubis, Dust II, …) that nothing
 * above was written for. Made at runtime from the mount's scene index
 * (src/indexedScenes.ts) under `cs2-scene-<map>`: the CS2 rig standing in
 * the scene, the game's inspect grade, its haze until the scene is up, no
 * picture to pair with. Added to SCENERIES and LIGHTING_CHOICES as they are
 * made, so the Scenery picker and the gear menu list them; never a card's rig
 * (a bake reads the server's rig or BAKE_ENVIRONMENT, not this).
 */
export const INDEXED_SCENE_PREFIX = "cs2-scene-";
const indexed: ViewerEnvironment[] = [];

/** fnmatch's `*` and `?` — a preset may name its map by pattern. */
const mapMatches = (pattern: string, map: string) =>
  /[*?]/.test(pattern)
    ? new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(map)
    : pattern === map;

/** Does a preset above already show `map`? */
export function presetCoversScene(map: string): boolean {
  return VIEWER_ENVIRONMENTS.some((e) => !!e.vanity && mapMatches(e.vanity.map, map));
}

/**
 * THE WET MAPS: the scenes whose weapon wears CS2's rain — Ancient (day and
 * night) and Train (user, 2026-12-08). Decided by name rather than read off a
 * loaded scene, so the deck's rain mark is right before the scene is opened;
 * and Anubis, whose map parameters carry wetness for its canals, stays dry.
 */
const WET_SCENES = /^de_(ancient|ancient_night|train)_vanity$/;

/** The preset for a scene no preset names. */
export function indexedScenePreset(map: string): ViewerEnvironment {
  const label = vanityMapLabel(map);
  return cs2Scene(`${INDEXED_SCENE_PREFIX}${map}`, `${label} · 3D`, `CS2's own ${label} inspect scene, live in 3D.`, null, {
    // The reflections a touch over the scene's own, as Ancient's and Italy's.
    vanity: { map, env: 1.4, ...(WET_SCENES.test(map) ? { rain: true } : {}) },
  });
}

/**
 * Add the scenes of `maps` (the mount's weapon cuts) that no preset covers and
 * that are not here yet. Returns what was added — the caller tells the gear
 * menu (devFlags.ts, addChoiceOptions).
 */
export function addIndexedScenes(maps: string[]): ViewerEnvironment[] {
  const added: ViewerEnvironment[] = [];
  for (const map of maps) {
    if (presetCoversScene(map) || indexed.some((e) => e.vanity?.map === map)) continue;
    const e = indexedScenePreset(map);
    indexed.push(e);
    SCENERIES.push(e);
    LIGHTING_CHOICES.push(e);
    added.push(e);
  }
  return added;
}

/**
 * Resolve a stored key, falling back to the canonical rig.
 *
 * Total on purpose: the value comes out of localStorage, so a key from a build
 * that offered a preset this one does not must degrade to Studio rather than
 * render an unlit model.
 */
export function viewerEnvironment(key: string | null | undefined): ViewerEnvironment {
  return (
    VIEWER_ENVIRONMENTS.find((e) => e.key === key) ??
    indexed.find((e) => e.key === key) ??
    VIEWER_ENVIRONMENTS.find((e) => e.key === BAKE_ENVIRONMENT)!
  );
}
