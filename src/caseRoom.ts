// LCrew fork: CS2's Warehouse inspect scene behind the case opening.
//
// CS2 opens a case in `warehouse_vanity`: the case stands on the floor at the
// preview slot `[PR#]item6` (its fall clip lands it there) and the camera is
// the scene's own — `cam_case_intro`, eased in to `cam_case`, and on Unlock to
// `cam_case_open` (popup_capability_decodable.js; see caseStage.ts for the
// timings). This is the room and those cameras for the case stage, which owns
// the case, the clock and the canvas.
//
// HOW IT IS DRAWN. The stage renders into its OWN context (caseStage.ts), so
// the scene is loaded into that context under its own cache key (vanityScene's
// VanityPick): the marker, its lights, the reflections captured at it, and only
// the geometry the case cameras can see. The room is rendered through the
// stage's perspective camera into a target with depth, the game camera's depth
// of field is applied there, and the result is copied to the canvas as the
// first thing of each frame; the case is then drawn over it, sharp. The room is
// re-rendered only when the camera or the pane changed — it moves for 1s at
// the start and 1.5s on Unlock, and otherwise every frame is one quad.
//
// Nothing of the shared scene is moved or re-parented: the case is drawn in the
// stage's own scene, lit by copies of the room's lights.
import type * as ThreeNS from "three";
import type { GLTFLoader as GLTFLoaderT } from "three/examples/jsm/loaders/GLTFLoader.js";
import { getAssetOrigin, withAssetVersion } from "./api";
import { holdBackground } from "./prefetchStore";
import { sceneCutTag, withCutTag } from "./sceneIndex";
import { SCENE_TUNE, acquireVanity, forwardOf, fromSource, releaseVanity, vanityKey, type Entity, type VanityPick, type VanityScene } from "./vanityScene";

type Three = typeof ThreeNS;

const INCH = 0.0254;

/** The map and the spot CS2 opens a case at. */
export const CASE_SCENE = "warehouse_vanity";
const CAM_NAMES = {
  intro: "[PR#]cam_case_intro",
  rest: "[PR#]cam_case",
  open: "[PR#]cam_case_open",
  /** Where the game shows the unboxed item; the reveal here is its own viewer. */
  newItem: "[PR#]cam_case_new_item",
} as const;
export type CaseMarkName = keyof typeof CAM_NAMES;
export const CASE_PICK: VanityPick = {
  // The step's own cut for the case spot (scene-lite SCENE_CUT_MARKER item6,
  // cameras cam_case*): ~50 MB of the hall where the whole map is ~230 MB.
  cut: "case",
  marker: "[PR#]item6",
  camera: CAM_NAMES.rest,
  viewOnly: Object.values(CAM_NAMES),
  // The marker is the floor under the case: reflections from its middle.
  probeLift: 0.2,
  // The stage waits for the room itself; no wireframe stand-in is shown.
  noPreview: true,
};

let warmed = false;
/**
 * THE ROOM'S FILES INTO THE BROWSER'S CACHE, before anyone opens a case: the
 * case cut's GLB (~23 MB gzipped) and, alongside it, its textures and baked
 * lighting, a few at a time — the same URLs acquireVanity, GLTFLoader and the
 * scene lighting will ask for (the GLB's own, and `models/` + each uri,
 * stamped and tagged), so the stage's load then only revalidates them. No GPU
 * and no parse beyond the GLB's JSON header. Called when the Cases page opens:
 * a first opening used to wait 4s for the room, give up, and drop the case
 * into an empty stage (user, 2026-12-05). Once per page.
 *
 * The textures start as soon as the JSON header has STREAMED in — it is the
 * first ~100 kB of the file — rather than after the whole GLB: on a phone's
 * connection the 105 small files then download under the big one instead of
 * after it (user: "it loads a long time on the cases", 2026-12-09).
 */
