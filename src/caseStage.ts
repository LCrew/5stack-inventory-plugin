// LCrew fork: the weapon case itself, in 3D, for the case opening.
//
// CS2 shows the case as its model in an inspect scene: the camera eases in from
// `cam_case_intro` to `cam_case` (1s, after 0.25s), and on Unlock moves to
// `cam_case_open` (1.5s) while the case's animgraph `open` flag lifts the lid
// 0.75s in (panorama/scripts/popups/popup_capability_decodable.js and
// inspect.js, _InitCaseScene). No mouse rotation, no auto-rotate.
//
// Its own small three.js scene rather than a viewer3d `kind`: a case needs none
// of what the item viewer is for (paint, stickers, wear, first person), and a
// kind would have to be threaded through every one of those paths. What IS
// shared is the part that has to match: the GLB fetch, cache and texture
// resolution (viewer3d's loadCaseModel) and the same three bundle.
//
// THE LID. Which clip opens it is not known until a real export lists the clips
// (models/cases.json records them, see the case-assets step). So: a clip whose
// name says "open" plays on Unlock; one that says fall/drop/land/intro plays on
// arrival. When the case's own GLB has neither, the shared crate animation
// models are tried, if their tracks bind to this case's bones. With no clip at
// all the case still arrives and reacts — a scripted drop and a jolt — it just
// can't lift a lid it has no clip for.
//
// THE ROOM. Where the mount has CS2's Warehouse inspect scene (caseRoom.ts),
// the case stands in it the way the game shows it: its origin on the floor at
// `[PR#]item6`, turned by that entity's yaw, at true scale; the camera is the
// scene's own `cam_case_intro` → `cam_case` → `cam_case_open`, with their field
// of view and depth of field, on the same clock as below; the case is lit by
// the room's lights and the reflections captured beside it. Without the scene
// the stage is the studio framing it always was.
//
// ONE CONTEXT FOR EVERY OPENING. The scene's GPU copy lives in the stage's
// context, so the context is kept between openings (`holdGL`) and let go of
// GL_LINGER_MS after the last stage closes — "Open another" must not parse and
// upload the room again.
import { getAssetOrigin, withAssetVersion } from "./api";
import { uploadAcrossFrames } from "./bitmapTexture";
import { caseManifest, playCaseSoundAt } from "./caseAssets";
import { CASE_SCENE, openCaseRoom, type CaseCam, type CaseRoom } from "./caseRoom";
import { dropVanityCache, evictIdleVanity } from "./vanityScene";
import { loadCaseModel, shedIdleViewerMemory } from "./viewer3dLazy";

export interface CaseStageHandle {
  /** The model has clips we could identify, for the debug readout. */
  clips: { intro: string | null; open: string | null; idle: string | null };
  /** Unlock: the camera move, and the lid at 0.75s. */
  open(): void;
  /** Pixels at the bottom covered by something (the contents panel): the case
   *  is framed in the space above them, easing there when it changes. */
  setInset(px: number): void;
  /**
   * ON A PHONE: put a still of the picture where the canvas was and give the
   * context — the room and the case in it — back NOW, not GL_LINGER_MS after
   * the reveal. Called as the reel covers the stage (dimmed and blurred, the
   * camera already on its mark): the reveal's model then builds with the
   * room's ~0.5 GB gone instead of beside it. No-op on a desktop.
   */
  freeze(): void;
  dispose(): void;
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

/** The room's reflections on the case (its probe, captured beside it). */
const CASE_ROOM_ENV = 1;

/**
 * Which way the case faces. Measured, not assumed: with the crates' own rig in
 * the scene (old csgo_drop_crate and new cs2_drop_crate alike), a quarter turn
 * one way put the latches, padlock and key at -Z — away from the camera — and
 * the lid's hinge toward it, so the case showed its back. A quarter turn the
 * other way (-90°) brings the front round to the camera on +Z.
 * `cs2inv.caseYaw` (degrees) overrides it.
 */
function yawDegrees(): number {
  try {
    const raw = localStorage.getItem("cs2inv.caseYaw");
    const v = raw == null ? NaN : Number(raw);
    return Number.isFinite(v) ? v : -90;
  } catch {
    return -90;
  }
}

/** localStorage cs2inv.caseScene=0: the studio stage even where the room is. */
function roomWanted(): boolean {
  try {
    return localStorage.getItem("cs2inv.caseScene") !== "0";
  } catch {
    return true;
  }
}

// ---- the stage's context, kept between openings -----------------------------
type Three = typeof import("three");
interface CaseGL {
  renderer: import("three").WebGLRenderer;
  users: number;
  timer?: ReturnType<typeof setTimeout>;
  /** The stage whose host the canvas is in: only it takes the canvas out. */
  owner: object | null;
  dead: boolean;
}
/** A phone (coarse pointer): its memory is what the tab is killed over. */
const COARSE = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
/** How long the context (and the room in it) outlives the last stage: a
 *  minute on a desktop; on a phone not at all — the stage has already given
 *  it back at the reel (freeze), "Open another" builds a new one either way,
 *  and a room kept on after the popup closes sat beside the unboxed items'
 *  card bakes (user's iPhone crashing "after unboxing", 2026-12-09). */
const GL_LINGER_MS = COARSE ? 0 : 60_000;
let caseGL: CaseGL | null = null;

function holdGL(THREE: Three): CaseGL {
  if (caseGL && !caseGL.dead) {
    caseGL.users++;
    clearTimeout(caseGL.timer);
    return caseGL;
  }
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block";
  const gl: CaseGL = { renderer, users: 1, owner: null, dead: false };
  renderer.domElement.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    // The room's GPU copy died with it; the next opening starts a new one.
    gl.dead = true;
    if (caseGL === gl) caseGL = null;
    dropVanityCache(renderer);
  });
  return (caseGL = gl);
}

