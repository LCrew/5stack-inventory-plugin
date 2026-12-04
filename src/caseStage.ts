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
import { caseManifest, playCaseSound } from "./caseAssets";
import { loadCaseModel } from "./viewer3dLazy";

export interface CaseStageHandle {
  /** The model has clips we could identify, for the debug readout. */
  clips: { intro: string | null; open: string | null; idle: string | null };
  /** Unlock: the camera move, and the lid at 0.75s. */
  open(): void;
  dispose(): void;
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const clamp01 = (t: number) => Math.min(1, Math.max(0, t));

/** Dev knob: turn the case if a model's front turns out not to face +Z. */
function yawDegrees(): number {
  try {
    const v = Number(localStorage.getItem("cs2inv.caseYaw"));
    return Number.isFinite(v) ? v : 0;
  } catch {
    return 0;
  }
}

export async function mountCaseStage(host: HTMLElement, model: string): Promise<CaseStageHandle> {
  const { THREE, RoomEnvironment, cloneSkeleton, gltf } = await loadCaseModel(model);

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
        const extra = (await loadCaseModel(anims)).gltf.animations.filter(binds);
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
  mixer.update(0);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  root.position.sub(centre);
  const radius = Math.max(size.x, size.y, size.z) * 0.62 || 1;

  const camera = new THREE.PerspectiveCamera(30, 1, radius / 50, radius * 50);
  const dist = radius / Math.tan(THREE.MathUtils.degToRad(15)) * 1.05;
  // The three camera marks, in case-relative terms.
  const marks = {
    intro: { pos: new THREE.Vector3(0, dist * 0.42, dist * 1.45), look: new THREE.Vector3(0, -size.y * 0.04, 0) },
    rest: { pos: new THREE.Vector3(0, dist * 0.14, dist * 1.0), look: new THREE.Vector3(0, 0, 0) },
    open: { pos: new THREE.Vector3(0, dist * 0.34, dist * 0.82), look: new THREE.Vector3(0, size.y * 0.08, 0) },
  };
  flash.position.set(0, size.y * 0.8, size.z * 0.5);
  const cam = { from: marks.intro, to: marks.rest, start: 0.25, dur: 1.0 };
  const look = new THREE.Vector3();

  const resize = () => {
    const w = Math.max(1, host.clientWidth);
    const h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // A narrow pane widens the shot instead of cropping the case's sides.
    camera.fov = w / h < 1.1 ? 30 * (1.1 / (w / h)) ** 0.75 : 30;
    camera.updateProjectionMatrix();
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
  if (introClip) {
    const a = mixer.clipAction(introClip);
    a.setLoop(THREE.LoopOnce, 1);
    a.clampWhenFinished = true;
    a.play();
    if (idleClip) {
      mixer.addEventListener("finished", (e) => {
        if ((e as unknown as { action: { getClip(): unknown } }).action.getClip() === introClip && opening === null) {
          mixer.clipAction(idleClip).play();
        }
      });
    }
    window.setTimeout(() => void playCaseSound("drop", 0.6), 350);
    landed = true;
  } else if (idleClip) {
    mixer.clipAction(idleClip).play();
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

  let raf = 0;
  let last = performance.now() / 1000;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    const now = performance.now() / 1000;
    const t = now - t0;
    mixer.update(Math.min(0.1, now - last));
    last = now;

    // Camera between its marks.
    const k = ease(clamp01((t - cam.start) / cam.dur));
    camera.position.lerpVectors(cam.from.pos, cam.to.pos, k);
    look.lerpVectors(cam.from.look, cam.to.look, k);
    camera.lookAt(look);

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
      flash.intensity = o > 0.75 ? Math.max(0, 1 - (o - 0.75) / 1.0) * radius * radius * 40 : 0;
    } else {
      // Barely-there breathing, so the case doesn't read as a still image.
      pivot.rotation.y = Math.sin(t * 0.6) * 0.025;
    }
    renderer.render(scene, camera);
  };
  raf = requestAnimationFrame(tick);

  return {
    clips: { intro: introClip?.name ?? null, open: openClip?.name ?? null, idle: idleClip?.name ?? null },
    open() {
      if (opening !== null) return;
      opening = performance.now() / 1000;
      const now = opening - t0;
      cam.from = { pos: camera.position.clone(), look: look.clone() };
      cam.to = marks.open;
      cam.start = now;
      cam.dur = 1.5;
      if (openClip) {
        window.setTimeout(() => {
          mixer.stopAllAction();
          const a = mixer.clipAction(openClip);
          a.setLoop(THREE.LoopOnce, 1);
          a.clampWhenFinished = true;
          a.play();
        }, 750);
      }
    },
    dispose() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mixer.stopAllAction();
      envTex.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