export function warmCaseRoom(): void {
  if (warmed) return;
  try {
    if (localStorage.getItem("cs2inv.caseScene") === "0") return;
  } catch {
    /* no storage: the room is wanted */
  }
  warmed = true;
  const base = `${getAssetOrigin()}/models/`;
  let tag = "";
  let files: Promise<unknown> | null = null;
  const fetchFiles = (json: GltfHead) => {
    const uris = [...new Set([...(json.images ?? []).map((i) => i.uri), ...lightUris(json)])].filter(
      (u): u is string => !!u && !/^(data|blob):|^[a-z]+:\/\//i.test(u),
    );
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < uris.length) {
        const uri = uris[next++];
        await fetch(withCutTag(withAssetVersion(base + uri), tag))
          .then((r) => r.blob())
          .catch(() => null);
      }
    };
    files = Promise.all([worker(), worker(), worker(), worker()]);
  };
  void sceneCutTag(CASE_SCENE, CASE_PICK.cut)
    .then((t) => fetch(withCutTag(withAssetVersion(`${base}scenes/${CASE_SCENE}.${CASE_PICK.cut}.view.glb`), (tag = t))))
    .then(async (r) => {
      if (!r.ok || !r.body) return;
      // Read to the end (that is what puts it in the cache), looking at the
      // first bytes only for the header.
      const reader = r.body.getReader();
      let head: Uint8Array | null = new Uint8Array(0);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!head || !value) continue;
        const h: Uint8Array = new Uint8Array(head.length + value.length);
        h.set(head);
        h.set(value, head.length);
        head = h;
        if (h.length < 20) continue;
        const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
        if (dv.getUint32(0, true) !== 0x46546c67) {
          head = null; // not a GLB: nothing to start
          continue;
        }
        const len = dv.getUint32(12, true);
        if (h.length < 20 + len) continue;
        try {
          fetchFiles(JSON.parse(new TextDecoder().decode(h.subarray(20, 20 + len))) as GltfHead);
        } catch {
          /* a header that will not parse: the GLB alone is warmed */
        }
        head = null;
      }
      await files;
    })
    .catch(() => {
      warmed = false;
    });
}

type GltfHead = {
  images?: { uri?: string }[];
  scenes?: { extras?: { vanity?: { light?: unknown } } }[];
  nodes?: { extras?: { vanity?: { light?: unknown } } }[];
};
/** The baked lighting's files (lightmaps, sky) the cut's extras name. */
function lightUris(json: GltfHead): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || depth > 4) return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "uri" && typeof x === "string") out.push(x);
      else walk(x, depth + 1);
    }
  };
  for (const holder of [...(json.scenes ?? []), ...(json.nodes ?? [])]) walk(holder?.extras?.vanity?.light, 0);
  return out;
}

export interface CaseCam {
  pos: ThreeNS.Vector3;
  /** A point on its line of sight, at the case's distance. */
  look: ThreeNS.Vector3;
  /** Vertical, degrees. */
  fov: number;
  /** Metres from the camera: blurry→crisp in front, crisp→blurry behind. */
  dof: { nearBlurry: number; nearCrisp: number; farCrisp: number; farBlurry: number } | null;
}

export interface CaseRoom {
  readonly v: VanityScene;
  /** `[PR#]item6`: where the case's origin goes, in scene metres. */
  readonly at: ThreeNS.Vector3;
  /** Its yaw, radians about +Y (Source yaw maps straight across). */
  readonly yaw: number;
  readonly cams: Record<CaseMarkName, CaseCam>;
  /** Copies of the room's lights (and their targets), for the case's scene. */
  lights(): ThreeNS.Object3D[];
  /**
   * Draw the room into the current target for `camera`, under `dof`. The
   * room itself is re-rendered only when the camera, its projection, the pane
   * or the blur changed.
   */
  draw(renderer: ThreeNS.WebGLRenderer, camera: ThreeNS.PerspectiveCamera, cssW: number, cssH: number, dof: CaseCam["dof"]): void;
  /** How often the room was actually re-rendered, for the perf readout. */
  readonly renders: number;
}

/**
 * Start loading the room into `renderer`'s context. `room` resolves to null
 * when this mount has no warehouse scene. `release` lets go of it (pair it
 * with every call, whether or not the room was used): `linger` ms keeps the
 * scene for the next opening — see releaseVanity.
 */
export function openCaseRoom(
  bundle: { THREE: Three; GLTFLoader: typeof GLTFLoaderT },
  renderer: ThreeNS.WebGLRenderer,
): { room: Promise<CaseRoom | null>; release(linger: number): void } {
  const { THREE } = bundle;
  const key = vanityKey(CASE_SCENE, CASE_PICK);
  let released = false;
  let pass: ReturnType<typeof makePass> | null = null;
  // A case opening is on screen: background warms stand down until the room
  // is in (prefetchStore holdBackground) — the warehouse is 13.6 MB gzipped.
  const hold = holdBackground();
  const room = acquireVanity(bundle, renderer, CASE_SCENE, CASE_PICK).finally(hold).then((v): CaseRoom | null => {
    if (!v || released) return null;
    const ents = v.entities;
    const item = ents.find((e) => e.classname === "csgo_item_previewmodel" && e.targetname === CASE_PICK.marker);
    const cams = {} as Record<CaseMarkName, CaseCam>;
    for (const [mark, name] of Object.entries(CAM_NAMES) as [CaseMarkName, string][]) {
      const c = ents.find((e) => e.classname === "point_camera_vertical_fov" && e.targetname === name && Array.isArray(e.origin));
      if (!c) return null;
      cams[mark] = camOf(THREE, c, v.marker);
    }
    if (!item) return null;
    pass = makePass(THREE, v);
    const p = pass;
    return {
      v,
      at: v.marker.clone(),
      yaw: (((item.angles as number[] | undefined)?.[1] ?? 0) * Math.PI) / 180,
      cams,
      lights: () => copyLights(THREE, v.lights),
      draw: p.draw,
      get renders() {
        return p.renders;
      },
    };
  });
  return {
    room,
    release(linger) {
      if (released) return;
      released = true;
      pass?.dispose();
      pass = null;
      releaseVanity(key, linger);
    },
  };
}

