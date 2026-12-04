#!/usr/bin/env bash
# THE VANITY-SCENES STEP, ON A DEVELOPER'S MACHINE — the step's own Python
# (lifted out of scripts/extract-models.sh, so it is the code the server runs),
# against a local copy of a scene's sources. For working on a scene's cut, its
# lighting and its sky without the panel's box.
#
#   tools/scenes/step-local.sh <local models root> <CS2 dir> [maps]
#
#   <local models root>  filled by tools/scenes/fetch-sources.mjs (the world
#                        GLB, its report and its textures, as on the mount).
#                        The cuts are written under its scenes/.
#   <CS2 dir>            a folder laid out like an install, holding whatever
#                        you have of it:
#                          game/csgo/maps/<map>.vpk    the scene's package: CS2's
#                                                      lightmaps are decoded from it
#                          game/csgo/pak01_dir.vpk     (with its pak01_NNN.vpk) the sky
#                                                      and the layers the export leaves out
#                        A package that is not there is skipped: the cut is
#                        then lit by scene-lite's own computed light.
#   [maps]               comma-separated; default: every scene in the root.
#
# S2V_CLI names the Source 2 Viewer CLI (20.1, the version the server pins;
# cli-macos-arm64.zip / cli-linux-x64.zip from its releases). Without one —
# or with a map's package missing — nothing is decoded, which is still a full
# run of the step's logic. Needs node, python3 and cwebp.
#
# What it decoded, and what scene-lite made of it, is in <root>/scenes/<map>.json
# under "sources", "view" and "caseView" — read "sources.lightmapDecoded" first
# when the lighting looks wrong: it lists the files the CLI wrote per lightmap.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
root="${1:?usage: step-local.sh <local models root> <CS2 dir> [maps]}"
cs2="${2:?usage: step-local.sh <local models root> <CS2 dir> [maps]}"
maps="${3:-$(cd "$root/scenes" && ls *.json 2>/dev/null | grep -v '^index\.json$' | sed 's/\.json$//' | paste -sd, -)}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cli="${S2V_CLI:-}"
if [[ -z "$cli" ]]; then
  # No CLI: one that lists a world and decodes nothing.
  cli="$work/no-cli"
  printf '%s\n' '#!/usr/bin/env bash' 'for a in "$@"; do [ "$a" = "--vpk_dir" ] && echo "maps/x/world.vwrld_c CRC:1 size:1"; done; exit 0' > "$cli"
  chmod +x "$cli"
  echo "--- S2V_CLI is not set: nothing will be decoded (computed lighting only)"
fi
# The step looks for each map's package; one that is not here is stood in for
# by an empty file, so the step still re-cuts the scene from the local export.
mkdir -p "$work/cs2/game/csgo/maps"
IFS=, read -ra list <<< "$maps"
for m in "${list[@]}"; do
  if [[ -s "$cs2/game/csgo/maps/$m.vpk" ]]; then ln -s "$cs2/game/csgo/maps/$m.vpk" "$work/cs2/game/csgo/maps/$m.vpk"
  else
    : > "$work/cs2/game/csgo/maps/$m.vpk"
    echo "--- $m: no package at $cs2/game/csgo/maps/$m.vpk — its lightmaps will not be decoded"
  fi
done
awk '/^if step_if "vanity-scenes"/,/^PYEOF/' "$here/scripts/extract-models.sh" | sed -n '/<<.PYEOF./,/^PYEOF/p' | sed '1d;$d' > "$work/step.py"
CLI="$cli" CS2_DIR="$work/cs2" VPK="$cs2/game/csgo/pak01_dir.vpk" DEST="$root" SCENE_RAW="$work/raw" \
  VANITY_MAPS="$maps" VANITY_REUSE_EXPORT=1 VANITY_KEEP_OTHERS=1 GLB_SOURCE_SPACE="$here/scripts/glb-source-space.mjs" \
  python3 "$work/step.py"
