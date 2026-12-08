// LCrew fork: the 3D scenes this mount has that no preset names, offered as
// sceneries (viewerEnvironments.ts addIndexedScenes). Asked by whatever first
// needs the list — the Scenery picker in a viewer's header, and a viewer that
// opens under one of them — once the catalog has said where the mount is.
import { addChoiceOptions } from "./devFlags";
import { sceneIndex } from "./sceneIndex";
import { addIndexedScenes, INDEXED_SCENE_PREFIX } from "./viewerEnvironments";

let loaded: Promise<void> | null = null;

/** Read the scene index (once it has answered with scenes) and add a scenery
 *  for every weapon cut no preset covers. */
export function loadIndexedScenes(): Promise<void> {
  loaded ??= sceneIndex().then((entries) => {
    // An empty answer may be a mount without scenes or a blip: ask again next
    // time rather than settling on nothing.
    if (!entries.length) loaded = null;
    const added = addIndexedScenes(entries.filter((e) => e.view).map((e) => e.map));
    if (added.length) addChoiceOptions("env", added.map((e) => ({ value: e.key, label: e.label, hint: e.hint })));
  });
  return loaded;
}

/** Is `key` one of these scenes' keys (whether or not the index has said so
 *  yet)? A viewer opening under one waits for the index before it picks its
 *  rig, rather than opening under the default and switching a moment later. */
export const isIndexedSceneKey = (key: string | null | undefined) => !!key && key.startsWith(INDEXED_SCENE_PREFIX);