function camOf(THREE: Three, c: Entity, marker: ThreeNS.Vector3): CaseCam {
  const pos = fromSource(THREE, c.origin as number[]);
  const look = pos.clone().addScaledVector(forwardOf(THREE, c.angles), Math.max(0.5, pos.distanceTo(marker)));
  const n = (k: string, d: number) => (typeof c[k] === "number" ? (c[k] as number) : d);
  const on = c.dof_enabled === undefined || c.dof_enabled === true || c.dof_enabled === "true" || c.dof_enabled === 1;
  return {
    pos,
    look,
    fov: n("VerticalFOV", 30),
    dof: on
      ? {
          nearBlurry: n("dof_near_blurry", 0) * INCH,
          nearCrisp: n("dof_near_crisp", 0) * INCH,
          farCrisp: n("dof_far_crisp", 280) * INCH,
          farBlurry: n("dof_far_blurry", 420) * INCH,
        }
      : null,
  };
}

/** The room's lights as free-standing copies at their world positions. */
function copyLights(THREE: Three, scene: ThreeNS.Object3D): ThreeNS.Object3D[] {
  const out: ThreeNS.Object3D[] = [];
  scene.updateMatrixWorld(true);
  scene.traverse((o) => {
    const l = o as ThreeNS.Light & { target?: ThreeNS.Object3D };
    if (!l.isLight) return;
    const c = l.clone(false) as ThreeNS.Light & { target?: ThreeNS.Object3D };
    l.getWorldPosition(c.position);
    out.push(c);
    if (l.target) {
      const t = new THREE.Object3D();
      l.target.getWorldPosition(t.position);
      c.target = t;
      out.push(t);
    }
  });
  return out;
}

/**
 * The room's pass: scene → target (colour + depth) → depth of field → target,
 * re-run only on change; then one tone-mapped quad into whatever is bound.
 */