function releaseGL(gl: CaseGL, linger = GL_LINGER_MS) {
  if (--gl.users > 0) return;
  const free = () => {
    if (gl.users > 0) return;
    if (caseGL === gl) caseGL = null;
    dropVanityCache(gl.renderer);
    gl.renderer.dispose();
    if (!gl.dead) gl.renderer.forceContextLoss();
    gl.dead = true;
  };
  if (gl.dead || caseGL !== gl || linger <= 0) free();
  else gl.timer = setTimeout(free, linger);
}

/**
 * How long a first opening waits for the room, from the start of the mount,
 * before it goes ahead in the studio stage (the room keeps loading for the
 * next one). It was 4s, and a first opening on a cold cache — the case cut is
 * ~23 MB gzipped — dropped the case into the empty studio instead of onto the
 * pallet (user, 2026-12-05). Now the picture and the spinner stay up until
 * the room is in, or this long; the Cases page warms the room's files when it
 * opens (warmCaseRoom), so it is usually there already. Inside CaseOpening's
 * own give-up (STAGE_GIVE_UP_MS).
 */
const ROOM_WAIT_MS = 20000;

export async function mountCaseStage(host: HTMLElement, model: string): Promise<CaseStageHandle> {
  const mountAt = performance.now();
  // The model first, so it is on its way while three and the room start.
  const modelLoad = loadCaseModel(model);
  // three is the viewer's own bundle (the same modules viewer3d imports).
  const [THREE, { GLTFLoader }] = await Promise.all([import("three"), import("three/examples/jsm/loaders/GLTFLoader.js")]);
  const gl = holdGL(THREE);
  const renderer = gl.renderer;
  // On a phone the room comes in beside nothing it doesn't need: the 3D
  // scenery the inventory's viewers left lingering is let go first.
  if (COARSE) {
    evictIdleVanity(renderer);
    // ...and the parses, composites and textures the item viewers keep.
    shedIdleViewerMemory();
  }
  const roomLoad = roomWanted() ? openCaseRoom({ THREE, GLTFLoader }, renderer) : null;
  // `releaseModel`: the stage holds the shared parse until dispose() — the glTF
  // cache frees a parse only when nobody does (viewer3d's leaseGltf).
  let loaded: Awaited<typeof modelLoad>;
  try {
    loaded = await modelLoad;
  } catch (e) {
    roomLoad?.release(GL_LINGER_MS);
    releaseGL(gl);
    throw e;
  }
  const { RoomEnvironment, cloneSkeleton, gltf, release: releaseModel } = loaded;
  let room: CaseRoom | null = null;
  if (roomLoad) {
    const wait = Math.max(0, ROOM_WAIT_MS - (performance.now() - mountAt));
    room = await Promise.race([roomLoad.room, new Promise<null>((ok) => setTimeout(() => ok(null), wait))]);
    // Not here in time (or not on this mount): it goes on loading, held for
    // the next opening by the linger.
    if (!room) roomLoad.release(GL_LINGER_MS);
  }

  // ---- canvas and light -----------------------------------------------------
  const canvas = renderer.domElement;
  const token = {};
  gl.owner = token;
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  // The studio's: an environment and two lamps. The room brings its own.
  const pmrem = room ? null : new THREE.PMREMGenerator(renderer);
  const envTex = pmrem ? pmrem.fromScene(new RoomEnvironment(), 0.04).texture : null;
  const flash = new THREE.PointLight(0xffffff, 0, 0, 2);
  scene.add(flash);
  if (room) {
    scene.environment = room.v.env;
    scene.environmentIntensity = CASE_ROOM_ENV;
    scene.add(...room.lights());
  } else {
    scene.environment = envTex;
    scene.environmentIntensity = 0.55;
    // A warm key from above-left and a cool rim from behind: the inspect maps
    // light a case from above, and a rim keeps a dark case off a dark ground.
    const key = new THREE.DirectionalLight(0xfff1e0, 2.2);
    key.position.set(-2.5, 4, 3);
    const rim = new THREE.DirectionalLight(0x9fc4ff, 1.4);
    rim.position.set(3, 2, -4);
    scene.add(key, rim);
  }

  // ---- the case -------------------------------------------------------------
  const root = cloneSkeleton(gltf.scene) as import("three").Object3D;
  // Skinned, and culled by the geometry's RAW bounds — in Source inches, far
  // from where the bones draw it — so three judged it off-screen and drew
  // nothing (0 draw calls on the first real export). viewer3d does the same
  // for its skinned models.
  root.traverse((o) => {
    if ((o as import("three").Mesh).isMesh) o.frustumCulled = false;
  });
  // The old CS:GO crates' emblem and side art. The export gives those panels
  // the body's yellow and nothing else; the extraction lists their real decal
  // texture (models/cases.json `decals`). The panel keeps its yellow and the
  // art goes on a COPY of it drawn on top (same geometry, same skeleton), so
  // what the art leaves transparent shows the case, not the scene behind it.
  // The newer CS2 crates export their decal properly and are not listed.
  const decals = (await caseManifest())?.decals?.[model];
  /** This stage's own GPU objects: the context outlives it (holdGL). */
  const owned: { dispose(): void }[] = [];
  if (decals) {
    const loader = new THREE.TextureLoader();
    const panels: { mesh: import("three").Mesh; mat: import("three").MeshStandardMaterial; path: string }[] = [];
    root.traverse((o) => {
      const mesh = o as import("three").Mesh;
      const mat = mesh.isMesh ? (mesh.material as import("three").MeshStandardMaterial) : null;
      const path = mat && !Array.isArray(mat) ? decals[mat.name] : undefined;
      if (mat && path) panels.push({ mesh, mat, path });
    });
    for (const { mesh, mat, path } of panels) {
      const tex = loader.load(withAssetVersion(`${getAssetOrigin()}/${path}`));
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.flipY = false;
      // The art is laid out on the panels' second UV set (TEXCOORD_1, the whole
      // 0..1 square); their first is a thin strip of the body's atlas.
      if (mesh.geometry.getAttribute("uv1")) tex.channel = 1;
      // The emblem and the side art share the same panels: the emblem on top.
      const emblem = mat.name.endsWith("_decal");
      const art = mat.clone();
      owned.push(tex, art);
      art.map = tex;
      art.transparent = true;
      art.alphaTest = 0.02;
      art.depthWrite = false;
      art.polygonOffset = true;
      art.polygonOffsetFactor = emblem ? -4 : -2;
      art.polygonOffsetUnits = emblem ? -4 : -2;
      const skinned = mesh as import("three").SkinnedMesh;
      const layer = skinned.isSkinnedMesh ? new THREE.SkinnedMesh(skinned.geometry, art) : new THREE.Mesh(mesh.geometry, art);
      if (skinned.isSkinnedMesh) (layer as unknown as import("three").SkinnedMesh).bind(skinned.skeleton, skinned.bindMatrix);
      layer.position.copy(mesh.position);
      layer.quaternion.copy(mesh.quaternion);
      layer.scale.copy(mesh.scale);
      layer.frustumCulled = false;
      layer.renderOrder = emblem ? 2 : 1;
      mesh.parent?.add(layer);
    }
  }

  const pivot = new THREE.Group();
  pivot.add(root);
  scene.add(pivot);

  // Clips: the case's own first, then the shared crate animation models when
  // their tracks bind to this rig (a track names its node before the dot).
  const binds = (clip: import("three").AnimationClip) => {
    const names = clip.tracks.map((t) => t.name.split(".")[0]);
    const hit = names.filter((n) => !!root.getObjectByName(n)).length;
    return names.length > 0 && hit / names.length >= 0.5;
  };
  let clipPool = [...gltf.animations];
  const pick = (re: RegExp, not?: RegExp) => clipPool.find((c) => re.test(c.name) && !(not && not.test(c.name))) ?? null;
  if (!pick(/open/i)) {
    const m = await caseManifest();
    for (const anims of m?.anims ?? []) {
      try {
        const animModel = await loadCaseModel(anims);
        const extra = animModel.gltf.animations.filter(binds);
        // Only its clips are kept, and a clip is plain data.
        animModel.release();
        if (extra.length) {
          clipPool = [...clipPool, ...extra];
          break;
        }
      } catch {
        /* that anims model is not on this mount */
      }
    }
  }
  const openClip = pick(/open/i);
  const introClip = pick(/fall|drop|land|intro|appear/i, /open/i);
  const idleClip = pick(/idle/i, /open/i);
  const mixer = new THREE.AnimationMixer(root);

  // Frame on the case at rest: centred, ground under it, the camera's
  // distance from the height of the view it has to fill.
  //
  // PRECISE, through the skin. The crate is a skinned mesh whose vertices are
  // stored in Source inches; the bones (under the root's inch->metre node) are
  // what bring them down to metres. A box from the raw geometry came out ~40x
  // too big, the camera stood that far back, and the case was a speck — which
  // is what "no 3D case" was on the first real export.
  //
  // IN THE ROOM nothing is centred: the model's origin goes where the game
  // puts it (item6, on the floor), turned by the entity's yaw — the export's
  // axes carry a Source yaw straight across as a turn about +Y (see
  // vanityScene.ts). cs2inv.caseYaw still turns it, relative to the studio's
  // -90.
  if (idleClip) mixer.clipAction(idleClip).play();
  mixer.update(0);
  const measure = () => {
    pivot.updateMatrixWorld(true);
    root.traverse((o) => (o as import("three").SkinnedMesh).skeleton?.update());
    return new THREE.Box3().setFromObject(root, true);
  };
  // The footprint in the case's own axes, for its shadow on the floor.
  const footprint = room ? measure() : null;
  if (room) pivot.position.copy(room.at);
  root.rotation.y = room ? room.yaw + THREE.MathUtils.degToRad(yawDegrees() + 90) : THREE.MathUtils.degToRad(yawDegrees());
  const box = measure();
  // The bone the fall clip moves, and its height at rest (read before the
  // mixer lets go of the pose): the contact shadow below fades with it.
  const bones: import("three").Object3D[] = [];
  root.traverse((o) => void ((o as import("three").Bone).isBone && bones.push(o)));
  const body = bones.find((o) => /^(case|crate_root|crate)$/i.test(o.name)) ?? bones[0] ?? null;
  const bodyRestY = body ? body.getWorldPosition(new THREE.Vector3()).y : 0;
  mixer.stopAllAction();
  const size = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  if (!room) root.position.sub(centre);
  const radius = Math.max(size.x, size.y, size.z) * 0.62 || 1;

  // A SOFT CONTACT SHADOW under the case in the room: the scene's lamps cast
  // none here, and without one a case on a floor reads as hanging over it.
  const shadow = room && footprint ? contactShadow(THREE, footprint, box.min.y - room.at.y, owned) : null;
  if (shadow) {
    shadow.position.copy(pivot.position);
    shadow.rotation.y = root.rotation.y;
    scene.add(shadow);
  }

  // localStorage cs2inv.caseDebug=1: what the stage measured, in the console.
  const debug = (() => {
    try {
      return !!localStorage.getItem("cs2inv.caseDebug");
    } catch {
      return false;
    }
  })();
  if (debug) {
    const meshes: string[] = [];
    root.traverse((o) => {
      if ((o as import("three").Mesh).isMesh) meshes.push(`${o.name}${(o as import("three").SkinnedMesh).isSkinnedMesh ? " (skinned)" : ""}`);
    });
    const r3 = (v: import("three").Vector3) => v.toArray().map((x) => +x.toFixed(3));
    console.log("[case stage] " + model + " " + JSON.stringify({
      size: size.toArray().map((v) => +v.toFixed(3)),
      centre: centre.toArray().map((v) => +v.toFixed(3)),
      clips: clipPool.map((c) => `${c.name} ${c.duration.toFixed(2)}s`),
      meshes,
      room: room
        ? {
            scene: CASE_SCENE,
            at: r3(room.at),
            yawDeg: +THREE.MathUtils.radToDeg(root.rotation.y).toFixed(2),
            caseBottomAboveMarker: +(box.min.y - room.at.y).toFixed(3),
            cams: Object.fromEntries(Object.entries(room.cams).map(([k, c]) => [k, { pos: r3(c.pos), look: r3(c.look), fov: c.fov, toCase: +c.pos.distanceTo(centre).toFixed(3) }])),
            dof: room.cams.rest.dof,
            culledMeshes: room.v.culled,
            glbBytes: room.v.bytes,
            waitedMs: Math.round(performance.now() - mountAt),
          }
        : roomLoad
          ? "not in time / not on this mount"
          : "off (cs2inv.caseScene=0)",
    }));
  }
  // The game camera's clip planes (ZNear 4in) in the room; the studio's own.
  const camera = room ? new THREE.PerspectiveCamera(room.cams.rest.fov, 1, 0.1, 400) : new THREE.PerspectiveCamera(30, 1, radius / 50, radius * 50);
  // FRAMING. The case takes ~40% of the width or ~55% of the height it can
  // be seen in, whichever binds first — the game's case sits comfortably in
  // its scene, it doesn't fill it. "Seen in" is the pane minus whatever covers
  // its bottom (the contents panel, setInset): the camera's view is shifted up
  // by half of that so the case is centred in the open space.
  //
  // IN THE ROOM the framing is the game's: its cameras, its vertical field of
  // view, the case at true scale. CS2 already stands the case above its
  // contents panel, so the view moves up (viewShift) only as far as it takes
  // to keep the case clear of ours.
  let W = 1;
  let H = 1;
  let insetTarget = 0;
  let insetNow = 0;
  // The loop's state, up here because resize() reads it and runs once before
  // the loop exists. `parked`: the loop has stopped on a settled picture.
  let raf = 0;
  let parked = false;
  let disposed = false;
  /** freeze()'s still, standing in for the canvas until dispose(). */
  let stillEl: HTMLCanvasElement | null = null;
  let last = performance.now() / 1000;
  /** Unlock's timer has not started the lid's clip yet. */
  let lidPending = false;
  const V = THREE.Vector3;
  function fitDist(visibleH: number): number {
    const tv = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const dw = size.x / 2 / (tv * (W / H) * 0.42);
    const dh = size.y / 2 / (tv * 0.55 * Math.max(0.25, visibleH / H));
    return Math.max(dw, dh) + size.z / 2;
  }
  type Mark = { pos: import("three").Vector3; look: import("three").Vector3 };
  // The game's three camera marks, in case-relative terms. Written INTO `out`:
  // the loop asks for two of these on every frame.
  function mark(name: "intro" | "rest" | "open", out: Mark): Mark {
    if (room) {
      const c: CaseCam = room.cams[name];
      out.pos.copy(c.pos);
      out.look.copy(c.look);
      return out;
    }
    const d = fitDist(name === "open" ? H : H - insetTarget);
    if (name === "intro") {
      out.pos.set(0, d * 0.42, d * 1.45);
      out.look.set(0, -size.y * 0.04, 0);
    } else if (name === "rest") {
      out.pos.set(0, d * 0.2, d);
      out.look.set(0, 0, 0);
    } else {
      out.pos.set(0, d * 0.48, d * 0.86);
      out.look.set(0, size.y * 0.05, 0);
    }
    return out;
  }
  const markFrom: Mark = { pos: new V(), look: new V() };
  const markTo: Mark = { pos: new V(), look: new V() };
  if (room) flash.position.copy(centre).add(new V(0, size.y * 0.3, 0));
  else flash.position.set(0, size.y * 0.8, size.z * 0.5);
  const cam: { from: Mark | null; to: "rest" | "open"; start: number; dur: number } = { from: null, to: "rest", start: 0.25, dur: 1.0 };
  const look = new THREE.Vector3();
  const bodyAt = new THREE.Vector3();

  /** In the room: the case's top and bottom on screen (px from the top, no
   *  shift) under the rest camera — what viewShift keeps clear of the panel. */
  let caseTop = 0;
  let caseBottom = 0;
  function measureRest() {
    if (!room) return;
    const c = new THREE.PerspectiveCamera(camera.fov, W / H, camera.near, camera.far);
    c.position.copy(room.cams.rest.pos);
    c.lookAt(room.cams.rest.look);
    c.updateMatrixWorld();
    const p = new V();
    caseTop = Infinity;
    caseBottom = -Infinity;
    for (let i = 0; i < 8; i++) {
      p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(c);
      const y = ((1 - p.y) / 2) * H;
      caseTop = Math.min(caseTop, y);
      caseBottom = Math.max(caseBottom, y);
    }
  }
  /** How far the view moves up (CSS px) for `inset` px covered at the bottom. */
  function viewShift(inset: number): number {
    if (!room) return inset / 2;
    // Clear of the panel by a little, and never with the case's top pushed
    // under the header.
    const need = caseBottom + H * 0.04 - (H - inset);
    return Math.max(0, Math.min(need, caseTop - H * 0.1));
  }
  /** The game's vertical field of view — widened only for a pane too narrow
   *  to hold the case in 80% of its width. A portrait phone is: at 30° a
   *  390x844 pane sees 1.3 m across at the case, and the crate's box is about
   *  that wide (it opens at ~37° there). Desktop panes keep the game's 30°. */
  function roomFov(): number {
    const base = room!.cams.rest.fov;
    const d = room!.cams.rest.pos.distanceTo(centre);
    const half = Math.max(size.x, size.z) / 2;
    const tv = half / (0.8 * d * (W / H));
    return Math.max(base, THREE.MathUtils.radToDeg(2 * Math.atan(tv)));
  }

  const resize = () => {
    W = Math.max(1, host.clientWidth);
    H = Math.max(1, host.clientHeight);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    // A narrow pane widens the shot instead of cropping the case's sides.
    camera.fov = room ? roomFov() : W / H < 1.1 ? 30 * (1.1 / (W / H)) ** 0.75 : 30;
    camera.updateProjectionMatrix();
    measureRest();
    // Resizing cleared the canvas. A stage that has stopped drawing (see
    // `parked`) would show nothing until something moved again.
    if (parked && !frame()) run();
  };
  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(host);

  // ---- motion ----------------------------------------------------------------
  // Without an arrival clip the case drops in from above and settles, and the
  // drop sound lands with it; with one, the clip carries the motion.
  const t0 = performance.now() / 1000;
  let opening: number | null = null;
  let landed = false;
  /** caseDebug: the frame the touch-down was drawn on has been logged. */
  let touchedLogged = false;
  const actions: import("three").AnimationAction[] = [];
  if (introClip) {
    const a = mixer.clipAction(introClip);
    actions.push(a);
    a.setLoop(THREE.LoopOnce, 1);
    a.clampWhenFinished = true;
    a.play();
    if (idleClip) {
      mixer.addEventListener("finished", (e) => {
        if ((e as unknown as { action: { getClip(): unknown } }).action.getClip() === introClip && opening === null) {
          mixer.stopAllAction();
          actions.push(mixer.clipAction(idleClip).play());
        }
      });
    }
  } else if (idleClip) {
    actions.push(mixer.clipAction(idleClip).play());
  }

  /**
   * When the arrival clip FIRST sets the case down, seconds into it — where
   * the game's drop sound belongs. Along the axis the case falls on (the one
   * its body travels furthest along), the first key within 2% of the fall of
   * where it ends. Every axis at once, as this was, waited out the bounce: the
   * fall clip hits the pallet at 0.475s 3 inches off its final x, bounces 10
   * inches and comes down again at 1.2s — and the thud played there, 0.7s
   * after the case had landed (user, 2026-12-05).
   */
  function landingAt(clip: import("three").AnimationClip): number {
    const track = clip.tracks.find((t) => /^case\.position$/.test(t.name)) ?? clip.tracks.find((t) => t.name.endsWith(".position"));
    if (!track) return 0.35;
    const n = track.times.length;
    const last = Array.from(track.values.slice((n - 1) * 3, n * 3));
    const travel = last.map((v, i) => Math.abs(v - track.values[i]));
    const axis = travel.indexOf(Math.max(...travel));
    const span = Math.max(1e-6, travel[axis]);
    for (let k = 0; k < n; k++) {
      if (Math.abs(track.values[k * 3 + axis] - last[axis]) <= span * 0.02) return track.times[k];
    }
    return clip.duration;
  }
  /** The arrival clip's action and its touch-down (seconds into it), for the
   *  drop sound (see frame). */
  const introAction = introClip ? actions[0] : null;
  const touchDown = introClip ? landingAt(introClip) : 0;
  /** The thud is scheduled this far ahead of the touch-down, on the clip's
   *  own clock — ahead enough for its lead-in and the output latency. */
  const DROP_LEAD_S = 0.4;

  function dropOffset(t: number): number {
    // Falls from above over 0.42s, then two small bounces.
    if (t < 0) return size.y * 1.2;
    if (t < 0.42) {
      const k = t / 0.42;
      return size.y * 1.2 * (1 - k * k);
    }
    const b = t - 0.42;
    if (b < 0.18) return size.y * 0.06 * Math.sin((Math.PI * b) / 0.18);
    if (b < 0.28) return size.y * 0.015 * Math.sin((Math.PI * (b - 0.18)) / 0.1);
    return 0;
  }

  /**
   * One frame. Returns whether the stage has SETTLED: opened, the camera on its
   * mark, the lid (or the jolt and flash that stand in for it) finished, the
   * view no longer easing. From then on every frame would be the same picture,
   * and the stage sits behind the reel for six seconds, dimmed and blurred —
   * so the loop stops there (`parked`) instead of redrawing it sixty times a
   * second, and is started again by the only things that can still change the
   * picture: a resize and setInset. Before Unlock the case breathes, so it
   * never settles.
   */
  function frame(): boolean {
    const now = performance.now() / 1000;
    const t = now - t0;
    const dt = Math.min(0.1, now - last);
    mixer.update(dt);
    last = now;

    // Camera between its marks, and the view eased up over what covers the bottom.
    const from = cam.from ?? mark("intro", markFrom);
    const to = mark(cam.to, markTo);
    const k = ease(clamp01((t - cam.start) / cam.dur));
    camera.position.lerpVectors(from.pos, to.pos, k);
    look.lerpVectors(from.look, to.look, k);
    camera.lookAt(look);
    insetNow += (insetTarget - insetNow) * Math.min(1, dt * 5);
    // The ease never arrives on its own; within a quarter pixel it has.
    const insetDone = Math.abs(insetTarget - insetNow) < 0.25;
    if (insetDone) insetNow = insetTarget;
    const shift = viewShift(insetNow);
    if (Math.abs(shift) > 0.5) camera.setViewOffset(W, H, 0, shift, W, H);
    else camera.clearViewOffset();

    // Scripted arrival and reaction, only where no clip does it.
    pivot.position.y = (room ? room.at.y : 0) + (introClip ? 0 : dropOffset(t - 0.1));
    // THE DROP SOUND, read off the motion as it is drawn: a timer from the
    // mount ran on the wall clock while the clip runs on the frames (which
    // stall while the first ones compile). Scheduled DROP_LEAD_S ahead of
    // the touch-down so its lead-in and the output latency fit
    // (playCaseSoundAt).
    if (!landed) {
      const until = introAction ? touchDown - introAction.time : 0.52 - t;
      if (until <= DROP_LEAD_S) {
        landed = true;
        const hitAt = now * 1000 + Math.max(0, until) * 1000;
        if (debug) console.info(`[case] drop sound for ${hitAt.toFixed(0)} (touch-down ${(until * 1000).toFixed(0)}ms ahead)`);
        void playCaseSoundAt("drop", hitAt, 0.6);
      }
    } else if (debug && !touchedLogged && (introAction ? introAction.time >= touchDown : t >= 0.52)) {
      touchedLogged = true;
      console.info(`[case] touch-down drawn at ${(now * 1000).toFixed(0)}`);
    }
    if (opening !== null) {
      const o = now - opening;
      // Lid time (0.75s): a jolt and a flash of light from inside, when there
      // is no lid clip to do the real thing.
      if (!openClip && o > 0.75 && o < 1.15) {
        const j = (o - 0.75) / 0.4;
        pivot.rotation.z = Math.sin(j * Math.PI * 6) * 0.035 * (1 - j);
        pivot.scale.setScalar(1 + Math.sin(j * Math.PI) * 0.035);
      } else {
        pivot.rotation.z = 0;
        pivot.scale.setScalar(1);
      }
      // No flash where the real lid opens: that is the game's whole effect.
      flash.intensity = !openClip && o > 0.75 ? Math.max(0, 1 - (o - 0.75) / 1.0) * radius * radius * 6 : 0;
    } else if (!room) {
      // Barely-there breathing, so the case doesn't read as a still image.
      // (Not in the room: there it stands on a floor, and the room is alive
      // enough.)
      pivot.rotation.y = Math.sin(t * 0.6) * 0.025;
    }
    if (room) {
      if (shadow) {
        // Fades as the case's body is lifted off its resting height.
        const lift = body ? body.getWorldPosition(bodyAt).y - bodyRestY : pivot.position.y - room.at.y;
        shadow.userData.setLift(lift / Math.max(0.05, size.y));
      }
      // The room (a cached picture unless the camera moved), then the case
      // over it, sharp.
      renderer.autoClear = true;
      room.draw(renderer, camera, W, H, room.cams[cam.to].dof);
      renderer.autoClear = false;
      renderer.render(scene, camera);
      renderer.autoClear = true;
    } else {
      renderer.render(scene, camera);
    }
    // 1.75s: the flash has faded and the jolt is over. The lid's clip is
    // started by a timer at 0.75s, which a throttled tab can run late — so it
    // is waited for by name (lidPending) rather than by the clock.
    return (
      opening !== null &&
      now - opening > 1.75 &&
      !lidPending &&
      t >= cam.start + cam.dur &&
      insetDone &&
      !actions.some((a) => a.isRunning())
    );
  }
  const tick = () => {
    raf = 0;
    if (frame()) parked = true;
    else raf = requestAnimationFrame(tick);
  };
  function run() {
    parked = false;
    if (!raf && !disposed) raf = requestAnimationFrame(tick);
  }
  // THE CASE'S TEXTURES AND PROGRAMS BEFORE ITS FIRST FRAME. The room's were
  // uploaded and compiled as it loaded (vanityScene); the case's own — its
  // 1024 maps, 58-94 ms an upload in WebKit, and its programs against the
  // room's lights — were left to the first frames that drew it: 180-280 ms
  // frames as the case appeared on an emulated iPhone (2026-12-09). A slice
  // a frame here, then the programs, before the loop starts.
  try {
    const textures: import("three").Texture[] = [];
    scene.traverse((o) => {
      const mats = (o as import("three").Mesh).material;
      for (const m of Array.isArray(mats) ? mats : mats ? [mats] : []) {
        for (const v of Object.values(m as unknown as Record<string, unknown>)) if ((v as import("three").Texture)?.isTexture) textures.push(v as import("three").Texture);
      }
    });
    await uploadAcrossFrames(renderer, textures);
    if (!disposed) await renderer.compileAsync(scene, camera);
  } catch {
    /* the first frame uploads and compiles them, as it always did */
  }
  run();
  if (debug) {
    window.setTimeout(() => {
      const now = new THREE.Box3().setFromObject(root, true);
      const mats: string[] = [];
      root.traverse((o) => {
        const m = (o as import("three").Mesh).material as import("three").MeshStandardMaterial | undefined;
        if (m && !Array.isArray(m)) mats.push(`${m.name}:${m.transparent ? "T" : ""}${m.opacity}:${m.visible}:${m.side}:${m.map ? "map" : "nomap"}`);
      });
      console.log("[case stage] 2s " + JSON.stringify({
        drawn: renderer.info.render,
        roomRenders: room?.renders ?? null,
        shift: +viewShift(insetNow).toFixed(1),
        caseOnScreen: room ? { top: Math.round(caseTop), bottom: Math.round(caseBottom), H, W, fov: +camera.fov.toFixed(2) } : null,
        camera: camera.position.toArray().map((v) => +v.toFixed(3)),
        near: camera.near,
        far: camera.far,
        box: [now.min.toArray().map((v) => +v.toFixed(3)), now.max.toArray().map((v) => +v.toFixed(3))],
        mats,
        bones: Object.fromEntries(
          ["case", "lid", "latches", "lock", "key", "crate_root", "crate_lid", "crate_latch_a", "crate_padlock", "crate_key", "crate_handle"].flatMap((n) => {
            const b = root.getObjectByName(n);
            return b ? [[n, b.getWorldPosition(new THREE.Vector3()).toArray().map((v) => +v.toFixed(3))]] : [];
          }),
        ),
      }));
    }, 2000);
  }

  return {
    clips: { intro: introClip?.name ?? null, open: openClip?.name ?? null, idle: idleClip?.name ?? null },
    open() {
      if (opening !== null) return;
      opening = performance.now() / 1000;
      const now = opening - t0;
      cam.from = { pos: camera.position.clone(), look: look.clone() };
      cam.to = "open";
      cam.start = now;
      cam.dur = 1.5;
      if (openClip) {
        lidPending = true;
        window.setTimeout(() => {
          lidPending = false;
          if (disposed) return;
          mixer.stopAllAction();
          const a = mixer.clipAction(openClip);
          actions.push(a);
          a.setLoop(THREE.LoopOnce, 1);
          a.clampWhenFinished = true;
          a.play();
        }, 750);
      }
    },
    setInset(px: number) {
      const next = Math.max(0, px);
      if (next === insetTarget) return;
      insetTarget = next;
      if (parked) run();
    },
    freeze() {
      if (!COARSE || disposed || gl.owner !== token) return;
      // One more frame, and its pixels copied before the browser presents it
      // (no preserveDrawingBuffer): the still is the picture as it stands.
      frame();
      const still = document.createElement("canvas");
      still.width = Math.max(1, Math.round(W));
      still.height = Math.max(1, Math.round(H));
      try {
        still.getContext("2d")?.drawImage(canvas, 0, 0, still.width, still.height);
      } catch {
        /* a blank still: the reel covers it */
      }
      still.style.cssText = canvas.style.cssText;
      host.appendChild(still);
      stillEl = still;
      teardown(0);
    },
    dispose() {
      if (stillEl) {
        stillEl.remove();
        stillEl = null;
      }
      teardown(GL_LINGER_MS);
    },
  };
  function teardown(linger: number) {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    ro.disconnect();
    mixer.stopAllAction();
    envTex?.dispose();
    pmrem?.dispose();
    for (const o of owned) o.dispose();
    // The context stays (holdGL); only the stage that put the canvas in its
    // host takes it out — a stale mount being dropped must not pull it from
    // under the current one.
    if (gl.owner === token) {
      gl.owner = null;
      canvas.remove();
    }
    roomLoad?.release(linger);
    releaseGL(gl, linger);
    releaseModel();
  }
}

