/**
 * Load milestones as User Timing marks (`inv:<name>`), for whoever measures
 * how long things take to come up: a test rig reads them with
 * performance.getEntriesByName, a developer sees them in the browser's
 * performance panel. A mark is a few hundred bytes and costs nothing to make;
 * only the moments a person waits on get one (an item viewer's first frame,
 * a 3D scenery shown and fully risen in), never per frame.
 */
export function loadMark(name: string, detail?: unknown): void {
  try {
    performance.mark(`inv:${name}`, detail === undefined ? undefined : { detail });
  } catch {
    /* a browser without User Timing L3 (detail) — the milestone is not worth an error */
  }
}
