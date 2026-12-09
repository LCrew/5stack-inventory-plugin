// A 3D STAGE IS BEING HANDLED RIGHT NOW — dragged, pinched or scrolled.
//
// The text that floats over a 3D stage (the details panel's Pattern and Wear
// boxes, the value under the name, "Report a problem") sits on solid dark
// chips so it reads over a bright wall. The price of that is a chip that
// covers the model: zoom in on a weapon and it slides under them (usability
// audit, 2026-12-10). While a hand is on the model those chips step back, and
// they come back a moment after it lets go.
//
// One flag for the app rather than an event per stage: the chips live in the
// screen around the stage (ItemScreen's header and panel), not inside it, and
// only one stage is ever under a hand at a time. ItemStage writes it.
import { ref } from "vue";

export const stageGesture = ref(false);

/**
 * The style a floating chip takes: faded while a gesture is on, and deaf to
 * the pointer then, so a drag that crosses it carries on into the model.
 *
 * A FILTER, not `opacity`. The details boxes enter on `animate-sheet-in`,
 * whose fill-mode `both` keeps its last keyframe's opacity applied for good —
 * and an animation beats any opacity a class or a style sets, so the fade
 * did nothing there. Nothing animates `filter`.
 */
export function gestureFadeStyle(on: boolean): Record<string, string> {
  return on
    ? { transition: "filter 180ms ease-out", filter: "opacity(0.18)", pointerEvents: "none" }
    : { transition: "filter 260ms ease-in" };
}
