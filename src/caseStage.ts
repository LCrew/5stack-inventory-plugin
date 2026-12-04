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
import { getAssetOrigin, withAssetVersion } from "./api";
import { caseManifest, playCaseSound } from "./caseAssets";
import { loadCaseModel } from "./viewer3dLazy";

export interface CaseStageHandle {
  /** The model has clips we could identify, for the debug readout. */
  clips: { intro: string | null; open: string | null; idle: string | null };
  /** Unlock: the camera move, and the lid at 0.75s. */
  open(): void;
  /** Pixels at the bottom covered by something (the contents panel): the case
   *  is framed in the space above them, easing there when it changes. */
  setInset(px: number): void;
  dispose(): void;
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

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

export async function mountCaseStage(host: HTMLElement, model: string): Promise<CaseStageHandle> {
  // `releaseModel`: the stage holds the shared parse until dispose() — the glTF
  // cache frees a parse only when nobody does (viewer3d's leaseGltf).
  const { THREE, RoomEnvironment, cloneSkeleton, gltf, release: releaseModel } = await loadCaseModel(model);

  // ---- renderer and light ---------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  scene.environmentIntensity = 0.55;
  // A warm key from above-left and a cool rim from behind: the inspect maps
  // light a case from above, and a rim keeps a dark case off a dark ground.
  const key = new THREE.DirectionalLight(0xfff1e0, 2.2);
  key.position.set(-2.5, 4, 3);
  const rim = new THREE.DirectionalLight(0x9fc4ff, 1.4);
  rim.position.set(3, 2, -4);
  const flash = new THREE.PointLight(0xffffff, 0, 0, 2);
  scene.add(key, rim, flash);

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
  root.rotation.y = THREE.MathUtils.degToRad(yawDegrees());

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
  if (idleClip) mixer.clipAction(idleClip).play();
  mixer.update(0);
  root.updateMatrixWorld(true);
  root.traverse((o) => (o as import("three").SkinnedMesh).skeleton?.update());
  const box = new THREE.Box3().setFromObject(root, true);
  mixer.stopAllAction();
  const size = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  root.position.sub(centre);
  const radius = Math.max(size.x, size.y, size.z) * 0.62 || 1;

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
    console.log("[case stage] " + model + " " + JSON.stringify({
      size: size.toArray().map((v) => +v.toFixed(3)),
      centre: centre.toArray().map((v) => +v.toFixed(3)),
      clips: clipPool.map((c) => `${c.name} ${c.duration.toFixed(2)}s`),
      meshes,
    }));
  }
  const camera = new THREE.PerspectiveCamera(30, 1, radius / 50, radius * 50);
  // FRAMING. The case takes ~40% of the width or ~55% of the height it can
  // be seen in, whichever binds first — the game's case sits comfortably in
  // its scene, it doesn't fill it. "Seen in" is the pane minus whatever covers
  // its bottom (the contents panel, setInset): the camera's view is shifted up
  // by half of that so the case is centred in the open space.
  let W = 1;
  let H = 1;
  let insetTarget = 0;
  let insetNow = 0;
  // The loop's state, up here because resize() reads it and runs once before
  // the loop exists. `parked`: the loop has stopped on a settled picture.
  let raf = 0;
  let parked = false;
  let disposed = false;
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
  flash.position.set(0, size.y * 0.8, size.z * 0.5);
  const cam: { from: Mark | null; to: "rest" | "open"; start: number; dur: number } = { from: null, to: "rest", start: 0.25, dur: 1.0 };
  const look = new THREE.Vector3();

  const resize = () => {
    W = Math.max(1, host.clientWidth);
    H = Math.max(1, host.clientHeight);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    // A narrow pane widens the shot instead of cropping the case's sides.
    camera.fov = W / H < 1.1 ? 30 * (1.1 / (W / H)) ** 0.75 : 30;
    camera.updateProjectionMatrix();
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
    window.setTimeout(() => void playCaseSound("drop", 0.6), landingMs(introClip));
    landed = true;
  } else if (idleClip) {
    actions.push(mixer.clipAction(idleClip).play());
  }

  /** When the arrival clip sets the case down: the first time its body's track
   *  reaches its final position — that is when the game's drop sound belongs. */
  function landingMs(clip: import("three").AnimationClip): number {
    const track = clip.tracks.find((t) => /^case\.position$/.test(t.name)) ?? clip.tracks.find((t) => t.name.endsWith(".position"));
    if (!track) return 350;
    const n = track.times.length;
    const last = Array.from(track.values.slice((n - 1) * 3, n * 3));
    const span = Math.max(1e-6, ...last.map((v, i) => Math.abs(v - track.values[i])));
    for (let k = 0; k < n; k++) {
      const d = Math.max(...last.map((v, i) => Math.abs(track.values[k * 3 + i] - v)));
      if (d <= span * 0.02) return track.times[k] * 1000;
    }
    return clip.duration * 1000;
  }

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
    if (Math.abs(insetNow) > 0.5) camera.setViewOffset(W, H, 0, insetNow / 2, W, H);
    else camera.clearViewOffset();

    // Scripted arrival and reaction, only where no clip does it.
    pivot.position.y = introClip ? 0 : dropOffset(t - 0.1);
    if (!introClip && !landed && t - 0.1 >= 0.42) {
      landed = true;
      void playCaseSound("drop", 0.6);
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
    } else {
      // Barely-there breathing, so the case doesn't read as a still image.
      pivot.rotation.y = Math.sin(t * 0.6) * 0.025;
    }
    renderer.render(scene, camera);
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
    dispose() {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      mixer.stopAllAction();
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      releaseModel();
    },
  };
}