/**
 * A soft dark blob on the floor under the case: a radial falloff stretched to
 * the case's footprint (`local`: its box in its own axes, origin at the
 * marker), `floor` metres above the marker. `userData.setLift(k)` fades it as
 * the case rises k of its own height.
 */
function contactShadow(THREE: Three, local: import("three").Box3, floor: number, owned: { dispose(): void }[]) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(0,0,0,1)");
  grad.addColorStop(0.55, "rgba(0,0,0,0.6)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicMaterial({ map: tex, color: 0x000000, transparent: true, opacity: SHADOW_OPACITY, depthWrite: false, toneMapped: false });
  const geo = new THREE.PlaneGeometry(1, 1);
  owned.push(tex, mat, geo);
  const plane = new THREE.Mesh(geo, mat);
  plane.rotation.x = -Math.PI / 2;
  const size = local.getSize(new THREE.Vector3());
  const mid = local.getCenter(new THREE.Vector3());
  plane.position.set(mid.x, floor + 0.003, mid.z);
  plane.scale.set(size.x * 1.35, size.z * 1.35, 1);
  // Under the case in draw order too: the case is opaque and drawn after.
  plane.renderOrder = -1;
  const group = new THREE.Group();
  group.add(plane);
  group.userData.setLift = (k: number) => {
    mat.opacity = SHADOW_OPACITY * Math.max(0, 1 - Math.max(0, k) * 0.9);
    plane.visible = mat.opacity > 0.01;
  };
  return group;
}

/** The contact shadow's darkness at rest. */
const SHADOW_OPACITY = 0.55;
