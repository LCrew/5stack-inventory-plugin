// The item view → first person HAND-OVER, timed the way the app does it.
//
// The app's focus stage and craft modal switch to first person by REMOUNTING:
// useViewerMount disposes the live item view and builds a new viewer with
// `firstPerson` set (see App.vue mount3d / mountModalViewer). This page does
// exactly that, against one host, and records when each step lands, so a
// Playwright driver can time the click → first held frame → first action.
//
//   http://localhost:5199/fpvswitch.html?model=ak47&pm=/materials/….json&arms=sporty_gloves&armspm=…&sleeve=…&perf=1
//
// Query parameters (all optional):
//   model, pm, legacy, wear, seed   the weapon, as the focus stage mounts it
//   arms, armspm, armswear, armsseed, sleeve   first person, as fpvArms/fpvArmsPaint/fpvSleeve
//   w, h                            host size in CSS px (default 1000 x 640)
//   freeze=copy|png|0               how the held frame is taken at the click (ItemStage
//                                   copies the canvas; `png` is the toDataURL it used to do)
//   warm=0                          mount the item view without fpvWarm (the viewer's own
//                                   `?fpvwarm=0` does the same from inside)
//   ref=<dir>                       the same page against another copy of src/, kept
//                                   untracked at tools/shadertest/<dir>/src — for
//                                   alternating before/after runs on one server
//   perf=1                          the viewer's mount-stage breakdown (perfLine())
//
// Driven from window.__fpv:
//   item()        mount the item view (what the stage shows before the switch)
//   hold()        the switch: dispose + mount first person — resolves with timings
//   press(a)      setFpvAction(a); resolves when the viewer takes it
//   shot()        the visible canvas as a PNG data URL
//   marks         [label, performance.now()] in order
import type { ViewerHandle, ViewerOpts } from "../../src/viewer3d";
import type { ClipAction } from "../../src/viewmodelClip";

const q = new URLSearchParams(location.search);
// `?ref=<dir>`: the same page against another copy of src/ (an untracked
// tools/shadertest/<dir>/src), for alternating before/after runs on one server.
const { mountViewer } = (
  q.get("ref")
    ? await import(/* @vite-ignore */ `./${q.get("ref")}/src/viewer3d.ts`)
    : await import("../../src/viewer3d")
) as typeof import("../../src/viewer3d");
const num = (k: string, d: number) => (q.has(k) ? Number(q.get(k)) : d);
const model = q.get("model") ?? "ak47";
const W = num("w", 1000);
const H = num("h", 640);

const stage = document.getElementById("stage")!;
const out = document.getElementById("out")!;
stage.style.width = `${W}px`;
stage.style.height = `${H}px`;
const host = document.createElement("div");
host.style.cssText = "position:absolute;inset:0";
stage.appendChild(host);

const marks: [string, number][] = [];
const mark = (label: string) => {
  marks.push([label, performance.now()]);
};
const note = (s: string) => {
  out.textContent += `${s}\n`;
};

const base = (): ViewerOpts => ({
  kind: "weapon",
  paintMaterial: q.get("pm"),
  legacyPaint: q.get("legacy") === "1",
  wear: num("wear", 0.2),
  seed: num("seed", 1),
  stickers: [],
  stattrak: null,
});
const firstPerson = () => ({
  arms: q.get("arms") ?? "ct_gloves",
  action: "idle" as const,
  armsPaint: q.get("armspm") ? { material: q.get("armspm")!, wear: num("armswear", 0.2), seed: num("armsseed", 1) } : null,
  sleeve: q.get("sleeve"),
});

let handle: ViewerHandle | null = null;
let ac: AbortController | null = null;

/** useViewerMount.mount, minus Vue: drop what is there, build the next one. */
async function remount(opts: ViewerOpts, label: string) {
  ac?.abort();
  handle?.dispose();
  handle = null;
  const mine = (ac = new AbortController());
  mark(`${label}:start`);
  const h = await mountViewer(host, model, { ...opts, signal: mine.signal });
  mark(`${label}:mounted`);
  handle = h;
  // The frame the mount drew is composited on the next one.
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  mark(`${label}:shown`);
  return h;
}

const api = {
  marks,
  async item() {
    // As the app mounts its item view: with the HELD tab's spec to ready
    // (`?warm=0` leaves it out; a viewer that predates fpvWarm ignores it).
    await remount({ ...base(), fpvWarm: q.get("warm") === "0" ? null : firstPerson() }, "item");
    return true;
  },
  async hold() {
    const t0 = performance.now();
    mark("click");
    // What ItemStage does the moment `busy` goes up: hold the last frame over
    // the pane. `?freeze=copy` (default) is today's canvas copy, `png` the
    // toDataURL it used to be, `0` nothing.
    const freeze = q.get("freeze") ?? "copy";
    if (freeze !== "0") {
      host.dispatchEvent(new Event("cs2-hold-frame"));
      if (freeze === "png") {
        let frozen = "";
        for (const c of host.querySelectorAll("canvas")) {
          try {
            const url = (c as HTMLCanvasElement).toDataURL("image/png");
            if (url.length > frozen.length) frozen = url;
          } catch {
            /* tainted */
          }
        }
      } else {
        const out = document.createElement("canvas");
        for (const c of host.querySelectorAll("canvas")) {
          if (!c.width || !c.height || !c.getContext("2d")) continue;
          out.width = c.width;
          out.height = c.height;
          out.getContext("2d")?.drawImage(c, 0, 0);
          break;
        }
      }
      mark("frozen");
    }
    await remount({ ...base(), firstPerson: firstPerson() }, "fpv");
    const at = (l: string) => (marks.findLast((m) => m[0] === l)?.[1] ?? NaN) - t0;
    return { frozen: at("frozen"), mounted: at("fpv:mounted"), shown: at("fpv:shown") };
  },
  /** Press an action; resolves with ms to the viewer TAKING it and the clip
   *  starting to play (its onDone fires duration later — `done` is that). */
  press(action: ClipAction) {
    const h = handle;
    if (!h) return Promise.resolve(null);
    const t0 = performance.now();
    return new Promise((res) => {
      const taken = h.setFpvAction(action, () => res({ taken, done: performance.now() - t0 }));
      if (!taken) res({ taken, done: NaN });
    });
  },
  shot(): string {
    // Drawn straight to the screen (`directgl`) the 2D canvas holds nothing
    // until asked — the same request ItemStage makes.
    host.dispatchEvent(new Event("cs2-hold-frame"));
    const c = [...host.querySelectorAll("canvas")].find((x) => x.width && x.getContext("2d"));
    return c ? c.toDataURL("image/png") : "";
  },
  perfLine(): string {
    // The ?perf=1 HUD — its second block is the mount's stage breakdown.
    return [...host.querySelectorAll("div")].map((d) => d.textContent ?? "").join("\n");
  },
  handle: () => handle,
};
(window as unknown as { __fpv: typeof api }).__fpv = api;
note(`fpvswitch ready: ${model}`);
document.body.dataset.ready = "1";