function makePass(THREE: Three, v: VanityScene) {
  let rtScene: ThreeNS.WebGLRenderTarget | null = null;
  let rtBlur: ThreeNS.WebGLRenderTarget | null = null;
  const lastWorld = new Float64Array(16);
  const lastProj = new Float64Array(16);
  let lastKey = "";
  let renders = 0;
  const clear = new THREE.Color();

  // The same disc of taps as the item viewer's backdrop (vanityScene.ts),
  // with the game camera's NEAR blur too: CS2's case cameras blur the floor
  // in front of the case (dof_near_blurry 0 → dof_near_crisp 200in).
  const dofMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tColor: { value: null },
      tDepth: { value: null },
      uNear: { value: 0.1 },
      uFar: { value: 400 },
      uNearBlurry: { value: 0 },
      uNearCrisp: { value: 0 },
      uFarCrisp: { value: 7 },
      uFarBlurry: { value: 10 },
      uMaxR: { value: SCENE_TUNE.blur },
      uAspect: { value: 1 },
      uTexelY: { value: 1 / 512 },
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: /* glsl */ `
      #include <packing>
      varying vec2 vUv;
      uniform sampler2D tColor;
      uniform sampler2D tDepth;
      uniform float uNear, uFar, uNearBlurry, uNearCrisp, uFarCrisp, uFarBlurry, uMaxR, uAspect, uTexelY;
      float coc( vec2 uv ) {
        float z = - perspectiveDepthToViewZ( texture2D( tDepth, uv ).x, uNear, uFar );
        float n = uNearCrisp > uNearBlurry ? 1.0 - smoothstep( uNearBlurry, uNearCrisp, z ) : 0.0;
        return max( n, smoothstep( uFarCrisp, uFarBlurry, z ) );
      }
      void main() {
        float c0 = coc( vUv );
        float r = c0 * uMaxR;
        vec4 base = texture2D( tColor, vUv );
        if ( r < uTexelY ) { gl_FragColor = base; return; }
        float lod = clamp( log2( r / uTexelY / 3.0 ), 0.0, 5.0 );
        vec3 acc = vec3( 0.0 );
        float wsum = 0.0;
        for ( int i = 0; i < 16; i ++ ) {
          float fi = float( i );
          float a = fi * 2.39996323;
          float rr = sqrt( ( fi + 0.5 ) / 16.0 ) * r;
          vec2 uv = vUv + vec2( cos( a ) / uAspect, sin( a ) ) * rr;
          float w = smoothstep( 0.0, 0.5, coc( uv ) / max( c0, 1e-3 ) );
          acc += textureLod( tColor, uv, lod ).rgb * w;
          wsum += w;
        }
        gl_FragColor = vec4( wsum > 0.0 ? acc / wsum : base.rgb, 1.0 );
      }`,
  });
  const dofScene = new THREE.Scene();
  const dofQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), dofMat);
  dofQuad.frustumCulled = false;
  dofScene.add(dofQuad);
  const quadCam = new THREE.Camera();
  const quadMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: { tScene: { value: null } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 1.0, 1.0); }",
    fragmentShader: /* glsl */ `
      varying vec2 vUv;
      uniform sampler2D tScene;
      void main() {
        gl_FragColor = vec4( texture2D( tScene, vUv ).rgb, 1.0 );
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });
  const quadScene = new THREE.Scene();
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), quadMat);
  quad.frustumCulled = false;
  quadScene.add(quad);

  const ensureTargets = (w: number, h: number) => {
    if (rtScene && rtScene.width === w && rtScene.height === h) return;
    rtScene?.depthTexture?.dispose();
    rtScene?.dispose();
    rtBlur?.dispose();
    rtScene = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      depthTexture: new THREE.DepthTexture(w, h),
    });
    rtBlur = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
    quadMat.uniforms.tScene.value = rtBlur.texture;
    lastKey = "";
  };

  return {
    get renders() {
      return renders;
    },
    draw(renderer: ThreeNS.WebGLRenderer, camera: ThreeNS.PerspectiveCamera, cssW: number, cssH: number, dof: CaseCam["dof"]) {
      const dpr = renderer.getPixelRatio();
      // The room is the whole picture here, not a blurred backdrop: up to
      // ~1100 rows (the drawing buffer's, at a pane's usual size), never more
      // than the canvas has.
      const s = Math.min(1, 1100 / Math.max(1, cssH * dpr));
      const w = Math.max(16, Math.round(cssW * dpr * s));
      const h = Math.max(16, Math.round(cssH * dpr * s));
      ensureTargets(w, h);
      camera.updateMatrixWorld();
      const wm = camera.matrixWorld.elements;
      const pm = camera.projectionMatrix.elements;
      const key = `${w}x${h}|${dof ? `${dof.nearBlurry},${dof.nearCrisp},${dof.farCrisp},${dof.farBlurry}` : "-"}`;
      let same = key === lastKey;
      for (let i = 0; i < 16 && same; i++) same = wm[i] === lastWorld[i] && pm[i] === lastProj[i];
      if (!same) {
        for (let i = 0; i < 16; i++) {
          lastWorld[i] = wm[i];
          lastProj[i] = pm[i];
        }
        lastKey = key;
        renders++;
        const prevTarget = renderer.getRenderTarget();
        renderer.getClearColor(clear);
        const prevAlpha = renderer.getClearAlpha();
        const prevAuto = renderer.autoClear;
        renderer.autoClear = true;
        renderer.setClearColor(v.sky, 1);
        renderer.setRenderTarget(rtScene);
        renderer.render(v.scene, camera);
        const u = dofMat.uniforms;
        u.tColor.value = rtScene!.texture;
        u.tDepth.value = rtScene!.depthTexture;
        u.uNear.value = camera.near;
        u.uFar.value = camera.far;
        u.uNearBlurry.value = dof?.nearBlurry ?? 0;
        u.uNearCrisp.value = dof?.nearCrisp ?? 0;
        u.uFarCrisp.value = dof?.farCrisp ?? 1e4;
        u.uFarBlurry.value = dof?.farBlurry ?? 2e4;
        u.uAspect.value = w / h;
        u.uTexelY.value = 1 / h;
        u.uMaxR.value = dof ? SCENE_TUNE.blur : 0;
        renderer.setRenderTarget(rtBlur);
        renderer.render(dofScene, quadCam);
        renderer.setRenderTarget(prevTarget);
        renderer.setClearColor(clear, prevAlpha);
        renderer.autoClear = prevAuto;
      }
      renderer.render(quadScene, quadCam);
    },
    dispose() {
      rtScene?.depthTexture?.dispose();
      rtScene?.dispose();
      rtBlur?.dispose();
      rtScene = rtBlur = null;
      dofMat.dispose();
      dofQuad.geometry.dispose();
      quadMat.dispose();
      quad.geometry.dispose();
    },
  };
}
