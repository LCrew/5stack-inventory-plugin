#!/usr/bin/env bash
# Extract CS2 weapon models as TEXTURED .glb files using Source 2 Viewer's CLI
# (ValveResourceFormat). Run this ON the machine where CS2 is installed:
#
#   CS2_DIR="/path/to/Counter-Strike Global Offensive" ./scripts/extract-models.sh
#
# Output: cs2-models-glb.tar.gz — copy its contents into the plugin's
# public/models/ and restart dev:ui (or redeploy).
#
# In-cluster mode (the admin-triggered extraction Job): set OUT_DIR to the
# models mount (e.g. /cs2-models) — models land directly in $OUT_DIR/models
# and no tarball is produced. WORK_DIR points scratch space at an emptyDir.
#
# Windows: download cli-windows-x64.zip from
# https://github.com/ValveResourceFormat/ValveResourceFormat/releases/tag/20.1
# (the version pinned in step 1, not the latest), run the same
# Source2Viewer-CLI flags from step 2 in PowerShell, then
# `node scripts/glb-source-space.mjs <output dir>`.
set -euo pipefail

# ---- Pipeline version --------------------------------------------------------
# BUMP THIS whenever a change here makes previously-extracted output wrong or
# incomplete (new bundle files, changed packing, fixed anchors — anything a
# re-run would produce differently). The number is stamped into
# $DEST/extract-version.json at the end of a successful run; the backend
# compares that stamp against the version declared *in this script* and lights
# an orange dot on the panel's settings cog when the mount is behind. That's
# the whole contract — bump the line, and every deployment is told to re-run.
# v2 (2026-07-20): added g_tPosition + g_tSurface to the composite-input
# bundles. Styles 2 and 5 need them for the triplanar spray projection; without
# them those skins fall back to sampling the pattern in paint-UV space, which is
# the wrong space entirely.
# v3 (2026-07-20): v2 shipped INCOMPLETE — it wrote `surface` but silently
# dropped `position` on all 89 weapons, because the copy loop only accepted
# ".png" and g_tPosition is RGBA16161616F, which the CLI writes as .exr. The
# loop now probes real extensions and reports anything it fails to recover.
# v4 (2026-07-21): extracts econ item icons to <mount>/images (step 4). Item
# artwork used to come from a third-party CDN; it is now ours, so a mount
# without this step renders every tile blank rather than merely un-baked.
# v5 (2026-07-21): writes models/sticker-markup.json (step 3d) — the per-weapon
# sticker slot anchors, also previously read from that CDN. Without it sticker
# placement falls back to a silhouette guess in the wrong UV space.
# v6 (2026-07-21): extracts the paint chain to <mount>/paints (step 5) — the
# vcompmat/vmat JSON and their textures, the last thing that came from the CDN.
# Without it the compositor falls back to defaults and skins render white.
# v7 (2026-07-21): paint entry points restricted to the types that are actually
# composited (weapon/melee/glove). Stickers and patches are drawn as decals from
# their flat icon and never fetch a paint material, so following their 10,565
# vmats pulled in 6,245 textures nothing requests — 76% of the texture work.
# Paints also build in paints.next and swap in atomically, so a run no longer
# disturbs what is being served.
# v8 (2026-07-21): the graph walk now follows PLAIN-STRING resource references,
# not just typed `resource:` ones. Every skin names its template vmat as a bare
# string (m_strSpecificContainerMaterial), so no template was ever walked or
# written — the rewrite emitted a correct reference to a file that did not
# exist, and those skins rendered broken (Deagle | Blaze). Any mount built
# before this is missing every template vmat, which is why this bumps.
# v9 (2026-07-28): model textures are re-encoded to LOSSLESS webp and each .glb
# is rewritten to reference them (step 3a2). Byte-identical pixels, measured
# 18-36% smaller (avg ~25%) — an AK's colour map goes 15MB -> 10MB. A mount
# built before this still serves PNG and still works; it just ships ~25% more
# bytes on every first view of a weapon, which is why this bumps rather than
# being left to the next unrelated re-extraction.
# v10 (2026-07-28): v9's webp conversion silently produced PNG. ImageMagick
# takes the output format from the extension, and both converters write to
# "<name>.webp.tmp" first — ".tmp" is unrecognised, so it fell back to the input
# format and the rename dressed a PNG up as a .webp. Fixed with an explicit
# "webp:" prefix in BOTH places, which also fixes it for the PAINT textures,
# where it has been happening since those were introduced (v6) and is why
# /paints/textures is 3.4GB. Paint textures now encode LOSSLESS rather than the
# `-quality 90` that line asked for and never performed — see the note there;
# switching them to lossy now would change the pixels of all 2106 finishes.
# Measured: model textures -30%, paint textures -25%, no pixel changed.
# v12 (2026-07-28): two additions that sticker placement needs, both read from
# assets we already had and neither previously recovered.
#   - sticker-markup.json gains each slot's `region`: the authored placement
#     area, as triangle soup in offset space, from the vmdl's StickerMarkup
#     Polygons (which the parser used to skip). It is the only ground truth for
#     where a sticker may sit — cs2-lib's per-weapon bounds are a rectangle
#     drawn around it that overshoots by a third of the weapon on the M4A1-S, so
#     a drag clamped to the box named a UV that is nowhere on the unwrap and the
#     sticker silently stopped moving.
#   - sticker/patch materials are now entry points, and the walk takes exactly
#     ONE texture from them (`g_tSticker0`) before stopping — ~3.2k textures, not
#     the 6,245 their full chain drags in (see v7). That texture is what the game
#     draws; the icon we drew instead is 512x384 with the art inset and pushed to
#     one edge, so every sticker was squashed and hung above its own anchor.
# A mount built before this still works: the viewer falls back to the bounds box
# and to cropping the icon.
# v13 (2026-07-28): textures are encoded with `cwebp -exact`, not ImageMagick.
# IM's WebP writer ZEROES the RGB of fully-transparent texels. For a picture
# that is invisible; for these it is destruction, because the compositor samples
# colour channels independently of alpha and case hardening reads pattern.g as a
# ramp lookup coordinate. v10-v12 mounts render Glock | AXIA's slide as chrome
# instead of dark steel, and anything with an SFX/material mask over-shiny.
# Verified: cwebp -exact round-trips RGBA byte-identical, IM differs.
# v28 (2026-08-18): MUSIC KIT AUDIO (new step 5b -> <mount>/music). The one item
# type with no preview of any kind: a kit IS its sound, and you picked one by
# reading its name. `music_definitions` in items_game.txt names the sound folder
# per kit and Source2Viewer decodes `sounds/music/<name>/mainmenu.vsnd_c` STRAIGHT
# TO MP3 — no ffmpeg, no transcode step — so the only reason this did not exist
# was that nobody had read the mapping.
#
# The mapping is keyed by cs2-lib's `variantIndex`, NOT `definitionIndex`.
# definitionIndex is 1314 for every kit — it means "is a music kit", not which
# one — so keying on it resolves all 100 kits to one folder and every kit plays
# the same song. That is the whole trap in this step.
#
# ~3.5MB x 101 kits, roughly 350MB on the mount, served with byte ranges so a
# browser fetches only the seconds it plays (nginx does this natively;
# scripts/serve.mjs and serveAssetDir had to learn it). Deliberately NOT trimmed:
# a shorter clip is the thing that would have needed ffmpeg, and full fidelity
# costs nothing once the transport is honest about ranges.
#
# This bump is not free — EXTRACT_VERSION is also the card-bake and composite
# generation key, so every cached render is re-baked by it. It rides one anyway
# because the version IS the "your mount is behind, re-run" signal: without a
# bump a v27 mount looks current forever and no operator would ever run the step,
# so the audio would never appear on any deployment that is already up to date.
# v27 (2026-08-05): `liquid.metalMap` — csgo_simple_liquid's METALNESS, which is
# g_tColorA's ALPHA. The shader declares no metalness texture (which is why this
# was twice written off as "this shader has no metalness"), but the decompile
# splits metal from dielectric off g_tColorA.w the textbook way: the specular
# colour is mix(vec3(g_flReflectance), albedo, alpha) and the diffuse is scaled by
# (1 - alpha). VRF's glTF export writes the albedo RGB-only, so Charm | Butane
# Buddy's polished lighter case and hinge pin rendered as flat matte plastic.
# The albedo joins the paint chain as a bare texture so the alpha survives — and
# is deliberately NOT reused as the material's `map`, because three multiplies
# diffuseColor.a by it and every metal texel would go transparent in a snapshot.
# Verified: alpha is a clean binary mask, median 0 / p90 254, matching the case.
# v26 (2026-08-05): the liquid's REFRACTION and SPECULAR params —
# g_flGlassRefraction / g_flLiquidRefraction / g_flLiquidSurfaceRefraction,
# g_flRefractRoughnessMultiplier, g_flCubeRefract{Transparency,LiquidTransparency,
# Brightness}, plus g_flReflectance, the two specular strengths, transmissive and
# emissive (the last five extracted but not yet consumed — a param absent from the
# JSON is indistinguishable from one authored at 0, which is exactly how the
# roughness channel got written off for a whole session).
# These had been recorded as unimplementable without "a scene colour buffer we do
# not render", and that was simply WRONG: liquid_outer_combo12.glsl:707 samples
# the refracted ray out of g_tEnvironmentMap, a CUBEMAP ARRAY, and :1462 builds
# the liquid's own hard specular from the light constants. An environment map and
# one directional light is the whole requirement. That one wrong sentence is what
# four rounds of chasing smaller terms were downstream of — see BUTANE-BUDDY.md.
# It also retires the "metallic casing is a dropped channel" lead: this shader
# declares four textures (g_tColorA, g_tNormalA, g_tLiquidMask, g_tDroplets) and
# no metalness input of any kind, so the metal read IS the env reflection.
# v23 (2026-08-05): `liquid.roughMap` — csgo_simple_liquid's glass roughness,
# which the vmat carries only inside g_tNormalA's spare channel and VRF's glTF
# export drops (RGB only). Without it the vessel renders dead matte.
# v22 (2026-08-05): charm-shading.json gains `liquid` — the params of
# `csgo_simple_liquid.vfx`, the ONE shader a charm uses that is not
# csgo_weapon.vfx. Charm | Butane Buddy (kc_db_lighter) is the only item in the
# catalog on it, and it rendered as a pale teal blob: every red pixel of that
# charm is the shader's, not the texture's, so the glTF fallback showed the
# EMPTY glass and nothing else. Its `g_tLiquidMask` joins the paint chain the
# same way tint masks do (VRF's glTF exporter drops it — no PBR slot maps to it).
# The two params that make the charm worth a pattern rail at all are seed-driven:
#   g_flLiquidColorHueShift = lerp(0, 320, seed)              — a full hue sweep
#   g_flLiquidLevelHeight   = lerp(0.45, 0.8, frac(seed*100)) — the fill level
# Decompiled ground truth at tools/shadertest/groundtruth/liquid_outer_combo12.glsl
# (static combo 12 = S_OPAQUE_REFRACT + S_USE_TEST_VALUES) and _inner_combo8.
# v21 (2026-08-05): charm-shading.json gains `tintMask` (and `maskRoughness`),
# and the pattern grade stops applying to the whole charm. CS2 ends the grade
# with `mix(albedo, graded, g_tTintMask.r)` — decompiled and saved at
# tools/shadertest/groundtruth/weapon_tintmask.glsl — and 52 of the 81
# seed-driven keychain materials set it, so a pattern that should sweep a
# charm's shell was sweeping its face, its metal and its trim too. The masks
# themselves join the paint chain as bare textures (charm-textures.json): 58 of
# the 81 charms keep their art inside the GLB, which has no mask channel, so
# nothing on the chain reached them.
# Also fixes the dynamic-expression blob regex, which only matched VRF's INLINE
# `m_value = #[ … ]` and not the indented form it wraps longer expressions onto.
# 45 of 81 seed-driven materials were being dropped by that — every kc_db_*
# charm — so those charms looked identical at every pattern.
# v20 (2026-07-30): charm CLOTH SIMULATION (new step 3g -> <stem>.phys.json).
# A CS2 charm is a cloth softbody, not a pendulum. Every kc_*.vmdl_c has always
# carried a PHYS block whose m_pFeModel is a complete PhysFeModelDesc — Valve's
# FEM/position-based cloth description, simulated by vphysics2's CFeModel — and
# nothing ever read it. The viewer hung the charm off a hand-rolled one-particle
# verlet pendulum on a 4mm cord instead, every constant of it a guess, which is
# why charms read as a rigid blob on a string rather than a thing that swings and
# flexes. There is no authored fallback to prefer: the charm GLB's one "inspect"
# animation is a SINGLE static keyframe, so all charm motion in game comes out of
# this solver. 62 models, ~8KB each, fetched lazily per charm.
# Units need no conversion — see the step comment. Cheap to re-run on its own
# (ONLY_STEPS=charm-physics), but it rides a version bump because it changes what
# a charm looks like in a card bake.
# v19 (2026-07-30): FOUR cosmetic types gain their assets in one run — batched
# deliberately, because each bump re-bakes every card and rerunning this four
# times over is hours of the operator's day.
#
#  1. STICKER TEXTURES (step 5, STICKER_TEXTURES). Sticker materials contribute a
#     named set now, not just g_tSticker0. The material JSON already listed all
#     ten params; nine of them 404'd, so the viewer had the flags for glitter /
#     holographic / gold and none of the maps they need, and approximated the
#     game's authored wear mask (g_tStickerScratches) with 2-octave value noise.
#     ~6,960 files: g_tNormalRoughnessSticker0 (4,157) and g_tSfxMaskSticker0
#     (2,650) are PER-STICKER, not the shared defaults they look like. Fixes
#     stickers already applied to weapons, not just any standalone view.
#  2. AGENTS (step 2 shard filter, step 3 placement). agents/models/ joins the
#     decompile, and agents keep their ARCHIVE PATH on the mount because that is
#     already what cs2-lib hands out as their model — no MAP entry, no client
#     change. 63 in use out of 92.
#  3. GLOVES (same two steps + GLOVE_KEY). The 12 meshes live under agents/ while
#     their materials live under characters/, and the 10 cs2-lib keys are READ
#     from items_game.txt rather than written down: t_gloves is glove_FINGERLESS
#     and ct_gloves is glove_HARDKNUCKLE, neither of which is guessable, and two
#     meshes belong to no item at all.
#  4. PATCH MATERIALS (step 3f -> patch-materials.json, fed to step 5). cs2-lib
#     gives a patch no paintMaterial — 0 of 112 — so nothing about a patch ever
#     reached the paint chain and DECAL_TYPES's "patch" was dead code. The econ
#     schema's patch_material is the only place the path exists.
#
# items_game.txt is now extracted ONCE above the step guards, since three steps
# read it and a skipped step must not be able to empty it.
# v18 (2026-07-29): decal art is resolved by STICKER KIT FOLDER, not by basename
# (step 3f + steps 4/5). The archive files sticker art per event, cs2-lib keeps
# only the basename, and the icon/material indexes were keyed on that — so all
# three `ibuypower` stickers (emskatowice2014 / cologne2014 / dhw2014) collapsed
# onto whichever the archive listed first, and every player who owned the
# Katowice one saw Cologne art. 3,907 basenames were ambiguous, hiding 13,163
# assets. Measured on this catalogue: 13,102 icons and 6,410 sticker materials
# resolved to the WRONG asset, some not stickers at all (sticker `metal` was an
# Inferno bookshelf material, `aces_high` a collectible pin). The kit id is
# cs2-lib's `index`, and items_game.txt turns it into the folder: 10,565/10,565
# stickers, 112/112 patches, 2,205/2,205 graffiti, 10,545/10,565 slabs — the 20
# are Budapest 2025, newer than this build, and are now reported blank rather
# than dressed in another event's art. Re-extraction required; card bakes and
# composites keyed on this version invalidate with it.
# v17 (2026-07-29): charm-shading.json gains `dynamic` — the SEED-DRIVEN shader
# params, decoded from each keychain vmat's Source 2 dynamic-expression
# bytecode. A charm's pattern is not just a tradeable number: 36 of the 89
# materials drive real params from `$KeychainSeed`, and Semi-Precious is
# `g_fHueShift = lerp(0, -160, $KeychainSeed)` — the entire green-to-purple ramp
# players catalogue by pattern. Decoded to an AST, not special-cased per charm.
# Also TIGHT-CROPS charm icons: they ship as a narrow vertical charm floating in
# a 512x384 landscape canvas (the art is 26% of the width, 22% on the crystal),
# so a square UI tile drew the charm at roughly an eighth of its area.
# v16 (2026-07-29): charm-shading.json (step 3e) — the per-material metalness
# remap and roughness adjust from each keychain vmat. The GLB carries the raw
# texture channels and csgo_weapon.vfx does not use them raw: Charm | Sasquatch
# authors its eyes metalness 1 but declares g_vMetalnessRemapRange [0, 0.5], and
# its roughness channel (max 0.51) is scaled by brightness 1.9 / contrast 0.7.
# v42 (2026-12-08): no pipeline change. cs2-lib 9.10.0 -> 9.11.0 (Singapore 2026)
# adds 1,591 items, stickers, charms, graffiti, coins and music kits, and renames
# the hash on 66 of 200 model paths and 1,075 material paths, so a mount
# extracted against the old names 404s their art (the v31 rule). The bump also
# re-bakes every cached card, which the sticker render changes alongside it need:
# the game's sticker art drawn at its authored size, and each sticker turned by its
# anchor's own turn.
# v41 (2026-11-11): anisotropic-gloss materials are matte again: agent hair and
# the chicken's feathers, 64 materials. 20.x reads their roughness from the
# metalness texture, which is 0 in all of them, so v40 drew them as glass.
# glb-source-space.mjs gives them 19.x's fully rough, non-metallic finish. Every
# other character material keeps the roughness and metalness 20.x reads; 19.x
# exported neither, so v39 had them all matte. Needs a full run.
# v40 (2026-11-11): Source 2 Viewer CLI pinned to 20.1 (was releases/latest).
# 19.2 cannot read the AUG and R8 models or most reload clips of the current
# build, and 20.x GLBs come out in metres with no root node, which tears
# animated pets apart. scripts/glb-source-space.mjs puts them back in the 19.x
# layout. Needs a full run.
# v39 (2026-10-21): LIGHTER ASSETS, same pixels (scripts/lighten-assets.mjs).
#   inputs-2048  every composite input over 2048px gets a 2048 copy beside it
#                (`<name>.2048.png`, listed in meta.json as `textures2048`). The
#                compositor renders at 2048 outside the projected styles and
#                reads a 4096 input at its 2048 mip anyway, so an HD AK-47 skin
#                now downloads ~10MB of color/metalness instead of ~35MB. Only the
#                HD gun bundles have such inputs (90 maps in 35 bundles); measured
#                composite output within 2 levels, 0% of pixels over 2.
#   precompress  `<file>.gz` (gzip -9) beside every .glb and .json over 1KB on
#                /models, for the servers to send instead of the raw file. Nothing
#                compressed a GLB on the wire before: ak47.glb went out at 3.3MB,
#                its .gz is 1.1MB. Every .gz is deleted at the START of a run (see
#                "Precompressed siblings" below), because nginx's gzip_static sends
#                a .gz without checking it still matches its original.
# Nothing existing changes: originals stay as they were, so the installed plugin,
# which shares this mount, keeps loading exactly what it loads today.
# v38 (2026-10-21): require a readable econ schema before producing
# schema-dependent assets (a single archive match can be written as the output
# file itself unless the destination directory exists, leaving pets, gloves and
# music empty), and keep floating-point paint/position textures as EXR with
# their real format referenced, where cwebp silently dropped them.
# v37 (2026-10-20): MVP ANTHEMS (step music-audio). Each kit's
# roundmvpanthem — the clip the game plays when you are the round's MVP — is
# decoded next to its menu theme as <folder>.mvp.<ext>, indexed in its own
# music-mvp.json so music-kits.json and every existing preview are untouched.
# v36 (2026-10-20): STATTRAK ART (new step stattrak-art -> models/stattrak/ +
# stattrak-art.json + knife-attachments.json). A knife's kill count is
# scratched into the blade through an alpha test on the digit atlas's ALPHA,
# and the module's glTF copy of that atlas comes out RGB-only, so the viewer
# had to rebuild the cut from the normal map. This decodes the atlas pair
# straight from the archive with alpha intact. It also dumps every knife's
# attachments and bone chain (parent bone, origin, angles) — the StatTrak
# anchors for knives were generated without the parent bone's offset, and this
# is the ground truth to regenerate them from instead of fitting screenshots.
# v35 (2026-10-20): charm-shading.json gains `detail` — csgo_weapon's
# F_DETAIL_TEXTURE over the albedo (mode, blend, scale, rotation, authored
# offset, masked by the tint mask or not), and the detail texture joins the
# charm textures the paint chain extracts. Charm | 8 Ball IGL is the reason:
# the triangle in its window — the one its pattern turns green, yellow… — is
# this texture, and without it the window was empty glass.
# v34 (2026-10-20): STICKER MASKS (new step sticker-masks -> models/
# <key>.stickermask.{hd,legacy}.webp + sticker-masks.json). csgo_weapon's
# g_tStickerWepInputs, per body: the game draws stickers through its R channel,
# so whatever is modelled over the sticker band (the C4's LCD module, wires and
# tape) hides the part of a sticker beneath it. The viewer drew stickers over all
# of it. The bump also re-bakes every card, which is what puts the masked
# stickers into the 2D art.
# v33 (2026-10-15): KNIVES IN FIRST PERSON (step viewmodel-anims only). Each
# viewmodel clip now carries `prop` — the weapon's OWN skeleton tracks, decoded
# from the clip's m_secondaryAnimations by tools/nmclip-data.mjs, because the
# CLI's DMX holds only the arms. On a knife that is the blade's facing in the
# fist (butterfly `weapon_offset` 125 degrees) and the whole inspect (the flip,
# the karambit spin); without it knives sat at bind and inspects froze. Also
# picks `idle1_*` as an idle — 20 knives and the g3sg1 had none — and the
# plainest clip of each action, so m249/negev stop idling on an additive
# transition and five pistols + scar20 stop reloading with the empty-mag clip.
# The image must ship tools/nmclip-data.mjs (Dockerfile.backend) or this step
# fails on import, non-fatally — v30 all over again. Nothing here changes a
# card, but the bump re-bakes them all anyway (the card key IS this number) and
# runs the whole pipeline — it is still the only way an instance re-runs the
# step on its own.
# v32 (2026-10-03): PETS (new step pet-models -> models/models/chicken/,
# models/pets/, models/pet-styles.json), and the cs2-lib 9.4.0 -> 9.5.0 bump the
# v31 note asks for. The econ schema has a flat icon for ONE of the five pets
# (the egg); the chick and the three breeds have no image_inventory at all, so
# their model is the only art there is. Styles are material groups, recovered
# from the vmdl DATA block because the glTF export writes only the default one.
# v31 (2026-09-27): no pipeline change. cs2-lib 9.0.0 -> 9.4.0 renamed the
# hash suffix on 2,481 icons and every paint material, and added 112 patch
# materials, so a mount extracted against the old names 404s its art. Bump this
# with every cs2-lib bump: the file names come from cs2-lib, not from the game.
# v30 (2026-08-22): v29 made /anims a step. THE STEP NEVER RAN. The image copied
# only extract-models.sh to /usr/local/bin, so the sibling .mjs it spawns was not
# there, then tools/nmclip.mjs was not there, then the CLI path it guessed
# (/app/cs2-model-extract) was the hand-run layout rather than WORK_DIR's — three
# failures deep, and every one of them landed inside the step's own `if`, which
# is non-fatal by design. The run reported success, the stamp said v29, and the
# mount had no /anims at all. So v29's version can NOT be trusted to mean "has
# first-person assets": this bump is what makes every instance stamped v29 run
# the step that v29 only claimed to have run.
# v29 (2026-08-21): the first-person assets are a STEP, not a script someone
# remembers to run. `/anims` — every weapon's viewmodel clips, the sounds they
# cue, the muzzle-flash textures and CS2's equipment icons — existed only on the
# one instance where the extractor had been run by hand. Everywhere else the
# first-person view offered a fire button that could do nothing, because there
# was no clip to play. Re-run needed on every instance that wants first person.
# Rendered raw, that is a chrome mirror where the game shows dull white.
# v15 (2026-07-29): the KV3 parser now understands binary blobs (`#[ 07 00 ... ]`).
# Every charm material carries one, so all 23 failed to parse in v14 with
# "cannot tokenize at '#['" and not one was written — the community charms had
# their model resolved and no material to dress it with. Re-run needed for them.
# v14 (2026-07-29): charm-models.json (step 3e) — which MODEL and which MATERIAL
# each charm is, parsed from the econ schema's keychain_definitions. A charm is
# not one model per charm: 23 of the 82 on this build are a shared blank mesh
# (workshop_blanks/kc_missinglink_default) wearing their own keychain_material,
# so resolving the model from the item's image name found nothing for them and
# they rendered as flat art. The named materials ride the paint chain, so their
# textures land alongside every other one.
EXTRACT_VERSION=42

# Default is the node's CS2 dedicated-server install — the same tree the
# game-server pods mount, present on every 5stack game node. Its root IS the
# CS2 dir (game/csgo/pak01_dir.vpk lives two levels down).
CS2_DIR="${CS2_DIR:-/opt/5stack/serverfiles}"
VPK="$CS2_DIR/game/csgo/pak01_dir.vpk"
OUT_DIR="${OUT_DIR:-}"
WORK="${WORK_DIR:-$(pwd)}/cs2-model-extract"
RAW="$WORK/raw"
if [[ -n "$OUT_DIR" ]]; then
  DEST="$OUT_DIR/models"
else
  DEST="$WORK/models"
fi
CLI_DIR="$WORK/cli"

if [[ ! -f "$VPK" ]]; then
  echo "!! pak01_dir.vpk not found at: $VPK"
  echo "   Set CS2_DIR to your CS2 install dir (the folder containing game/csgo)."
  exit 1
fi

# ---- Parallelism -------------------------------------------------------------
# Sized in WORKERS, and the unit that matters is memory, not cores. Every
# fan-out here is a Source2Viewer or ImageMagick process, and the CLI's peak RSS
# is set by what it decodes WHOLE, not by how long it runs. Measured on a
# 12-core node with Source 2 Viewer 20.1:
#
#   decompile one agent dir   -> 3.2 GB peak RSS. 20.1 loads every
#                                animation-graph clip of the rig even when
#                                --gltf_animation_list drops them, and the agent
#                                dirs sort first, so N workers start on N of them
#   decompile one weapon dir  -> 1.5 GB (the knife dir, 22 models with smaller
#                                maps, is 0.8 GB)
#   extract a texture batch   -> ~0.12 GB per process
#
# .NET GC knobs do nothing about that (tried: gcServer=0, GCConserveMemory=9,
# GCHeapHardLimit — all within noise), because the memory is live decoded
# data, not GC slack. How many run at once is the only lever.
#
# THE DEFAULT IS ONE. This step used to run `-P $(nproc)`, which asked for up to
# 13.5 GB and OOM-killed people's machines — not the extraction, the box. The
# cost of guessing low is a slower run; the cost of guessing high is somebody's
# server falling over, so low is the default and the panel offers the knob with
# the per-worker cost printed next to it.
#
# The count is re-read from JOBS_FILE while the run is going (see the decompile
# loop), so raising it in the panel spins up more workers in a run ALREADY IN
# PROGRESS. That is the intended workflow: start at one, watch the memory, add
# workers if the box has room.
DECOMPILE_WORKER_MB=3300   # measured peak RSS of one decompile shard
EXTRACT_WORKER_MB=120      # …and of one texture extract/convert worker
JOBS_FILE="${EXTRACT_JOBS_FILE:-${OUT_DIR:-$WORK}/extract-jobs}"
CORES=$(nproc 2>/dev/null || echo 4)
# Keep this grammar aligned with backend/src/extractWorkers.ts. This caps the
# heavy decompile workers; the smaller texture pools retain their own limits.
MAX_JOBS=$CORES
if [[ -n "${INVENTORY_EXTRACT_MAX_JOBS:-}" ]]; then
  if [[ "$INVENTORY_EXTRACT_MAX_JOBS" =~ ^[1-9][0-9]{0,8}$ ]]; then
    if (( INVENTORY_EXTRACT_MAX_JOBS < MAX_JOBS )); then MAX_JOBS=$INVENTORY_EXTRACT_MAX_JOBS; fi
  else
    MAX_JOBS=1
  fi
fi
read_jobs() { # the panel's number, else the env, else 1 — clamped to the deployment ceiling
  local n=""
  if [[ -r "$JOBS_FILE" ]]; then read -r n < "$JOBS_FILE" || true; fi
  if [[ ! "$n" =~ ^[0-9]+$ ]]; then n="${EXTRACT_JOBS:-1}"; fi
  if [[ ! "$n" =~ ^[0-9]+$ ]]; then n=1; fi
  if (( n > MAX_JOBS )); then n=$MAX_JOBS; fi
  if (( n < 1 )); then n=1; fi
  printf '%s' "$n"
}
# The python steps read the same file for their own pools.
export JOBS_FILE CORES
echo "--- Parallelism: starting at $(read_jobs) worker(s) — about $((DECOMPILE_WORKER_MB / 1024))GB each" \
  "while decompiling, $CORES cores available. Adjustable from the panel mid-run."

# ---- Step timing -------------------------------------------------------------
# A full run is long — tens of minutes, and how many depends on the worker count
# and the box — with most of it in one opaque decompile, so without
# per-step numbers there is no way to tell where to spend effort. Each step
# reports its own elapsed time, and the total lands in extract-version.json so
# the admin panel can say how long the last run took.
RUN_START=$(date +%s)
STEP_START=$RUN_START
declare -a STEP_TIMES=()
fmt_dur() { # seconds -> "1m 23s" / "45s"
  local s=$1
  if (( s >= 60 )); then printf '%dm %02ds' $(( s / 60 )) $(( s % 60 )); else printf '%ds' "$s"; fi
}
# Progress goes to a FILE, not just stdout. The backend reads it to drive the
# panel, and a file survives what a pipe does not: a backend restart mid-run, or
# a run started outside it.
#
# The file carries the WHOLE step list up front, each with its own state and (for
# the steps that know it) a unit count. A single "step 6 of 7" bar could not say
# how big a step was or how far into it you were — 6/7 sat next to a 26,878-item
# pass that had barely started.
PROGRESS_FILE="${OUT_DIR:-$WORK}/extract-progress.json"
export PROGRESS_FILE
# Declared here so the panel can show what is coming, not just what has been.
# ORDER MATTERS: this is the list the panel renders, and a step missing from it
# does not appear at all — it runs invisibly and the bar simply sits on the
# previous step, which reads as a hang. (model-textures was added in v9 and did
# exactly that for one run: several minutes of texture compression with the UI
# still showing "Mapping models to catalog keys" as the last thing that moved.)
STEPS=(decompile-models rename-models pet-models case-assets weather-assets scenery-shots vanity-scenes model-textures composite-inputs inputs-2048 inputs-webp charm-anchors sticker-markup sticker-masks stattrak-art charm-models charm-physics econ-icons paint-chain sticker-art music-audio viewmodel-anims texture-sidecars precompress stamp)

# Read-modify-write via python: the file is shared with the embedded python
# steps, and hand-rolling JSON in shell got the quoting wrong the first time.
prog() { # prog <step> <state> [done] [total] [seconds]
  P_NAME="$1" P_STATE="$2" P_DONE="${3:-}" P_TOTAL="${4:-}" P_SECS="${5:-}" \
  python3 -c '
import json, os, datetime
f = os.environ["PROGRESS_FILE"]
try:
    d = json.load(open(f))
except Exception:
    d = {"steps": []}
name = os.environ["P_NAME"]
for s in d.get("steps", []):
    if s["name"] == name:
        s["state"] = os.environ["P_STATE"]
        # Wall-clock start, so the panel can count a RUNNING step up. Finished
        # steps report `seconds`; without this the current one showed only a
        # unit count, and the longest step in the run (texture compression) had
        # no way to say how long it had been at it. Set once — the embedded
        # python steps re-assert state="running" on every progress update, and
        # resetting here would restart the clock a few times a second.
        if os.environ["P_STATE"] == "running" and not s.get("started"):
            s["started"] = int(__import__("time").time())
        for key, env in (("done", "P_DONE"), ("total", "P_TOTAL"), ("seconds", "P_SECS")):
            v = os.environ.get(env, "")
            if v:
                s[key] = int(v)
        break
d["at"] = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
json.dump(d, open(f, "w"))
' 2>/dev/null || true
}

prog_init() {
  local json="{\"steps\":["
  local first=1
  for s in "${STEPS[@]}"; do
    [[ $first == 1 ]] || json+=","
    first=0
    json+="{\"name\":\"$s\",\"state\":\"pending\"}"
  done
  json+="]}"
  printf '%s\n' "$json" >"$PROGRESS_FILE" 2>/dev/null || true
}
prog_init

finish_step() {
  local now; now=$(date +%s)
  if [[ -n "${STEP_NAME:-}" ]]; then
    local d=$(( now - STEP_START ))
    STEP_TIMES+=("$STEP_NAME=$d")
    echo "--- [${STEP_NAME}] took $(fmt_dur "$d")"
    prog "$STEP_NAME" done "" "" "$d"
    STEP_NAME=""
  fi
}

step() { # step "Name" — closes the previous step and opens this one
  finish_step
  local now; now=$(date +%s)
  STEP_NAME="$1"
  STEP_START=$now
  prog "$1" running
}

# Steam patches CS2 in place, so a run that spans an update reads two builds:
# every decode during the rewrite fails, and what came before mixes with what
# comes after. RUN_REF is touched before the first read of the archive.
cs2_changed() {
  [[ -n "${RUN_REF:-}" && -n "$(find "$(dirname "$VPK")" -maxdepth 1 \( -name '*.vpk' -o -name steam.inf \) -newer "$RUN_REF" -print -quit 2>/dev/null)" ]]
}

# ---- Step selection (DEVELOPMENT ONLY) ---------------------------------------
# A full run is hours, and most work on this script touches exactly one step —
# so iterating on, say, the glove branch of rename-models meant re-decompiling
# every weapon first. ONLY_STEPS/SKIP_STEPS are comma-separated step ids:
#
#   ONLY_STEPS=rename-models,model-textures ./scripts/extract-models.sh
#   SKIP_STEPS=decompile-models             ./scripts/extract-models.sh
#
# Both default to empty, i.e. today's behaviour exactly — the backend never sets
# them, so a production run cannot be affected by this.
#
# A SCOPED RUN IS SAFE NOW, AND IT IS THE DEV LOOP. Use it — a full run is ~30
# minutes and you almost never need one while iterating:
#
#   ONLY_STEPS=charm-models   ~1s    every charm's params (charm-shading.json)
#   ONLY_STEPS=charm-anchors  ~5s    where charms hang
#   ONLY_STEPS=sticker-markup ~1s    sticker slots
#   ONLY_STEPS=music-audio    ~1-2m  the 101 music kit previews (~350MB)
#   ONLY_STEPS=pet-models,model-textures   the five pets + every style's maps
#                                          (model-textures is what turns the
#                                          GLBs' PNGs into webp; it touches no
#                                          GLB that already references webp)
#   ONLY_STEPS=inputs-2048    ~0s once made   the 2048 composite-input copies
#   ONLY_STEPS=inputs-webp    ~0s once made, ~10-20 min the first time (niced,
#                             three at a time)   exact lossless WebP copies of
#                             the composite inputs (meta.json `webp`)
#   ONLY_STEPS=texture-sidecars  ~0s once made, 15-40 min the first time (niced,
#                                three textures at a time)   the viewer's 2048
#                                copies of the 4096 model textures and paint
#                                normal maps (<root>/lod2k/)
#
# `precompress` runs on every run, scoped or not (add it to SKIP_STEPS to stop
# it): each run starts by deleting every .gz, so it is what puts them back.
#
# Only reach for the paint chain when a NEW TEXTURE has to be extracted; params
# alone never need it. Two things make scoped runs safe, and both had to be
# fixed after a scoped run took the live mount from ~16,800 textures to 262:
#
#   · the paint chain does NOT prune on a scoped run (it cannot know what the
#     steps it skipped would have referenced), and
#   · a scoped run does NOT stamp extract-version.json, so the mount stays
#     honestly stale and a full run still happens later.
#
# The eight model steps are individually selectable, and so is music-audio (it
# reads the econ schema and the archive and nothing else). econ-icons,
# paint-chain and sticker-art are one interleaved flow with no seam between them,
# so naming any of the three runs all three.
#
# A skipped step reuses whatever the last run left in $WORK and $DEST. That is
# the point, and it is also the hazard: skip decompile-models after changing the
# archive filter and you will be reading stale shards. Rerun clean before you
# trust a result. Cross-step INPUTS (MAP, MODEL_KEY_JSON) are deliberately built
# outside the guards so a skip can't silently empty them — put anything else of
# that kind out there too, not inside the step that happens to use it first.
want_step() { # want_step <id> — true when this run should execute it
  local id="$1"
  if [[ -n "${ONLY_STEPS:-}" ]] && [[ ",${ONLY_STEPS}," != *",${id},"* ]]; then return 1; fi
  if [[ -n "${SKIP_STEPS:-}" ]] && [[ ",${SKIP_STEPS}," == *",${id},"* ]]; then return 1; fi
  return 0
}
# Opens the step and reports whether to run its body. Skipped steps are marked
# done with no duration so the panel doesn't sit on a step that never ran.
# Is this a SCOPED run? Load-bearing: a scoped run has not walked the whole
# catalogue, so anything that reasons about "everything referenced" — the paint
# prune, the version stamp — must not act on it. See PARTIAL_RUN below.
PARTIAL_RUN=0
if [[ -n "${ONLY_STEPS:-}" || -n "${SKIP_STEPS:-}" ]]; then PARTIAL_RUN=1; fi
export PARTIAL_RUN

step_if() { # step_if <id>
  if want_step "$1"; then step "$1"; return 0; fi
  echo "--- [$1] SKIPPED (ONLY_STEPS/SKIP_STEPS)"
  prog "$1" done
  return 1
}

# ---- Read the CS2 game build from steam.inf ----------------------------------
# steam.inf sits right next to the VPK and is a plain Key=Value file. We stamp
# the build alongside our pipeline version so the backend can tell when the game
# has moved on under the current assets (Valve shipped a patch since the last
# extract) — a softer signal than the pipeline stamp, since most patches don't
# touch weapon models. A missing/odd file just leaves these empty.
mkdir -p "$WORK"
RUN_REF="$WORK/.run-start"
touch "$RUN_REF"
STEAM_INF="$CS2_DIR/game/csgo/steam.inf"
GAME_BUILD=""; GAME_PATCH=""; GAME_DATE=""
if [[ -f "$STEAM_INF" ]]; then
  GAME_BUILD=$(grep -m1 '^ClientVersion=' "$STEAM_INF" | cut -d= -f2- | tr -d '\r')
  GAME_PATCH=$(grep -m1 '^PatchVersion=' "$STEAM_INF" | cut -d= -f2- | tr -d '\r')
  GAME_DATE=$(grep -m1 '^VersionDate=' "$STEAM_INF" | cut -d= -f2- | tr -d '\r')
  echo "--- CS2 build: ${GAME_BUILD:-unknown} (${GAME_PATCH:-?}, ${GAME_DATE:-?})"
else
  echo "!! steam.inf not found at $STEAM_INF — game version will not be stamped."
fi

mkdir -p "$RAW" "$DEST/knives" "$DEST/extra" "$CLI_DIR"

# ---- Precompressed siblings: gone until the run has finished writing ----------
# The precompress step (near the end) writes <file>.gz beside the GLBs and JSON,
# and nginx's gzip_static sends that .gz to every browser WITHOUT checking it
# still matches its original. Almost every step below rewrites files in place
# (the GLBs are re-copied, their JSON re-pointed at webp, meta.json and every
# sidecar re-dumped), so a .gz left standing would serve the previous run's bytes
# for as long as this run takes, and forever if it dies halfway. Delete them all
# now; until precompress runs, the servers simply send the originals. This runs
# on a scoped run too, which is why precompress does as well.
find "$DEST" -type f -name '*.gz' -delete 2>/dev/null || true

# ---- 1. Fetch Source 2 Viewer CLI (linux-x64) --------------------------------
# Pinned. 20.x bakes the Source-to-glTF conversion into bones and vertices
# instead of a root node, which glb-source-space.mjs undoes after each export;
# a newer release may change the export again. The cached CLI is identified by
# the SHA-256 of its binary and anything else is replaced. S2V_CLI runs your
# own build instead.
S2V_VERSION="${S2V_VERSION:-20.1}"
if [[ "$S2V_VERSION" == 20.1 ]]; then
  S2V_CLI_SHA256="${S2V_CLI_SHA256:-3aaa77568beaf6b130d974993a42088d8ce58b2e001fdda42a2fd8aae58ffb4d}"
fi
GLB_SOURCE_SPACE="$(dirname "$0")/glb-source-space.mjs"
cli_sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }
if [[ -n "${S2V_CLI:-}" ]]; then
  CLI="$S2V_CLI"
  S2V_VERSION="S2V_CLI"
else
  if [[ -z "${S2V_CLI_SHA256:-}" ]]; then
    echo "!! S2V_VERSION=$S2V_VERSION needs S2V_CLI_SHA256: unzip -p cli-linux-x64.zip Source2Viewer-CLI | sha256sum" >&2
    exit 1
  fi
  CLI="$CLI_DIR/Source2Viewer-CLI"
  if [[ ! -x "$CLI" || "$(cli_sha "$CLI")" != "$S2V_CLI_SHA256" ]]; then
    echo "--- Downloading Source 2 Viewer CLI $S2V_VERSION…"
    curl -fsSL --retry 3 --retry-connrefused "https://github.com/ValveResourceFormat/ValveResourceFormat/releases/download/$S2V_VERSION/cli-linux-x64.zip" -o "$WORK/cli.zip"
    rm -rf "$CLI_DIR.new"
    unzip -o -q "$WORK/cli.zip" -d "$CLI_DIR.new"
    rm -f "$WORK/cli.zip"
    got="$(cli_sha "$CLI_DIR.new/Source2Viewer-CLI")"
    if [[ "$got" != "$S2V_CLI_SHA256" ]]; then
      rm -rf "$CLI_DIR.new"
      echo "!! Source2Viewer-CLI $S2V_VERSION has SHA-256 ${got:-<missing>}, expected $S2V_CLI_SHA256" >&2
      exit 1
    fi
    chmod +x "$CLI_DIR.new/Source2Viewer-CLI"
    rm -rf "$CLI_DIR"
    mv "$CLI_DIR.new" "$CLI_DIR"
  fi
fi
echo "--- CLI: $CLI ($S2V_VERSION)"

# One listing of the archive, reused by every step below (model sharding,
# sticker markup, icons, paints). Cheap, and it keeps the matching rules in one
# place instead of each step re-deriving what exists.
VPK_LIST="$WORK/vpk-list.txt"
"$CLI" -i "$VPK" --vpk_dir 2>/dev/null | awk '{print $1}' | grep '/' >"$VPK_LIST" || true
echo "--- Archive: $(wc -l <"$VPK_LIST") entries"

# ---- 2. Decompile every weapon model to GLB with materials + textures --------
if step_if "decompile-models"; then
echo "--- Decompiling weapon models (this takes a few minutes)…"
# --gltf_export_animations is NOT about playing animations: it is the only way
# to make VRF emit the SKELETON (skins + bone nodes). Without it the export
# carries JOINTS_0/WEIGHTS_0 but `skins: 0`, so nothing applies the bone
# transforms and every animation-only prop renders at its bind-pose parking
# spot — the Revolver's speed loader floating below the gun, the XM1014's
# loose shells beside it.
#
# Valve hides those props by SCALING THE BONE TO ZERO (verified: every clip in
# weapon_pist_revolver sets `loader_handle` scale to [0,0,0]). viewer3d applies
# the `inventory_icon` clip at t=0 to get that pose — the same clip Valve
# renders its own item icons from. Costs about +4% glb size (revolver
# 3.70 -> 3.86 MB).
# NOTE: this step logs thousands of "Failed to get texture inputs ... Only VCS
# file versions 59 through 70 are supported" lines against current CS2, which
# ships VCS 71. They are NOISE — do not go fix them. VRF reads the shader to map
# textures to material slots, and when that fails it falls back to a hardcoded
# name->slot table which handles every map we care about. VERIFIED on a run with
# 6822 of these: p90.glb still came out with 6 textures and baseColor/
# metallicRoughness/normal bound on both materials. The composite inputs in
# step 3b are unaffected too — they parse with `-b DATA` and never touch a
# shader. Chasing this costs a from-source VRF build and buys nothing.
# Sharded by weapon directory across all cores. As ONE invocation this is a
# single-threaded walk of every model and by far the longest step; the shards are
# independent (one weapon each) so they scale nearly linearly — but each one
# peaks around 1.3 GB, so how many run at once is the operator's call (see
# "Parallelism" at the top), not the core count's.
#
# Each shard gets its OWN output dir. Pointing them all at $RAW would have them
# racing to write the same shared material/texture files, and a torn texture is
# not something the later flat-copy would notice. They are merged with `cp -rn`
# afterwards, first writer wins — the files are identical either way.
# Keychains ride along with the weapons: they are ordinary models under a
# sibling tree (weapons/keychains/<collection>/[vmdl/]kc_*.vmdl_c), one per
# charm, ~43KB each and 62 of them. Same decompile, same texture handling, so
# adding the tree here is the whole cost — no second pass, and the shard
# scheduler picks them up as a few more dirs.
#
# AGENTS AND GLOVES ride along the same way, out of `agents/models/`. One regex
# covers both because the archive files them together, which is not obvious:
#
#   agents/models/<faction>/<name>.vmdl_c              63 agents in use
#   agents/models/shared/arms/glove_<type>/...         12 glove meshes
#
# The 3-component grouping below turns that into one shard per faction plus one
# for `agents/models/shared/`, which is the granularity the pool wants.
#
# Their MATERIALS live under `characters/`, a different top-level tree — but -f
# scopes which vmdl_c files get DUMPED, not what VRF follows out of them, so
# --gltf_export_materials pulls them regardless. (If a glove ever comes out
# untextured, that assumption is where to look first.)
#
# Taking the first three path components covers both layouts the collections
# use (with and without the extra vmdl/ level).
mapfile -t WEAPON_DIRS < <(grep -E '^(weapons/(models|keychains)|agents/models)/.*\.vmdl_c$' "$VPK_LIST" |
  awk -F/ 'NF>3 {print $1"/"$2"/"$3"/"}' | sort -u)
SHARDS="$WORK/raw_shards"
rm -rf "$SHARDS"
mkdir -p "$SHARDS"
if (( ${#WEAPON_DIRS[@]} == 0 )); then
  echo "!! No model directories found in the archive listing — falling back to one pass per tree."
  # Both trees, or the fallback silently drops every agent and glove and the run
  # still reports success. Two passes because -f takes one prefix.
  for tree in "weapons/models/" "agents/models/"; do
  "$CLI" -i "$VPK" -o "$RAW" -d \
    -f "$tree" -e "vmdl_c" \
    --gltf_export_format glb --gltf_export_materials --gltf_textures_adapt \
    --gltf_export_animations
  done
  node "$GLB_SOURCE_SPACE" "$RAW"
else
  echo "--- Sharding ${#WEAPON_DIRS[@]} model dirs (weapons, charms, agents, gloves), starting at $(read_jobs) worker(s)…"
  # Each shard touches a marker on completion, which is both the progress count
  # the panel reads and how the scheduler below knows what is still in flight.
  SHARD_DONE="$SHARDS/.done"
  SHARD_FAILED="$SHARDS/.failed"
  mkdir -p "$SHARD_DONE" "$SHARD_FAILED"
  # FILTER, do not silence. As one pass this step emitted ~26k lines, almost all
  # of it the documented VCS-71 shader noise plus a four-line vpk preamble per
  # shard. Dumping it all buried everything; dumping none of it also threw away
  # real decompile failures, which is the only thing here worth reading. Keep
  # the rest, tagged with the weapon so parallel shards stay legible.
  SHARD_NOISE='Only VCS file versions|^glTF animation filter matched no|^Preloading vpk|^Added folder|^Found "Counter-Strike 2"|^--- Dumping decompiled|^--- Creating mesh|^--- Loading material|^--- Dump written to|^$'
  shard_one() {
    local dir="$1" tag only=()
    tag="${dir//\//_}"
    # 20.x writes every animation-graph clip into the GLB: 2,190 of them and
    # 1.2GB for one agent. The viewer plays only these two.
    if [[ "$dir" == agents/models/* && "$dir" != agents/models/shared/ ]]; then
      only=(--gltf_animation_list tools_preview,eye_test)
    fi
    # grep returns 1 when every line was expected noise. That is harmless;
    # a nonzero decompiler exit is not. Preserve the pipeline statuses before
    # another command overwrites PIPESTATUS, and let the pool report failure.
    local -a status
    set +e
    "$CLI" -i "$VPK" -o "$SHARDS/$tag" -d -f "$dir" -e "vmdl_c" \
      --gltf_export_format glb --gltf_export_materials --gltf_textures_adapt \
      --gltf_export_animations ${only[@]+"${only[@]}"} 2>&1 |
      grep -vE "$SHARD_NOISE" |
      sed "s|^|    [$(basename "$dir")] |"
    status=("${PIPESTATUS[@]}")
    set -e
    if (( status[0] != 0 || status[1] > 1 || status[2] != 0 )); then
      printf '%s %s %s\n' "${status[@]}" >"$SHARD_FAILED/$tag"
      echo "!! Decompile failed for $dir (pipeline exits: ${status[*]})" >&2
    else
      : >"$SHARD_DONE/$tag"
    fi
  }
  # A dynamic pool rather than `xargs -P N`: xargs fixes its width at launch,
  # and the whole point of the knob is that an operator who starts at one worker
  # and sees the box coping can raise it WITHOUT restarting a run that is
  # already twenty minutes in. Every tick re-reads the count and tops the pool
  # up to it. Lowering never kills a shard mid-flight — it just stops new ones
  # starting until enough have finished, so the memory comes down on its own.
  shard_total=${#WEAPON_DIRS[@]}
  launched=0
  want=$(read_jobs)
  while :; do
    done_n=$(find "$SHARD_DONE" -type f 2>/dev/null | wc -l | tr -d "[:space:]")
    prog "decompile-models" running "$done_n" "$shard_total"
    failed_n=$(find "$SHARD_FAILED" -type f 2>/dev/null | wc -l | tr -d "[:space:]")
    if (( failed_n > 0 )); then
      # Launch nothing else. Let only this pool's in-flight shards finish,
      # then fail before merging partial models or writing a success stamp.
      wait
      echo "!! $failed_n model decompile shard(s) failed; scratch retained at $SHARDS" >&2
      exit 1
    fi
    if (( done_n >= shard_total )); then break; fi
    prev=$want
    want=$(read_jobs)
    if (( want != prev )); then
      echo "--- Workers: $prev -> $want (panel)"
    fi
    # `launched - done_n` over-counts if a shard finished since the find above,
    # which only ever makes this wait a tick longer. Never the other way round.
    while (( launched < shard_total )) && (( launched - done_n < want )); do
      shard_one "${WEAPON_DIRS[launched]}" &
      launched=$((launched + 1))
    done
    sleep 2
  done
  wait
  node "$GLB_SOURCE_SPACE" "$SHARDS"
  for shard in "$SHARDS"/*/; do
    [[ -d "$shard" ]] && cp -rn "$shard". "$RAW/" 2>/dev/null || true
  done
  rm -rf "$SHARDS"
  echo "--- Merged $(find "$RAW" -name '*.glb' | wc -l) glb files from shards"
fi

fi

# The model key table is DATA, not work — every step that resolves an archive
# name to a cs2-lib key needs it, so it lives outside the step guards below.
#
# The plugin looks up /models/<cs2-lib model key>.glb. Quirks: M4A4's key is
# "m4a1", Glock-18 is "glock", USP-S is "usp_silencer", etc.
declare -A MAP=(
  [weapon_pist_glock18]=glock
  [weapon_pist_usp_silencer]=usp_silencer
  [weapon_pist_hkp2000]=hkp2000
  [weapon_pist_p250]=p250
  [weapon_pist_elite]=elite
  [weapon_pist_fiveseven]=fiveseven
  [weapon_pist_tec9]=tec9
  [weapon_pist_cz75a]=cz75a
  [weapon_pist_deagle]=deagle
  [weapon_pist_revolver]=revolver
  [weapon_pist_taser]=taser
  # The C4 is decompiled with every other weapons/models/ dir already; this
  # entry is what names it c4.glb and feeds MODEL_KEY, so its sticker markup and
  # charm surfaces are read too. items_game gives the C4 both
  # weapon_supports_stickers and weapon_supports_keychains.
  [weapon_c4]=c4
  [weapon_smg_mp9]=mp9
  [weapon_smg_mac10]=mac10
  [weapon_smg_mp7]=mp7
  [weapon_smg_mp5sd]=mp5sd
  [weapon_smg_ump45]=ump45
  [weapon_smg_p90]=p90
  [weapon_smg_bizon]=bizon
  [weapon_shot_nova]=nova
  [weapon_shot_xm1014]=xm1014
  [weapon_shot_mag7]=mag7
  [weapon_shot_sawedoff]=sawedoff
  [weapon_mach_m249]=m249
  [weapon_mach_negev]=negev
  [weapon_rif_galilar]=galilar
  [weapon_rif_famas]=famas
  [weapon_rif_ak47]=ak47
  [weapon_rif_m4a4]=m4a1
  [weapon_rif_m4a1_silencer]=m4a1_silencer
  [weapon_rif_aug]=aug
  [weapon_rif_sg556]=sg556
  [weapon_snip_ssg08]=ssg08
  [weapon_snip_awp]=awp
  [weapon_snip_g3sg1]=g3sg1
  [weapon_snip_scar20]=scar20
  # Knives. Keys are cs2-lib's melee `model` values; the vmdl basenames come
  # from each item's `playerModel` GLB name, which is the only reliable link —
  # several pairs are unguessable (navaja/gypsy_jackknife, talon/widowmaker,
  # bowie/survival_bowie, m9/m9_bayonet) and a wrong key just 404s in silence.
  # Mapping them here (rather than the knives/ passthrough below) also feeds
  # MODEL_KEY in §3b, so knives get their composite_inputs bundles too.
  [weapon_knife_default_ct]=knife
  [weapon_knife_default_t]=knife_t
  [weapon_knife_bayonet]=bayonet
  [weapon_knife_bowie]=knife_survival_bowie
  [weapon_knife_butterfly]=knife_butterfly
  [weapon_knife_canis]=knife_canis
  [weapon_knife_cord]=knife_cord
  [weapon_knife_css]=knife_css
  [weapon_knife_falchion]=knife_falchion
  [weapon_knife_flip]=knife_flip
  [weapon_knife_gut]=knife_gut
  [weapon_knife_karambit]=knife_karambit
  [weapon_knife_kukri]=knife_kukri
  [weapon_knife_m9]=knife_m9_bayonet
  [weapon_knife_navaja]=knife_gypsy_jackknife
  [weapon_knife_outdoor]=knife_outdoor
  [weapon_knife_push]=knife_push
  [weapon_knife_skeleton]=knife_skeleton
  [weapon_knife_stiletto]=knife_stiletto
  [weapon_knife_tactical]=knife_tactical
  [weapon_knife_talon]=knife_widowmaker
  [weapon_knife_ursus]=knife_ursus
)

# Derived from MAP and consumed by two LATER python steps (composite-inputs,
# sticker-markup), so it is built out here rather than inside a step: keeping it
# in one meant a skipped rename-models handed the others an empty map, and an
# empty MODEL_KEY resolves nothing without erroring.
MODEL_KEY_JSON="{"
for k in "${!MAP[@]}"; do MODEL_KEY_JSON+="\"$k\":\"${MAP[$k]}\","; done
MODEL_KEY_JSON="${MODEL_KEY_JSON%,}}"
export MODEL_KEY_JSON

# ---- The econ schema, out here because FOUR steps read it --------------------
# rename-models needs the glove table below, charm-models needs
# keychain_definitions, step 3f needs sticker_kits, and music-audio needs
# music_definitions (which is the only place a kit's sound FOLDER is named — so
# a scoped ONLY_STEPS=music-audio run works without a decompile). One small file
# and about a second to pull, so it is extracted once up front rather than by
# whichever step happens to run first — which is also what makes it survive a
# skip (see the note on ONLY_STEPS).
echo ""
echo "--- Reading the econ schema…"
rm -rf "$WORK/raw_items"
# Pre-create the directory: some CLI releases treat a single matching file as
# the output itself when the destination does not exist.
mkdir -p "$WORK/raw_items"
"$CLI" -i "$VPK" -o "$WORK/raw_items/" -d -f "scripts/items/items_game.txt" >/dev/null
ITEMS_GAME="$WORK/raw_items/scripts/items/items_game.txt"
if [[ ! -s "$ITEMS_GAME" ]]; then
  echo "!! Econ schema missing or empty after extraction: $ITEMS_GAME" >&2
  exit 1
fi

# ---- Glove model key -> mesh -------------------------------------------------
# 10 cs2-lib keys against 12 meshes, and NOT guessable: `t_gloves` is
# glove_FINGERLESS and `ct_gloves` is glove_HARDKNUCKLE, while `glove_fullfinger`
# and `glove_cloth_collision` belong to no econ item at all. This is exactly the
# case the knife MAP comment warns about — a wrong key just 404s in silence — so
# it is READ, not written down:
#
#   "5030" { name sporty_gloves  model_player agents/models/shared/arms/glove_sporty/glove_sporty.vmdl }
#
# `name` IS cs2-lib's `model` for a glove, so the pair falls straight out.
declare -A GLOVE_KEY=()
if [[ -n "$ITEMS_GAME" ]]; then
  while IFS=$'\t' read -r gname gmesh; do
    [[ -n "$gname" && -n "$gmesh" ]] && GLOVE_KEY["$gmesh"]="$gname"
  done < <(ITEMS_GAME="$ITEMS_GAME" python3 -c '
import os, re, sys
src = os.environ["ITEMS_GAME"]
KV = re.compile(r"^\s*\"([^\"]+)\"\s+\"([^\"]*)\"\s*$")
name = None
out = {}
for line in open(src, encoding="utf8", errors="replace"):
    m = KV.match(line)
    if not m:
        continue
    k, v = m.group(1), m.group(2)
    if k == "name":
        name = v
    elif k == "model_player" and name and "/arms/glove_" in v:
        # Mesh BASENAME is what the decompiler writes as <stem>.glb.
        out.setdefault(v.rsplit("/", 1)[-1].removesuffix(".vmdl"), name)
for mesh, n in sorted(out.items()):
    sys.stdout.write(f"{n}\t{mesh}\n")
' 2>/dev/null)
fi
echo "--- Glove keys: ${#GLOVE_KEY[@]} (${!GLOVE_KEY[*]})"

# ---- 3. Rename to cs2-lib model keys -----------------------------------------
if step_if "rename-models"; then

count=0
charms=0
gloves=0
agents=0
while IFS= read -r -d '' f; do
  base="$(basename "$f" .glb)"
  # Path RELATIVE to $RAW, which mirrors the archive — the agent branch below is
  # the only thing that needs more than the basename, and it needs all of it.
  rel="${f#"$RAW"/}"
  key="${MAP[$base]:-}"
  gkey="${GLOVE_KEY[$base]:-}"
  if [[ -n "$key" ]]; then
    cp "$f" "$DEST/$key.glb"
    count=$((count + 1))
  elif [[ -n "$gkey" ]]; then
    # Gloves land TOP LEVEL under their cs2-lib key, exactly like weapons, so
    # modelUrlFor("sporty_gloves") resolves with no client change. The two meshes
    # with no econ item (fullfinger, cloth_collision) simply never match here.
    cp "$f" "$DEST/$gkey.glb"
    gloves=$((gloves + 1))
  elif [[ "$rel" == agents/models/* && "$rel" != agents/models/shared/* && "$base" != *_physics ]]; then
    # Agents keep their ARCHIVE PATH. cs2-lib already gives them
    # `agents/models/tm_leet/tm_leet_variantg` as the model, and modelUrlFor
    # encodes path segments individually — so mirroring the tree here is the
    # whole integration, with no MAP entry and no client change. Their textures
    # still go in the flat copy below: loadGltf parses with an explicit
    # `/models/` base URL, so a subdirectory GLB resolves siblings from the root.
    mkdir -p "$DEST/$(dirname "$rel")"
    cp "$f" "$DEST/$rel"
    agents=$((agents + 1))
  elif [[ "$base" == kc_*_physics ]]; then
    # Collision hulls ship alongside every charm and render as a grey blob if
    # anything ever loaded one. Nothing looks them up, so drop them rather than
    # doubling the charm count on the mount.
    :
  elif [[ "$base" == kc_* ]]; then
    # Charms, TOP LEVEL on purpose. The exporter writes textures as separate
    # files referenced by RELATIVE uri, and the flat copy below drops them all
    # in $DEST — so a charm parked in a subdirectory would look for its textures
    # one level down and render untextured. The kc_ prefix already namespaces
    # them against the weapon keys, and it is exactly the stem the catalog's
    # image gives (kc_missinglink_ava_36bc006a.webp -> kc_missinglink_ava).
    cp "$f" "$DEST/$base.glb"
    charms=$((charms + 1))
  elif [[ "$base" == *knife* || "$base" == *bayonet* || "$base" == *karambit* || "$base" == *daggers* ]]; then
    # Mapped knives now land top-level via MAP; what still falls here is the
    # _physics collision hulls and stattrak_module_knife — none of them render.
    cp "$f" "$DEST/knives/$base.glb"
  else
    cp "$f" "$DEST/extra/$base.glb"
  fi
done < <(find "$RAW" -name '*.glb' -print0)

# The glTF exporter writes base textures as SEPARATE .png files referenced by
# relative URI from each .glb — they must live next to the models or the
# viewer 404s and defaults render flat. Names are content-hashed, so a flat
# copy dedupes shared ones (default_*, sticker_gaps, ...).
find "$RAW" -name '*.png' -exec cp -n {} "$DEST" \; 2>/dev/null || true
# `cp -n` is first-writer-wins and silent, and the namespace is now shared by
# weapons, charms, gloves and 63 agents. That is SAFE by construction — the
# decompiler names textures after the source vtex including its content hash
# (`rif_famas_color_psd_442edc53.png`), so equal names mean equal content — but
# a handful of names carry no hash (`physics_weaponrifle.png`), and those are
# the ones that could quietly differ. Compare sizes and say so if they do:
# cheap, and the alternative symptom is one wrong-textured agent with nothing in
# any log.
find "$RAW" -name '*.png' -printf '%f\t%s\t%p\n' 2>/dev/null | sort | awk -F'\t' '
  { if ($1 == prev_name && $2 != prev_size) print "!! texture name collision with DIFFERENT sizes: " $1 " (" prev_size " vs " $2 ")\n!!   " prev_path "\n!!   " $3; prev_name=$1; prev_size=$2; prev_path=$3 }
' || true

echo "--- Mapped $count weapons, $charms charms, $gloves gloves, $agents agents ($(du -sh "$DEST" | cut -f1) total)"
# The glove keys come from the econ schema, so a zero here means the schema read
# failed rather than that the archive changed — worth saying out loud, since the
# only other symptom is every glove 404ing in the viewer.
(( gloves == 0 )) && echo "!! No gloves mapped — check the GLOVE_KEY table above and that items_game.txt extracted."
(( agents == 0 )) && echo "!! No agents mapped — check the shard filter includes agents/models/."

fi

# ---- 3a1. Pets ----------------------------------------------------------------
if step_if "pet-models"; then
# THE ROUND-START CHICKEN (cs2-lib 9.5.0, item def 4681 "pet"). Five of them, and
# the econ schema has a flat icon for exactly ONE: `econ/pets/chicken_egg`. Def
# 4681 carries no image_inventory at all, and `pet_definitions` gives each pet
# only a pedestal_display_model, which the game renders live:
#
#   "2" { name chicken_chick_01   pedestal_display_model models/chicken/chick.vmdl }
#   "3" { name chicken_catalana_01 pedestal_display_model models/chicken/chicken.vmdl }
#
# cs2-lib still names an icon for every pet (chicken_chick_01_<hash>.webp), and
# for four of the five nothing in pak01 matches it. The model is the only art
# there is, so this step is what gives those pets any picture at all.
#
# The models keep their ARCHIVE PATH, exactly like agents: cs2-lib's modelKey is
# already `models/chicken/chick`, so /models/models/chicken/chick.glb resolves
# through modelUrlFor with no mapping table. Read from the schema rather than
# listed here, so a new breed arrives with the next run.
#
# A STYLE IS A MATERIAL GROUP. The game sets m_materialGroup to the style number
# as a string, and each breed names its groups "default", "1".."N" with N equal
# to cs2-lib's styleCount (13 / 9 / 12 on this build). VRF's glTF export writes
# only the default group, so the others come from the vmdl's DATA block
# (m_materialGroups), each group's vmat DATA (m_textureParams), and the textures
# decoded into models/pets/ -> models/pet-styles.json.
#
# The vmat records are kept close to raw — every texture param by its own name,
# the F_* features, the float/vector params, and the DYNAMIC params as their
# bytecode hex. Those last are how the pet seed reaches the shader: the breeds
# drive g_fHueShift / g_fSaturation / g_vDetailTexCoordOffset from
# `$ChickenHue`, `$ChickenSaturation`, `$ChickenUVOffset` and friends (the chick
# from `$chick_hue`…). How the game derives those attributes from the seed is in
# libclient.so (ChickenPoseGenerator), not in any data file — so they are
# recorded for the day that mapping is known, rather than decoded for nothing.
echo ""
echo "--- Extracting pets…"
PET_RAW="$WORK/raw_pets"
CLI="$CLI" VPK="$VPK" DEST="$DEST" PET_RAW="$PET_RAW" ITEMS_GAME="$ITEMS_GAME" \
  GLB_SOURCE_SPACE="$GLB_SOURCE_SPACE" python3 - <<'PYEOF'
import json, os, re, shutil, struct, subprocess, sys

CLI, VPK, DEST, RAW = (os.environ[k] for k in ("CLI", "VPK", "DEST", "PET_RAW"))
ITEMS_GAME = os.environ.get("ITEMS_GAME", "")
PETS_DIR = os.path.join(DEST, "pets")

def progress(done, total, state="running"):
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        with open(pf) as fh:
            doc = json.load(fh)
        for s in doc.get("steps", []):
            if s["name"] == "pet-models":
                s["state"], s["done"], s["total"] = state, done, total
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

def cli(*args):
    return subprocess.run([CLI, "-i", VPK, *args], capture_output=True, text=True, errors="replace")

# ---- which models: the schema's pet_definitions ------------------------------
KV = re.compile(r'^\s*"([^"]+)"\s+"([^"]*)"\s*$')
INDEX = re.compile(r'^"(\d+)"$')

def pet_definitions(path):
    out, lines = {}, open(path, encoding="utf8", errors="replace").read().splitlines()
    i = 0
    while i < len(lines):
        if lines[i].strip() != '"pet_definitions"':
            i += 1
            continue
        j = i + 1
        while j < len(lines) and lines[j].strip() != "{":
            j += 1
        depth, j, cur = 1, j + 1, None
        while j < len(lines) and depth > 0:
            s = lines[j].strip()
            if s == "{":
                depth += 1
            elif s == "}":
                depth -= 1
                if depth == 1:
                    cur = None
            elif depth == 1 and INDEX.match(s):
                cur = out.setdefault(INDEX.match(s).group(1), {})
            elif depth == 2 and cur is not None and KV.match(lines[j]):
                k, v = KV.match(lines[j]).groups()
                cur[k] = v
            j += 1
        i = j
    return out

defs = pet_definitions(ITEMS_GAME) if ITEMS_GAME and os.path.exists(ITEMS_GAME) else {}
models = []
for _idx, rec in sorted(defs.items(), key=lambda kv: int(kv[0])):
    m = rec.get("pedestal_display_model", "")
    if m.endswith(".vmdl") and m[: -len(".vmdl")] not in models:
        models.append(m[: -len(".vmdl")])
if not models:
    print("!! No pet_definitions in items_game.txt — no pets extracted. Either the schema "
          "read failed or this CS2 build predates pets.")
    sys.exit(0)
print(f"---   {len(models)} pets: {', '.join(os.path.basename(m) for m in models)}")

shutil.rmtree(RAW, ignore_errors=True)
os.makedirs(RAW)
os.makedirs(PETS_DIR, exist_ok=True)

def glb_json(path):
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:4] != b"glTF":
        return None
    clen, ctype = struct.unpack_from("<II", data, 12)
    return json.loads(data[20: 20 + clen]) if ctype == 0x4E4F534A else None

# ---- the meshes ---------------------------------------------------------------
# Same flags as the weapon decompile, and for the same reason: without
# --gltf_export_animations there is no skeleton. Every chicken ships one-frame
# POSE clips — `ref` plus ten `chicken_<part>_min/_max` pairs (hips, legs, neck,
# head, comb front/back, wattle, tail, wing size/width) on one shared 117-joint
# rig — which are the body proportions a seed varies between.
placed = 0
for n, m in enumerate(models, 1):
    progress(n - 1, len(models))
    cli("-o", RAW, "-d", "-f", m + ".vmdl_c", "--gltf_export_format", "glb",
        "--gltf_export_materials", "--gltf_textures_adapt", "--gltf_export_animations")
    src = os.path.join(RAW, m + ".glb")
    if os.path.exists(src):
        subprocess.run(["node", os.environ["GLB_SOURCE_SPACE"], src], check=True)
    doc = glb_json(src) if os.path.exists(src) else None
    if doc is None:
        print(f"!! {m}: no GLB came out of the decompile")
        continue
    out = os.path.join(DEST, m + ".glb")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(src, out)
    placed += 1
    # Flat, next to every other model texture: loadGltf resolves a subdirectory
    # GLB's siblings from /models/, which is what agents already rely on. Only
    # what this GLB names — the decompile also writes the *_physics hull and its
    # placeholder textures, which nothing should ever load. A texture already
    # converted by an earlier run is left alone; model-textures sees the .webp
    # and repoints the GLB without needing the PNG.
    for img in doc.get("images", []) or []:
        uri = img.get("uri") or ""
        if not uri.endswith(".png"):
            continue
        tgt = os.path.join(DEST, uri)
        if os.path.exists(tgt) or os.path.exists(tgt[:-4] + ".webp"):
            continue
        for root, _dirs, files in os.walk(RAW):
            if uri in files:
                shutil.copyfile(os.path.join(root, uri), tgt)
                break

# ---- styles: material groups -> vmats -> textures -----------------------------
def top_level(block, key):
    """The text of one top-level KV3 key (one tab deep) up to the next one."""
    m = re.search(r"\n\t%s = (.*?)(?=\n\t[A-Za-z_]\w* = |\Z)" % key, block, re.S)
    return m.group(1) if m else ""

# ---- the seed: chicken_metadata ------------------------------------------------
# HOW A PET'S SEED BECOMES ITS LOOK lives in the vmdl, as `chicken_metadata` in
# the KV3 document embedded in m_modelInfo.m_keyValueText — none of it is in the
# binary. Recovered by disassembling libclient.so (BuildChickenMatParams,
# CChickenPoseGenerator), and the client reproduces it in petPattern.ts:
#
#   matparams   [{name: "$ChickenHue", value: 1}, …] — `value` INDEXES ten
#               floats drawn from CUniformRandomStream(seed); the float is what
#               the material's `$Chicken*` render attribute is set to.
#   procedural_geometry_poses.characteristics
#               name -> sequence_min / sequence_max: the one-frame delta poses
#               (`chicken_hips_min` …) a body-proportion weight blends between.
#   procedural_geometry_poses.presets.{adult,adolescent}
#               the ORDERED draw list {name, min, max} for a second stream on
#               the same seed — order matters, it is the order of the draws.
#
# Kept close to the source shape; a parse failure drops the pattern, never the
# pet.
KV3_TOK = re.compile(r'\s*(?:(//[^\n]*)|(\w+:"(?:[^"\\]|\\.)*")|("(?:[^"\\]|\\.)*")|([{}\[\]=,])|([^\s{}\[\]=,"]+))')

def kv3_parse(text):
    """Enough KV3 text for a vmdl's key-value document. VRF writes array
    elements with TRAILING commas (`},`) — see the charm parser's trap."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    toks = []
    for t in KV3_TOK.finditer(text):
        if t.group(1):
            continue
        tok = t.group(2) or t.group(3) or t.group(4) or t.group(5)
        if tok:
            toks.append(tok)
    pos = 0

    def val():
        nonlocal pos
        t = toks[pos]
        pos += 1
        if t == "{":
            obj = {}
            while toks[pos] != "}":
                key = toks[pos].strip('"')
                pos += 1
                if toks[pos] == "=":
                    pos += 1
                obj[key] = val()
                if toks[pos] == ",":
                    pos += 1
            pos += 1
            return obj
        if t == "[":
            arr = []
            while toks[pos] != "]":
                arr.append(val())
                if toks[pos] == ",":
                    pos += 1
            pos += 1
            return arr
        if t.startswith('"'):
            return t[1:-1]
        if t in ("null", "true", "false"):
            return {"null": None, "true": True, "false": False}[t]
        try:
            return int(t)
        except ValueError:
            try:
                return float(t)
            except ValueError:
                return t

    return val()

def chicken_metadata(dump, model):
    kvt = re.search(r'm_keyValueText = """\n(.*?)"""', dump, re.S)
    if not kvt:
        return None
    try:
        meta = kv3_parse(kvt.group(1)).get("chicken_metadata")
    except Exception as e:  # a pattern we cannot read is a pet that renders stock
        print(f"!! {model}: chicken_metadata did not parse ({e}) — no pattern for it")
        return None
    if not isinstance(meta, dict):
        return None
    out = {"matparams": {p["name"]: p["value"] for p in meta.get("matparams") or [] if "name" in p}}
    poses = meta.get("procedural_geometry_poses") or {}
    if poses:
        out["characteristics"] = {c["name"]: [c.get("sequence_min"), c.get("sequence_max")]
                                  for c in poses.get("characteristics") or [] if "name" in c}
        out["presets"] = {stage: [[p["name"], p.get("min", 0), p.get("max", 1)] for p in lst]
                          for stage, lst in (poses.get("presets") or {}).items()}
    return out

groups_by_model = {}
meta_by_model = {}
for m in models:
    dump = cli("-f", m + ".vmdl_c", "-b", "DATA").stdout
    meta_by_model[m] = chicken_metadata(dump, m)
    groups = {}
    for name, body in re.findall(r'm_name = "([^"]+)"\s*m_materials =\s*\[(.*?)\]',
                                 top_level(dump, "m_materialGroups"), re.S):
        groups[name] = re.findall(r'resource:"([^"]+\.vmat)"', body)
    if not groups:
        # No alternate looks (the egg, the chick). The default group is then
        # whatever the model references, in the order it lists them — the same
        # materials the GLB carries, recorded so the seed params are not lost.
        refs = re.findall(r"^\s*[0-9A-F]{16}\s+(\S+\.vmat)\s*$", dump, re.M)
        if refs:
            groups["default"] = refs
    groups_by_model[m] = groups

vmats = sorted({v for g in groups_by_model.values() for mats in g.values() for v in mats})
FEATURES_DROP = {"F_DO_NOT_CAST_SHADOWS"}

def parse_vmat(block):
    rec = {"shader": (re.search(r'm_shaderName = "([^"]+?)(?:\.vfx)?"', block) or [None, None])[1]}
    rec["features"] = sorted(
        k for k, v in re.findall(r'm_name = "(F_\w+)"\s*m_nValue = (-?\d+)', top_level(block, "m_intParams"))
        if v != "0" and k not in FEATURES_DROP)
    rec["textures"] = dict(re.findall(r'm_name = "(g_t\w+)"\s*m_pValue = resource:"([^"]+)"',
                                      top_level(block, "m_textureParams")))
    rec["floats"] = {k: float(v) for k, v in re.findall(
        r'm_name = "(\w+)"\s*m_flValue = (-?[\d.]+(?:e-?\d+)?)', top_level(block, "m_floatParams"))}
    rec["vectors"] = {k: [float(x) for x in v.split(",")] for k, v in re.findall(
        r'm_name = "(\w+)"\s*m_value = \[ ([^\]]+) \]', top_level(block, "m_vectorParams"))}
    # `m_value =\s*#\[` — VRF prints a short blob inline and WRAPS a long one onto
    # its own line, so a same-line pattern silently drops exactly the complex
    # expressions (the trap that hid 45 charms; see charm-shading.json).
    rec["dynamic"] = {k: " ".join(v.split()) for k, v in re.findall(
        r'm_name = "(\w+)"\s*m_value =\s*#\[([0-9A-Fa-f\s]+)\]', top_level(block, "m_dynamicParams"))}
    rec["attributes"] = re.findall(r'"(\$\w+)"', top_level(block, "m_renderAttributesUsed"))
    return rec

materials, dumped = {}, set()
for d in sorted({os.path.dirname(v) for v in vmats}):
    dump = cli("-f", d + "/", "-e", "vmat_c", "-b", "DATA").stdout
    for block in re.split(r"\n(?=\[\d+/\d+\] )", dump):
        named = re.search(r'm_materialName = "([^"]+)"', block)
        if named and named.group(1) in vmats:
            materials[named.group(1)] = parse_vmat(block)
missing = [v for v in vmats if v not in materials]
if missing:
    print(f"!! {len(missing)} pet material(s) not found in the archive: {', '.join(missing[:5])}")

# Every texture any of them binds. A COLOUR map ships an alpha channel that is
# zero across opaque styles (VRF's own GLB export drops it), and a zero-alpha
# texel is exactly what a browser's premultiplied decode throws the RGB of. So
# alpha goes, UNLESS the material alpha-tests (the chick's fur cards do) or the
# same file is bound somewhere else as data.
uses = {}
for rec in materials.values():
    keep_alpha = bool({"F_ALPHA_TEST", "F_TRANSLUCENT"} & set(rec["features"]))
    for param, tex in rec["textures"].items():
        uses.setdefault(tex, set()).add("color" if param == "g_tColor" and not keep_alpha else "data")

have_cwebp = shutil.which("cwebp") is not None
if not have_cwebp:
    print("!!  `cwebp` not found — pet style textures stay PNG (see model-textures for why "
          "there is no ImageMagick fallback).", file=sys.stderr)
TEX_RAW = os.path.join(RAW, "tex")
os.makedirs(TEX_RAW, exist_ok=True)
by_dir = {}
for tex in uses:
    by_dir.setdefault(os.path.dirname(tex), []).append(tex)
for d, texs in sorted(by_dir.items()):
    # A whole folder is one archive pass; a stray default from materials/default/
    # is not worth decoding that folder for.
    if len(texs) >= 4:
        cli("-o", TEX_RAW, "-d", "-f", d + "/", "-e", "vtex_c")
    else:
        for t in texs:
            cli("-o", TEX_RAW, "-d", "-f", t + "_c")

out_name, failed = {}, []
total = len(models) + len(uses)
for n, tex in enumerate(sorted(uses), 1):
    progress(len(models) + n, total)
    stem = os.path.basename(tex)[: -len(".vtex")] if tex.endswith(".vtex") else os.path.basename(tex)
    src = os.path.join(TEX_RAW, tex[: -len(".vtex")] + ".png") if tex.endswith(".vtex") else None
    if not src or not os.path.exists(src):
        failed.append(tex)
        continue
    if not have_cwebp:
        rel = f"pets/{stem}.png"
        shutil.copyfile(src, os.path.join(DEST, rel))
        out_name[tex] = rel
        continue
    rel = f"pets/{stem}.webp"
    dst = os.path.join(DEST, rel)
    if not os.path.exists(dst):
        # -exact for the same reason as model-textures: these are data, and
        # libwebp may otherwise rewrite the RGB under transparent texels.
        args = ["cwebp", "-exact", "-lossless", "-q", "100"]
        if uses[tex] == {"color"}:
            args.append("-noalpha")
        try:
            subprocess.run(args + [src, "-o", dst + ".tmp"], check=True, capture_output=True)
            os.replace(dst + ".tmp", dst)
        except Exception:
            failed.append(tex)
            continue
    out_name[tex] = rel
if failed:
    print(f"!! {len(failed)} pet texture(s) did not decode (not PNG, or not in the archive): "
          f"{', '.join(os.path.basename(t) for t in failed[:6])}")

# The SWATCH: each colour map's four dominant colours, so the craft panel can
# show a coat without downloading a 1024² texture per style. ImageMagick's
# quantiser is plenty for a 30px circle and ships in every image we run in.
HIST = re.compile(r"^\s*(\d+):.*?(#[0-9A-Fa-f]{6})", re.M)
def palette(rel):
    if not rel or not shutil.which("convert"):
        return []
    out = subprocess.run(["convert", os.path.join(DEST, rel), "-alpha", "off", "-resize", "96x96", "+dither",
                          "-colors", "4", "-format", "%c", "histogram:info:-"],
                         capture_output=True, text=True).stdout
    found = [(int(n), c.lower()) for n, c in HIST.findall(out)]
    total = sum(n for n, _ in found) or 1
    return [{"c": c, "w": round(n / total, 3)} for n, c in sorted(found, reverse=True)]

stem_of = lambda v: os.path.basename(v)[: -len(".vmat")]
for rec in materials.values():
    rec["palette"] = palette(out_name.get(rec["textures"].get("g_tColor")))
doc = {
    "models": {m: {"groups": {g: [stem_of(v) for v in mats] for g, mats in groups.items()},
                   **({"seed": meta_by_model[m]} if meta_by_model.get(m) else {})}
               for m, groups in groups_by_model.items()},
    "materials": {stem_of(v): {**rec, "textures": {p: out_name.get(t) for p, t in rec["textures"].items()}}
                  for v, rec in materials.items()},
}
with open(os.path.join(DEST, "pet-styles.json.tmp"), "w") as fh:
    json.dump(doc, fh, indent=1, sort_keys=True)
os.replace(os.path.join(DEST, "pet-styles.json.tmp"), os.path.join(DEST, "pet-styles.json"))

styles = {os.path.basename(m): len([g for g in groups if g != "default"]) for m, groups in groups_by_model.items()}
print(f"---   placed {placed}/{len(models)} pet models; styles {styles}; "
      f"{len(materials)} materials, {len(out_name)}/{len(uses)} textures -> models/pets/; "
      f"seed tables for {sum(1 for v in meta_by_model.values() if v)}")
progress(total, total)
PYEOF

# The pets' own animation clips — idle, tricks, the inventory showcases. Not
# fatal: a pet without them still renders, at bind. See the script's header.
if node "$(dirname "$0")/extract-pet-anims.mjs" --cli "$CLI" --vpk "$VPK" --out "$DEST/pets/anims" 2>&1 | tail -5; then
  :
else
  echo "!! Pet clip extraction failed — pets will stand still on this instance."
fi

fi

# ---- 3a1b. LCrew fork: weapon cases — the models, their clips, the sounds -----
if step_if "case-assets"; then
# WHAT THE CASE OPENING IS MADE OF (src/components/CaseOpening.vue). CS2 shows a
# case as its own 3D model, opens its lid, runs the item reel to a ticking
# sound and plays a reveal sting by rarity. All of it comes from pak01:
#
#   models    items_game.txt `model_player` of every item whose prefab names
#             weapon_case, e.g. crate_community_35 (Fever) ->
#             models/props/crates/csgo_drop_crate_community_35.vmdl. Placed under
#             their ARCHIVE PATH like the pets, so modelUrlFor resolves them
#             as-is. A case with no model_player (eSports 2013, Winter 2013,
#             Summer 2014) has none in the game either: CS2 shows its picture.
#             The two shared animation models (csgo_/cs2_drop_crate_anims) come
#             along in case a case's own export carries no clips.
#   clips     Kept, graph clips included (GLB_KEEP_GRAPH_CLIPS): CS2 opens the
#             lid by setting the case's animgraph bool `open`, and which clip
#             name that ends up as in a glTF is not known until an export shows
#             it. models/cases.json lists every model's clips, before and after
#             glb-source-space, so the page can pick one and a person can see
#             what there was.
#   sounds    The `UIPanorama.container_weapon_*` and reveal events of
#             soundevents/game_sounds_ui.vsndevts -> /anims/sfx/ui/case/. /anims,
#             not /music, because music-audio replaces /music wholesale.
#
# Additive: nothing here is read by anything but the case opening, and nothing
# outside it is touched, so it needs no EXTRACT_VERSION bump (which the shared
# mount could not take anyway — see the version's comment). Re-run on its own:
#   ./scripts/dev-backend.sh step case-assets,model-textures
echo ""
echo "--- Extracting weapon cases and their opening sounds…"
CLI="$CLI" VPK="$VPK" DEST="$DEST" ITEMS_GAME="$ITEMS_GAME" VPK_LIST="$VPK_LIST" \
  CASE_RAW="$WORK/raw_cases" SFX_DEST="${OUT_DIR:-$WORK}/anims/sfx/ui/case" \
  GLB_SOURCE_SPACE="$GLB_SOURCE_SPACE" python3 - <<'PYEOF'
import glob, json, os, re, shutil, struct, subprocess

CLI, VPK, DEST, RAW, SFX = (os.environ[k] for k in ("CLI", "VPK", "DEST", "CASE_RAW", "SFX_DEST"))
ITEMS_GAME = os.environ.get("ITEMS_GAME", "")
VPK_LIST = os.environ.get("VPK_LIST", "")
GLB_SOURCE_SPACE = os.environ["GLB_SOURCE_SPACE"]

def progress(done, total, state="running"):
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        with open(pf) as fh:
            doc = json.load(fh)
        for s in doc.get("steps", []):
            if s["name"] == "case-assets":
                s["state"], s["done"], s["total"] = state, done, total
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

def cli(*args):
    return subprocess.run([CLI, "-i", VPK, *args], capture_output=True, text=True, errors="replace")

def glb_json(path):
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:4] != b"glTF":
        return None
    clen, ctype = struct.unpack_from("<II", data, 12)
    return json.loads(data[20: 20 + clen]) if ctype == 0x4E4F534A else None

def clip_names(doc):
    return [a.get("name") or "" for a in (doc or {}).get("animations", []) or []]

# ---- which models: every weapon_case item's model_player ----------------------
# A whole-file KeyValues read (tokens, nested dicts, repeated keys merged): the
# case entries sit three levels down in "items", and the line-by-line readers
# the steps above use are each written for one flat block.
TOKEN = re.compile(r'"((?:[^"\\]|\\.)*)"|([{}])')

def parse_kv(text):
    stack, cur, key = [], {}, None
    for m in TOKEN.finditer(text):
        s, brace = m.group(1), m.group(2)
        if brace == "{":
            child = {}
            if key is not None:
                prev = cur.get(key)
                cur[key] = prev if isinstance(prev, dict) else child
            stack.append(cur)
            cur, key = (cur[key] if key is not None else child), None
        elif brace == "}":
            cur, key = (stack.pop() if stack else cur), None
        elif key is None:
            key = s
        else:
            cur[key], key = s, None
    return cur

cases = {}
rare_images = {}
if ITEMS_GAME and os.path.exists(ITEMS_GAME):
    root = parse_kv(open(ITEMS_GAME, encoding="utf8", errors="replace").read())
    game = root.get("items_game") or root
    items = game.get("items") or {}
    prefabs = game.get("prefabs") or {}

    def inherited(it, key, depth=0):
        """A key from the item or, failing that, its prefab chain."""
        if key in it or depth > 8:
            return it.get(key)
        for name in (it.get("prefab") or "").split():
            hit = inherited(prefabs.get(name) or {}, key, depth + 1)
            if hit:
                return hit
        return None

    for idx, it in items.items():
        if not isinstance(it, dict) or not idx.isdigit():
            continue
        # The "★ Rare Special Item" card: the case's own `image_unusual_item`,
        # or weapon_case_base's econ/weapon_cases/default_rare_item.
        if "weapon_case" in (it.get("prefab") or "") and "weapon_case_key" not in (it.get("prefab") or ""):
            img = inherited(it, "image_unusual_item")
            if img:
                rare_images[idx] = img
        mp = it.get("model_player", "")
        # Souvenir packages are crates too, but the Cases screen lists weapon cases only.
        prefab = it.get("prefab", "")
        if "weapon_case" in prefab and "souvenirpkg" not in prefab and mp.startswith("models/props/crates/") and mp.endswith(".vmdl"):
            cases[idx] = mp[: -len(".vmdl")]
if not cases:
    print("!! No weapon_case models in items_game.txt — cases open on their pictures only.")

listed = set()
if VPK_LIST and os.path.exists(VPK_LIST):
    listed = set(open(VPK_LIST, encoding="utf8", errors="replace").read().split())
def in_archive(m):
    return not listed or (m + ".vmdl_c") in listed

models = sorted({m for m in cases.values() if in_archive(m)})
for anims in ("models/props/crates/csgo_drop_crate_anims", "models/props/crates/cs2_drop_crate_anims"):
    if in_archive(anims) and anims not in models:
        models.append(anims)
missing = sorted({m for m in cases.values() if not in_archive(m)})
print(f"---   {len(cases)} cases name a model; {len(models)} models to export"
      + (f"; {len(missing)} not in the archive, e.g. {missing[:3]}" if missing else ""))

shutil.rmtree(RAW, ignore_errors=True)
os.makedirs(RAW)
FLAGS = ("--gltf_export_format", "glb", "--gltf_export_materials", "--gltf_textures_adapt", "--gltf_export_animations")

def to_source_space(path, keep_graph):
    env = dict(os.environ, GLB_KEEP_GRAPH_CLIPS="1" if keep_graph else "0")
    r = subprocess.run(["node", GLB_SOURCE_SPACE, path], capture_output=True, text=True, env=env)
    return r.returncode == 0, (r.stderr or r.stdout).strip().splitlines()[-1:] if r.returncode else []

report = {}
placed = 0
for n, m in enumerate(models, 1):
    progress(n - 1, len(models))
    cli("-o", RAW, "-d", "-f", m + ".vmdl_c", *FLAGS)
    src = os.path.join(RAW, m + ".glb")
    raw_doc = glb_json(src) if os.path.exists(src) else None
    if raw_doc is None:
        print(f"!! {m}: no GLB came out of the decompile")
        continue
    raw_clips = clip_names(raw_doc)
    ok, err = to_source_space(src, keep_graph=True)
    if not ok:
        # Graph clips can drag secondary skeletons in, which glb-source-space
        # refuses. The model's own sequences (names without "/") never do.
        own = [c for c in raw_clips if c and "/" not in c]
        print(f"!! {m}: kept graph clips refused ({err}); re-exporting its own {len(own)} clips")
        cli("-o", RAW, "-d", "-f", m + ".vmdl_c", *FLAGS, *(("--gltf_animation_list", ",".join(own)) if own else ()))
        ok, err = to_source_space(src, keep_graph=False)
        if not ok:
            print(f"!! {m}: still refused ({err}) — skipped")
            continue
    doc = glb_json(src)
    out = os.path.join(DEST, m + ".glb")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(src, out)
    placed += 1
    # Flat, next to every other model texture, exactly as the pets do it.
    for img in (doc or {}).get("images", []) or []:
        uri = img.get("uri") or ""
        if not uri.endswith(".png"):
            continue
        tgt = os.path.join(DEST, uri)
        if os.path.exists(tgt) or os.path.exists(tgt[:-4] + ".webp"):
            continue
        for rt, _dirs, files in os.walk(RAW):
            if uri in files:
                shutil.copyfile(os.path.join(rt, uri), tgt)
                break
    report[m] = {"clips": clip_names(doc), "rawClips": raw_clips, "nodes": len((doc or {}).get("nodes", []) or []),
                 "materials": [mt.get("name") or "" for mt in (doc or {}).get("materials", []) or []]}
    print(f"---   {os.path.basename(m)}: {len(report[m]['clips'])} clips {report[m]['clips'][:6]}")

# ---- sounds ---------------------------------------------------------------------
# One CLI run with exact paths (`-f a,b,c` and no `-e`), as music-audio does. The
# container is the codec's choice, so each is found by stem.
SOUNDS = {
    "tick": "sounds/ui/csgo_ui_crate_item_scroll",
    "unlock": "sounds/ui/panorama/case_unlock_01",
    "drop": "sounds/ui/panorama/case_drop_01",
    "reveal_rare": "sounds/ui/panorama/case_reveal_rare_01",
    "reveal_mythical": "sounds/ui/panorama/case_reveal_mythical_01",
    "reveal_legendary": "sounds/ui/panorama/case_reveal_legendary_01",
    "reveal_ancient": "sounds/ui/panorama/case_reveal_ancient_01",
    "inspect_weapon": "sounds/ui/panorama/inspect_weapon_01",
    "inspect_knife": "sounds/ui/panorama/item_showcase_knife_01",
    "inspect_gloves": "sounds/ui/panorama/item_showcase_sticker_01",
}
snd_raw = os.path.join(RAW, "_sounds")
os.makedirs(snd_raw, exist_ok=True)
os.makedirs(SFX, exist_ok=True)
subprocess.run([CLI, "-i", VPK, "-o", snd_raw, "-d", "-f", ",".join(p + ".vsnd_c" for p in SOUNDS.values())],
               capture_output=True)
sounds = {}
AUDIO = (".wav", ".mp3", ".ogg", ".flac")
for key, p in SOUNDS.items():
    # Audio only: some events decode to a .vsnd definition beside the audio, and
    # a plain sorted glob picked it first (the reel's tick, on the first run).
    found = glob.glob(glob.escape(os.path.join(snd_raw, p)) + ".*")
    hit = next(iter(sorted((f for f in found if f.lower().endswith(AUDIO)), key=lambda f: AUDIO.index(os.path.splitext(f)[1].lower()))), None)
    if hit is None:
        print(f"!! sound {key}: {p} did not decode")
        continue
    name = os.path.basename(p) + os.path.splitext(hit)[1].lower()
    shutil.move(hit, os.path.join(SFX, name))
    sounds[key] = "anims/sfx/ui/case/" + name

# ---- the rare special item card ---------------------------------------------------
# panorama/images/<path>_png.vtex_c -> models/cases/<name>.png. Its own folder,
# where model-textures never looks (it converts only what a GLB names).
RARE_DIR = os.path.join(DEST, "cases")
os.makedirs(RARE_DIR, exist_ok=True)
wanted_imgs = sorted(set(rare_images.values()))
img_raw = os.path.join(RAW, "_images")
os.makedirs(img_raw, exist_ok=True)
if wanted_imgs:
    subprocess.run([CLI, "-i", VPK, "-o", img_raw, "-d", "-f",
                    ",".join(f"panorama/images/{p}_png.vtex_c" for p in wanted_imgs)], capture_output=True)
rare_files = {}
for p in wanted_imgs:
    hit = next(iter(sorted(glob.glob(glob.escape(os.path.join(img_raw, "panorama", "images", p + "_png")) + ".*"))), None)
    if hit is None:
        print(f"!! rare item image {p} did not decode")
        continue
    name = os.path.basename(p) + os.path.splitext(hit)[1].lower()
    shutil.move(hit, os.path.join(RARE_DIR, name))
    rare_files[p] = "models/cases/" + name

# ---- the case's emblem and side art -------------------------------------------------
# The glTF export puts the case body's yellow on every material, the emblem
# (`<case>_decal`) and side art (`<case>_side`) included: their own colour sits
# in a decal texture the exporter doesn't map. Those are named after the
# material — csgo_drop_crate_community_27_decal_psd_fe3c8d4f.vtex_c,
# ..._side_decal_psd_9f627acd.vtex_c — so they are found by name and decoded
# next to the rare item cards; the page lays them on the matching material.
decal_src = {}
for m, info in report.items():
    for mat in info.get("materials", []):
        if not mat or not (mat.endswith("_decal") or mat.endswith("_side")):
            continue
        pre = "/" + mat + "_"
        hit = sorted(x for x in listed if x.endswith(".vtex_c") and pre in x and "_psd_" in x and "_vmat_g_t" not in x)
        if hit:
            decal_src.setdefault(m, {})[mat] = hit[0][: -len(".vtex_c")]
decal_raw = os.path.join(RAW, "_decals")
os.makedirs(decal_raw, exist_ok=True)
all_decals = sorted({p for d in decal_src.values() for p in d.values()})
for i in range(0, len(all_decals), 40):
    subprocess.run([CLI, "-i", VPK, "-o", decal_raw, "-d", "-f", ",".join(p + ".vtex_c" for p in all_decals[i:i + 40])],
                   capture_output=True)
decal_files = {}
for p in all_decals:
    hit = next(iter(sorted(glob.glob(glob.escape(os.path.join(decal_raw, p)) + ".*"))), None)
    if hit is None:
        continue
    name = os.path.basename(p) + os.path.splitext(hit)[1].lower()
    shutil.move(hit, os.path.join(RARE_DIR, name))
    decal_files[p] = "models/cases/" + name
decals = {m: {mat: decal_files[p] for mat, p in d.items() if p in decal_files} for m, d in decal_src.items()}
decals = {m: d for m, d in decals.items() if d}
print(f"---   decals: {sum(len(d) for d in decals.values())} textures for {len(decals)} models")

manifest = {
    "version": 1,
    "cases": {d: m for d, m in sorted(cases.items(), key=lambda kv: int(kv[0])) if m in report},
    "models": report,
    "anims": [m for m in models if m.endswith("_anims") and m in report],
    "sounds": sounds,
    # Every weapon case's ★ card, by definition index — with or without a model.
    "rareItems": {d: rare_files[p] for d, p in sorted(rare_images.items(), key=lambda kv: int(kv[0])) if p in rare_files},
    # model -> material name -> its decal texture (the emblem, the side art).
    "decals": decals,
}
os.makedirs(DEST, exist_ok=True)
with open(os.path.join(DEST, "cases.json"), "w") as fh:
    json.dump(manifest, fh, indent=1)
shutil.rmtree(RAW, ignore_errors=True)
progress(len(models), len(models), "done")
print(f"--- Cases: {placed}/{len(models)} models, {len(sounds)}/{len(SOUNDS)} sounds, "
      f"{len(rare_files)}/{len(wanted_imgs)} rare item cards -> {DEST}/cases.json")
PYEOF

fi

# ---- 3a1d. LCrew fork: the weather textures CS2's weapon shader reads --------
if step_if "weather-assets"; then
# csgo_weapon.vfx has rain and frost in it (g_flRainExposureToSkyWetness /
# g_flRainExposureLocalTimer, g_vFrostState / g_vFrostHeatPosOsAndAmount —
# SteamTracking/GameTracking-CS2 game/csgo/shaders_vulkan_dir/shaders/vfx/
# csgo_weapon.slang). The textures those passes sample are engine-global, bound
# per view rather than by any material, so no other step ever decodes them:
# materials/dev/water_droplets, frost, snow_sparkle, rain_ripples. Small, and
# kept lossless (they are data — normals, phases, masks — not colour), so they
# go to models/weather/, where model-textures doesn't convert anything.
echo ""
echo "--- Extracting the weather textures…"
CLI="$CLI" VPK="$VPK" DEST="$DEST" WEATHER_RAW="$WORK/raw_weather" python3 - <<'PYEOF'
import glob, json, os, shutil, subprocess
CLI, VPK, DEST, RAW = (os.environ[k] for k in ("CLI", "VPK", "DEST", "WEATHER_RAW"))
NAMES = ["water_droplets", "frost", "snow_sparkle", "rain_ripples"]
out_dir = os.path.join(DEST, "weather")
os.makedirs(out_dir, exist_ok=True)
shutil.rmtree(RAW, ignore_errors=True)
os.makedirs(RAW)
first = subprocess.run([CLI, "-i", VPK, "-o", RAW, "-d", "-f", ",".join(f"materials/dev/{n}.vtex_c" for n in NAMES)],
                       capture_output=True, text=True, errors="replace")
manifest = {}
def decoded(n):
    # Any name the CLI chose for it: frost.png, frost.exr, frost_0.png, ...
    stem = os.path.join(RAW, "materials", "dev", n)
    hits = sorted(h for h in glob.glob(glob.escape(stem) + "*") if not h.endswith(".vtex_c"))
    return hits[0] if hits else None
for n in NAMES:
    hit = decoded(n)
    if hit is None:
        # The other route: --vpk_filepath (what reads the entity lumps).
        retry = subprocess.run([CLI, "-i", VPK, "--vpk_filepath", f"materials/dev/{n}.vtex_c", "-o", RAW, "-d"],
                               capture_output=True, text=True, errors="replace")
        hit = decoded(n)
        if hit is None:
            seen = sorted(os.path.relpath(p, RAW) for p in glob.glob(os.path.join(RAW, "**", "*"), recursive=True))[:40]
            manifest[n + "_error"] = ("first: " + (first.stdout + first.stderr)[-1500:] + "\nretry: " + (retry.stdout + retry.stderr)[-1500:]
                                      + "\nfiles: " + ", ".join(seen))
            print(f"!! weather texture {n} did not decode: {(retry.stdout + retry.stderr).strip()[-300:]}")
            info = subprocess.run([CLI, "-i", VPK, "-f", f"materials/dev/{n}.vtex_c", "-b", "DATA"],
                                  capture_output=True, text=True, errors="replace").stdout
            manifest[n + "_info"] = info[:4000]
            continue
    name = n + os.path.splitext(hit)[1].lower()
    shutil.move(hit, os.path.join(out_dir, name))
    manifest[n] = "models/weather/" + name
    # Its own description too (format, size, flags) — what a port needs to read it right.
    info = subprocess.run([CLI, "-i", VPK, "-f", f"materials/dev/{n}.vtex_c", "-b", "DATA"],
                          capture_output=True, text=True, errors="replace").stdout
    manifest[n + "_info"] = info[:4000]
json.dump(manifest, open(os.path.join(DEST, "weather.json"), "w"), indent=1)
shutil.rmtree(RAW, ignore_errors=True)
print(f"--- Weather textures: {sum(1 for k in manifest if not k.endswith('_info'))}/{len(NAMES)} -> {out_dir}")
PYEOF

fi

# ---- 3a1b2. LCrew fork: CS2's own map screenshots, for the picture sceneries ----
if step_if "scenery-shots"; then
# THE PICTURE SCENERIES (src/viewerEnvironments.ts) stand a still picture of a
# map behind the item. Where the map has an inspect scene, the picture is
# rendered from it (vanity-scenes, then a viewer shot on a developer's
# machine). A map without one (or a build without it: Cobblestone came back
# to CS2 on 2026-11-17 as a winter map) has the game's own pictures instead: the
# play menu's map screenshots, panorama/images/map_icons/screenshots/<res>/
# <map>*.vtex_c in pak01. This decodes those for the maps asked for (the
# largest size each has) to models/scenery/shots/, and lists what else the
# archive has under those names, so the next picture is a choice, not a guess.
# It also lists the archive's frost textures: weather-assets looks for
# materials/dev/frost and that is not where CS2 keeps it.
#
# A developer's step, so it runs only when asked for by name: its pictures are
# picked from and shipped in the bundle, never read by the viewer here.
if [[ ",${ONLY_STEPS:-}," != *",scenery-shots,"* ]]; then
  echo "--- [scenery-shots] developer step, skipped in a full run (run it on its own)"
else
echo ""
echo "--- Extracting CS2's map screenshots for the sceneries…"
CLI="$CLI" VPK="$VPK" CS2_DIR="$CS2_DIR" DEST="$DEST" VPK_LIST="$VPK_LIST" SHOTS_RAW="$WORK/raw_shots" \
  SCENERY_SHOT_MAPS="${SCENERY_SHOT_MAPS:-cbble,italy,ancient}" python3 - <<'PYEOF'
import collections, glob, json, os, re, shutil, subprocess
CLI, VPK, CS2_DIR, DEST, LIST, RAW = (os.environ[k] for k in ("CLI", "VPK", "CS2_DIR", "DEST", "VPK_LIST", "SHOTS_RAW"))
WANT = [m.strip().lower() for m in os.environ["SCENERY_SHOT_MAPS"].split(",") if m.strip()]
paths = open(LIST, encoding="utf8", errors="replace").read().split() if os.path.exists(LIST) else []
if not paths:
    listing = subprocess.run([CLI, "-i", VPK, "--vpk_dir"], capture_output=True, text=True, errors="replace").stdout
    paths = [l.split()[0] for l in listing.splitlines() if l.split() and "/" in l.split()[0]]

SHOT_DIR = "panorama/images/map_icons/screenshots/"
screens = [p for p in paths if p.startswith(SHOT_DIR) and p.endswith(".vtex_c")]
def res(p):
    m = re.search(r"/(\d+)p/", p)
    return int(m.group(1)) if m else 0
picked = {}
for want in WANT:
    mine = [p for p in screens if want in os.path.basename(p).lower()]
    if mine:
        best = max(res(p) for p in mine)
        picked[want] = [p for p in mine if res(p) == best]

out_dir = os.path.join(DEST, "scenery", "shots")
os.makedirs(out_dir, exist_ok=True)
# Last run's pictures, by name (never a wildcard delete of a directory).
for old in glob.glob(os.path.join(out_dir, "*.png")) + glob.glob(os.path.join(out_dir, "*.jpg")):
    os.remove(old)
shutil.rmtree(RAW, ignore_errors=True)
os.makedirs(RAW)
todo = [p for ps in picked.values() for p in ps]
errors = []
for i in range(0, len(todo), 30):
    r = subprocess.run([CLI, "-i", VPK, "-o", RAW, "-d", "-f", ",".join(todo[i:i + 30])], capture_output=True, text=True, errors="replace")
    if r.returncode != 0:
        errors.append((r.stdout + r.stderr)[-1500:])
shots = {}
for want, ps in picked.items():
    for p in ps:
        stem = os.path.join(RAW, p[: -len(".vtex_c")])
        hits = sorted(h for h in glob.glob(glob.escape(stem) + "*") if not re.search(r"\.vtex(_c)?$", h))
        if not hits:
            errors.append(f"{p}: nothing decoded")
            continue
        name = re.sub(r"_(png|jpg|tga|psd)$", "", os.path.basename(p)[: -len(".vtex_c")]) + os.path.splitext(hits[0])[1].lower()
        shutil.move(hits[0], os.path.join(out_dir, name))
        shots.setdefault(want, []).append("models/scenery/shots/" + name)
shutil.rmtree(RAW, ignore_errors=True)

seen = {w: [p for p in paths if w in p.lower() and not p.startswith(("models/", "materials/models/"))][:150] for w in WANT}
frost = [p for p in paths if "frost" in p.lower() and p.endswith(".vtex_c")][:120]
cbble_maps = sorted(os.path.basename(p) for p in glob.glob(os.path.join(CS2_DIR, "game", "csgo", "maps", "*cbble*")))
manifest = {
    "shots": shots,
    "screenshotDirs": dict(collections.Counter(os.path.dirname(p)[len(SHOT_DIR):] or "." for p in screens)),
    "seen": seen,
    "frostTextures": frost,
    "cbbleMapPackages": cbble_maps,
    "errors": errors,
}
json.dump(manifest, open(os.path.join(DEST, "scenery", "shots.json"), "w"), indent=1)
n = sum(len(v) for v in shots.values())
print(f"--- Scenery shots: {n} pictures -> {out_dir} (" + ", ".join(f"{w} {len(shots.get(w, []))}" for w in WANT) + ")")
print(f"---   Cobblestone here: map packages {cbble_maps or 'none'}; {len(seen.get('cbble', []))} archive files name it")
print(f"---   frost textures in the archive: {len(frost)}" + (f" (first: {', '.join(frost[:4])})" if frost else ""))
for e in errors[:5]:
    print(f"!! scenery-shots: {e.strip()[-300:]}")
PYEOF
fi
fi

# ---- 3a1c. LCrew fork: TRIAL — a CS2 inspect scene ("vanity" map) as 3D ---------
if step_if "vanity-scenes"; then
# THE SCENERY behind an inspected item and an opening case: small maps of their
# own (inspect.js _GetBackGroundMap: ui_inspect_bkgnd_map + "_vanity" — dust2,
# mirage, inferno, nuke, ancient, ...), each its own package at
# game/csgo/maps/<name>.vpk, lit by entities (Nuke by a spotlight, "main_light").
#
# A TRIAL, so it runs only when asked for by name and never in a full run:
#   ./scripts/dev-backend.sh step vanity-scenes,model-textures
# or, from the panel, ⚙ → 3D Models → 3D sceneries: tick the maps, then
# "Extract selected scenes" (LCrew fork, backend/src/vanityScenes.ts) — the
# backend runs this step and model-textures with VANITY_MAPS = the pick.
# It exports each map's world to glTF where the CLI can, puts it at
# models/scenes/<map>.glb (textures flat beside every other model's), and writes
# models/scenes/<map>.json: how big it is, what is in it, the decompiled
# entity lump (cameras, the item spot, lights) and the CLI's own output when the
# export fails. That report is what decides whether scenes are worth doing.
if [[ ",${ONLY_STEPS:-}," != *",vanity-scenes,"* ]]; then
  echo "--- [vanity-scenes] trial step, skipped in a full run (run it on its own)"
else
echo ""
echo "--- TRIAL: exporting inspect scenes…"
CLI="$CLI" CS2_DIR="$CS2_DIR" VPK="$VPK" DEST="$DEST" SCENE_RAW="$WORK/raw_scenes" \
  VANITY_MAPS="${VANITY_MAPS:-de_ancient_night_vanity,warehouse_vanity,cs_italy_vanity,*cbble*vanity,*cobble*vanity}" \
  VANITY_MAX_MB="${VANITY_MAX_MB:-6144}" GLB_SOURCE_SPACE="$GLB_SOURCE_SPACE" python3 - <<'PYEOF'
# WHICH MAPS. Names, or fnmatch patterns matched against the vanity packages
# this install has (the Cobblestone scene's exact name is not in any file we
# track; `*cbble*vanity` finds it, and every vanity package here is printed). de_ancient_night_vanity: "Ancient (Night)" (VanityMapName_
# de_ancient_night), the viewer's test place for CS2's rain on weapons — and,
# with cs_italy_vanity, the 3D source of a picture scenery (the viewer's
# developer "· 3D" presets; the picture is shot from them).
# warehouse_vanity: the scene behind an opening CASE for most players — CS2
# draws the case in whatever ui_inspect_bkgnd_map names (+ "_vanity"), and
# that defaults to "warehouse" (DumpSource2/convars.txt); _InitCaseScene has no
# map of its own. A scene no longer listed is removed, with the textures no
# other model on the mount uses (the Nuke trial's went this way).
#
# MEMORY-CAPPED. The first run exported the whole map with its textures in one
# CLI process and the box ran out of memory (exit 137, 2026-12-04). So: the
# cheap facts first and the report written after every phase, then the world
# with materials, then without (shape only) as the fallback — each under a
# watchdog that stops the CLI at a third of what the box has free (at most
# VANITY_MAX_MB, 6 GB) and records how far it got, instead of letting it take
# the machine down. The CLI is .NET: it runs with workstation GC, memory
# conservation and a heap limit under that budget, so it collects instead of
# growing (warehouse_vanity's textured export hit the old 4 GB cap at 8.5 s).
#
# WHAT A CUT IS LIT AND DRESSED WITH (scene_sources, below), all of it decoded
# into the work folder and handed to scene-lite — nothing of it is published:
#   - CS2's BAKED LIGHTING: the map package's own maps/<map>/lightmaps/*.vtex_c
#     (irradiance, its direction bands, the shadow channels) and the world's
#     lightmap UV scale. Without them scene-lite computes a lighting from the
#     scene's geometry (scripts/scene-light.mjs) — the cut is lit either way.
#   - THE SKY: the env_sky entity's material, from pak01.
#   - THE LAYERS THE EXPORT LEAVES OUT, from pak01: a blend material's second
#     colour, a window's frame, mask and room, a pane's dust and tint.
# VANITY_SOURCES=0 skips all three. VANITY_REUSE_EXPORT=1 keeps the world GLB
# and entity lumps already on the mount (the slow, memory-hungry part) and
# only re-does the sources and the cuts — what a change to scene-lite needs.
import collections, fnmatch, glob, json, math, os, re, shutil, struct, subprocess, threading, time

CLI, CS2_DIR, DEST, RAW = (os.environ[k] for k in ("CLI", "CS2_DIR", "DEST", "SCENE_RAW"))
PAK = os.environ.get("VPK") or os.path.join(CS2_DIR, "game", "csgo", "pak01_dir.vpk")
REUSE = os.environ.get("VANITY_REUSE_EXPORT", "") == "1"
SOURCES = os.environ.get("VANITY_SOURCES", "1") != "0"
# `none`: no scene at all — the panel's pick with every box unticked (the
# backend's sceneRunEnv), which removes every scene below. An empty variable
# cannot say it: the shell above fills an empty one with the default.
MAPS = [] if os.environ.get("VANITY_MAPS", "").strip() == "none" else [
    m.strip() for m in os.environ.get("VANITY_MAPS", "de_ancient_night_vanity,warehouse_vanity").split(",") if m.strip()]
MAX_MB = int(os.environ.get("VANITY_MAX_MB", "6144"))
# A viewer's cut bigger than this is not published: it is a download for a
# backdrop (warehouse_vanity's weapon cut, ~230 MB, sees most of a 140 m hall).
# 160: the weapon cuts are a developer's now (the "· 3D" presets a picture is
# shot from), not every user's backdrop.
MAX_CUT_MB = int(os.environ.get("SCENE_MAX_CUT_MB", "160"))
# Scenes only a CASE is opened in: their case cut only.
CASE_ONLY = {m.strip() for m in os.environ.get("SCENE_CASE_ONLY", "warehouse_vanity").split(",") if m.strip()}
SCENES = os.path.join(DEST, "scenes")
os.makedirs(SCENES, exist_ok=True)
MAPS_DIR = os.path.join(CS2_DIR, "game", "csgo", "maps")
HERE = sorted({os.path.basename(p)[: -len(".vpk")] for p in glob.glob(os.path.join(MAPS_DIR, "*vanity*.vpk"))
               if not re.search(r"_(dir|\d{3})\.vpk$", p)})
print(f"--- vanity packages on this install ({len(HERE)}): {', '.join(HERE)}")
resolved = []
for m in MAPS:
    if any(c in m for c in "*?["):
        hits = [v for v in HERE if fnmatch.fnmatch(v, m)]
        print(f"---   {m} -> {', '.join(hits) if hits else 'nothing here'}")
        resolved += hits
    else:
        resolved.append(m)
MAPS = list(dict.fromkeys(resolved))

def mem_available_mb():
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 4096

def rss_mb(pid):
    try:
        for line in open(f"/proc/{pid}/status"):
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 0

def run(args, budget_mb=None, timeout=3600, cmd=None, extra_env=None, done=None):
    """The CLI (or `cmd`, a whole argv), watched: stopped past budget_mb
    resident, or past timeout — or, given `done`, as soon as done() says
    what was wanted is written."""
    t = time.time()
    env = dict(os.environ, **(extra_env or {}))
    if not cmd and budget_mb:
        # .NET: collect rather than grow. The heap limit leaves room for the
        # native side (texture decode) under the watchdog's budget.
        env.update(DOTNET_gcServer="0", DOTNET_GCConserveMemory="7",
                   DOTNET_GCHeapHardLimit=hex(int(budget_mb * 0.7) * 1024 * 1024))
        env.update(extra_env or {})
    p = subprocess.Popen(cmd or [CLI, *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace", env=env)
    out = []
    reader = threading.Thread(target=lambda: out.append(p.stdout.read()), daemon=True)
    reader.start()
    peak, stopped, ticks = 0, None, 0
    while p.poll() is None:
        peak = max(peak, rss_mb(p.pid))
        if budget_mb and peak > budget_mb:
            stopped = f"stopped at {peak} MB resident (budget {budget_mb} MB)"
            p.kill()
            break
        if time.time() - t > timeout:
            stopped = f"stopped after {timeout}s"
            p.kill()
            break
        ticks += 1
        if done and ticks % 4 == 0 and done():
            stopped = f"stopped once its GLB was written, at {peak} MB resident"
            p.kill()
            break
        time.sleep(0.25)
    p.wait()
    reader.join(timeout=5)
    return {"exitCode": p.returncode, "seconds": round(time.time() - t, 1), "peakMB": peak,
            "stopped": stopped, "cliTail": "".join(out)[-4000:]}

def glb_json(path):
    with open(path, "rb") as fh:
        data = fh.read(1 << 26)
    if data[:4] != b"glTF":
        return None
    clen, ctype = struct.unpack_from("<II", data, 12)
    return json.loads(data[20: 20 + clen]) if ctype == 0x4E4F534A else None

def glb_images(path):
    try:
        doc = glb_json(path) or {}
    except Exception:
        return set()
    return {os.path.basename(i.get("uri") or "") for i in doc.get("images", []) or [] if i.get("uri")}

def glb_complete(path):
    """A GLB written to its end: the length its header states is the file's,
    and the JSON chunk reads. A killed export can leave one half-written."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(12)
        if len(head) < 12 or head[:4] != b"glTF" or struct.unpack_from("<I", head, 8)[0] != os.path.getsize(path):
            return False
        return bool((glb_json(path) or {}).get("meshes"))
    except Exception:
        return False

def png_complete(path):
    """A PNG written to its end (IEND last), not one cut off by a kill."""
    try:
        with open(path, "rb") as fh:
            fh.seek(-12, 2)
            return fh.read(12)[4:8] == b"IEND"
    except OSError:
        return False

# A WHOLE MAP (de_cbble: no vanity package, see synth_spot) is ten times a
# vanity scene's export, and its textured export does not fit the box's usual
# budget: the CLI keeps every texture it has written until it exits (+~7 MB
# each, 678 for de_cbble), past 8 GB before it is done. Its GLB, though, is
# complete at ~6-6.5 GB, the textures streaming out alongside. So a whole
# map's textured export gets a little more room (MAP_MAX_MB, never more than
# two fifths of what is free) and is STOPPED as soon as its GLB is written;
# the textures it had not written yet are decoded on their own afterwards
# (fill_textures), 30 to a CLI run. Frequent small collections (gen0 64 MB)
# and one core keep the native side from running ahead of the collector.
MAP_MAX_MB = int(os.environ.get("SCENE_MAP_MAX_MB", "7680"))
MAP_DOTNET = {"DOTNET_GCgen0size": hex(64 * 1024 * 1024), "DOTNET_PROCESSOR_COUNT": "1",
              "DOTNET_GCHeapHardLimit": hex(4200 * 1024 * 1024)}

def fill_textures(vpk, doc, raw):
    """The export images not on the mount after a stopped export, decoded
    from each material's own .vtex (the export names a colour or normal image
    by its .vtex's base name; the packed `_orm_` ones it composes are not
    made — a cut material without one is drawn by constants, see
    scene-lite's liteMaterial). RGB is the export's to the byte; the alpha
    is CS2's (the export writes 255 where a material draws opaque), which an
    opaque material does not read. Returns (names written, names left out)."""
    by_stem = {}
    for m in doc.get("materials", []) or []:
        for v in (((m.get("extras") or {}).get("vmat") or {}).get("TextureParams") or {}).values():
            if isinstance(v, str) and v.endswith(".vtex"):
                by_stem.setdefault(os.path.splitext(os.path.basename(v))[0], v)
    want, left = {}, []
    for img in doc.get("images", []) or []:
        base = os.path.basename(img.get("uri") or "")
        stem = os.path.splitext(base)[0]
        if not base or (img.get("uri") or "").startswith("data:"):
            continue
        if os.path.exists(os.path.join(DEST, base)) or os.path.exists(os.path.join(DEST, stem + ".webp")):
            continue
        if stem in by_stem:
            want[base] = by_stem[stem]
        else:
            left.append(base)
    written = []
    tmp = os.path.join(raw, "fill_tex")
    todo = dict(want)
    for pkg in (PAK, vpk):
        if not todo or not os.path.exists(pkg):
            continue
        cli_decode(pkg, sorted({v + "_c" for v in todo.values()}), tmp)
        for base, vtex in list(todo.items()):
            hits = [h for h in decoded(tmp, vtex + "_c") if h.lower().endswith(".png")]
            if hits and png_complete(hits[0]):
                shutil.copyfile(hits[0], os.path.join(DEST, base))
                written.append(base)
                del todo[base]
    return written, left + sorted(todo)

# VANITY_KEEP_OTHERS=1: a run for one map leaves the other scenes alone.
stale = [] if os.environ.get("VANITY_KEEP_OTHERS") == "1" else [
    f for f in glob.glob(os.path.join(SCENES, "*.json"))
    if os.path.basename(f)[: -len(".json")] not in MAPS + ["index"]]
if stale:
    # Only textures the scene's own run COPIED are candidates: a texture that
    # was on the mount already may be read by name by something that is not a
    # GLB. Runs list them (copiedTextures); a report from before that (the
    # Nuke trial) is judged by the files' age — written within that run.
    gone_imgs = set()
    for f in stale:
        stem = f[: -len(".json")]
        try:
            old = json.load(open(f))
        except Exception:
            old = {}
        listed = set(old.get("copiedTextures") or [])
        when = os.path.getmtime(f)
        # The viewer's cut (scene-lite.mjs) has its own folder of textures,
        # which nothing else names: it goes whole, with the .gz siblings
        # precompress wrote.
        for extra in (stem + ".view.glb", stem + ".view.glb.gz", stem + ".case.view.glb", stem + ".case.view.glb.gz", stem + ".glb.gz", stem + ".json.gz"):
            if os.path.exists(extra):
                os.remove(extra)
        shutil.rmtree(stem, ignore_errors=True)
        for glb in (stem + ".glb", stem + ".shape.glb"):
            if os.path.exists(glb):
                if not listed:
                    for img in glb_images(glb):
                        for cand in (img, img[:-4] + ".webp" if img.endswith(".png") else None):
                            pth = os.path.join(DEST, cand) if cand else None
                            if pth and os.path.exists(pth) and when - 900 <= os.path.getmtime(pth) <= when + 3600:
                                listed.add(img)
                os.remove(glb)
        gone_imgs |= listed
        os.remove(f)
        print(f"--- removed the {os.path.basename(stem)} scene ({len(listed)} textures it had added)")
    # A texture goes only if no other model on the mount still names it: the
    # scenes share textures with props and pets (Nuke's chickens are the pets').
    still = set()
    for root, _dirs, files in os.walk(DEST):
        for fn in files:
            if fn.endswith(".glb"):
                still |= glb_images(os.path.join(root, fn))
    removed = 0
    for img in gone_imgs - still:
        for cand in (img, img[:-4] + ".webp" if img.endswith(".png") else None):
            if cand and os.path.exists(os.path.join(DEST, cand)):
                os.remove(os.path.join(DEST, cand))
                removed += 1
    print(f"---   {removed} textures only those scenes used removed, {len(gone_imgs & still)} shared ones kept")

def cli_decode(pkg, files, out_dir):
    """Decode `files` (paths inside `pkg`) into out_dir. Returns the CLI's complaints."""
    os.makedirs(out_dir, exist_ok=True)
    said = []
    for i in range(0, len(files), 30):
        r = subprocess.run([CLI, "-i", pkg, "-o", out_dir, "-d", "-f", ",".join(files[i:i + 30])], capture_output=True, text=True, errors="replace")
        if r.returncode != 0:
            said.append((r.stdout + r.stderr)[-600:])
    return said

def decoded(out_dir, inner):
    """The images the CLI wrote for one compiled texture, largest first (an
    array or a cube may come out as several files)."""
    stem = os.path.join(out_dir, re.sub(r"\.v[a-z]+_c$", "", inner))
    hits = [h for h in glob.glob(glob.escape(stem) + "*") if re.search(r"\.(png|exr)$", h, re.I)]
    return sorted(hits, key=os.path.getsize, reverse=True)

LIGHTMAP_ROLES = {
    "irradiance": "irradiance", "directional_irradiance_sh2_dc": "irradiance",
    "directional_irradiance_sh2_r": "directionR", "directional_irradiance_sh2_g": "directionG",
    "directional_irradiance_sh2_b": "directionB",
    # The pre-SH format (lightmap game version 1-2, every vanity map so far)
    # is not a band: tangent-space direction and an all-round share
    # (src/vanityLight.ts SceneLight.direction).
    "directional_irradiance_sh2_lum": "direction", "directional_irradiance": "directionAhd",
    "direct_light_shadows": "shadows",
}

def scene_sources(name, vpk, paths, raw, entity_text, glb):
    """Decode what a cut is lit and dressed with (see the header). Returns
    (extra texture folder or None, lighting folder or None, a report). Every
    part is optional and none of it may fail the cut."""
    info = {}
    extra_dir, light_dir = os.path.join(raw, "src_tex"), os.path.join(raw, "src_light")
    # -- the layers the export leaves out, from pak01
    try:
        wanted = set()
        for m in (glb_json(glb) or {}).get("materials", []) or []:
            v = (m.get("extras") or {}).get("vmat") or {}
            shader, tp = v.get("ShaderName", ""), v.get("TextureParams") or {}
            keys = []
            if "_blend" in shader and tp.get("g_tColor2") and tp.get("g_tColor2") != tp.get("g_tColor1"):
                keys = ["g_tColor2"]
            elif "3layer_parallax" in shader:
                keys = ["g_tColor", "g_tLayer0Mask", "g_tLayer1Color", "g_tLayer2Color"]
            elif shader.startswith("csgo_glass"):
                keys = ["g_tGlassDust", "g_tGlassTintColor"]
            wanted |= {tp[k] for k in keys if tp.get(k)}
        # Already on the mount (the export copied it for another material)?
        stem = lambda t: os.path.splitext(os.path.basename(t))[0]
        missing = sorted(t for t in wanted if not any(os.path.exists(os.path.join(DEST, stem(t) + e)) for e in (".webp", ".png")))
        got = 0
        if missing and os.path.exists(PAK):
            tmp = os.path.join(raw, "src_tex_raw")
            said = cli_decode(PAK, [t + "_c" for t in missing], tmp)
            os.makedirs(extra_dir, exist_ok=True)
            for t in missing:
                hits = [h for h in decoded(tmp, t + "_c") if h.lower().endswith(".png")]
                if hits:
                    shutil.copyfile(hits[0], os.path.join(extra_dir, stem(t) + ".png"))
                    got += 1
            if said:
                info["extraTexturesCli"] = said[:3]
        info["extraTextures"] = {"wanted": len(wanted), "onMount": len(wanted) - len(missing), "decoded": got}
    except Exception as e:
        info["extraTexturesError"] = str(e)
    # -- CS2's baked lighting, from the map's own package
    light = {}
    try:
        maps = [p for p in paths if "/lightmaps/" in p and p.endswith(".vtex_c")]
        info["lightmapFiles"] = [os.path.basename(p) for p in maps]
        tmp = os.path.join(raw, "src_light_raw")
        said = cli_decode(vpk, maps, tmp) if maps else []
        os.makedirs(light_dir, exist_ok=True)
        roles = {}
        for p in maps:
            role = LIGHTMAP_ROLES.get(os.path.basename(p)[: -len(".vtex_c")])
            hits = decoded(tmp, p)
            info.setdefault("lightmapDecoded", {})[os.path.basename(p)] = [os.path.basename(h) for h in hits[:8]]
            if role and hits:
                dst = role + os.path.splitext(hits[0])[1].lower()
                shutil.copyfile(hits[0], os.path.join(light_dir, dst))
                roles[role] = dst
        if "irradiance" in roles:
            light["lightmaps"] = roles
            world = next((p for p in paths if p.endswith("world.vwrld_c")), None)
            data = subprocess.run([CLI, "-i", vpk, "--vpk_filepath", world, "-b", "DATA"], capture_output=True, text=True, errors="replace").stdout if world else ""
            m = re.search(r"m_vLightmapUvScale\s*=\s*\[\s*([-\d.eE+]+)\s*,\s*([-\d.eE+]+)", data)
            light["uvScale"] = [float(m.group(1)), float(m.group(2))] if m else [1, 1]
            v = re.search(r"m_nLightmapVersionNumber\s*=\s*(\d+)", data)
            g = re.search(r"m_nLightmapGameVersionNumber\s*=\s*(\d+)", data)
            light["version"] = [int(v.group(1)) if v else 0, int(g.group(1)) if g else 0]
        if said:
            info["lightmapCli"] = said[:3]
    except Exception as e:
        info["lightmapError"] = str(e)
    # -- the sky: the env_sky that is on, its material, that material's texture
    try:
        skies = []
        for block in re.findall(r"values\s*=\s*\{([^{}]*)\}", entity_text):
            if not re.search(r'classname\s*=\s*"env_sky"', block):
                continue
            kv = dict(re.findall(r"^\s*([\w.]+)\s*=\s*(.*?)\s*$", block, re.M))
            skies.append(kv)
        skies.sort(key=lambda kv: kv.get("StartDisabled", "false") == "true")
        if skies and os.path.exists(PAK):
            kv = skies[0]
            mat = re.sub(r'^resource_name:|"', "", kv.get("skyname", ""))
            tmp = os.path.join(raw, "src_sky_raw")
            cli_decode(PAK, [mat + "_c"], tmp)
            vmat = os.path.join(tmp, mat)
            text = open(vmat, encoding="utf8", errors="replace").read() if os.path.exists(vmat) else ""
            tex = re.search(r'"?SkyTexture"?\s+"([^"]+\.vtex)"', text) or re.search(r'"([^"]*sky[^"]*\.vtex)"', text, re.I)
            info["sky"] = {"material": mat, "texture": tex.group(1) if tex else None}
            if tex:
                cli_decode(PAK, [tex.group(1) + "_c"], tmp)
                hits = decoded(tmp, tex.group(1) + "_c")
                info["sky"]["decoded"] = [os.path.basename(h) for h in hits[:8]]
                nums = lambda s: [float(x) for x in re.findall(r"-?[\d.]+", s or "")]
                sky = {"brightness": (nums(kv.get("brightnessscale")) or [1])[0],
                       "tint": [c / 255 for c in (nums(kv.get("tint_color")) or [255, 255, 255])[:3]],
                       "yaw": (nums(kv.get("angles")) or [0, 0, 0])[1]}
                os.makedirs(light_dir, exist_ok=True)
                if len(hits) == 1:
                    dst = "sky" + os.path.splitext(hits[0])[1].lower()
                    shutil.copyfile(hits[0], os.path.join(light_dir, dst))
                    light["sky"] = {**sky, "equirect": dst}
                elif len(hits) >= 6:
                    # Six faces, in the order the CLI names them.
                    faces = sorted(hits[:6])
                    names = []
                    for i, h in enumerate(faces):
                        dst = f"sky{i}" + os.path.splitext(h)[1].lower()
                        shutil.copyfile(h, os.path.join(light_dir, dst))
                        names.append(dst)
                    light["sky"] = {**sky, "faces": names}
    except Exception as e:
        info["skyError"] = str(e)
    if light:
        os.makedirs(light_dir, exist_ok=True)
        json.dump(light, open(os.path.join(light_dir, "light.json"), "w"), indent=1)
    info["decodedLight"] = light or None
    return (extra_dir if os.path.isdir(extra_dir) else None, light_dir if light else None, info)

def parse_ents(text):
    """Entities from a lump as the CLI writes it: KV3 `values = { ... }`
    blocks, or the `====N====` key/value form."""
    out = []
    def val(v):
        v = v.strip()
        if v.startswith("["):
            try:
                return [float(x) for x in v.strip("[]").split(",")]
            except ValueError:
                return v
        m = re.match(r'^(?:resource_name:)?"(.*)"$', v)
        return m.group(1) if m else v
    if re.search(r"values\s*=\s*\{", text):
        for m in re.finditer(r"values\s*=\s*\{([^{}]*)\}", text):
            e = {}
            for line in m.group(1).split("\n"):
                kv = re.match(r"^\s*([A-Za-z0-9_.:]+)\s*=\s*(.*?)\s*$", line)
                if kv:
                    e[kv.group(1)] = val(kv.group(2))
            out.append(e)
    else:
        for block in re.split(r"====\d+====", text):
            e = {}
            for line in block.split("\n"):
                kv = re.match(r"^\s*([A-Za-z0-9_.:]+)\s+(.*?)\s*$", line)
                if kv:
                    e[kv.group(1)] = val(kv.group(2))
            if e.get("classname"):
                out.append(e)
    return out

SYNTH_SPOT_LUMP = "synthetic/inspect_spot.vents"
# Where a map's slot is made: a screenshot camera's name, or `@x:y:z:yaw:pitch`
# (Source units and degrees; pitch < 0 looks up). de_cbble: the queen's statue
# on Bombsite B with the round towers and the gatehouse behind it (user,
# 2026-12-08), after CS2's own `[PR#]screenshot_1` (-170, -799, -72; yaw 343,
# pitch -30), which looks up at the statue from the low west side of the
# plaza. Here 1.3 m south of it, so the flower bed's corner column (-50, -750)
# is out of frame; ~1.4 m over the floor (-111); turned to yaw 2 so the
# statue stands right of the weapon; tilted up 21° so it shows whole. The
# first cut (`screenshot`, the courtyard of the play-menu picture) looked
# 30 m and more down the map, where a cut breaks buildings up.
SYNTH_SPOT_DEFAULTS = {"de_cbble": "@-160:-850:-56:2:-21"}

def synth_spot(name, texts):
    """An inspect slot for a map that has none: `[PR#]item` and a level, 35°
    `[PR#]cam_default` behind it, looking the way one of the map's own
    screenshot cameras (`point_camera` `[PR#]screenshot*`) looks. Which one:
    SCENE_SPOT (`de_cbble=screenshot_3`, optionally `/<lift>` in inches, `+`
    up), else SYNTH_SPOT_DEFAULTS, else the most level. The item stands 48
    inches (1.2 m, an inspect camera's distance) in front of the camera, at
    its height plus the lift, side-on as every vanity slot's item is. None
    for a map with a slot of its own."""
    ents = [e for t in texts.values() for e in parse_ents(t)]
    if any(e.get("classname") == "csgo_item_previewmodel" for e in ents):
        return None
    cams = [e for e in ents if e.get("classname") in ("point_camera", "point_camera_vertical_fov")
            and isinstance(e.get("origin"), list) and len(e["origin"]) == 3
            and isinstance(e.get("angles"), list) and len(e["angles"]) == 3
            and str(e.get("targetname", "")).startswith("[PR#]screenshot")]
    if not cams:
        print(f"!!   {name}: no inspect slot and no screenshot camera to make one from")
        return None
    spec = dict(kv.split("=", 1) for kv in os.environ.get("SCENE_SPOT", "").split(",") if "=" in kv).get(name) \
        or SYNTH_SPOT_DEFAULTS.get(name, "")
    pitch = 0.0
    if spec.startswith("@"):
        try:
            ox, oy, oz, yaw, *rest = [float(v) for v in spec[1:].split(":")]
            pitch = rest[0] if rest else 0.0
            label = f"SCENE_SPOT {spec}"
        except ValueError:
            print(f"!!   {name}: SCENE_SPOT {spec!r} is not @x:y:z:yaw[:pitch]")
            return None
    else:
        want, _, lift = spec.partition("/")
        try:
            lift = float(lift or 0)
        except ValueError:
            lift = 0.0
        pick = next((c for c in cams if want and c["targetname"] == f"[PR#]{want}"), None) \
            or min(cams, key=lambda c: abs(c["angles"][0]))
        ox, oy, oz = pick["origin"]
        oz += lift
        yaw = pick["angles"][1]
        label = pick["targetname"]
    # The item 48 inches along the camera's view, tilt included: the viewer
    # takes the camera's elevation over the item from where the two stand.
    cp, sp = math.cos(math.radians(pitch)), math.sin(math.radians(pitch))
    fx, fy = math.cos(math.radians(yaw)) * cp, math.sin(math.radians(yaw)) * cp
    ix, iy, iz = ox + fx * 48, oy + fy * 48, oz - sp * 48
    print(f"---   {name}: no inspect slot; made one from {label} at ({ox:.0f}, {oy:.0f}, {oz:.0f}), yaw {yaw:.1f}, pitch {pitch:.1f}")
    return (
        "====900001====\n"
        "classname csgo_item_previewmodel\n"
        'targetname "[PR#]item"\n'
        f"origin [ {ix:.3f}, {iy:.3f}, {iz:.3f} ]\n"
        f"angles [ 0.0, {(yaw + 90) % 360:.3f}, 0.0 ]\n"
        "====900002====\n"
        "classname point_camera_vertical_fov\n"
        'targetname "[PR#]cam_default"\n'
        f"origin [ {ox:.3f}, {oy:.3f}, {oz:.3f} ]\n"
        f"angles [ {pitch:.3f}, {yaw:.3f}, 0.0 ]\n"
        "VerticalFOV 35.0\n"
    )

for name in MAPS:
    report = {"map": name, "trial": True, "memAvailableMB": mem_available_mb()}
    try:
        before = json.load(open(os.path.join(SCENES, name + ".json")))
    except Exception:
        before = {}
    # This box is the PANEL's box (game servers, the live plugin): a third of
    # what is free, never more than 4 GB.
    budget = min(MAX_MB, report["memAvailableMB"] // 3)
    report["budgetMB"] = budget
    out_json = os.path.join(SCENES, name + ".json")
    save = lambda: json.dump(report, open(out_json, "w"), indent=1)
    vpk = os.path.join(CS2_DIR, "game", "csgo", "maps", name + ".vpk")
    report["vpk"] = vpk
    if not os.path.exists(vpk):
        report["error"] = "no such map package on this install"
        report["vanityPackagesHere"] = sorted(os.path.basename(p) for p in glob.glob(os.path.join(CS2_DIR, "game", "csgo", "maps", "*vanity*")))
        save()
        print(f"!! {name}: not found; vanity packages here: {report['vanityPackagesHere']}")
        continue
    report["vpkBytes"] = os.path.getsize(vpk)

    # 1. What the package holds (cheap).
    listing = subprocess.run([CLI, "-i", vpk, "--vpk_dir"], capture_output=True, text=True, errors="replace").stdout
    paths = [l.split()[0] for l in listing.splitlines() if l.split() and "/" in l.split()[0]]
    report["files"] = len(paths)
    report["byExt"] = dict(collections.Counter(os.path.splitext(p)[1] for p in paths).most_common())
    report["notable"] = [p for p in paths if re.search(r"\.(vwrld_c|vwnod_c|vents_c|vmap_c|vpost_c|vrman_c|vdata_c)$", p)][:300]
    save()

    raw = os.path.join(RAW, name)
    shutil.rmtree(raw, ignore_errors=True)
    os.makedirs(raw)

    # VANITY_REUSE_EXPORT=1: the world GLB, its textures and the entity lumps
    # of the last run stand, when they are all there; only the cuts are re-made.
    reuse = REUSE and bool(before.get("entities")) and "textured" in (before.get("glb") or {}) and os.path.exists(os.path.join(SCENES, name + ".glb"))
    if reuse:
        for k in ("entities", "world", "export", "glb", "copiedTextures"):
            if k in before:
                report[k] = before[k]
        report["reusedExport"] = True
        print(f"---   {name}: keeping the export already on the mount (VANITY_REUSE_EXPORT=1)")
        save()
    if not reuse:
        # 2. The entity lumps as text (cheap): the item marker
        # (csgo_item_previewmodel), the game's cameras (point_camera_vertical_fov,
        # cam_case*), the lights. `--vpk_filepath <lump> -o <dir> -d` writes the lump
        # as a readable .vents — the way scripts/extract-map-envs.mjs reads it; `-f`
        # wrote nothing for a lump on the first trial. `-b DATA` (KV3 on stdout) is
        # the fallback.
        texts = {}
        for lump in [p for p in paths if p.endswith(".vents_c")][:40]:
            meta = os.path.join(raw, "_ents")
            subprocess.run([CLI, "-i", vpk, "--vpk_filepath", lump, "-o", meta, "-d"], capture_output=True)
            txt = os.path.join(meta, lump[: -len("_c")])
            if os.path.exists(txt):
                texts[lump] = open(txt, encoding="utf8", errors="replace").read()[:3_000_000]
            else:
                r = subprocess.run([CLI, "-i", vpk, "--vpk_filepath", lump, "-b", "DATA"], capture_output=True, text=True, errors="replace")
                texts[lump] = (r.stdout or r.stderr or "")[:3_000_000]
        report["entities"] = texts
        save()

        # 3. The world: shape only, then with materials, each under the watchdog.
        world = next((p for p in paths if p.endswith("world.vwrld_c")), None)
        report["world"] = world
        if not world:
            report["export"] = {"error": "no world.vwrld_c in the package"}
            save()
            continue
        passes = [("textured", ["--gltf_export_format", "glb", "--gltf_export_materials", "--gltf_textures_adapt"]),
                  ("shape", ["--gltf_export_format", "glb"])]
        for label, flags in passes:
            if label == "shape" and "textured" in report.get("glb", {}):
                break  # the full export worked: no need for the fallback
            out_dir = os.path.join(raw, label)
            os.makedirs(out_dir, exist_ok=True)
            biggest = lambda: max(glob.glob(os.path.join(out_dir, "**", "*.glb"), recursive=True), key=os.path.getsize, default=None)
            if label == "textured" and "vanity" not in name:
                # A whole map: see MAP_MAX_MB.
                map_budget = min(MAP_MAX_MB, report["memAvailableMB"] * 2 // 5)
                r = run(["-i", vpk, "-o", out_dir, "-d", "-f", world, *flags], map_budget, 3600, extra_env=MAP_DOTNET,
                        done=lambda: (lambda g: bool(g) and os.path.getsize(g) > 1e6 and glb_complete(g))(biggest()))
                r["budgetMB"] = map_budget
            else:
                r = run(["-i", vpk, "-o", out_dir, "-d", "-f", world, *flags], budget, 3600)
            glbs = sorted(glob.glob(os.path.join(out_dir, "**", "*.glb"), recursive=True), key=os.path.getsize, reverse=True)
            r["glbs"] = [[os.path.relpath(g, out_dir), os.path.getsize(g)] for g in glbs[:10]]
            report.setdefault("export", {})[label] = r
            save()
            print(f"---   {name} [{label}]: exit {r['exitCode']}, {r['seconds']}s, peak {r['peakMB']} MB"
                  + (f" — {r['stopped']}" if r["stopped"] else "") + (f", GLB {glbs[0] and os.path.getsize(glbs[0]) / 1e6:.1f}MB" if glbs else ", no GLB"))
            # A stopped textured export whose GLB was written to its end is
            # used: the textures it left out are decoded below.
            partial = label == "textured" and bool(glbs) and bool(r["stopped"]) and glb_complete(glbs[0])
            if partial:
                r["partial"] = True
                print(f"---   {name} [textured]: the GLB is whole; the textures it had not written are decoded one by one")
            if not glbs or (r["stopped"] and not partial):
                continue
            src = glbs[0]
            doc = glb_json(src) or {}
            out = os.path.join(SCENES, f"{name}{'' if label == 'textured' else '.' + label}.glb")
            shutil.copyfile(src, out)
            info = {"path": "models/scenes/" + os.path.basename(out), "bytes": os.path.getsize(out),
                    "nodes": len(doc.get("nodes", [])), "meshes": len(doc.get("meshes", [])),
                    "materials": len(doc.get("materials", [])), "images": len(doc.get("images", []))}
            if label == "textured":
                tex_bytes, copied, missing = 0, 0, 0
                copied_names = []
                for img in doc.get("images", []) or []:
                    uri = img.get("uri") or ""
                    if not uri or uri.startswith("data:"):
                        continue
                    tgt = os.path.join(DEST, os.path.basename(uri))
                    found = next(iter(glob.glob(os.path.join(out_dir, "**", os.path.basename(uri)), recursive=True)), None)
                    if found and partial and found.lower().endswith(".png") and not png_complete(found):
                        found = None  # cut off by the stop: decoded again below
                    if found:
                        tex_bytes += os.path.getsize(found)
                        if not os.path.exists(tgt) and not os.path.exists(tgt[:-4] + ".webp"):
                            shutil.copyfile(found, tgt)
                            copied += 1
                            copied_names.append(os.path.basename(uri))
                    else:
                        missing += 1
                if partial:
                    filled, left = fill_textures(vpk, doc, raw)
                    copied_names += filled
                    copied += len(filled)
                    missing = len(left)
                    info["filledTextures"] = len(filled)
                    print(f"---   {name}: decoded {len(filled)} textures the export had not written; {len(left)} left out (packed ORM: constants)")
                # What this scene ADDED to the mount: the only textures removing
                # it may take away again.
                report["copiedTextures"] = copied_names
                info.update(textureBytes=tex_bytes, texturesCopied=copied, texturesMissing=missing,
                            materialNames=sorted({m.get("name", "") for m in doc.get("materials", [])})[:150])
            report.setdefault("glb", {})[label] = info
            save()
    # 4. THE VIEWER'S CUT. The export is a source, not something to send a
    # browser (Ancient (Night): a 102 MB GLB and 566 MB of textures).
    # scripts/scene-lite.mjs keeps the scenery's geometry with the streams the
    # viewer draws, colour/normal maps re-encoded small under scenes/<map>/,
    # and the entity lump parsed into the GLB: models/scenes/<map>.view.glb,
    # which is what the 3D viewer loads (src/vanityScene.ts).
    # ONE CUT PER USE: the weapon's spot (`[PR#]item`) -> <map>.view.glb, and on
    # a map that has the case spot (warehouse_vanity: `[PR#]item6`, cameras
    # cam_case*) -> <map>.case.view.glb. Each keeps only the room round its
    # spot and what its cameras see; the textures are shared (scenes/<map>/).
    # A PLAYABLE MAP HAS NO INSPECT SLOT (LCrew fork): Cobblestone ships no
    # vanity scene, so its cut is made from de_cbble itself (user, 2026-12-08),
    # round a slot and camera made here from one of the map's own screenshot
    # cameras (synth_spot). Made afresh each run, VANITY_REUSE_EXPORT=1 ones
    # included, so SCENE_SPOT can move it without a new export.
    ents = dict(report.get("entities") or {})
    ents.pop(SYNTH_SPOT_LUMP, None)
    spot = synth_spot(name, ents)
    if spot:
        ents[SYNTH_SPOT_LUMP] = spot
        report["syntheticSpot"] = True
    report["entities"] = ents
    save()

    if "textured" in report.get("glb", {}):
        lite_dir = os.path.join(SCENES, name)
        shutil.rmtree(lite_dir, ignore_errors=True)
        lite = os.path.join(os.path.dirname(os.environ["GLB_SOURCE_SPACE"]), "scene-lite.mjs")
        lump = "\n".join(str(t) for t in (report.get("entities") or {}).values())
        # A case-only scene (warehouse_vanity) gets no weapon cut: no weapon is
        # shown in it, and its weapon spot's cut sees most of a 140 m hall.
        src_env = {}
        if SOURCES:
            extra_dir, light_dir, report["sources"] = scene_sources(name, vpk, paths, raw, lump, os.path.join(SCENES, name + ".glb"))
            if extra_dir:
                src_env["SCENE_EXTRA_TEX"] = extra_dir
            if light_dir:
                src_env["SCENE_LIGHT"] = light_dir
            save()
            print(f"---   {name}: sources — {json.dumps({k: v for k, v in report['sources'].items() if k in ('extraTextures', 'lightmapFiles', 'sky')})[:400]}")
        cuts = [] if name in CASE_ONLY else [("view", "", {})]
        if name in CASE_ONLY:
            print(f"---   {name}: no weapon cut (a case-only scene)")
        if "[PR#]item6" in lump and "cam_case" in lump:
            cuts.append(("caseView", "case.", {"SCENE_CUT_MARKER": "[PR#]item6", "SCENE_CUT_CAMERAS": "cam_case", "SCENE_NEAR_M": "6"}))
        for label, infix, extra in cuts:
            lite_glb = os.path.join(SCENES, f"{name}.{infix}view.glb")
            # Under the same memory watchdog as the CLI: this runs on the
            # panel's VM, which an unwatched export has run out of memory
            # before. Node's heap is capped below the budget so it fails first.
            try:
                r = run(None, budget, 1800, cmd=["node", f"--max-old-space-size={max(512, budget - 256)}", lite,
                                                os.path.join(SCENES, name + ".glb"), out_json, DEST, lite_glb, lite_dir, f"scenes/{name}/"],
                        extra_env={**src_env, **extra})
                last = (r["cliTail"].strip().splitlines() or [""])[-1]
                if r["exitCode"] == 0 and not r["stopped"] and last.startswith("{"):
                    report[label] = {**json.loads(last), "peakMB": r["peakMB"], "seconds": r["seconds"]}
                else:
                    report[label] = {"error": r["stopped"] or r["cliTail"][-4000:] or f"exit {r['exitCode']}", "peakMB": r["peakMB"]}
            except Exception as e:
                report[label] = {"error": str(e)}
            if report[label].get("bytes", 0) > MAX_CUT_MB * 1e6:
                report[label]["error"] = (f"{report[label]['bytes'] / 1e6:.0f} MB is more than a backdrop should download "
                                          f"(SCENE_MAX_CUT_MB {MAX_CUT_MB}); not published")
            if "error" in report[label]:
                for f in (lite_glb, lite_glb + ".gz"):
                    if os.path.exists(f):
                        os.remove(f)
                print(f"!! {name}: the {infix or 'weapon '}cut was not made: {report[label]['error'][-300:]}")
            save()
    g = report.get("glb", {})
    print(f"--- {name}: package {report['vpkBytes'] / 1e6:.1f}MB, {report['files']} files; "
          + ", ".join(f"{k} GLB {v['bytes'] / 1e6:.1f}MB ({v['meshes']} meshes)" for k, v in g.items())
          + (f", viewer cut {report['view']['bytes'] / 1e6:.1f}MB + {report['view']['textureBytes'] / 1e6:.1f}MB textures" if "bytes" in report.get("view", {}) and "error" not in report["view"] else "")
          + (f", case cut {report['caseView']['bytes'] / 1e6:.1f}MB" if "bytes" in report.get("caseView", {}) and "error" not in report["caseView"] else "")
          + f" -> {out_json}")
shutil.rmtree(RAW, ignore_errors=True)
# What the viewer can show: every scene with a viewer's cut, by map — the
# viewer finds a map by pattern here (Cobblestone's name is only known on the
# install that exported it).
index = []
for f in sorted(glob.glob(os.path.join(SCENES, "*.json"))):
    name = os.path.basename(f)[: -len(".json")]
    entry = {"map": name}
    # `rev`: when the cut was made. A scoped run re-cuts without changing the
    # extraction version, so the viewer tags the cut's URLs with this rather
    # than trusting the version stamp alone (src/sceneIndex.ts sceneCutTag).
    if os.path.exists(os.path.join(SCENES, name + ".view.glb")):
        view = os.path.join(SCENES, name + ".view.glb")
        entry.update(view=f"models/scenes/{name}.view.glb", bytes=os.path.getsize(view), rev=int(os.path.getmtime(view)))
    case = os.path.join(SCENES, name + ".case.view.glb")
    if os.path.exists(case):
        entry["cuts"] = {"case": {"view": f"models/scenes/{name}.case.view.glb", "bytes": os.path.getsize(case), "rev": int(os.path.getmtime(case))}}
    if "view" in entry or "cuts" in entry:
        index.append(entry)
json.dump({"scenes": index}, open(os.path.join(SCENES, "index.json"), "w"), indent=1)
print(f"--- scenes with a viewer's cut: {', '.join(s['map'] + (' (+case)' if 'cuts' in s else '') for s in index) or 'none'}")
PYEOF
fi

fi

# ---- 3a2. Model textures -> lossless webp -------------------------------------
if step_if "model-textures"; then
# The glTF exporter writes PNG. Lossless WebP is byte-identical after decode and
# MEASURED 18-36% smaller on these (avg ~25%: ak47_default_color 15->10MB,
# _normal 15->11MB, _ao/orm 17->14MB) — so this is pure transfer and disk saved
# with no pixel changed. LOSSLESS is not optional: these are normal maps and
# packed ORM/mask data, where lossy WebP's chroma subsampling would smear
# channels that are independent signals rather than colour.
#
# The .glb references its textures by relative URI, so the JSON chunk has to be
# rewritten to match — done here rather than at load time because the viewer
# would otherwise have to probe for a .webp twin on every texture.
DEST="$DEST" python3 - <<'PYEOF'
import json, os, shutil, struct, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

dest = os.environ["DEST"]
# cwebp, NOT ImageMagick. IM's WebP writer zeroes the RGB of fully-transparent
# pixels, and these textures are DATA — the compositor samples colour channels
# independently of alpha. Silently correct-looking, catastrophically wrong.
# There is no ImageMagick fallback for the same reason; without cwebp the PNGs
# are simply left alone, which costs transfer but never pixels.
have_cwebp = shutil.which("cwebp") is not None
if not have_cwebp:
    print("!!  `cwebp` not found — new model textures stay PNG (~30% larger "
          "transfers; any .webp already on the mount is still reused). Install "
          "the `webp` package for the real output. NOT "
          "falling back to ImageMagick: its WebP writer discards colour under "
          "zero alpha, which corrupts masks and ramp-lookup patterns.",
          file=sys.stderr)

CORES = int(os.environ.get("CORES") or 0) or (os.cpu_count() or 4)
def pool_size(cap=8):
    try:
        with open(os.environ["JOBS_FILE"]) as fh:
            n = int(fh.read().strip())
    except Exception:
        n = int(os.environ.get("EXTRACT_JOBS") or 1)
    return max(1, min(cap, CORES, max(4, n)))

def progress(step, done, total, state="running", secs=None):
    """Update this step's unit count in the shared progress file. Read-modify-
    write because the file holds every step, not just the current one.

    `state="done"` with `secs` closes a step the way the shell's `step` helper
    does, for a program that spans more than one step."""
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        try:
            with open(pf) as fh:
                doc = json.load(fh)
        except Exception:
            doc = {"steps": []}
        for s in doc.get("steps", []):
            if s["name"] == step:
                s["state"] = state
                s["done"], s["total"] = done, total
                if secs is not None:
                    s["secs"] = secs
                break
        else:
            # The step id must exist in the shell's STEPS list or the update
            # lands nowhere and the row sits indeterminate forever.
            print(f"!! progress: no step named {step!r} — check STEPS in the shell",
                  file=sys.stderr)
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

# Every .glb we placed, wherever it landed.
glbs = []
for root, _dirs, files in os.walk(dest):
    for f in files:
        if f.endswith(".glb"):
            glbs.append(os.path.join(root, f))

def read_glb(path):
    """Read only the JSON chunk; mesh buffers stay on disk."""
    with open(path, "rb") as fh:
        header = fh.read(20)
        if len(header) < 20 or header[:4] != b"glTF":
            return None
        ver, total, size, kind = struct.unpack_from("<IIII", header, 4)
        if kind != 0x4E4F534A or total != os.fstat(fh.fileno()).st_size or size > total - 20:
            raise ValueError(f"Invalid GLB header: {path}")
        return ver, json.loads(fh.read(size).decode("utf-8"))

def write_glb(path, ver, doc):
    """Replace JSON atomically and stream all following chunks unchanged."""
    js = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    js += b" " * (-len(js) % 4)
    tmp = path + ".tmp"
    try:
        with open(path, "rb") as src, open(tmp, "wb") as out:
            header = src.read(20)
            old_size = struct.unpack_from("<I", header, 12)[0]
            total = os.fstat(src.fileno()).st_size + len(js) - old_size
            out.write(b"glTF" + struct.pack("<IIII", ver, total, len(js), 0x4E4F534A))
            out.write(js)
            src.seek(20 + old_size)
            shutil.copyfileobj(src, out, length=1024 * 1024)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise

# Keep only texture names between passes. Retaining every model's parsed JSON
# and BIN chunk can exceed the worker's entire memory budget before conversion
# starts. Reopen one model at a time when updating its image references below.
wanted = set()
for g in glbs:
    got = read_glb(g)
    if not got:
        continue
    for img in got[1].get("images", []) or []:
        uri = img.get("uri")
        if uri and uri.lower().endswith(".png"):
            wanted.add(uri)
    del got

# Same trap the paint staging hits: skipping what already exists is the right
# resume behaviour right up until the ENCODING changes, at which point every
# existing file is the thing being fixed. v9 wrote PNGs under .webp names, so a
# v10 run that trusted them would ship the bug it was released to fix. The stamp
# still holds the PREVIOUS run's version here — it is written at the very end.
TEXTURE_ENCODING_VERSION = 13
try:
    with open(os.path.join(dest, "extract-version.json")) as fh:
        _prev = int(json.load(fh).get("version") or 0)
except Exception:
    _prev = 0
reencode = _prev < TEXTURE_ENCODING_VERSION
if reencode and _prev:
    print(f"---   texture encoding changed (mount v{_prev} < v{TEXTURE_ENCODING_VERSION}) — re-encoding all",
          flush=True)

def convert(uri):
    src = os.path.join(dest, uri)
    dst = os.path.join(dest, uri[:-4] + ".webp")
    if os.path.exists(dst) and not reencode:
        return uri  # already done by an earlier run
    if not os.path.exists(src):
        return None
    tmp = dst + ".tmp"
    try:
        if not have_cwebp:
            return None
        # -exact is the whole point: without it libwebp is free to rewrite the
        # RGB of fully-transparent texels to zero, because for a PICTURE they are
        # invisible. These are not pictures. Verified byte-identical RGBA with
        # it, and 192 bytes different without it on a 64x64 probe.
        subprocess.run(
            ["cwebp", "-exact", "-lossless", "-q", "100", src, "-o", tmp],
            check=True, capture_output=True,
        )
        os.replace(tmp, dst)
        return uri
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return None

todo = sorted(wanted)
progress("model-textures", 0, len(todo))
done = set()
# Run even WITHOUT cwebp: convert() still answers "already done" for every
# texture whose .webp an earlier run left on the mount, and only declines the
# genuinely new ones. Gating the whole pass on cwebp meant a run in an image
# without it (the node:24 hot-swap pod) re-copied every weapon's PNGs and left
# all 1,229 references on PNG beside a full set of identical .webp files.
if todo:
    with ThreadPoolExecutor(max_workers=pool_size()) as pool:
        for i, res in enumerate(pool.map(convert, todo), 1):
            if res:
                done.add(res)
            if i % 10 == 0 or i == len(todo):
                progress("model-textures", i, len(todo))
            # The run log is the other place people watch, and this is the
            # longest step in the extraction — silence here reads as a hang just
            # as much as a missing progress row does.
            if i % 50 == 0 or i == len(todo):
                print(f"---   textures {i}/{len(todo)}", flush=True)

# Repoint the models at what actually converted. A texture that failed keeps its
# PNG and its URI, so a partial pass degrades to "some are still PNG" rather
# than to a model referencing a file that was never written.
rewritten = 0
for g in glbs:
    got = read_glb(g)
    if not got:
        continue
    ver, doc = got
    changed = False
    for img in doc.get("images", []) or []:
        uri = img.get("uri")
        if uri in done:
            img["uri"] = uri[:-4] + ".webp"
            if img.get("mimeType"):
                img["mimeType"] = "image/webp"
            changed = True
    if changed:
        write_glb(g, ver, doc)
        rewritten += 1
    del got, doc

# Only now are the PNGs safe to drop: every .glb that named one points at the
# .webp. Done last so an interrupted run leaves both forms on disk (harmless)
# rather than a model pointing at a file that is gone (fatal).
freed = 0
if rewritten:
    for uri in done:
        p = os.path.join(dest, uri)
        try:
            freed += os.path.getsize(p)
            os.remove(p)
        except OSError:
            pass
print(f"---   {len(done)}/{len(todo)} textures -> lossless webp, "
      f"{rewritten} glb rewritten, {freed / 1e6:.0f}MB freed", flush=True)
PYEOF

fi

# ---- 3b. Per-weapon composite inputs ------------------------------------------
if step_if "composite-inputs"; then
# CS2 composites skins from per-weapon input textures (cavity/AO/noPaint,
# paint-by-number masks, base color, base rough/metal — all in paint-UV
# space). The 3D viewer's compositor consumes them from
# /models/<key>.inputs/{meta.json,*.png}; without them it falls back to the
# generic defaults (worn areas then show generic gunmetal instead of the
# weapon's true base texture).
echo "--- Extracting composite inputs…"
# Location: materials/models/weapons/customization/<folder>/, NOT the
# weapons/models/ tree the vmdl passes use — filtering on the latter matched
# zero entries, which is why every weapon fell back to generic ao/cavity.
#
# NOTE THE MISSING -d. Decompiling a vmat_c makes VRF resolve the material's
# shader to learn texture channel packing, and CS2 has moved .vcs to version
# 71 while VRF 19.2 (the newest release) only reads 59-70 — so every single
# composite_inputs vmat threw UnexpectedMagicException and wrote nothing. We
# don't need VRF's interpretation, only the g_t* -> .vtex paths, so dump the
# vmat_c raw and scan it ourselves. vtex decompiling is unaffected (no shader
# lookup) and still uses -d below.
RAW_CI="$WORK/raw_ci"
rm -rf "$RAW_CI"
mkdir -p "$RAW_CI"
"$CLI" -i "$VPK" -o "$RAW_CI" \
  -f "materials/models/weapons/customization/" -e "vmat_c"

# Every weapon ships a SECOND composite_inputs set, and the two are authored
# against DIFFERENT UV unwraps:
#
#   customization/<class>_<key>/   -> layer_name_1 = v_models/<key>.vmat, i.e.
#                                     the LEGACY body. (the pass above)
#   weapons/models/<key>/materials/composite_inputs/  -> the HD / CS2-native
#                                     body, usually F_SEPARATE_CHANNEL_INPUTS=1.
#
# MEASURED on the P90: the two noPaint masks agree on only 55% of texels, which
# is chance for their coverages. The viewer renders body_hd for every CS2-native
# finish (cs2-lib item.legacy == false), so shipping only the legacy bundle put
# a mask authored for a different unwrap onto the HD body — bare-metal texels
# landed mid-panel and the real hardware got painted. Bundle both; the viewer
# picks by the same flag it picks the body with.
#
# -f is a path PREFIX match, not a substring match: filtering on
# "materials/composite_inputs/" matches nothing (verified — 0 entries), because
# the real paths start "weapons/models/". So take the whole models-tree vmat set
# (148 entries, cheap) and let the walk below keep the composite_inputs ones.
"$CLI" -i "$VPK" -o "$RAW_CI" \
  -f "weapons/models/" -e "vmat_c"

# Parse each composite_inputs vmat for its texture references, decompile
# exactly those textures, and assemble <key>.inputs/ bundles.
CLI="$CLI" VPK="$VPK" RAW_CI="$RAW_CI" RAW="$RAW" DEST="$DEST" python3 - <<'PYEOF'
import json, os, re, shutil, subprocess, sys

cli, vpk, raw, dest = (os.environ[k] for k in ("CLI", "VPK", "RAW_CI", "DEST"))
raw_models = os.environ["RAW"]  # step-2 vmdl tree — holds the *_mag.glb exports

# ---- pool sizing ------------------------------------------------------------
# Same worker count the panel writes and the decompile loop watches, re-read
# every time a pool is built (once per batch), so raising the knob mid-run
# speeds these steps up too.
#
# Floored at 4, unlike the decompile: these extract and convert TEXTURES at
# ~0.12 GB per process, so four of them still sit under the 1.3 GB a SINGLE
# decompile worker needs — memory the run has already spent by the time it gets
# here. Dropping them to one would add minutes to the icon and paint steps to
# save headroom nothing else is using.
CORES = int(os.environ.get("CORES") or 0) or (os.cpu_count() or 4)


def pool_size(cap=8):
    try:
        with open(os.environ["JOBS_FILE"]) as fh:
            n = int(fh.read().strip())
    except Exception:
        n = int(os.environ.get("EXTRACT_JOBS") or 1)
    return max(1, min(cap, CORES, max(4, n)))

# The customization tree names folders by weapon CLASS (pist_/rif_/smg_/snip_/
# shot_/mach_), which is NOT the cs2-lib model key the plugin serves under.
# Stripping the prefix covers most; these are the ones it doesn't.
CLASS_PREFIX = ("pist_", "rif_", "smg_", "snip_", "shot_", "mach_")
FOLDER_KEY = {
    "glock18": "glock",
    "cz_75": "cz75a",
    "m249para": "m249",
    "m4a1_s": "m4a1_silencer",  # rif_m4a1 is the M4A4, whose key is plain m4a1
    # UNVERIFIED: pist_223 is the USP-S by elimination (it is the only pistol
    # folder left once every other one is accounted for), not by confirmation.
    # If usp_silencer renders wrong while its neighbours are right, suspect this.
    "223": "usp_silencer",
}
WANTED = {  # composite param -> served filename
    "g_tAmbientOcclusion": "ao.png",     # R=cavity G=ao A=noPaint
    "g_tMasks": "masks.png",             # paint-by-number RGB
    "g_tColor": "color.png",             # base weapon albedo
    "g_tMetalness": "metalness.png",     # R=rough G=metal
    # Needed by the PROJECTED paint styles, 2 (Spraypaint) and 5 (Anodized
    # Airbrushed). Those two do not sample the pattern in paint-UV space at all:
    # csgo_customweapon combo 293 builds the pattern coordinate in the fragment
    # shader from g_tPosition via a triplanar projection, weighted by the
    # object-space normal in g_tSurface. Without these, an airbrushed graphic
    # authored as a side elevation gets smeared across the whole unwrap —
    # Desert Eagle | Blaze puts flames on the grip.
    #
    # g_tPosition is declared RGBA16161616F. If VRF's default PNG export
    # quantises it to 8 bits the position will stair-step visibly under the
    # pattern magnification — check the exported format and prefer 16-bit PNG
    # or EXR if so.
    "g_tPosition": "position.png",       # object-space position, paint-UV space
    "g_tSurface": "surface.png",         # object-space normal, paint-UV space
}

FLOATS = {"g_flWeaponLength1": "weaponLength", "g_flUvScale1": "uvScale"}
# Channel packing is not fixed — it depends on this feature flag. Ground truth,
# csgo_composite_inputs.slang:
#   F_SEPARATE_CHANNEL_INPUTS=1 -> g_tAmbientOcclusion R=Cavity G=AO A=NoPaint
#   F_SEPARATE_CHANNEL_INPUTS=0 -> the pre-packed Source1 AO texture (B=cavity)
# The compositor reads cavity from the wrong channel without it, and on an HD
# map B is 0.000 everywhere, which zeroes wear-through entirely.
INTS = {"F_SEPARATE_CHANNEL_INPUTS": "separateChannels"}
MODEL_KEY = json.loads(os.environ.get("MODEL_KEY_JSON") or "{}")
# The models tree names two things differently from the GLB basenames it is
# otherwise identical to. Verified by diffing all 36 HD vmat stems against MAP:
# these are the ONLY discrepancies, so a silent .get() would drop exactly one
# weapon's HD bundle and nothing would say so.
MODEL_KEY["weapon_pist_glock"] = "glock"  # GLB is weapon_pist_glock18

# Knives break the naming rule the guns follow. Their GLB keeps the class prefix
# (weapon_knife_bayonet.glb, so MAP must key on that for the §3 rename) but their
# vmat DROPS it: .../knife/knife_bayonet/materials/composite_inputs/
# knife_bayonet_composite_inputs.vmat_c. Keying only on the GLB name silently
# yields no bundle and knives render on the generic ao/color fallback — visible
# as uniform wear, not as an error. Alias the prefix-less stem to the same key.
for _glb_base, _key in list(MODEL_KEY.items()):
    if _glb_base.startswith("weapon_knife_"):
        MODEL_KEY[_glb_base[len("weapon_"):]] = _key

# The vmat_c's KV3 payload is compressed, so scanning the raw bytes for strings
# recovers nothing (confirmed: 36 files dumped, 0 textures found). Ask the CLI
# to print just the DATA block instead — that path walks resource.Blocks and
# calls WriteText(), which inflates the KV3 without ever going near
# MaterialExtract, so it sidesteps the VCS 71 shader wall that -d hits.
#
# Params serialise as a list of { m_name = "g_tColor" m_pValue = resource:"..." }
# entries, so read the tokens in order and pair each name with the next value
# of the right shape rather than trying to regex the record as a whole.
TOKEN = re.compile(r'"([^"]*)"|(-?\d+(?:\.\d+)?)')

def scan(path):
    out = subprocess.run([cli, "-i", path, "-b", "DATA"],
                         capture_output=True, text=True, check=False).stdout
    # findall() reports a non-participating group as "" rather than None, which
    # makes quoted and numeric tokens indistinguishable — finditer does not.
    textures, floats, pending = {}, {}, None
    for m in TOKEN.finditer(out):
        tok, is_quoted = (m.group(1), True) if m.group(1) is not None else (m.group(2), False)
        if is_quoted and (tok in WANTED or tok in FLOATS or tok in INTS):
            pending = tok
        elif pending is None:
            continue
        elif pending in WANTED:
            if is_quoted and tok.endswith((".vtex", ".vtex_c")):
                textures[pending] = tok
                pending = None
        elif not is_quoted:
            if pending in INTS:
                floats[INTS[pending]] = bool(int(float(tok)))
            else:
                floats[FLOATS[pending]] = float(tok)
            pending = None
    return textures, floats

vmats = []
for root, _dirs, files in os.walk(raw):
    for f in files:
        if f.endswith("_composite_inputs.vmat_c"):
            vmats.append(os.path.join(root, f))
print(f"--- Found {len(vmats)} composite_inputs vmats")
if not vmats:
    # Don't abort — 3c still has work to do — but never let this read as success.
    print("!! NONE matched: the VPK filter is wrong, every weapon will fall back "
          "to generic ao/cavity/baseColor", file=sys.stderr)

made = 0
unmapped, unscannable, missing_tex = [], [], []

# Each scan() is its own CLI process that re-opens the 132k-entry VPK index, and
# there are ~148 of them — serially that is minutes of pure startup cost with the
# CPU mostly idle. They are independent and read-only, so run them up front on a
# pool and let the loop below consume the results.

# Unit-level progress for the panel. Written to the same file the shell uses —
# see the `progress` helper there for why it is a file and not stdout.

def progress(step, done, total, state="running", secs=None):
    """Update this step's unit count in the shared progress file. Read-modify-
    write because the file holds every step, not just the current one.

    `state="done"` with `secs` closes a step the way the shell's `step` helper
    does, for a program that spans more than one step."""
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        try:
            with open(pf) as fh:
                doc = json.load(fh)
        except Exception:
            doc = {"steps": []}
        for s in doc.get("steps", []):
            if s["name"] == step:
                s["state"] = state
                s["done"], s["total"] = done, total
                if secs is not None:
                    s["secs"] = secs
                break
        else:
            # The step id must exist in the shell's STEPS list or the update
            # lands nowhere and the row sits indeterminate forever — which is
            # exactly how "paint-textures" vs "paint-chain" hid for a whole run.
            print(f"!! progress: no step named {step!r} — check STEPS in the shell",
                  file=__import__("sys").stderr)
        doc["at"] = __import__("datetime").datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

from concurrent.futures import ThreadPoolExecutor
_ordered = sorted(vmats)
with ThreadPoolExecutor(max_workers=pool_size(CORES)) as _pool:
    SCANNED = dict(zip(_ordered, _pool.map(scan, _ordered)))

# Pre-extract every texture these bundles reference, in ONE pass. `-f` takes a
# comma-separated list of exact paths (and only honours exact paths when `-e` is
# omitted), so ~540 individual CLI calls — each re-opening the 132k-entry archive
# index — collapse into a handful. This step was 7m09s almost entirely on that
# startup cost.
_all_vtex = sorted({
    (v[:-2] if v.endswith("_c") else v) + "_c"
    for _tex, _ in SCANNED.values() for v in _tex.values()
})
print(f"--- Pre-extracting {len(_all_vtex)} composite-input textures…", flush=True)
_BATCH = 150
_workers = pool_size()
for _i in range(0, len(_all_vtex), _BATCH):
    _batch = _all_vtex[_i:_i + _BATCH]
    _stride = max(1, (len(_batch) + _workers - 1) // _workers)
    _slices = [_batch[j:j + _stride] for j in range(0, len(_batch), _stride)]
    with ThreadPoolExecutor(max_workers=len(_slices)) as _pool:
        list(_pool.map(
            lambda paths: subprocess.run(
                [cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(paths)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False),
            _slices))
    progress("composite-inputs", min(_i + _BATCH, len(_all_vtex)), len(_all_vtex))

for vmat_path in _ordered:
    base = os.path.basename(vmat_path)
    folder = os.path.basename(os.path.dirname(vmat_path))
    if folder == "customization":  # default_composite_inputs.vmat_c, no weapon
        continue
    # ssg08 ships a separate scope body; the primary bundle is the one we want
    if "_scope_" in base or "_2_" in base:
        continue
    # Two trees, two bundles. The models tree (.../materials/composite_inputs/)
    # is the HD body's set and lands in <key>.inputs.hd; the customization tree
    # is the legacy body's and keeps <key>.inputs. See the shell comment above.
    if folder == "composite_inputs":
        stem = base[: -len("_composite_inputs.vmat_c")]
        key = MODEL_KEY.get(stem)
        if not key:
            # Knives and test_shape legitimately have no weapon model key (the
            # plugin does not serve them yet) — those are expected and quiet.
            # An unmapped weapon_* stem is a real gap and must be reported.
            if stem.startswith("weapon_"):
                unmapped.append(f"{stem}.inputs.hd -> (no model key)")
            continue
        out_dir = os.path.join(dest, f"{key}.inputs.hd")
    else:
        stripped = folder
        for p in CLASS_PREFIX:
            if stripped.startswith(p):
                stripped = stripped[len(p):]
                break
        key = FOLDER_KEY.get(stripped, stripped)
        out_dir = os.path.join(dest, f"{key}.inputs")

    label = os.path.basename(out_dir)
    textures, floats = SCANNED[vmat_path]
    if not textures:
        # Block dump failed or the param names moved — say so per-weapon rather
        # than emit a half-empty bundle.
        unscannable.append(label)
        continue
    if not os.path.isfile(os.path.join(dest, f"{key}.glb")):
        # Every bundle must land on a model the plugin actually serves. A key
        # that matches no .glb is a mapping bug, and it fails silently at
        # runtime as a 404 the viewer papers over with generic defaults.
        unmapped.append(f"{label} -> {key}")

    meta = {"textures": {}, **floats}
    os.makedirs(out_dir, exist_ok=True)
    for param, vtex in textures.items():
        vtex = vtex[:-2] if vtex.endswith("_c") else vtex
        # Already on disk from the batched pre-extract above.
        # The CLI picks the output container from the texture's FORMAT, so an
        # 8-bit map lands as .png but a float one does not. g_tPosition is
        # RGBA16161616F (verified: 1024x1024, decodes to RgbaF32) and comes out
        # as .exr.
        #
        # This loop used to hardcode ".png" and skip anything else in silence.
        # That is exactly how the v2 run produced 89 bundles with `surface` and
        # NO `position` while logging nothing at all: 27k lines, zero mentions.
        # Probe the real extensions and say so loudly when a wanted map yields
        # nothing.
        stem = os.path.join(raw, vtex[: -len(".vtex")])
        src = next((stem + e for e in (".png", ".exr", ".pfm", ".tif", ".tga")
                    if os.path.isfile(stem + e)), None)
        if src:
            out_name = WANTED[param]
            # Keep the extension the CLI actually produced; meta.json records the
            # real filename so the loader never has to guess.
            out_name = os.path.splitext(out_name)[0] + os.path.splitext(src)[1]
            shutil.copyfile(src, os.path.join(out_dir, out_name))
            meta["textures"][out_name.split(".")[0]] = out_name
        else:
            missing_tex.append(f"{label}:{param}")
    if meta["textures"]:
        with open(os.path.join(out_dir, "meta.json"), "w") as fh:
            json.dump(meta, fh)
        made += 1
        print(f"---   {label}: {' '.join(sorted(meta['textures']))}")
    else:
        shutil.rmtree(out_dir, ignore_errors=True)
        unscannable.append(label)

# ---- Translucent-magazine UV masks --------------------------------------------
# The P90's magazine is clear plastic: in-game the paint shows THROUGH it,
# slightly smoked. The viewer approximates that with a per-weapon mask of the
# magazine's UV islands (mag.png), which the compositor darkens. Baked from the
# mag's own GLB (same texture atlas as the body) rather than guessed from
# texture channels — ao.a marks the mag but also marks bare hardware, and no
# channel separates them (measured; see tools/shadertest/README.md).
# ONLY weapons whose mag is actually translucent belong here: baking this for
# an opaque painted mag (AK-47 etc.) would wrongly darken its paint.
TRANSLUCENT_MAGS = {"p90"}  # models-tree folder == cs2-lib key for these

def bake_mag_mask(glb_path, out_png, size=1024):
    import zlib, struct as st
    d = open(glb_path, "rb").read()
    jlen = st.unpack_from("<I", d, 12)[0]
    doc = json.loads(d[20:20 + jlen])
    binoff = 20 + jlen + 8
    def acc(i):
        a = doc["accessors"][i]; bv = doc["bufferViews"][a["bufferView"]]
        off = binoff + bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        fmt = {5126: "f", 5123: "H", 5125: "I"}[a["componentType"]]
        n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a["type"]]
        cnt = a["count"] * n
        import struct as st2
        return [st2.unpack_from("<" + fmt * n, d, off + k * st2.calcsize("<" + fmt * n))
                for k in range(a["count"])]
    prim = doc["meshes"][0]["primitives"][0]
    uv = acc(prim["attributes"]["TEXCOORD_0"])
    idx = [i[0] for i in acc(prim["indices"])]
    grid = bytearray(size * size)
    for t in range(0, len(idx), 3):
        pts = [(uv[idx[t + k]][0] * size, uv[idx[t + k]][1] * size) for k in range(3)]
        (x1, y1), (x2, y2), (x3, y3) = pts
        minx, maxx = max(0, int(min(x1, x2, x3))), min(size - 1, int(max(x1, x2, x3)) + 1)
        miny, maxy = max(0, int(min(y1, y2, y3))), min(size - 1, int(max(y1, y2, y3)) + 1)
        den = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3)
        if abs(den) < 1e-9:
            continue
        for py in range(miny, maxy + 1):
            row = py * size
            for px in range(minx, maxx + 1):
                a_ = ((y2 - y3) * (px + 0.5 - x3) + (x3 - x2) * (py + 0.5 - y3)) / den
                b_ = ((y3 - y1) * (px + 0.5 - x3) + (x1 - x3) * (py + 0.5 - y3)) / den
                if a_ >= 0 and b_ >= 0 and (1 - a_ - b_) >= 0:
                    grid[row + px] = 255
    # minimal grayscale PNG, stdlib only — the game node has no PIL
    def chunk(tag, data):
        import zlib as z
        c = tag + data
        return st.pack(">I", len(data)) + c + st.pack(">I", z.crc32(c) & 0xFFFFFFFF)
    rows = b"".join(b"\x00" + bytes(grid[y * size:(y + 1) * size]) for y in range(size))
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", st.pack(">IIBBBBB", size, size, 8, 0, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows, 6))
           + chunk(b"IEND", b""))
    open(out_png, "wb").write(png)
    return sum(1 for v in grid if v) / len(grid)

for mkey in sorted(TRANSLUCENT_MAGS):
    import glob as _g
    cands = [g for g in _g.glob(os.path.join(raw_models, "weapons/models", mkey, "*_mag.glb"))
             if "_physics" not in g]
    if not cands:
        print(f"!! {mkey}: translucent mag expected but no *_mag.glb found", file=sys.stderr)
        continue
    # Write into BOTH bundles. This used to land only in <key>.inputs, so every
    # CS2-native finish — which loads <key>.inputs.hd — got uHasMag = false and
    # no smoked magazine at all. Confirmed against the live mount after the
    # 2026-07-20 rerun: p90.inputs had mag, p90.inputs.hd did not.
    #
    # OPEN: the source *_mag.glb comes from the models (HD) tree, so this mask
    # is authored against the HD unwrap — which makes the legacy copy the
    # suspect one, not the HD copy. Legacy and HD unwraps genuinely differ (see
    # loadWeaponInputs), so if a legacy-finish P90 shows the darkening in the
    # wrong place, the legacy bundle needs its own bake from the legacy mag
    # model rather than this one.
    wrote = []
    for suffix in (".inputs", ".inputs.hd"):
        inputs_dir = os.path.join(dest, f"{mkey}{suffix}")
        meta_path = os.path.join(inputs_dir, "meta.json")
        if not os.path.isfile(meta_path):
            continue
        cov = bake_mag_mask(cands[0], os.path.join(inputs_dir, "mag.png"))
        meta = json.load(open(meta_path))
        meta.setdefault("textures", {})["mag"] = "mag.png"
        json.dump(meta, open(meta_path, "w"))
        wrote.append(f"{suffix.lstrip('.')} {cov*100:.0f}%")
    if wrote:
        print(f"---   {mkey}: mag mask baked ({', '.join(wrote)})")
    else:
        print(f"!! {mkey}: translucent mag but no composite-input bundle to write into",
              file=sys.stderr)

print(f"--- Composite inputs for {made} weapons")
if unscannable:
    print(f"!! No textures recovered for {len(unscannable)}: {', '.join(sorted(unscannable))}",
          file=sys.stderr)
    print("!! If this is ALL of them, run: $CLI -i <a_composite_inputs.vmat_c> -b DATA "
          "and check whether the block prints at all.", file=sys.stderr)
if unmapped:
    print(f"!! Bundles with no matching .glb (folder -> key): {', '.join(sorted(unmapped))}",
          file=sys.stderr)
if missing_tex:
    # Grouped by PARAM, because "every weapon is missing the same one" and "one
    # weapon is missing everything" are different bugs and the flat list hides
    # which you have. A param missing across the board means the CLI wrote an
    # extension this script does not recognise — that is how g_tPosition was
    # dropped from all 89 bundles in v2 without a single line of output.
    by_param = {}
    for item in missing_tex:
        by_param.setdefault(item.split(":")[-1], []).append(item.split(":")[0])
    for param, labels in sorted(by_param.items()):
        print(f"!! {param}: no decompiled file for {len(labels)} weapon(s)"
              + (" — ALL of them, so the CLI is writing a format this script "
                 "does not look for; check $RAW for the real extension."
                 if len(labels) == made else f": {', '.join(sorted(labels)[:8])}"),
              file=sys.stderr)
PYEOF

fi

# ---- 3b2. 2048 copies of the large composite inputs --------------------------
# v39. The HD gun bundles ship color/metalness (and some masks) at 4096, and the
# compositor renders at 2048 for every style but the projected two — where the
# GPU then reads the 4096 map at its 2048 mip. This writes that mip once, as
# <name>.2048.png beside the original, and lists it in meta.json `textures2048`;
# the client swaps it in only at a cap of 2048 or less. `textures` and every
# original are untouched, so a client that predates this reads exactly what it
# always did. Per channel, sRGB-correct for ao/color, RGB under zero alpha kept,
# 8-bit RGBA PNG (the shape src/rawPng.ts decodes for Safari). Incremental: a
# copy whose source is unchanged (fingerprinted inside the PNG) is kept, so only
# the first run, or a CS2 update that changes an input, pays ~2s a texture.
if step_if "inputs-2048"; then
  # Not fatal: without the copies every client loads the full-size inputs, which
  # is what they did before this step existed.
  if ! node "$(dirname "$0")/lighten-assets.mjs" inputs-2048 --models "$DEST" --step inputs-2048; then
    echo "!! 2048 composite inputs failed — clients load the full-size inputs."
  fi
fi

# ---- 3b4. LCrew fork: the composite inputs again, as exact lossless WebP -------
# <name>.webp beside every input PNG and every .2048.png copy (so AFTER
# inputs-2048), listed in meta.json `webp` — a field older clients ignore;
# `textures`, `textures2048` and every PNG stay as they were, so the installed
# plugin, which shares this mount, loads exactly what it always did. Each copy
# is decoded back and compared with its PNG byte for byte (RGB under zero alpha
# included) and listed only if it matches. ~33% fewer bytes (an HD AK-47's
# bundle 46MB -> 31MB). Clients take a copy only where their WebP decode is
# exact: inputs with an alpha channel stay PNG in Safari. Incremental (sources
# fingerprinted in <dir>/webp-src.json): the first run is a few seconds a
# texture, niced, three at a time; after that it stats the files and exits.
# No version bump: a scoped run (ONLY_STEPS=inputs-webp) is all it needs.
if step_if "inputs-webp"; then
  # Not fatal: without the copies every client loads the PNGs, as before.
  if ! node "$(dirname "$0")/lighten-assets.mjs" inputs-webp --models "$DEST" --step inputs-webp; then
    echo "!! WebP composite inputs failed — clients load the PNG inputs."
  fi
fi

# ---- 3c. Keychain (charm) anchor points --------------------------------------
if step_if "charm-anchors"; then
# Where a charm hangs is baked into the weapon model as an attachment named
# "keychain" (parented to bone weapon_hand_r), and it is hand-placed per weapon
# — the AK's sits forward of the ejection port while the M4A4's sits behind it,
# so no geometric rule can stand in for it. CS2 also ignores the keychain
# offset_x/y/z we send on inspect links, which makes the attachment the ONLY
# thing that decides position.
#
# The GLB export drops attachments (and bones) entirely — verified against the
# shipped models — but decompiling vmdl_c to TEXT keeps an AttachmentList. So
# decompile a second time without the glTF flags and pull the anchors out.
#
# The raw .vmdl text is kept alongside the parsed JSON on purpose: extraction
# runs on the game node and is slow, so if the parser ever needs fixing we can
# do it from the dump instead of asking for another run.
echo "--- Extracting keychain anchors…"
RAW_ATT="$WORK/raw_att"
mkdir -p "$RAW_ATT" "$DEST/attachments"
"$CLI" -i "$VPK" -o "$RAW_ATT" -d \
  -f "weapons/models/" -e "vmdl_c" >/dev/null 2>&1 || true

RAW_ATT="$RAW_ATT" DEST="$DEST" python3 - <<'PYEOF'
import json, os, re, shutil

raw, dest = os.environ["RAW_ATT"], os.environ["DEST"]
FOLDER_KEY = {"glock18": "glock", "m4a4": "m4a1"}  # cs2-lib naming quirks

# VRF writes: { _class = "Attachment" name = "keychain" ... parent_bone = "..."
#              relative_origin = [ 1.0, 2.0, 3.0 ] ... }
# Split on the class marker and parse each block on its own — one big regex
# across the file happily matches a name from one attachment against an origin
# from the next.
NAME = re.compile(r'name\s*=\s*"([^"]+)"')
BONE = re.compile(r'parent_bone\s*=\s*"([^"]*)"')
ORIGIN = re.compile(r'relative_origin\s*=\s*\[([^\]]*)\]')

def attachments_in(text):
    out = {}
    for block in text.split('_class = "Attachment"')[1:]:
        # Stop at the end of this block so we can't read the next one's fields.
        block = block[: block.find("_class") if "_class" in block else len(block)]
        name, origin = NAME.search(block), ORIGIN.search(block)
        if not name or not origin:
            continue
        try:
            xyz = [float(v) for v in origin.group(1).replace(",", " ").split()][:3]
        except ValueError:
            continue
        if len(xyz) != 3:
            continue
        bone = BONE.search(block)
        out[name.group(1)] = {"parent_bone": bone.group(1) if bone else None, "origin": xyz}
    return out

anchors, kept, vmdls = {}, 0, 0
for root, _dirs, files in os.walk(raw):
    for f in files:
        if not f.endswith(".vmdl"):
            continue
        vmdls += 1
        path = os.path.join(root, f)
        try:
            text = open(path, encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        found = attachments_in(text)
        # Keep every attachment, not just the keychain: muzzle_flash and
        # shell_eject land on unmistakable features, which is how the viewer
        # calibrates the Source -> glTF axis swizzle without guessing.
        if not any(k.startswith("keychain") for k in found):
            continue
        folder = os.path.relpath(path, raw).split(os.sep)[2]
        key = FOLDER_KEY.get(folder, folder)
        anchors[key] = found
        kept += 1
        shutil.copyfile(path, os.path.join(dest, "attachments", key + ".vmdl"))

with open(os.path.join(dest, "keychain-anchors.json"), "w") as fh:
    json.dump(anchors, fh, indent=1, sort_keys=True)
print(f"--- Scanned {vmdls} .vmdl files; keychain anchors for {kept} weapons")
if not kept:
    print("!!! No keychain attachments found — the raw dump in attachments/ is")
    print("!!! empty too, which means -d did not emit text .vmdl. Say so and")
    print("!!! the parser can be pointed at whatever it DID emit.")

# ---- attachment space -> the space the GLB mesh actually uses ----------------
# Attachments are relative to bone `weapon_offset`, but VRF bakes that bone's
# world transform into the exported vertices and then drops the bone. So mesh
# space is offset from attachment space by the accumulated bone chain, and
# without adding it back a charm lands metres from the gun. (Curve-fitting the
# offset from the silhouette gets close enough to look right and is wrong —
# the M4A4 fit landed on 18.22 against a true 18.234869.)
BONE_ORIGIN = re.compile(r'origin = \[([^\]]+)\]')
BONE_ANGLES = re.compile(r'angles = \[([^\]]+)\]')

def bone_chain(text, target="weapon_offset"):
    """Model-space position of `target`, plus the largest rotation on the chain
    that ACTUALLY moves it — `target` and its ancestors only. Translation-only:
    every shipped weapon has ~0 rotation in this chain (verified across all 34),
    so applying an unverified Euler order would be guesswork. max_angle is
    returned so a future model that DOES rotate the anchor shows up loudly
    instead of silently misplacing the charm. Rotations on sibling/cousin bones
    (e.g. g3sg1's charging_handle at 90°) never touch the anchor, so they are
    NOT counted — measuring them just cries wolf on every game update."""
    stack, cur, found, max_angle = [], None, None, 0.0
    for line in text.split("\n"):
        if '_class = "Bone"' in line:
            cur = {"depth": len(line) - len(line.lstrip("\t")), "name": None,
                   "origin": [0.0, 0.0, 0.0]}
            continue
        if cur is None:
            continue
        m = NAME.search(line)
        if m:
            cur["name"] = m.group(1)
            continue
        m = BONE_ORIGIN.search(line)
        if m:
            try:
                cur["origin"] = [float(v) for v in m.group(1).replace(",", " ").split()][:3]
            except ValueError:
                pass
            continue
        m = BONE_ANGLES.search(line)
        if m:  # angles closes the bone record
            try:
                angles = [float(v) for v in m.group(1).replace(",", " ").split()][:3]
            except ValueError:
                angles = [0.0, 0.0, 0.0]
            while stack and stack[-1]["depth"] >= cur["depth"]:
                stack.pop()
            parent = stack[-1] if stack else None
            cur["abs"] = ([p + c for p, c in zip(parent["abs"], cur["origin"])]
                          if parent else list(cur["origin"]))
            cur["angles"] = angles
            stack.append(cur)
            if cur["name"] == target:
                found = cur["abs"]
                # stack is now target + its ancestors: the only bones whose
                # rotation can move the anchor.
                max_angle = max([0.0] + [abs(a) for b in stack for a in b["angles"]])
            cur = None
    return found, max_angle

# GLB node matrix, identical on every shipped weapon: local X -> world Z,
# local Y -> world X, local Z -> world Y, scale 0.0254 (inches -> metres).
S = 0.0254
world = {}
rotated = []
skipped = []
for key, found in sorted(anchors.items()):
    kc = found.get("keychain") or found.get("keychain_legacy")
    if not kc:
        continue
    path = os.path.join(dest, "attachments", key + ".vmdl")
    try:
        base, max_angle = bone_chain(open(path, encoding="utf-8", errors="replace").read())
    except OSError:
        skipped.append((key, "no attachments/.vmdl dumped"))
        continue
    if base is None:
        # No `weapon_offset` bone. Dual-wield rigs (elite) parent their
        # attachments to weapon_r/weapon_l instead, so the single-weapon base
        # correction does not apply — they need their own placement handling.
        skipped.append((key, "no weapon_offset bone (dual-wield rig?)"))
        continue
    if max_angle > 0.01:
        rotated.append((key, round(max_angle, 3)))
    # Do NOT fold `base` into the anchor. Two different spaces:
    #
    #   our GLB       - attachment origin ONLY. Attachments are parented to
    #                   `weapon_offset`, which sits at [0,0,0]. The `weapon`
    #                   bone that `base` comes from is a SIBLING, not an
    #                   ancestor, so VRF never bakes it into the vertices.
    #   game offsets  - attachment origin + base, in Source inches.
    #
    # Folding base in made the anchor a game-space value that the viewer then
    # read as a GLB position. On the M4A4 (base x=18.23) that pinned the charm
    # past the muzzle; confirmed in game that muzzle_flash 18.455 + base 18.235
    # = 36.69 is the muzzle, so base belongs to the offsets, not the geometry.
    # The viewer adds/removes it when crossing between the two spaces.
    o = kc["origin"]
    world[key] = {
        "keychain": [round(o[1] * S, 6), round(o[2] * S, 6), round(o[0] * S, 6)],
        "base": [round(v, 4) for v in base],
    }

with open(os.path.join(dest, "charm-anchors.json"), "w") as fh:
    json.dump(world, fh, indent=1, sort_keys=True)
print(f"--- Charm anchors (viewer space) for {len(world)} weapons")
if skipped:
    print(f"!!! No charm anchor written for {len(skipped)} weapon(s) with a "
          f"keychain attachment: {skipped}")
if rotated:
    print(f"!!! Bone rotation in the weapon_offset chain: {rotated}")
    print("!!! The chain is translation-only — these anchors may be off.")
PYEOF

fi

# ---- 3d. Sticker slot markup + charm placement surfaces ----------------------
if step_if "sticker-markup"; then
# TWO markup blocks live side by side in the same DATA dump, so one invocation
# recovers both: `StickerMarkup` (UV anchors, below) and `KeychainMarkup` (the
# authored surfaces a charm may hang from).
#
# KeychainMarkup is worth spelling out because it replaces a pile of inference.
# Each record is one QUAD — `Corners`, 4 corners x XYZ — plus the `BoneName`
# that animates it and a `LegacyModel` flag selecting the body variant. Measured
# on this build: 2,155 quads across 35 weapons, 1,932 of them on `weapon_offset`
# and the rest on moving parts (slide, bolt, magazine, silencer, pump…).
#
# THE CORNERS ARE ALREADY IN GLB SPACE. Verified against every weapon's GLB
# POSITION accessor bounds: 32/32 fit as-is, 1/32 fit with `base` added, and the
# tight ones touch the mesh bound to 3 decimal places. So unlike the keychain
# ATTACHMENT — which is bone-relative and needs base folded in — this data needs
# no transform to be used by the viewer at all. `BoneName` names the bone that
# MOVES the quad, not the frame it is written in.
#
# Why not just take cs2-lib's `keychainPosition{X,Y,Z}{Min,Max}`: those are
# derived from this same block and they are accurate (20 of 34 weapons identical
# to ours, 14 looser by at most 0.561"), but they are an axis-aligned BOX. A box
# is enough to reject an out-of-range placement and useless for putting a charm
# flush against the weapon, which needs the surfaces themselves.
#
# Also covers `elite`, the one weapon with no charm anchor at all (dual-wield
# rigs have no `weapon_offset` bone, so §3c skips it): its quads arrive under
# `weapon_r`/`weapon_l`, which is the placement data that gap was missing.
# Per-weapon sticker slot anchors, in the weapon's TEXCOORD_1 UV space.
#
# CS2 does not project stickers as 3D decals — it composites them in UV space
# through a mask, so every slot has a hand-authored anchor. Without these the
# viewer falls back to guessing a position from the silhouette, which is a
# different space entirely and never lines up.
#
# These live in the vmdl_c's DATA block under m_modelInfo.m_keyValueText.
# Decompiling the model (step 2) does NOT recover them: VRF's ModelExtract
# re-emits only a whitelist of keys and StickerMarkup isn't on it — which is why
# the keychain attachment came through and this didn't. `-b DATA` prints the
# block verbatim as KV3 text instead, sidestepping the whitelist. Same trick as
# §3b, and likewise it never resolves a shader, so the VCS-71 noise is absent.
#
# One invocation for every model: the dump delimits files with `[n/m] <path>`.
echo ""
echo "--- Extracting sticker slot markup…"
CLI="$CLI" VPK="$VPK" DEST="$DEST" python3 - <<'PYEOF'
import json, os, re, subprocess

cli, vpk, dest = os.environ["CLI"], os.environ["VPK"], os.environ["DEST"]
MODEL_KEY = json.loads(os.environ.get("MODEL_KEY_JSON") or "{}")

proc = subprocess.run(
    [cli, "-i", vpk, "-f", "weapons/models/", "-e", "vmdl_c", "-b", "DATA"],
    capture_output=True, text=True, errors="replace",
)

HEADER = re.compile(r"^\[\d+/\d+\]\s+(\S+)\s*$")
sections, cur, buf = {}, None, []
for line in proc.stdout.splitlines():
    m = HEADER.match(line)
    if m:
        if cur:
            sections[cur] = buf
        cur, buf = m.group(1), []
    elif cur is not None:
        buf.append(line)
if cur:
    sections[cur] = buf

SCALAR = re.compile(r"^(\w+)\s*=\s*(\S.*)$")

def value(raw):
    raw = raw.strip()
    if raw.startswith('"') and raw.endswith('"'):
        return raw[1:-1]
    if raw.startswith("["):
        return [float(x) for x in raw.strip("[] ").split(",") if x.strip()]
    if raw in ("true", "false"):
        return raw == "true"
    try:
        return float(raw)
    except ValueError:
        return raw

NUMBER = re.compile(r"^-?\d")

def parse_markup(lines):
    """The array of slot records under `StickerMarkup`. Indentation-driven, which
    is what lets it read the nested Polygons tree without parsing KV3 in general.

    Each record carries `Polygons`: a list of objects whose `Vertices` are flat
    triangle soup in the SAME space as `Offset` (uv1 recentred on 0). That is the
    authored region the slot may be placed on, and it is the only ground truth
    for where a sticker is allowed to sit — cs2-lib's per-weapon bounds box is a
    rectangle around it that overshoots badly (measured on the M4A1-S: the box
    runs to u +1.007 where the real region ends at +0.467), so a drag clamped to
    the box lands on a UV that is not on the unwrap at all and the sticker
    silently stops moving."""
    try:
        i = next(n for n, l in enumerate(lines) if l.strip() == "StickerMarkup =")
    except StopIteration:
        return []
    j = i + 1
    while j < len(lines) and lines[j].strip() != "[":
        j += 1
    if j >= len(lines):
        return []
    base = len(lines[j]) - len(lines[j].lstrip("\t"))
    out, entry = [], None
    # Bracket depth inside a Polygons block: its own "[" takes it to 1 and the
    # matching "]" back to 0, which is what ends the block.
    in_poly, poly_depth = False, 0
    for line in lines[j + 1:]:
        # VRF separates array elements with a trailing comma ("\t\t},"), so the
        # record terminators are `},` and not `}`. Dropping it here rather than
        # comparing against both spellings also covers `],` and any scalar that
        # picks one up. Without this every record opens and none ever closes,
        # and the whole pass silently yields zero slots.
        stripped = line.strip().rstrip(",")
        indent = len(line) - len(line.lstrip("\t"))
        if in_poly:
            closes = stripped.count("]")
            poly_depth += stripped.count("[") - closes
            if closes and poly_depth <= 0:
                in_poly, poly_depth = False, 0
            elif entry is not None and NUMBER.match(stripped):
                entry.setdefault("_verts", []).extend(
                    float(x) for x in stripped.split(",") if x.strip()
                )
            continue
        if indent <= base and stripped == "]":
            break
        if indent == base + 1:
            if stripped == "{":
                entry = {}
            elif stripped == "}" and entry is not None:
                out.append(entry)
                entry = None
            continue
        if entry is None or indent != base + 2:
            continue
        if stripped == "Polygons =":
            in_poly, poly_depth = True, 0  # the "[" on the next line opens it
            continue
        m = SCALAR.match(stripped)
        if m:
            entry[m.group(1)] = value(m.group(2))
    return out

def slot(rec):
    off = rec.get("Offset")
    if not isinstance(off, list) or len(off) != 2:
        return None
    try:
        out = {
            "index": int(rec["Index"]),
            "mesh": str(rec.get("Mesh") or "body_hd"),
            "offset": [round(float(off[0]), 6), round(float(off[1]), 6)],
            "scale": float(rec["Scale"]),
            # Turns: ValveResourceFormat reads it as Rotation * 360 degrees
            # (ModelExtract.Markup.cs).
            "rotation": float(rec.get("Rotation") or 0.0),
        }
    except (KeyError, TypeError, ValueError):
        return None
    special = rec.get("SpecialIdentifier")
    if special:
        out["special"] = str(special)
    # The authored region, as flat triangle soup (x,y per vertex, 3 vertices per
    # triangle) in the same space as Offset. Dropped when it isn't whole
    # triangles — a partial region would silently shrink where a sticker may go.
    verts = rec.get("_verts")
    if isinstance(verts, list) and len(verts) >= 6 and len(verts) % 6 == 0:
        out["region"] = [round(float(v), 5) for v in verts]
    return out

def parse_keychain(lines):
    """The array of quad records under `KeychainMarkup`.

    Same indentation walk as parse_markup, but the payload is `Corners` — a flat
    list of 4 corners x XYZ — rather than a nested Polygons tree, so the bracket
    tracking only has to survive one level.

    Corners are in GLB space already (see the header note): no base, no cal, no
    pose. `BoneName` says which bone MOVES the quad, not which frame it is in.
    """
    try:
        i = next(n for n, l in enumerate(lines) if l.strip() == "KeychainMarkup =")
    except StopIteration:
        return []
    j = i + 1
    while j < len(lines) and lines[j].strip() != "[":
        j += 1
    if j >= len(lines):
        return []
    base = len(lines[j]) - len(lines[j].lstrip("\t"))
    out, entry = [], None
    in_corners, depth = False, 0
    for line in lines[j + 1:]:
        # Same trailing-comma rule as parse_markup — VRF writes `},` and `],`.
        stripped = line.strip().rstrip(",")
        indent = len(line) - len(line.lstrip("\t"))
        if in_corners:
            closes = stripped.count("]")
            depth += stripped.count("[") - closes
            if closes and depth <= 0:
                in_corners, depth = False, 0
            elif entry is not None and NUMBER.match(stripped):
                entry.setdefault("_corners", []).extend(
                    float(x) for x in stripped.split(",") if x.strip()
                )
            continue
        if indent <= base and stripped == "]":
            break
        if indent == base + 1:
            if stripped == "{":
                entry = {}
            elif stripped == "}" and entry is not None:
                out.append(entry)
                entry = None
            continue
        if entry is None or indent != base + 2:
            continue
        if stripped == "Corners =":
            in_corners, depth = True, 0
            continue
        m = SCALAR.match(stripped)
        if m:
            entry[m.group(1)] = value(m.group(2))
    return out


def quad(rec):
    corners = rec.get("_corners")
    # Exactly four XYZ corners or nothing. A truncated quad would define a
    # surface that isn't there, and the viewer would snap a charm onto it.
    if not isinstance(corners, list) or len(corners) != 12:
        return None
    return {
        # Named to match sticker-markup's `mesh`, so the viewer's existing
        # body-variant pick (body_hd / body_legacy) selects these too. An absent
        # LegacyModel means HD — same default the game applies.
        "mesh": "body_legacy" if rec.get("LegacyModel") is True else "body_hd",
        # The bone that animates this surface. `weapon_offset` (1,932 of the
        # 2,155 quads) is the static body; the rest ride a slide, bolt, magazine
        # or silencer and move with it. A consumer that can't follow a bone
        # should use the weapon_offset quads and skip the others rather than
        # place a charm on a part that will slide out from under it.
        "bone": str(rec.get("BoneName") or "weapon_offset"),
        "corners": [round(float(v), 5) for v in corners],
    }


markup, empty = {}, []
keychain, kc_empty = {}, []
for path, lines in sections.items():
    base = os.path.basename(path).replace(".vmdl_c", "")
    key = MODEL_KEY.get(base)
    if not key:
        continue  # a mag/prop vmdl, or a model we don't ship
    slots = [s for s in (slot(r) for r in parse_markup(lines)) if s]
    if slots:
        markup[key] = sorted(slots, key=lambda s: s["index"])
    else:
        empty.append(key)
    quads = [q for q in (quad(r) for r in parse_keychain(lines)) if q]
    if quads:
        keychain[key] = quads
    else:
        kc_empty.append(key)

with open(os.path.join(dest, "sticker-markup.json"), "w") as fh:
    json.dump(markup, fh, indent=1, sort_keys=True)
with open(os.path.join(dest, "keychain-markup.json"), "w") as fh:
    json.dump(keychain, fh, indent=1, sort_keys=True)

total = sum(len(v) for v in markup.values())
print(f"--- Sticker markup: {total} slots across {len(markup)} weapons")
if empty:
    # Knives and gloves genuinely have no sticker slots, so this list is only a
    # problem if a RIFLE shows up in it.
    print(f"---   no slots (expected for melee): {len(empty)} — {', '.join(sorted(empty)[:8])}")
if not markup:
    print("!!! No sticker markup recovered at all — sticker placement will fall "
          "back to the silhouette guess. Check the `-b DATA` output format.")

kc_total = sum(len(v) for v in keychain.values())
kc_bones = {}
for quads in keychain.values():
    for q in quads:
        kc_bones[q["bone"]] = kc_bones.get(q["bone"], 0) + 1
print(f"--- Charm surfaces: {kc_total} quads across {len(keychain)} weapons "
      f"({kc_bones.get('weapon_offset', 0)} on weapon_offset, "
      f"{len(kc_bones) - 1} other bone(s))")
if kc_empty:
    # Knives and gloves take no charm, so they belong here. A RIFLE in this list
    # means the charm has no authored surface to sit on and placement falls back
    # to the attachment point alone.
    print(f"---   no charm surfaces (expected for melee): {len(kc_empty)} — "
          f"{', '.join(sorted(kc_empty)[:8])}")
if not keychain:
    print("!!! No charm surfaces recovered at all — charm placement keeps the "
          "raycast lift. Check that `KeychainMarkup` is still in the DATA block.")
PYEOF

fi

# ---- 3d2. Sticker masks -------------------------------------------------------
if step_if "sticker-masks"; then
# Where a sticker may SHOW on each weapon body: csgo_weapon's
# `g_tStickerWepInputs` (csgo_weapon.slang: R = TextureStickerMask, G =
# TextureStickerCavity, ATI2N), authored in the body's UV0 — the main texture
# space, NOT the TEXCOORD_1 the sticker anchors live in (measured: the masks'
# white shapes are the UV0 islands exactly). The game draws stickers through it, so anything modelled
# on top of the sticker band — the C4's LCD module, wires and tape, a rifle's
# moving parts — hides the part of a sticker under it. Without it the viewer
# painted stickers straight over all of that.
#
# The weapon GLBs already name it: step 2 keeps each material's vmat params in
# extras.vmat.TextureParams, so no second pass over the archive's materials is
# needed — only the textures themselves, decompiled in batches like §3b's.
# One per BODY (the HD and legacy unwraps differ, and so do their masks), found
# by the mesh each material is drawn on.
#
# Output: <key>.stickermask.hd.webp / .legacy.webp, lossless (cwebp -exact, as
# model-textures does — the mask is data, and a lossy edge is a sticker cut in
# the wrong place), and sticker-masks.json { key: { body_hd: file, … } }.
echo ""
echo "--- Extracting sticker masks…"
CLI="$CLI" VPK="$VPK" DEST="$DEST" WORK="$WORK" python3 - <<'PYEOF'
import json, os, shutil, struct, subprocess

cli, vpk, dest, work = (os.environ[k] for k in ("CLI", "VPK", "DEST", "WORK"))
raw = os.path.join(work, "raw_stickermask")
shutil.rmtree(raw, ignore_errors=True)
os.makedirs(raw, exist_ok=True)

def glb_json(path):
    with open(path, "rb") as fh:
        head = fh.read(20)
        if len(head) < 20 or head[:4] != b"glTF":
            return None
        jlen = struct.unpack_from("<I", head, 12)[0]
        return json.loads(fh.read(jlen))

# key -> { body -> vtex path }
wanted = {}
for name in sorted(os.listdir(dest)):
    if not name.endswith(".glb"):
        continue
    try:
        doc = glb_json(os.path.join(dest, name))
    except Exception:
        continue
    if not doc:
        continue
    mats = doc.get("materials") or []
    mask_of = {}
    for i, m in enumerate(mats):
        tp = (((m.get("extras") or {}).get("vmat") or {}).get("TextureParams") or {})
        v = tp.get("g_tStickerWepInputs")
        if isinstance(v, str) and v.endswith(".vtex"):
            mask_of[i] = v
    if not mask_of:
        continue
    bodies = {}
    for mesh in doc.get("meshes") or []:
        mname = (mesh.get("name") or "").rsplit(".", 1)[-1]
        body = "body_legacy" if "legacy" in mname else "body_hd"
        for prim in mesh.get("primitives") or []:
            vtex = mask_of.get(prim.get("material"))
            if vtex:
                bodies.setdefault(body, vtex)
    if bodies:
        wanted[name[: -len(".glb")]] = bodies

paths = sorted({v + "_c" for b in wanted.values() for v in b.values()})
print(f"--- Sticker masks: {len(paths)} textures across {len(wanted)} models")
BATCH = 40
for i in range(0, len(paths), BATCH):
    subprocess.run([cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(paths[i:i + BATCH])],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)

have_cwebp = shutil.which("cwebp") is not None
index, missing = {}, []
for key, bodies in sorted(wanted.items()):
    for body, vtex in sorted(bodies.items()):
        stem = os.path.join(raw, vtex[: -len(".vtex")])
        src = next((stem + e for e in (".png", ".tga", ".tif") if os.path.isfile(stem + e)), None)
        if not src:
            missing.append(f"{key}:{body}")
            continue
        tag = "legacy" if body == "body_legacy" else "hd"
        out = f"{key}.stickermask.{tag}." + ("webp" if have_cwebp and src.endswith(".png") else src.rsplit(".", 1)[-1])
        tgt = os.path.join(dest, out)
        if out.endswith(".webp"):
            tmp = tgt + ".tmp.webp"
            r = subprocess.run(["cwebp", "-exact", "-lossless", "-q", "100", src, "-o", tmp],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            if r.returncode != 0 or not os.path.isfile(tmp):
                missing.append(f"{key}:{body} (cwebp)")
                continue
            os.replace(tmp, tgt)
        else:
            shutil.copyfile(src, tgt)
        index.setdefault(key, {})[body] = out

with open(os.path.join(dest, "sticker-masks.json"), "w") as fh:
    json.dump(index, fh, indent=1, sort_keys=True)
print(f"--- Sticker masks written for {len(index)} models")
if missing:
    print(f"!!  no decompiled mask for {len(missing)}: {', '.join(missing[:10])}")
PYEOF

fi

# ---- 3d3. StatTrak art + knife attachments ------------------------------------
if step_if "stattrak-art"; then
# Two things the knife's kill count needs that the glTF export loses.
#
# 1. THE DIGIT ATLAS WITH ITS ALPHA. stattrak_module_display_knife is
#    csgo_weapon with F_ALPHA_TEST (reference 0.667): the numerals are
#    scratched into the blade by cutting the plate down to the colour atlas's
#    alpha. VRF's glTF writes that atlas RGB-only — flat grey — so the viewer
#    could only rebuild the cut from the normal map. Decompiling the vtex on its
#    own keeps the alpha, at the archive's own resolution. The texture names
#    come from the module GLB's vmat params, so a retouched atlas with a new
#    content hash is still found.
#
# 2. EVERY KNIFE'S ATTACHMENTS AND BONE CHAIN. charm-anchors only keeps models
#    with a keychain attachment, and knives have none, so their `stattrak` and
#    `nametag` attachments were never dumped — the StatTrak anchors for knives
#    were generated without the parent bone's offset and landed half an inch
#    toward the handle. knife-attachments.json is the ground truth: per vmdl,
#    each attachment's parent bone / relative origin / relative angles and each
#    bone's parent / origin / angles, plus the raw text under
#    attachments/knives/ for re-parsing without another run.
#
# Output: stattrak/knife_digits_{color,normal}.webp (lossless, -exact: the
# alpha IS the data), stattrak-art.json, knife-attachments.json.
echo ""
echo "--- Extracting StatTrak art and knife attachments…"
CLI="$CLI" VPK="$VPK" DEST="$DEST" WORK="$WORK" python3 - <<'PYEOF'
import json, os, re, shutil, struct, subprocess, zlib

cli, vpk, dest, work = (os.environ[k] for k in ("CLI", "VPK", "DEST", "WORK"))
raw = os.path.join(work, "raw_stattrak")
shutil.rmtree(raw, ignore_errors=True)
os.makedirs(raw, exist_ok=True)

def glb_json(path):
    with open(path, "rb") as fh:
        head = fh.read(20)
        if len(head) < 20 or head[:4] != b"glTF":
            return None
        return json.loads(fh.read(struct.unpack_from("<I", head, 12)[0]))

def png_alpha_range(path):
    """(width, height, min alpha, max alpha) of an 8-bit PNG, or None.
    Plain zlib — the node has no imaging library. Alpha-less colour types
    report (w, h, 255, 255)."""
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    pos, idat, w = 8, [], None
    while pos + 8 <= len(data):
        n, kind = struct.unpack_from(">I4s", data, pos)
        body = data[pos + 8: pos + 8 + n]
        if kind == b"IHDR":
            w, h, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", body)
        elif kind == b"IDAT":
            idat.append(body)
        pos += 12 + n
    if w is None:
        return None
    if depth != 8 or interlace:
        return (w, h, None, None)
    bpp = {6: 4, 4: 2}.get(ctype)
    if not bpp:
        return (w, h, 255, 255)
    rows = zlib.decompress(b"".join(idat))
    stride = w * bpp
    prev = bytearray(stride)
    lo, hi = 255, 0
    for y in range(h):
        f = rows[y * (stride + 1)]
        line = bytearray(rows[y * (stride + 1) + 1: (y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + ((a + b) >> 1)) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        alpha = line[bpp - 1::bpp]
        lo, hi = min(lo, min(alpha)), max(hi, max(alpha))
        prev = line
    return (w, h, lo, hi)

have_cwebp = shutil.which("cwebp") is not None
def publish(src, stem):
    """Lossless, alpha byte-exact; PNG as-is without cwebp."""
    os.makedirs(os.path.join(dest, "stattrak"), exist_ok=True)
    if have_cwebp:
        rel = f"stattrak/{stem}.webp"
        tgt = os.path.join(dest, rel)
        tmp = tgt + ".tmp.webp"
        r = subprocess.run(["cwebp", "-exact", "-lossless", "-q", "100", src, "-o", tmp],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if r.returncode == 0 and os.path.isfile(tmp):
            os.replace(tmp, tgt)
            return rel
    rel = f"stattrak/{stem}.png"
    shutil.copyfile(src, os.path.join(dest, rel))
    return rel

# ---- 1. the knife digit atlas -------------------------------------------------
art = {}
module = os.path.join(dest, "knives", "stattrak_module_knife.glb")
doc = glb_json(module) if os.path.isfile(module) else None
params = {}
for m in (doc or {}).get("materials") or []:
    if (m.get("name") or "").startswith("stattrak_module_display"):
        params = (((m.get("extras") or {}).get("vmat") or {}).get("TextureParams") or {})
        break
want = {k: params.get(p) for k, p in (("color", "g_tColor"), ("normal", "g_tNormal"))}
want = {k: v for k, v in want.items() if isinstance(v, str) and v.endswith(".vtex")}
if want:
    subprocess.run([cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(v + "_c" for v in want.values())],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
for kind, vtex in sorted(want.items()):
    stem = os.path.join(raw, vtex[: -len(".vtex")])
    src = stem + ".png" if os.path.isfile(stem + ".png") else None
    if not src:
        print(f"!!  StatTrak art: {vtex} did not decompile to PNG")
        continue
    info = png_alpha_range(src)
    if kind == "color":
        # Only worth shipping if the alpha actually cuts something: an opaque
        # atlas would turn the viewer's scratches back into a grey plate, and
        # its fallback (the cut rebuilt from the normals) is the better answer.
        if not info or info[2] is None or info[2] > 128 or info[3] < 128:
            print(f"!!  StatTrak art: {vtex} has no usable alpha {info} — not shipped")
            continue
    art[kind] = publish(src, f"knife_digits_{kind}")
    print(f"--- StatTrak art: {kind} {info[0] if info else '?'}x{info[1] if info else '?'}"
          f" alpha {info[2] if info else '?'}..{info[3] if info else '?'} -> {art[kind]}")
with open(os.path.join(dest, "stattrak-art.json"), "w") as fh:
    json.dump({"knife": art} if art else {}, fh, indent=1, sort_keys=True)

# ---- 2. knife attachments + bone chain ----------------------------------------
att_raw = os.path.join(raw, "vmdl")
subprocess.run([cli, "-i", vpk, "-o", att_raw, "-d", "-f", "weapons/models/knife/", "-e", "vmdl_c"],
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
NAME = re.compile(r'\bname\s*=\s*"([^"]*)"')
VEC = lambda key: re.compile(key + r'\s*=\s*\[([^\]]*)\]')
PARENT, R_ORIGIN, R_ANGLES = re.compile(r'parent_bone\s*=\s*"([^"]*)"'), VEC("relative_origin"), VEC("relative_angles")
B_ORIGIN, B_ANGLES = VEC(r'\borigin'), VEC(r'\bangles')
def floats(m):
    try:
        return [float(v) for v in m.group(1).replace(",", " ").split()][:3] if m else None
    except ValueError:
        return None
def parse(text):
    atts = {}
    for block in text.split('_class = "Attachment"')[1:]:
        block = block[: block.find("_class") if "_class" in block else len(block)]
        name = NAME.search(block)
        if not name:
            continue
        parent = PARENT.search(block)
        atts[name.group(1)] = {"parent_bone": parent.group(1) if parent else None,
                               "origin": floats(R_ORIGIN.search(block)),
                               "angles": floats(R_ANGLES.search(block))}
    bones, stack, cur = {}, [], None
    for line in text.split("\n"):
        if '_class = "Bone"' in line:
            cur = {"depth": len(line) - len(line.lstrip("\t")), "name": None, "origin": None}
            continue
        if cur is None:
            continue
        m = NAME.search(line)
        if m and cur["name"] is None:
            cur["name"] = m.group(1)
            continue
        m = B_ORIGIN.search(line)
        if m and cur["origin"] is None:
            cur["origin"] = floats(m)
            continue
        m = B_ANGLES.search(line)
        if m:  # angles closes the bone record, as in charm-anchors
            while stack and stack[-1]["depth"] >= cur["depth"]:
                stack.pop()
            bones[cur["name"]] = {"parent": stack[-1]["name"] if stack else None,
                                  "origin": cur["origin"], "angles": floats(m)}
            stack.append(cur)
            cur = None
    return atts, bones
knives, dumped = {}, 0
os.makedirs(os.path.join(dest, "attachments", "knives"), exist_ok=True)
for root, _dirs, files in os.walk(att_raw):
    for f in sorted(files):
        if not f.endswith(".vmdl"):
            continue
        path = os.path.join(root, f)
        text = open(path, encoding="utf-8", errors="replace").read()
        atts, bones = parse(text)
        if "stattrak" not in atts and "nametag" not in atts:
            continue
        stem = f[: -len(".vmdl")]
        knives[stem] = {"vmdl": os.path.relpath(path, att_raw), "attachments": atts, "bones": bones}
        shutil.copyfile(path, os.path.join(dest, "attachments", "knives", f))
        dumped += 1
with open(os.path.join(dest, "knife-attachments.json"), "w") as fh:
    json.dump(knives, fh, indent=1, sort_keys=True)
print(f"--- Knife attachments for {dumped} models"
      + ("" if dumped else " — NONE: -d emitted no text .vmdl under weapons/models/knife/"))
PYEOF

fi

# ---- 3e. Charm model + material map ------------------------------------------
if step_if "charm-models"; then
# Which MODEL and which MATERIAL each charm is, straight from the econ schema.
#
# A charm is not "one model per charm". The community collections are a shared
# blank mesh wearing their own material — measured on this build, 23 of the 82
# charms with a model all point at
# weapons/keychains/workshop_blanks/kc_missinglink_default.vmdl and differ only
# by `keychain_material`. Guessing the model from the item's image name (which
# is what the viewer did first) therefore works for the 59 that happen to own a
# model of the same name and silently fails for the rest — they rendered as flat
# art with no way to tell why.
#
# scripts/items/items_game.txt carries the real answer per keychain index:
#   "55" { name kc_missinglink_slime
#          pedestal_display_model weapons/keychains/workshop_blanks/kc_missinglink_default.vmdl
#          keychain_material      weapons/keychains/missinglink_community_01/kc_missinglink_slime.vmat }
#
# The definitions arrive in SEVERAL `keychain_definitions` blocks (one per
# release), so they are merged rather than read from the first.
echo ""
echo "--- Reading charm models…"
# items_game.txt is extracted once above the step guards — three steps read it.
# Every keychain material's DATA block, for the shading params below. Written to
# a FILE, not an environment variable: the dump is ~90 materials of KV3 and the
# whole environment has to fit execve's limit, so inlining it failed the run
# outright with "Argument list too long".
"$CLI" -i "$VPK" -f "weapons/keychains/" -e vmat_c -b DATA >"$WORK/charm-vmats.txt" 2>/dev/null || true
CHARM_SHADING="$WORK/charm-vmats.txt" \
ITEMS_GAME="$ITEMS_GAME" DEST="$DEST" CHARM_MATS="$WORK/charm-materials.json" \
CHARM_TEXTURES="$WORK/charm-textures.json" python3 - <<'PYEOF'
import hashlib, json, os, re, struct

src, dest = os.environ.get("ITEMS_GAME", ""), os.environ["DEST"]
KV = re.compile(r'^\s*"([^"]+)"\s+"([^"]*)"\s*$')
INDEX = re.compile(r'^"(\d+)"$')


def parse(path):
    """Every `keychain_definitions` block, merged by index."""
    out = {}
    lines = open(path, encoding="utf8", errors="replace").read().splitlines()
    i = 0
    while i < len(lines):
        if lines[i].strip() != '"keychain_definitions"':
            i += 1
            continue
        j = i + 1
        while j < len(lines) and lines[j].strip() != "{":
            j += 1
        depth, j = 1, j + 1
        cur, entry = None, None
        while j < len(lines) and depth > 0:
            stripped = lines[j].strip()
            if stripped == "{":
                depth += 1
            elif stripped == "}":
                depth -= 1
                if depth == 1 and cur is not None:
                    out[cur] = entry
                    cur, entry = None, None
            elif depth == 1:
                m = INDEX.match(stripped)
                if m:
                    cur, entry = m.group(1), {}
            elif depth == 2 and entry is not None:
                m = KV.match(lines[j])
                if m:
                    entry[m.group(1)] = m.group(2)
            j += 1
        i = j
    return out


# Same naming the paint chain uses for anything cs2-lib does not name, so the
# material this points at is the file that step writes.
def mat_out_name(path):
    stem = os.path.basename(path)
    stem = stem[: stem.index(".")]
    return f"{stem}_{hashlib.sha1((path + '_c').encode()).hexdigest()[:8]}.vmat.json"


# The same rule for a TEXTURE, so the shading map below can name a file the
# paint chain has not written yet. Predicted rather than reported back because
# §3e runs first and can run alone; §5 re-derives it from the archive path and
# shouts if the two ever disagree.
def tex_out_name(path):
    stem = os.path.basename(path)
    stem = stem[: stem.index(".")]
    return f"{stem}_{hashlib.sha1((path + '_c').encode()).hexdigest()[:8]}.webp"


charms, mats = {}, []
if src and os.path.exists(src):
    for index, rec in sorted(parse(src).items(), key=lambda kv: int(kv[0])):
        name = rec.get("name")
        model = rec.get("pedestal_display_model")
        if not name or not model:
            continue  # sticker slabs and the like carry no display model
        entry = {"index": int(index), "model": os.path.basename(model).replace(".vmdl", "")}
        mat = rec.get("keychain_material")
        if mat:
            entry["material"] = f"/materials/{mat_out_name(mat)}"
            mats.append(mat + "_c")
        charms[name] = entry

with open(os.path.join(dest, "charm-models.json"), "w") as fh:
    json.dump(charms, fh, indent=1, sort_keys=True)

# ---- How the game SHADES those materials -------------------------------------
#
# The decompiled GLB carries the raw texture channels, and taking them at face
# value is wrong: csgo_weapon.vfx does not use them raw. Two params rewrite them,
# and both are per material.
#
#   g_vMetalnessRemapRange  [min,max] the metalness channel is remapped into.
#     Charm | Sasquatch is [0, 0.5]: its eyes are authored metalness 1, which the
#     game renders as 0.5 and we rendered as a chrome mirror.
#   g_fTextureRoughnessBrightness / Contrast  an affine adjust on roughness,
#     applied when F_ENABLE_ADJUSTMENTS is set. Sasquatch is 1.9 / 0.7 — its
#     roughness channel tops out at 0.51 and the game nearly doubles it.
#
# Emitted per MATERIAL STEM, not per charm: the clasp is its own material shared
# across a whole collection, so charm-keyed params would put one charm's tuning
# on everybody's chain. Identity values are dropped — the map is the exceptions.
shading_src = os.environ.get("CHARM_SHADING", "")
raw_vmats = ""
if shading_src and os.path.exists(shading_src):
    raw_vmats = open(shading_src, encoding="utf8", errors="replace").read()
BLOCKS = re.split(r'--- Data for block "DATA" ---', raw_vmats)[1:]


def num(block, param, key):
    m = re.search(r'm_name = "%s"\s*\n\s*%s = ([-\d.]+)' % (param, key), block)
    return float(m.group(1)) if m else None


def vec(block, param, n=3):
    """A `m_vectorParams` entry as its first n components.

    Every vector param is written as a float4 even when the shader declares a
    vec3 — `g_vLiquidColor` is `[ 0.8, 0.078431, 0.188235, 0.0 ]` — so the
    trailing 0 is padding, not a value, and taking it would ship an alpha the
    shader never reads.
    """
    m = re.search(r'm_name = "%s"\s*\n\s*m_value = \[ ([^\]]+) \]' % param, block)
    if not m:
        return None
    parts = [float(x) for x in m.group(1).split(",")]
    return [round(v, 6) for v in parts[:n]] if len(parts) >= n else None


# Source 2 dynamic-expression VM, enough of it to read what charms actually use.
# Opcode and function tables are VfxEval's (ValveResourceFormat/Serialization).
_VFX_FUNCS = [("sin",1),("cos",1),("tan",1),("frac",1),("floor",1),("ceil",1),
              ("saturate",1),("clamp",3),("lerp",3),("dot4",2),("dot3",2),("dot2",2),
              ("log",1),("log2",1),("log10",1),("exp",1),("exp2",1),("sqrt",1),
              ("rsqrt",1),("sign",1),("abs",1),("pow",2),("step",2),("smoothstep",3),
              ("float4",4),("float3",3),("float2",2),("time",0),("min",2),("max",2),
              ("SrgbLinearToGamma",1),("SrgbGammaToLinear",1),("random",2),
              ("normalize",1),("length",1),("sqr",1),("rotation2d",1),("rotate2d",2),
              ("sincos",1),("TextureSize",1),("TextureAverageColor",1)]
_VFX_BINOPS = {0x13:"+",0x14:"-",0x15:"*",0x16:"/",0x17:"%",
               # Comparisons yield 1.0/0.0 and are used as BRANCHLESS SELECTS —
               # `a * (seed <= 0.5) + b * (seed > 0.5)` — not as control flow, so
               # they need no jump handling. Charm | That's Bananas splits its
               # ramp in half this way.
               0x0A:"||",0x0B:"&&",0x0D:"==",0x0E:"!=",0x0F:">",0x10:">=",0x11:"<",0x12:"<="}
# Murmur token for the one render attribute charms use.
_VFX_KEYCHAIN_SEED = 0x8BEF1EF6


def vfx_decode(code):
    """Bytecode -> JSON AST. Numbers stay numbers; nodes are {"f": name, "a": [...]}."""
    stack = []
    # STORE/LOAD locals. The expressions are pure, so a LOAD can simply paste the
    # stored SUBTREE back in — no let-binding to represent, and the AST the
    # renderer walks stays a plain tree. Charm | That's Bananas needs this: all
    # four of its colour params (hue, saturation, brightness, contrast) compute
    # one ramp into a local and read it back.
    local = {}
    i = 0
    while i < len(code):
        op = code[i]
        i += 1
        if op == 0x00:  # RETURN
            break
        if op == 0x07:  # FLOAT literal
            stack.append(round(struct.unpack_from("<f", code, i)[0], 6))
            i += 4
        elif op == 0x08:  # STORE — a statement, so it takes its value off the stack
            local[code[i]] = stack.pop()
            i += 1
        elif op == 0x09:  # LOAD
            if code[i] not in local:
                raise ValueError(f"load of unset local {code[i]}")
            stack.append(local[code[i]])
            i += 1
        elif op == 0x18:  # NEGATE
            v = stack.pop()
            stack.append(-v if isinstance(v, (int, float)) else {"f": "neg", "a": [v]})
        elif op == 0x0C:  # NOT
            stack.append({"f": "!", "a": [stack.pop()]})
        elif op == 0x19:  # ATTRIBUTE
            tok = struct.unpack_from("<I", code, i)[0]
            i += 4
            if tok != _VFX_KEYCHAIN_SEED:
                raise ValueError(f"unknown render attribute {tok:08x}")
            stack.append({"f": "seed", "a": []})
        elif op == 0x06:  # FUNC
            fid, check = code[i], code[i + 1]
            i += 2
            if check != 0 or fid >= len(_VFX_FUNCS):
                raise ValueError(f"bad function id {fid:#x}")
            name, argc = _VFX_FUNCS[fid]
            args = [stack.pop() for _ in range(argc)][::-1]
            stack.append({"f": name, "a": args})
        elif op in _VFX_BINOPS:
            b, a = stack.pop(), stack.pop()
            stack.append({"f": _VFX_BINOPS[op], "a": [a, b]})
        else:
            raise ValueError(f"unhandled opcode {op:#x}")
    if not stack:
        raise ValueError("empty expression")
    return stack[-1]


shading, mask_textures = {}, {}
for block in BLOCKS:
    named = re.search(r'm_materialName = "([^"]+)"', block)
    if not named:
        continue
    stem = os.path.basename(named.group(1)).split(".")[0]
    entry = {}
    # ---- The liquid shader ---------------------------------------------------
    #
    # `csgo_simple_liquid.vfx` is the one shader a charm uses that is not
    # csgo_weapon.vfx, and exactly one charm is on it: Charm | Butane Buddy
    # (kc_db_lighter, two materials — an inner liquid volume and an outer glass
    # shell sharing one vertex pool). It matters far out of proportion to that
    # count, because the shader IS the charm: the authored albedo is the EMPTY
    # glass, pale teal, and every red pixel of the official icon comes from
    # g_vLiquidColor filling to g_flLiquidLevelHeight. Rendered through the glTF
    # fallback it was a featureless blob.
    #
    # Emitted as a flat param bag rather than a curated subset: this is one
    # material on one charm, and the renderer — the only thing that knows which
    # terms it can honour — should not have to come back here to try another.
    # Defaults are the shader's own, so a material that omits a param behaves as
    # the game does rather than as a zero.
    if re.search(r'm_shaderName = "csgo_simple_liquid\.vfx"', block):
        liquid = {
            # Level. The MinMidMax triples are the level scalar at fill 0 / 0.5 /
            # 1, chosen by how upright the charm hangs — the shader picks between
            # them with dot(objectUp, -gravity), so a charm swinging on its cord
            # slides between the three rather than snapping.
            "levelHeight": num(block, "g_flLiquidLevelHeight", "m_flValue") or 0.0,
            "levelDelta": num(block, "g_flLiquidLevelHeightDelta", "m_flValue") or 0.0,
            "up": vec(block, "g_vLiquidLevelUpwardsMinMidMax") or [0.0, 0.0, 0.0],
            "down": vec(block, "g_vLiquidLevelDownwardsMinMidMax") or [0.0, 0.0, 0.0],
            "side": vec(block, "g_vLiquidLevelSidewardsMinMidMax") or [0.0, 0.0, 0.0],
            "center": vec(block, "g_flLiquidCenterOffset") or [0.0, 0.0, 0.0],
            # Colour. hueShift is authored in DEGREES and uploaded as radians,
            # the same convention g_fHueShift uses on csgo_weapon.
            "color": vec(block, "g_vLiquidColor") or [1.0, 1.0, 1.0],
            "hueShift": num(block, "g_flLiquidColorHueShift", "m_flValue") or 0.0,
            "brightness": num(block, "g_flLiquidBrightness", "m_flValue") or 1.0,
            "innerGlow": num(block, "g_flLiquidInnerGlow", "m_flValue") or 0.0,
            # Edges: the meniscus, the sharpness of the fill boundary, and the
            # bright line the surface draws where it meets the glass.
            "surfaceTension": num(block, "g_flSurfaceTension", "m_flValue") or 0.0,
            "sharpness": num(block, "g_flLiquidSharpness", "m_flValue") or 0.0,
            "waterLine": num(block, "g_flWaterLineStrength", "m_flValue") or 0.0,
            "brightenEmpty": num(block, "g_flBrightenEmptyArea", "m_flValue") or 0.0,
            "fresnelThickness": num(block, "g_flFresnelGlassThickness", "m_flValue") or 0.0,
            # The BACK wall of the volume, so the fill reads as a body of liquid
            # rather than a flat cut across the silhouette.
            "backOffset": num(block, "g_flLiquidBackOffset", "m_flValue") or 0.0,
            "backFade": num(block, "g_flLiquidBackFade", "m_flValue") or 0.0,
            "backShape": num(block, "g_flLiquidBackCylinderOrSphere", "m_flValue") or 0.0,
            "roughness": num(block, "g_flLiquidRoughness", "m_flValue") or 0.0,
            "maskMin": num(block, "g_flMaskMinimum", "m_flValue") or 0.0,
            "maskMax": num(block, "g_flMaskMaximum", "m_flValue") or 0.0,
            # REFRACTION, and it is not blocked on anything. This file's own notes
            # and the handover doc both had it filed as "needs a scene colour
            # buffer we do not render" — the decompile says otherwise:
            # liquid_outer_combo12.glsl:707 samples the refracted ray out of
            # g_tEnvironmentMap, a CUBEMAP array, and :1462 builds the liquid's own
            # specular from the light constants. A prefiltered environment and one
            # directional light is the whole requirement, and the viewer has had
            # both since it was written.
            #
            # This is the missing CHARACTER of the reference render — the hard
            # speculars and the reflections. It is also the "metallic casing":
            # csgo_simple_liquid declares NO metalness texture at all (g_tColorA,
            # g_tNormalA, g_tLiquidMask, g_tDroplets and nothing else), so the
            # brass read on kc_db_lighter_02 cannot be a dropped channel — it is
            # this env reflection, and there was never a channel to go looking for.
            "glassRefraction": num(block, "g_flGlassRefraction", "m_flValue") or 0.0,
            "liquidRefraction": num(block, "g_flLiquidRefraction", "m_flValue") or 0.0,
            "surfaceRefraction": num(block, "g_flLiquidSurfaceRefraction", "m_flValue") or 0.0,
            "refractRoughMul": num(block, "g_flRefractRoughnessMultiplier", "m_flValue") or 0.0,
            "cubeTransparency": num(block, "g_flCubeRefractTransparency", "m_flValue") or 0.0,
            "cubeLiquidTransparency": num(block, "g_flCubeRefractLiquidTransparency", "m_flValue") or 0.0,
            "cubeBrightness": num(block, "g_flCubeRefractBrightness", "m_flValue") or 0.0,
            # The rest of the shader's surface response, none of it consumed yet.
            # Extracted together because they are one block in the vmat and a param
            # that is absent from the JSON is indistinguishable from one authored
            # at 0 — which is exactly how the roughness channel got written off.
            "reflectance": num(block, "g_flReflectance", "m_flValue") or 0.0,
            "specularStrength": num(block, "g_flLiquidSpecularStrength", "m_flValue") or 0.0,
            "surfaceSpecularStrength": num(block, "g_flLiquidSurfaceSpecularStrength", "m_flValue") or 0.0,
            "transmissive": num(block, "g_flTransmissiveStrength", "m_flValue") or 0.0,
            "emissive": num(block, "g_flLiquidEmissiveStrength", "m_flValue") or 0.0,
            # Wobble, and the gravity the whole level test is taken along. Both
            # are STATIC here on purpose: the game drives g_vTestGravityDir and
            # g_flTestAgitation from a dynamic expression on render attribute
            # 0x4B002DCA — the charm's live motion, which vfx_decode reports as
            # unknown and drops — so the authored constants are the only honest
            # answer. They are the at-rest values, which is what a viewer shows.
            # Bubbles. Their density is gated by the roughness channel (see
            # roughMap) — which is why they were first, wrongly, measured as
            # never appearing at all.
            "bubbleScale": num(block, "g_flBubbleScale", "m_flValue") or 0.0,
            "bubbleDepthFalloff": num(block, "g_flBubbleDepthFalloff", "m_flValue") or 0.0,
            "bubblesMin": num(block, "g_flBubblesMinimum", "m_flValue") or 0.0,
            "bubblesMax": num(block, "g_flBubblesMaximum", "m_flValue") or 0.0,
            "bubbleSpeed": num(block, "g_flBubbleSpeed", "m_flValue") or 0.0,
            "bubbleSpaceScale": num(block, "g_flBubbleSpaceScale", "m_flValue") or 0.0,
            "bubbleOpacity": num(block, "g_flBubbleOpacity", "m_flValue") or 0.0,
            # Spent on the NORMAL, not the colour — see the bubbleStrength note in
            # charmLiquid.ts. Without it the bubbles compute and stay invisible.
            "bubbleStrength": num(block, "g_flBubbleStrength", "m_flValue") or 0.0,
            "bubbleColorInner": vec(block, "g_vBubbleColorInner") or [0.0, 0.0, 0.0],
            "bubbleColorOuter": vec(block, "g_vBubbleColorOuter") or [1.0, 1.0, 1.0],
            "wobbleScale": num(block, "g_flLiquidWobbleScale", "m_flValue") or 0.0,
            "wobbleSpeed": num(block, "g_flLiquidWobbleSpeed", "m_flValue") or 0.0,
            "wobbleWavelength": num(block, "g_flLiquidWobbleWavelength", "m_flValue") or 0.0,
            "agitation": num(block, "g_flTestAgitation", "m_flValue") or 0.0,
            "gravity": vec(block, "g_vTestGravityDir") or [0.0, 0.0, -1.0],
            # The outer shell sets F_OPAQUE_REFRACT and the inner volume does not,
            # which is how the two halves of one vertex pool tell themselves apart.
            "opaqueRefract": bool(num(block, "F_OPAQUE_REFRACT", "m_nValue")),
        }
        # Gates the fill, the waterline and the empty-area brighten. Without it
        # the liquid covers the whole material — including the parts of the mesh
        # that are not the vessel — so a missing mask is worth saying out loud.
        # THE GLASS'S ROUGHNESS, which VRF's glTF export throws away.
        #
        # csgo_simple_liquid reads it as `g_tNormalA.z` (the decompile is explicit:
        # `_13387 = vec2(_23988)` and _13387 is the base roughness). The vmat binds
        # no roughness texture at all, so without this the vessel falls back to
        # glTF's default 1.0 and renders DEAD MATTE — no speculars, no
        # reflections, which is most of what the reference render is made of.
        #
        # It rides the chain as a bare texture, exactly like the tint masks, and
        # for the same reason: the glTF carries RGB only. Measured inside the
        # liquid mask on kc_db_lighter's normal map, blue is a flat 255 (VRF has
        # rebuilt it as the octahedral Z) while ALPHA runs p10 30 / median 93 /
        # p90 167 — the authored channel survives there and nowhere else, so the
        # client samples .a.
        nrm = re.search(r'm_name = "g_tNormalA"\s*\n\s*m_pValue = resource:"([^"]+)"', block)
        if nrm:
            liquid["roughMap"] = f"/textures/{tex_out_name(nrm.group(1))}"
            mask_textures[nrm.group(1) + "_c"] = tex_out_name(nrm.group(1))
        else:
            print(f"!!! {stem}: csgo_simple_liquid with no g_tNormalA — the glass will render matte")
        # THE METALNESS, and it is in the ALBEDO'S ALPHA — same trap as the
        # roughness above, one channel over.
        #
        # csgo_simple_liquid declares no metalness texture, which reads as "this
        # shader has no metalness" and is wrong. The decompile splits metal from
        # dielectric the textbook way, off g_tColorA.w:
        #   _18392 = _22452.w                                  (g_tColorA alpha)
        #   _24253 = mix(vec3(g_flReflectance), albedo, _18392) (specular colour)
        #   ... mix(albedo * (1.0 - _18392), cubeRefract, ...)  (diffuse killed)
        #
        # VRF's glTF export writes the albedo as RGB, so the charm's polished
        # lighter case and its hinge pin — both fully metal — arrived as flat matte
        # plastic. Pulled onto the chain as a bare texture so the alpha survives;
        # it is deliberately NOT reused as the material's `map`, because three
        # multiplies diffuseColor.a by it and every metal texel would then render
        # transparent in a snapshot.
        col = re.search(r'm_name = "g_tColorA"\s*\n\s*m_pValue = resource:"([^"]+)"', block)
        if col:
            liquid["metalMap"] = f"/textures/{tex_out_name(col.group(1))}"
            mask_textures[col.group(1) + "_c"] = tex_out_name(col.group(1))
        else:
            print(f"!!! {stem}: csgo_simple_liquid with no g_tColorA — metal parts will render matte")
        lmask = re.search(r'm_name = "g_tLiquidMask"\s*\n\s*m_pValue = resource:"([^"]+)"', block)
        if lmask:
            liquid["mask"] = f"/textures/{tex_out_name(lmask.group(1))}"
            mask_textures[lmask.group(1) + "_c"] = tex_out_name(lmask.group(1))
        else:
            print(f"!!! {stem}: csgo_simple_liquid with no g_tLiquidMask — the fill will not be gated")
        # The renderer ships the WOBBLE as a constant, because the shader scales
        # its noise by `wobbleScale * agitation^2` and both of Butane Buddy's
        # materials leave that at 1e-4/1e-2 — at most a 0.008 ripple on a body
        # 1.2 units across. Checked HERE because here is where a new liquid charm
        # would first be seen; the bound is the noise term's own maximum,
        # `0.35 * wobbleScale * agit^2 * 15 * 1.5`.
        _agit = liquid["agitation"] ** 2 + 0.01
        _ripple = 0.35 * liquid["wobbleScale"] * _agit * _agit * 22.5
        if _ripple > 0.01:
            print(f"!!! {stem}: wobble amplitude {_ripple:.4f} is no longer negligible — "
                  "the renderer's constant needs replacing with the real noise "
                  "(see wobbleConstant in src/charmLiquid.ts)")
        entry["liquid"] = liquid
    # ---- WHICH PART of the charm the pattern recolours ----------------------
    #
    # Not all of it, on 52 of the 81 seed-driven materials. `F_TINT_MASK` binds
    # a greyscale `g_tTintMask` in the albedo's UV space and the shader ends the
    # grade with `mix(albedo, graded, mask.r)` — see the decompile saved at
    # tools/shadertest/groundtruth/weapon_tintmask.glsl (combo 33). Ungated, a
    # charm whose pattern should only sweep its shell sweeps end to end.
    #
    # The mask rides the SHADING map rather than the material JSON because it
    # has to reach both kinds of charm: 23 wear a standalone material the client
    # can fetch, the other 58 keep their textures inside the GLB and this map,
    # keyed by material stem, is the only channel that reaches them.
    if num(block, "F_TINT_MASK", "m_nValue"):
        mask = re.search(r'm_name = "g_tTintMask"\s*\n\s*m_pValue = resource:"([^"]+)"', block)
        if mask:
            entry["tintMask"] = f"/textures/{tex_out_name(mask.group(1))}"
            mask_textures[mask.group(1) + "_c"] = tex_out_name(mask.group(1))
        # The mask also lerps the ROUGHNESS adjust toward identity, per material.
        # Its two knobs are folded into scale/offset below, and folding is exact
        # only at mask=1 — so the flag rides along and the renderer unfolds.
        if num(block, "g_bMaskRoughnessAdjustmentsByTintMask", "m_nValue"):
            entry["maskRoughness"] = True
    # ---- A DETAIL texture over the albedo ------------------------------------
    #
    # csgo_weapon.slang: `Feature( F_DETAIL_TEXTURE, 0..1 (0="Multiply",
    # 1="Replace") )`, `g_tDetail` (sRGB), placed by its own scale / rotation /
    # offset and, with g_bMaskDetailTextureByTintMask, only where the tint mask
    # is. Charm | 8 Ball IGL is the reason: the triangle floating in its window —
    # the one the pattern turns green, yellow… — is this texture, Replace mode,
    # inside the mask. Without it the window was empty glass.
    #
    # The offset is shipped AUTHORED; the shader's Expression folds scale and
    # rotation into it, and the renderer does that fold so the two stay one rule.
    # Only a real texture counts: every csgo_weapon material names one, and the
    # default is a white multiply that changes nothing.
    det = re.search(r'm_name = "g_tDetail"\s*\n\s*m_pValue = resource:"([^"]+)"', block)
    if det and "default_detail" not in det.group(1):
        entry["detail"] = {
            "tex": f"/textures/{tex_out_name(det.group(1))}",
            "mode": int(num(block, "F_DETAIL_TEXTURE", "m_nValue") or 0),
            "blend": num(block, "g_fDetailBlendFactor", "m_flValue") if num(block, "g_fDetailBlendFactor", "m_flValue") is not None else 1.0,
            "scale": vec(block, "g_vDetailTexCoordScale", 2) or [1.0, 1.0],
            "offset": vec(block, "g_vDetailTexCoordOffset", 2) or [0.0, 0.0],
            "rotation": num(block, "g_flDetailTexCoordRotation", "m_flValue") or 0.0,
            "maskByTint": bool(num(block, "g_bMaskDetailTextureByTintMask", "m_nValue")),
        }
        mask_textures[det.group(1) + "_c"] = tex_out_name(det.group(1))
    remap = re.search(r'm_name = "g_vMetalnessRemapRange"\s*\n\s*m_value = \[ ([^\]]+) \]', block)
    if remap:
        lo, hi = [float(x) for x in remap.group(1).split(",")[:2]]
        # Expressed as a SCALE on the metalness map, which is all a glTF material
        # can carry. Exact whenever the range starts at 0, and every charm on
        # this build does; a nonzero floor would need a real offset, so it is
        # reported rather than silently approximated.
        if lo != 0:
            print(f"!!! {stem}: metalness remap floor {lo} is not modelled (range {lo}..{hi})")
        elif hi != 1:
            entry["metalness"] = round(hi, 4)
    # Adjustments only apply when the material asks for them.
    if num(block, "F_ENABLE_ADJUSTMENTS", "m_nValue"):
        bright = num(block, "g_fTextureRoughnessBrightness", "m_flValue")
        contrast = num(block, "g_fTextureRoughnessContrast", "m_flValue")
        bright = 1.0 if bright is None else bright
        contrast = 1.0 if contrast is None else contrast
        # ((g - 0.5) * contrast + 0.5) * brightness, folded into scale + offset
        # so the renderer applies one affine step instead of re-deriving it.
        scale = contrast * bright
        offset = bright * 0.5 * (1.0 - contrast)
        if abs(scale - 1) > 1e-4 or abs(offset) > 1e-4:
            entry["roughness"] = round(scale, 4)
            entry["roughnessOffset"] = round(offset, 4)
    # ---- Seed-driven params ---------------------------------------------
    #
    # A charm's PATTERN is not just a tradeable number: 36 of the 89 keychain
    # materials on this build drive real shader params from it. Semi-Precious is
    # `g_fHueShift = lerp(0, -160, $KeychainSeed)`, which is the whole
    # green-teal-cyan-blue-purple ramp players catalogue by pattern.
    #
    # The vmat stores these as Source 2 dynamic-expression BYTECODE
    # (`m_dynamicParams`, with `m_renderAttributesUsed = ["$KeychainSeed"]`),
    # which is why the KV3 blob token added in v15 matters here. Decoded to a
    # tiny AST rather than special-cased per charm — the whole language in use is
    # lerp/frac/float2, four arithmetic ops and negate, so one decoder covers
    # every charm that exists now and any Valve ships later.
    #
    # The blob is written two ways and BOTH have to be read. VRF prints a short
    # expression inline (`m_value = #[ 07 00 … ]`) and wraps anything longer onto
    # its own line, indented. Matching only the inline form silently dropped 45
    # of the 81 seed-driven materials — every kc_db_* charm and most of the
    # tint-masked ones — so those charms held one colour at every pattern and
    # nothing said why.
    dyn = re.search(r"m_dynamicParams\s*=\s*\[(.*?)\n\t\]", block, re.S)
    if dyn:
        exprs = {}
        for pm in re.finditer(r'm_name = "([^"]+)"\s*\n\s*m_value =\s*#\[([0-9A-Fa-f\s]*)\]', dyn.group(1)):
            try:
                exprs[pm.group(1)] = vfx_decode(bytes.fromhex("".join(pm.group(2).split())))
            except Exception as exc:  # a param we cannot read must not kill the run
                print(f"!!! {stem}: cannot decode dynamic {pm.group(1)}: {exc}")
        if exprs:
            entry["dynamic"] = exprs
    if entry:
        shading[stem] = entry

with open(os.path.join(dest, "charm-shading.json"), "w") as fh:
    json.dump(shading, fh, indent=1, sort_keys=True)
# Handed to the paint chain, which owns extracting materials and their textures.
with open(os.environ["CHARM_MATS"], "w") as fh:
    json.dump(sorted(set(mats)), fh)
# Tint masks, likewise — but as TEXTURES, not entry points. Only the 23 charms
# that name a material in the econ schema ride the chain as materials; the rest
# keep their textures in the GLB, which carries no mask channel, so their mask
# would never be extracted and the URL above would 404. A map, not a list, so
# the chain can check its own naming against what was written here.
with open(os.environ["CHARM_TEXTURES"], "w") as fh:
    json.dump(mask_textures, fh, indent=1, sort_keys=True)

shared = len([c for c in charms.values() if "material" in c])
seeded = len([e for e in shading.values() if "dynamic" in e])
masked = len([e for e in shading.values() if "tintMask" in e])
liquids = len([e for e in shading.values() if "liquid" in e])
print(f"--- Charm models: {len(charms)} charms, {shared} sharing a blank mesh with their own material")
print(f"--- Charm shading: {len(shading)} of {len(BLOCKS)} materials corrected, "
      f"{seeded} pattern-driven, {masked} tint-masked ({len(mask_textures)} mask textures)")
# Two on this build, both Butane Buddy's. A zero here means the liquid parse
# stopped matching and that charm is back to rendering as empty glass — which
# looks like a texture problem and is not one.
print(f"--- Charm liquid: {liquids} csgo_simple_liquid materials")
if not charms:
    print("!!! No charm definitions recovered — charms will fall back to their "
          "flat art. Check that scripts/items/items_game.txt extracted.")
PYEOF

fi

# ---- 3f. Sticker kit -> archive FOLDER ---------------------------------------
# Built outside the step guards because steps 4 and 5 read it: a run scoped to
# econ-icons or paint-chain would otherwise die on an unset STICKER_KITS.
#
# Decal art is filed by EVENT and cs2-lib keeps only the basename, so
# `ibuypower` names three different stickers (emskatowice2014, cologne2014,
# dhw2014) and a basename-keyed index silently serves one of them as all three.
# That was 13,163 unreachable archive assets — most of the tournament sticker set
# wearing the wrong event's art, on the tile AND on the gun.
#
# The kit id (cs2-lib's `index` for a sticker/patch/graffiti) names the folder:
#   "59" { name kat2014_ibuypower  sticker_material "emskatowice2014/ibuypower" }
#   "4550" { name patch_banana     patch_material   "case01/patch_banana" }
# Only the DIRECTORY is kept — sticker slabs live in the same folder under a
# different stem (`ibuypower_1355_37`), so the file name has to stay the
# manifest's. Like keychain_definitions these arrive in ~55 blocks, so merge.
STICKER_KITS="$WORK/sticker-kits.json"
PATCH_MATS="$WORK/patch-materials.json"
ITEMS_GAME="$ITEMS_GAME" STICKER_KITS="$STICKER_KITS" PATCH_MATS="$PATCH_MATS" DEST="$DEST" python3 - <<'PYEOF'
import hashlib, json, os, re

src, out_path = os.environ.get("ITEMS_GAME", ""), os.environ["STICKER_KITS"]
patch_path, dest = os.environ["PATCH_MATS"], os.environ["DEST"]
KV = re.compile(r'^\s*"([^"]+)"\s+"([^"]*)"\s*$')
INDEX = re.compile(r'^"(\d+)"$')

dirs = {}
patches = {}
if src and os.path.exists(src):
    lines = open(src, encoding="utf8", errors="replace").read().splitlines()
    i = 0
    while i < len(lines):
        if lines[i].strip() != '"sticker_kits"':
            i += 1
            continue
        j = i + 1
        while j < len(lines) and lines[j].strip() != "{":
            j += 1
        depth, j = 1, j + 1
        cur, entry = None, None
        while j < len(lines) and depth > 0:
            stripped = lines[j].strip()
            if stripped == "{":
                depth += 1
            elif stripped == "}":
                depth -= 1
                if depth == 1 and cur is not None:
                    # `stickers/` and `patches/` are the archive trees these two
                    # keys are relative to, for both the icon and the material.
                    mat = entry.get("sticker_material")
                    tree = "stickers"
                    if mat is None:
                        mat, tree = entry.get("patch_material"), "patches"
                    if mat:
                        dirs[cur] = f"{tree}/{mat}".rsplit("/", 1)[0]
                        # PATCHES need the FULL path, not just the folder.
                        #
                        # cs2-lib gives a patch no `paintMaterial` at all — 0 of
                        # 112 — so unlike a sticker there is no manifest entry to
                        # resolve, and the paint chain would never see one. This
                        # is the only place the schema names it, so it is kept
                        # whole and fed in as an extra entry point (same
                        # mechanism the charm materials already use). That is
                        # also what makes DECAL_TYPES's "patch" in the asset
                        # manifest stop being dead code.
                        if tree == "patches":
                            patches[cur] = f"patches/{mat}.vmat"
                    cur, entry = None, None
            elif depth == 1:
                m = INDEX.match(stripped)
                if m:
                    cur, entry = m.group(1), {}
            elif depth == 2 and entry is not None:
                m = KV.match(lines[j])
                if m:
                    entry[m.group(1)] = m.group(2)
            j += 1
        i = j

with open(out_path, "w") as fh:
    json.dump(dirs, fh)
# Two different files from the same table, exactly as the charm step does it:
#
#   $WORK  archive paths WITH the _c suffix, for the paint chain to queue as
#          extra entry points (see CHARM_MATS, same mechanism)
#   $DEST  the OUTPUT name each will be written under, so the backend can answer
#          "which material is this patch" without re-deriving it — the same
#          shape and the same hash rule charm-models.json uses
def mat_out_name(path):
    stem = os.path.basename(path)
    stem = stem[: stem.index(".")]
    return f"{stem}_{hashlib.sha1((path + '_c').encode()).hexdigest()[:8]}.vmat.json"


with open(patch_path, "w") as fh:
    json.dump(sorted({p + "_c" for p in patches.values()}), fh)
os.makedirs(dest, exist_ok=True)
with open(os.path.join(dest, "patch-materials.json"), "w") as fh:
    json.dump({k: f"/materials/{mat_out_name(v)}" for k, v in patches.items()}, fh,
              indent=1, sort_keys=True)
print(f"--- Sticker kits: {len(dirs)} kit folders (disambiguates same-named decal art)")
print(f"--- Patch materials: {len(patches)}")
if not dirs:
    print("!!! No sticker kits recovered — decal art falls back to a basename match, "
          "which serves ONE event's art for every same-named sticker.")
if not patches:
    print("!!! No patch materials recovered — patches have no paintMaterial in cs2-lib, "
          "so this file is the ONLY way their art reaches the paint chain.")
PYEOF

# ---- 3g. Charm cloth simulation ----------------------------------------------
if step_if "charm-physics"; then
# How a charm MOVES. A charm is a cloth softbody, not a pendulum.
#
# Every kc_*.vmdl_c carries a PHYS block whose m_pFeModel is a complete
# PhysFeModelDesc — Valve's FEM/position-based cloth description, simulated by
# vphysics2's CPhysicsSoftbody/CFeModel. Nodes, quads, rods, hinge limits, axial
# bends, per-node masses and gravity, all authored per charm. The DATA block adds
# `cloth_sleep_enabled`. There is no authored swing anywhere to fall back on: the
# charm GLB's one "inspect" animation is a SINGLE static keyframe, a reference
# pose. All charm motion in game comes out of this solver.
#
# The viewer had a hand-rolled one-particle verlet pendulum on a 4mm cord in its
# place, every constant of it a guess. This is the real thing.
#
# Units need no conversion. The GLB's root node carries the 0.0254 scale and the
# Source->glTF swizzle, so everything below it — bones, mesh — is Source inches in
# Source axes, and so is this. Verified: m_InitPose entry 3 of kc_aus2025 is
# joint1's GLB bind translation byte for byte. flGravity (360 in/s^2 here) is used
# as-is; only the gravity DIRECTION has to be rotated in from world space.
#
# m_CtrlName maps sim nodes to bones. Only the `joint*` ctrls are real bones —
# `$ha_*`, `$cc*` and `$cloth_node_*` are virtual — which is what makes 20 nodes
# drive a 3-bone skin.
#
# Two invocations for the whole tree, as §3d does it: the dump delimits files with
# `[n/m] <path>`. `-b PHYS` prints the block verbatim as KV3 rather than resolving
# anything, so the VCS-71 noise is absent here too.
echo ""
echo "--- Extracting charm cloth models…"
mkdir -p "$DEST"
"$CLI" -i "$VPK" -f "weapons/keychains/" -e vmdl_c -b PHYS >"$WORK/charm-phys.txt" 2>/dev/null || true
"$CLI" -i "$VPK" -f "weapons/keychains/" -e vmdl_c -b DATA >"$WORK/charm-phys-data.txt" 2>/dev/null || true
# The raw dumps are archived next to the parsed JSON for the same reason §3c keeps
# the .vmdl text: extraction runs on the game node and is slow, so a parser bug
# should be fixable from the dump instead of costing another run. ~2.5MB, gzipped.
gzip -c "$WORK/charm-phys.txt" >"$DEST/charm-phys.txt.gz" 2>/dev/null || true

CHARM_PHYS="$WORK/charm-phys.txt" CHARM_PHYS_DATA="$WORK/charm-phys-data.txt" \
DEST="$DEST" python3 - <<'PYEOF'
import json, os, re

phys_path, data_path = os.environ["CHARM_PHYS"], os.environ["CHARM_PHYS_DATA"]
dest = os.environ["DEST"]

# ---- KV3 text parser ---------------------------------------------------------
# A trimmed copy of the paint parser further down this script. Trimmed and
# duplicated rather than shared because the two live in different heredocs and
# this one needs a strict subset — PHYS KV3 is objects, arrays, strings, numbers
# and booleans, with no `resource:` refs and no binary blobs. If the tokenizer
# below ever gains a case, check whether this one needs it too.
_TOKEN = re.compile(
    r"""
      (?P<ws>\s+)
    | (?P<comment><!--.*?-->)
    | (?P<punct>[\{\}\[\],=])
    | (?P<string>"(?:[^"\\]|\\.)*")
    | (?P<number>[-+]?(?:\d+\.\d+(?:[eE][-+]?\d+)?|\.\d+|\d+))
    | (?P<ident>[A-Za-z_][A-Za-z0-9_.]*)
    """,
    re.X | re.S,
)


def kv3_parse(text):
    pos, end, buf = 0, len(text), []

    def pump():
        nonlocal pos
        while pos < end:
            m = _TOKEN.match(text, pos)
            if not m:
                raise ValueError(f"cannot tokenize at {text[pos:pos + 40]!r}")
            pos = m.end()
            if m.lastgroup not in ("ws", "comment"):
                return (m.lastgroup, m.group())
        return None

    def peek():
        if not buf:
            t = pump()
            if t is None:
                return None
            buf.append(t)
        return buf[0]

    def take():
        peek()
        return buf.pop(0) if buf else None

    def value():
        tok = take()
        if tok is None:
            raise ValueError("unexpected end of input")
        kind, raw = tok
        if kind == "punct" and raw == "{":
            obj = {}
            while True:
                nxt = peek()
                if nxt is None:
                    raise ValueError("unterminated object")
                if nxt[1] == "}":
                    take()
                    return obj
                if nxt[1] == ",":
                    take()
                    continue
                kkind, key = take()
                if kkind == "string":
                    key = key[1:-1]
                elif kkind != "ident":
                    raise ValueError(f"bad key {key!r}")
                eq = take()
                if eq is None or eq[1] != "=":
                    raise ValueError(f"expected = after {key!r}")
                obj[key] = value()
        if kind == "punct" and raw == "[":
            arr = []
            while True:
                nxt = peek()
                if nxt is None:
                    raise ValueError("unterminated array")
                if nxt[1] == "]":
                    take()
                    return arr
                if nxt[1] == ",":
                    take()
                    continue
                arr.append(value())
        if kind == "string":
            return raw[1:-1]
        if kind == "number":
            return float(raw) if re.search(r"[.eE]", raw) else int(raw)
        if kind == "ident":
            return {"true": True, "false": False, "null": None}.get(raw, raw)
        raise ValueError(f"unexpected token {raw!r}")

    return value()


HEADER = re.compile(r"^\[\d+/\d+\]\s+(\S+)\s*$")


def sections(text):
    """Split a `-b <BLOCK>` dump per file. The KV3 body starts at the first line
    that is exactly `{` — everything above it is the resource header VRF always
    prints (block table, external refs), which is not KV3 and must be dropped."""
    out, cur, buf = {}, None, []
    for line in text.splitlines():
        m = HEADER.match(line)
        if m:
            if cur:
                out[cur] = buf
            cur, buf = m.group(1), []
        elif cur is not None:
            buf.append(line)
    if cur:
        out[cur] = buf

    def body(lines):
        for i, l in enumerate(lines):
            if l.rstrip() == "{":
                return "\n".join(lines[i:])
        return ""

    return {k: body(v) for k, v in out.items()}


# VRF prints ~6 significant digits; rounding past that would invent precision.
# At inch scale 1e-6in is far below anything visible, so never hand-tune these.
R = 6


def col(rows, key, cast=float):
    return [cast(r[key]) for r in rows]


def colr(rows, key):
    return [round(float(r[key]), R) for r in rows]


def colflat(rows, key, n, cast=float):
    out = []
    for r in rows:
        v = r[key]
        if len(v) != n:
            raise ValueError(f"{key}: expected width {n}, got {len(v)}")
        out.extend(cast(x) if cast is int else round(float(x), R) for x in v)
    return out


# Arrays empty on every charm in this build, kept as a TRIPWIRE rather than
# assumed away: a future charm that populates one would need solver support it
# silently would not get, and an unsimulated constraint means a charm that falls
# through the gun instead of hanging off it.
#
# This list is much shorter than it first looked. Rods, twists, axial edges and
# dyn/kin links are not rare — 15 of 62 charms carry rods (every weapon-shaped
# charm, plus the display case), 13 carry axial edges, 2 carry twists. They were
# merely absent from the first charm that got dumped.
EXPECTED_EMPTY = [
    "m_Ropes", "m_SpringIntegrator", "m_SimdSpringIntegrator",
    "m_GoalDampedSpringIntegrators", "m_JiggleBones", "m_Tris", "m_SimdTris",
    "m_SphereRigids", "m_BoxRigids", "m_SDFRigids", "m_TaperedCapsuleStretches",
    "m_TaperedCapsuleRigids", "m_Effects", "m_MorphLayers", "m_MorphSetData",
    "m_FitMatrices", "m_FitWeights", "m_KelagerBends", "m_AntiTunnelBytecode",
    "m_CollisionPlanes", "m_WorldCollisionParams", "m_WorldCollisionNodes",
    "m_LegacyStretchForce", "m_AnimStrayRadii", "m_SimdAnimStrayRadii",
    "m_CtrlSoftOffsets", "m_CtrlOsOffsets", "m_FollowNodes", "m_LocalRotation",
    "m_LocalForce", "m_LockToParent", "m_LockToGoal", "m_DynNodeVertexSet",
    "m_RigidColliderPriorities",
]


def convert(fe, name, sleep):
    n = int(fe["m_nNodeCount"])
    # m_InitPose is [x, y, z, 1.0, qx, qy, qz, qw] per ctrl.
    pos, rot = [], []
    for e in fe["m_InitPose"]:
        if len(e) != 8:
            raise ValueError(f"m_InitPose width {len(e)}")
        pos.extend(round(float(x), R) for x in e[0:3])
        rot.extend(round(float(x), R) for x in e[4:8])

    quads, bases = fe["m_Quads"], fe["m_NodeBases"]
    hinges, integ = fe["m_HingeLimits"], fe["m_NodeIntegrator"]
    rods, twists, axial = fe["m_Rods"], fe["m_Twists"], fe["m_AxialEdges"]

    return {
        "name": name,
        "nodes": n,
        "static": int(fe["m_nStaticNodes"]),
        "rotLockStatic": int(fe["m_nRotLockStaticNodes"]),
        "firstPosDriven": int(fe["m_nFirstPositionDrivenNode"]),
        "treeDepth": int(fe["m_nTreeDepth"]),
        # Every iteration count and every count1/count2 pair. Those pairs slice
        # each constraint array into solver passes, and WHICH slice runs WHEN is a
        # solver question the data cannot answer on its own — so keep them all
        # rather than deciding here which ones matter.
        "iters": int(fe["m_nExtraIterations"]),
        "pressureIters": int(fe["m_nExtraPressureIterations"]),
        "goalIters": int(fe["m_nExtraGoalIterations"]),
        "quadCount1": int(fe["m_nQuadCount1"]),
        "quadCount2": int(fe["m_nQuadCount2"]),
        "simdQuadCount1": int(fe["m_nSimdQuadCount1"]),
        "simdQuadCount2": int(fe["m_nSimdQuadCount2"]),
        "triCount1": int(fe["m_nTriCount1"]),
        "triCount2": int(fe["m_nTriCount2"]),
        "baseJiggleDepends": int(fe["m_nNodeBaseJiggleboneDependsCount"]),
        "staticNodeFlags": int(fe["m_nStaticNodeFlags"]),
        "dynamicNodeFlags": int(fe["m_nDynamicNodeFlags"]),
        "localForce": round(float(fe["m_flLocalForce"]), R),
        "localRotation": round(float(fe["m_flLocalRotation"]), R),
        "gravityScale": round(float(fe["m_flDefaultGravityScale"]), R),
        "addWorldCollisionRadius": round(float(fe["m_flAddWorldCollisionRadius"]), R),
        "motionSmoothCDT": round(float(fe["m_flMotionSmoothCDT"]), R),
        "internalPressure": round(float(fe["m_flInternalPressure"]), R),
        "timeDilation": round(float(fe["m_flDefaultTimeDilation"]), R),
        "windage": round(float(fe["m_flWindage"]), R),
        "windDrag": round(float(fe["m_flWindDrag"]), R),
        "surfaceStretch": round(float(fe["m_flDefaultSurfaceStretch"]), R),
        "threadStretch": round(float(fe["m_flDefaultThreadStretch"]), R),
        "velAirDrag": round(float(fe["m_flDefaultVelAirDrag"]), R),
        "expAirDrag": round(float(fe["m_flDefaultExpAirDrag"]), R),
        "velQuadAirDrag": round(float(fe["m_flDefaultVelQuadAirDrag"]), R),
        "expQuadAirDrag": round(float(fe["m_flDefaultExpQuadAirDrag"]), R),
        "volumetricSolve": round(float(fe["m_flDefaultVolumetricSolveAmount"]), R),
        "rodVelSmoothRate": round(float(fe["m_flRodVelocitySmoothRate"]), R),
        "quadVelSmoothRate": round(float(fe["m_flQuadVelocitySmoothRate"]), R),
        "rodVelSmoothIters": int(fe["m_nRodVelocitySmoothIterations"]),
        "quadVelSmoothIters": int(fe["m_nQuadVelocitySmoothIterations"]),
        "localDrag1": round(float(fe["m_flLocalDrag1"]), R),
        "sleep": bool(sleep),
        # The node -> bone map. `$`-prefixed ctrls are virtual and have no bone.
        "ctrl": list(fe["m_CtrlName"]),
        "invMass": [round(float(x), R) for x in fe["m_NodeInvMasses"]],
        # radius/friction are per DYNAMIC node, NOT per node: their length is
        # nodeCount - staticNodes on every charm here (20-4=16 on kc_aus2025,
        # 21-4=17 on kc_wpn_ak_base), so index them as [node - staticNodes].
        # friction is simply absent when it is uniformly zero.
        "radius": [round(float(x), R) for x in fe["m_NodeCollisionRadii"]],
        "friction": [round(float(x), R) for x in fe["m_DynNodeFriction"]],
        "initPos": pos,
        "initRot": rot,
        "free": [int(x) for x in fe["m_FreeNodes"]],
        "sourceElems": [int(x) for x in fe["m_SourceElems"]],
        "skelParents": [int(x) for x in fe["m_SkelParents"]],
        # The node BVH: parents and masks are one entry per TREE node (33 for a
        # 21-node model), children are pairs. These index tree nodes, not sim
        # nodes, which is why they sit outside the range check below.
        "treeParents": [int(x) for x in fe["m_TreeParents"]],
        "treeChildren": [int(x) for c in fe["m_TreeChildren"] for x in c["nChild"]],
        "treeMasks": [int(x) for x in fe["m_TreeCollisionMasks"]],
        "quads": {
            "n": colflat(quads, "nNode", 4, int),
            "slack": colr(quads, "flSlack"),
            "shape": [round(float(x), R) for q in quads for v in q["vShape"] for x in v],
        },
        # Distance constraints. flMaxDist 16384 reads as "no upper bound" — a cord
        # that may go slack but must not stretch past flMinDist.
        "rods": {
            "n": colflat(rods, "nNode", 2, int),
            "min": colr(rods, "flMinDist"),
            "max": colr(rods, "flMaxDist"),
            "w0": colr(rods, "flWeight0"),
            "relax": colr(rods, "flRelaxationFactor"),
        },
        "bases": {
            "n": col(bases, "nNode", int),
            "x0": col(bases, "nNodeX0", int),
            "x1": col(bases, "nNodeX1", int),
            "y0": col(bases, "nNodeY0", int),
            "y1": col(bases, "nNodeY1", int),
            "q": colflat(bases, "qAdjust", 4),
        },
        "hinges": {
            "n": colflat(hinges, "nNode", 6, int),
            "w4": colr(hinges, "flWeight4"),
            "w5": colr(hinges, "flWeight5"),
            "flags": col(hinges, "nFlags", int),
            "center": colr(hinges, "flAngleCenter"),
            "extent": colr(hinges, "flAngleExtents"),
        },
        # Bending constraints: six nodes, a barycentric-looking (te, tv) pair and
        # four weights.
        "axial": {
            "n": colflat(axial, "nNode", 6, int),
            "te": colr(axial, "te"),
            "tv": colr(axial, "tv"),
            "dist": colr(axial, "flDist"),
            "w": colflat(axial, "flWeight", 4),
        },
        "twists": [
            {"orient": int(t["nNodeOrient"]), "end": int(t["nNodeEnd"]),
             "twist": round(float(t["flTwistRelax"]), R),
             "swing": round(float(t["flSwingRelax"]), R)}
            for t in twists
        ],
        "dynKinLinks": [
            {"parent": int(l["m_nParent"]), "child": int(l["m_nChild"])}
            for l in fe["m_DynKinLinks"]
        ],
        # Per NODE, one entry each — verified across all 62, not assumed.
        "integrator": {
            "damping": colr(integ, "flPointDamping"),
            "animForce": colr(integ, "flAnimationForceAttraction"),
            "animVertex": colr(integ, "flAnimationVertexAttraction"),
            "gravity": colr(integ, "flGravity"),
        },
        "ctrlOffsets": [
            {"o": [round(float(x), R) for x in c["vOffset"]],
             "parent": int(c["nCtrlParent"]), "child": int(c["nCtrlChild"])}
            for c in fe["m_CtrlOffsets"]
        ],
        "reverseOffsets": [
            {"o": [round(float(x), R) for x in c["vOffset"]],
             "ctrl": int(c["nBoneCtrl"]), "node": int(c["nTargetNode"])}
            for c in fe["m_ReverseOffsets"]
        ],
        "antiTunnel": {
            "probes": [
                {"w": round(float(p["flWeight"]), R), "flags": int(p["nFlags"]),
                 "node": int(p["nProbeNode"]), "count": int(p["nCount"]),
                 "begin": int(p["nBegin"]),
                 "activation": round(float(p["flActivationDistance"]), R),
                 "curvature": round(float(p["flCurvatureRadius"]), R),
                 "bias": round(float(p["flBias"]), R)}
                for p in fe["m_AntiTunnelProbes"]
            ],
            "targets": [int(x) for x in fe["m_AntiTunnelTargetNodes"]],
        },
    }


def check(out):
    """Structural invariants. A charm failing one is DROPPED rather than shipped:
    the solver is data-driven, and a bad index is either a crash or a charm that
    flies off — neither is better than falling back to the flat sprite."""
    n, errs = out["nodes"], []
    if len(out["ctrl"]) != n:
        errs.append(f"ctrl {len(out['ctrl'])} != nodes {n}")
    if len(out["invMass"]) != n:
        errs.append(f"invMass {len(out['invMass'])} != nodes {n}")
    if len(out["integrator"]["gravity"]) != n:
        errs.append(f"integrator {len(out['integrator']['gravity'])} != nodes {n}")
    if len(out["initPos"]) != 3 * n:
        errs.append(f"initPos {len(out['initPos'])} != 3*{n}")
    dyn = n - out["static"]
    for k in ("radius", "friction"):
        if len(out[k]) not in (0, dyn):
            errs.append(f"{k} {len(out[k])} != 0 or {dyn} (dynamic nodes)")
    for i in range(out["static"]):
        if out["invMass"][i] != 0.0:
            errs.append(f"invMass[{i}] = {out['invMass'][i]}, expected 0 (static)")
    idx = (out["quads"]["n"] + out["bases"]["n"] + out["bases"]["x0"]
           + out["bases"]["x1"] + out["bases"]["y0"] + out["bases"]["y1"]
           + out["hinges"]["n"] + out["free"] + out["antiTunnel"]["targets"]
           + out["rods"]["n"] + out["axial"]["n"]
           + [t["orient"] for t in out["twists"]] + [t["end"] for t in out["twists"]]
           + [l["parent"] for l in out["dynKinLinks"]]
           + [l["child"] for l in out["dynKinLinks"]])
    bad = [i for i in idx if i < 0 or i >= n]
    if bad:
        errs.append(f"{len(bad)} node indices out of range 0..{n - 1}: {bad[:6]}")
    return errs


def read(path):
    try:
        return open(path, encoding="utf8", errors="replace").read()
    except OSError:
        return ""


SLEEP = re.compile(r"cloth_sleep_enabled\s*=\s*(true|false)")
sleep_by = {p: bool(SLEEP.search(t) and SLEEP.search(t).group(1) == "true")
            for p, t in sections(read(data_path)).items()}

index, failed, extra = {}, [], {}
for path, text in sorted(sections(read(phys_path)).items()):
    stem = os.path.basename(path).replace(".vmdl_c", "")
    # Rigid collision hulls, dropped as GLBs in §3 for the same reason.
    if stem.endswith("_physics"):
        continue
    try:
        fe = kv3_parse(text).get("m_pFeModel")
    except ValueError as e:
        failed.append(f"{stem}: {e}")
        continue
    if not isinstance(fe, dict):
        failed.append(f"{stem}: no m_pFeModel")
        continue
    for k in EXPECTED_EMPTY:
        v = fe.get(k)
        if isinstance(v, list) and v:
            extra.setdefault(k, []).append(stem)
    try:
        out = convert(fe, stem, sleep_by.get(path, False))
    except (KeyError, ValueError, TypeError) as e:
        failed.append(f"{stem}: {type(e).__name__} {e}")
        continue
    errs = check(out)
    if errs:
        failed.append(f"{stem}: " + "; ".join(errs))
        continue
    with open(os.path.join(dest, f"{stem}.phys.json"), "w") as fh:
        json.dump(out, fh, separators=(",", ":"), sort_keys=True)
    index[stem] = {
        "nodes": out["nodes"], "static": out["static"],
        "quads": len(out["quads"]["slack"]), "bases": len(out["bases"]["n"]),
        "hinges": len(out["hinges"]["center"]), "rods": len(out["rods"]["min"]),
        "axial": len(out["axial"]["te"]), "twists": len(out["twists"]),
    }

with open(os.path.join(dest, "charm-physics.json"), "w") as fh:
    json.dump(index, fh, indent=1, sort_keys=True)

if index:
    def rng(k):
        return min(v[k] for v in index.values()), max(v[k] for v in index.values())
    # The spans are the point of this line: the solver is data-driven, so an
    # outlier model should read as a number here rather than as a viewer that
    # drops to 5fps in production.
    print(f"--- Charm physics: {len(index)} cloth models  " + "  ".join(
        f"{k} {rng(k)[0]}-{rng(k)[1]}" for k in ("nodes", "quads", "rods", "hinges", "axial")))
for k, v in sorted(extra.items()):
    print(f"---   UNSUPPORTED {k} populated on {len(v)}: {', '.join(sorted(v)[:6])}")
for f in failed:
    print(f"---   skipped {f}")
if not index:
    print("!!! No charm physics recovered — charms fall back to the viewer's own "
          "pendulum. Check the `-b PHYS` output format.")
PYEOF

fi

# The icons/paints region is ALL OR NOTHING for ONLY_STEPS/SKIP_STEPS.
# econ-icons, paint-chain and sticker-art are one interleaved python flow —
# sticker-art is a sub-phase that paint-chain's own code opens and closes — so
# there is no seam to cut between them. Naming any of the three runs all three.
# It is guarded as a unit rather than left unguarded because it is the LONGEST
# part of a run, and an ONLY_STEPS that still paid for it would be no use.
if want_step "econ-icons" || want_step "paint-chain" || want_step "sticker-art"; then
# ---- 4. Econ item icons ------------------------------------------------------
step "econ-icons"
# Flat item artwork for everything the UI lists. We serve this ourselves — there
# is no third-party CDN in the serving path — so if it isn't written here, the
# tile is blank.
#
# Only `weapon` and `melee` get a 3D render (supports3d in src/itemVisuals.ts),
# and for those the flat icon is just the placeholder shown while the real bake
# runs. Everything else — stickers, agents, gloves, patches, charms, cases,
# graffiti — has NO other source, which is why a missing icon there is a
# permanently empty card rather than a slow one.
#
# The filenames are cs2-lib's (`item.image`), because that is what the catalog
# hands the frontend. cs2-lib names assets `<game-stem>_<hash8>.webp` using its
# own content hash, which we can't recompute — but stripping the suffix leaves
# the game asset's name, and that we can resolve.
#
# The stem is not enough on its own for DECALS: the archive files sticker art by
# event and a stem names one file per event, so those resolve by kit folder
# (§3f) and only everything else falls back to the basename rules. Measured on
# build 14116: 26849/26878 resolve — 8 vanilla gloves (ambiguous, see below) and
# 21 items newer than the installed game.
echo ""
echo "--- Extracting econ item icons…"

if [[ -n "$OUT_DIR" ]]; then IMG_DEST="$OUT_DIR/images"; else IMG_DEST="$WORK/images"; fi
# Paints are built in a STAGING dir and swapped in atomically at the end, so a
# run never disturbs what is being served. Materials reference textures by name,
# so a half-populated paints dir renders skins white — and an extraction takes
# long enough that somebody will hit it. The live copy stays untouched until the
# whole step succeeds.
#
# Only paints get this. Icons degrade gracefully (a blank tile that fills in on
# the next load) and models are written early and HEAD-probed before use, so
# neither earns the extra moving parts.
if [[ -n "$OUT_DIR" ]]; then PAINT_LIVE="$OUT_DIR/paints"; else PAINT_LIVE="$WORK/paints"; fi
PAINT_DEST="$PAINT_LIVE.next"
mkdir -p "$IMG_DEST" "$PAINT_LIVE/materials" "$PAINT_LIVE/textures"
rm -rf "$PAINT_DEST"

# Seed staging from the live copy with HARDLINKS: near-instant, no extra disk
# for the (many) files a run does not change, and it preserves the
# skip-what-exists resume in the texture pass.
#
# Only safe within the SAME CS2 build. Our texture filenames hash the archive
# PATH, not the contents — so if Valve changes a texture's bytes without moving
# it, the name is identical, the resume check sees the file and we would serve
# the old one forever. A build change therefore forces a clean rebuild.
#
# The SAME hazard applies to a change in THIS script's encoding of a texture,
# which is not a CS2 build change at all. v10 fixed the webp conversion that had
# been writing PNGs under .webp names since v6; seeding from live would have
# hardlinked all 2,647 of those in and the skip-what-exists resume would have
# left every one of them untouched, so the fix would have shipped as a no-op.
# Any stamp older than the version that last changed texture ENCODING has to
# rebuild from scratch.
PAINT_ENCODING_VERSION=13
read -r PREV_BUILD PREV_VERSION <<<"$(STAMP="$DEST/extract-version.json" python3 - <<'PYV' 2>/dev/null || echo " "
import json, os
try:
    d = json.load(open(os.environ["STAMP"]))
    print(d.get("gameBuild") or "-", d.get("version") or 0)
except Exception:
    print("-", 0)
PYV
)"
if [[ -n "$GAME_BUILD" && "$PREV_BUILD" == "$GAME_BUILD" && "${PREV_VERSION:-0}" -ge "$PAINT_ENCODING_VERSION" ]]; then
  echo "--- Seeding paint staging from the live copy (same CS2 build $GAME_BUILD)"
  cp -al "$PAINT_LIVE" "$PAINT_DEST"
elif [[ "${PREV_VERSION:-0}" -lt "$PAINT_ENCODING_VERSION" ]]; then
  echo "--- Paint texture encoding changed (mount v${PREV_VERSION:-0} < v$PAINT_ENCODING_VERSION) — rebuilding paints from scratch"
else
  echo "--- CS2 build changed (${PREV_BUILD:-none} -> ${GAME_BUILD:-unknown}) — rebuilding paints from scratch"
fi
mkdir -p "$PAINT_DEST/materials" "$PAINT_DEST/textures"

# The manifest generator needs cs2-lib, so it runs from whichever backend tree
# has node_modules: /app in the container image, ../backend from a repo checkout.
# Shared by steps 4 and 5 — icons and paints are both keyed off cs2-lib names.
ASSET_MANIFEST="$WORK/asset-manifest.json"
manifest_built=0
for backend_dir in "/app" "$(dirname "$0")/../backend"; do
  gen="$backend_dir/scripts/build-asset-manifest.mjs"
  if [[ -f "$gen" && -d "$backend_dir/node_modules/@ianlucas/cs2-lib" ]]; then
    if (cd "$backend_dir" && node "scripts/build-asset-manifest.mjs") >"$ASSET_MANIFEST" 2>/dev/null; then
      manifest_built=1
      break
    fi
  fi
done
if [[ "$manifest_built" != 1 ]]; then
  echo "!! Could not build the asset manifest (no backend tree with cs2-lib installed)."
  echo "   Skipping icons AND paints — item art will be blank and skins render white."
else
  RAW_ICONS="$WORK/raw_icons"
  rm -rf "$RAW_ICONS"

  CLI="$CLI" VPK="$VPK" VPK_LIST="$VPK_LIST" RAW_ICONS="$RAW_ICONS" \
  STICKER_KITS="$STICKER_KITS" \
  ASSET_MANIFEST="$ASSET_MANIFEST" IMG_DEST="$IMG_DEST" python3 - <<'PYEOF'
import glob, json, os, re, shutil, subprocess, sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

cli, vpk = os.environ["CLI"], os.environ["VPK"]
raw, dest = os.environ["RAW_ICONS"], os.environ["IMG_DEST"]
manifest = json.load(open(os.environ["ASSET_MANIFEST"]))["icons"]

# ---- pool sizing ------------------------------------------------------------
# Same worker count the panel writes and the decompile loop watches, re-read
# every time a pool is built (once per batch), so raising the knob mid-run
# speeds these steps up too.
#
# Floored at 4, unlike the decompile: these extract and convert TEXTURES at
# ~0.12 GB per process, so four of them still sit under the 1.3 GB a SINGLE
# decompile worker needs — memory the run has already spent by the time it gets
# here. Dropping them to one would add minutes to the icon and paint steps to
# save headroom nothing else is using.
CORES = int(os.environ.get("CORES") or 0) or (os.cpu_count() or 4)


def pool_size(cap=8):
    try:
        with open(os.environ["JOBS_FILE"]) as fh:
            n = int(fh.read().strip())
    except Exception:
        n = int(os.environ.get("EXTRACT_JOBS") or 1)
    return max(1, min(cap, CORES, max(4, n)))

ECON = "panorama/images/econ/"

# Kit id -> archive folder, for the decals whose basename is not unique. Empty
# if items_game.txt did not extract; the stem rules below still apply, they just
# can't tell two same-named stickers apart.
try:
    kit_dirs = json.load(open(os.environ["STICKER_KITS"]))
except Exception:
    kit_dirs = {}

# ---- index the archive's icons -------------------------------------------
# Key on the lowercased basename with the trailing `_png` dropped: the archive
# spells some assets in mixed case (cu_bizon_Curse) while cs2-lib lowercases,
# so an exact byte match silently loses items.
#
# BASENAMES COLLIDE — 3,907 of them, hiding 13,163 assets — so this map is the
# fallback, not the primary. Anything with a kit is resolved by full path below.
by_name = {}
by_path = {}
for line in open(os.environ["VPK_LIST"]):
    p = line.strip()
    if not p.startswith(ECON):
        continue
    by_path[p.lower()] = p
    base = re.sub(r"\.(vtex_c|vsvg_c)$", "", p.split("/")[-1])
    base = re.sub(r"_png$", "", base).lower()
    by_name.setdefault(base, p)

# Names that merely START with a wanted stem — sticker art carries a
# `_<schema>_<id>` tail that cs2-lib drops.
by_prefix = defaultdict(list)
for name in by_name:
    for i, ch in enumerate(name):
        if ch == "_":
            by_prefix[name[:i]].append(name)

TINT = re.compile(r"_([0-9a-f]{6})$")

def in_kit(kit, stem):
    """The asset at <kit folder>/<stem>, if the archive has it. Icons are
    `<name>_png.vtex_c`; a few are `<name>.vsvg_c`."""
    folder = kit_dirs.get(str(kit)) if kit is not None else None
    if not folder:
        return None
    for cand in (f"{ECON}{folder}/{stem}_png.vtex_c", f"{ECON}{folder}/{stem}.vsvg_c"):
        hit = by_path.get(cand.lower())
        if hit:
            return hit
    return None


def resolve(stem, kit=None):
    """-> (archive path or None, tint hex or None, reason). Order matters: the
    wear/tint rules must not fire before an exact hit, or e.g. a skin literally
    named ..._light would resolve to the wrong asset."""
    s = stem.lower()
    # A kit names the exact folder, which is the only way to tell the three
    # `ibuypower` stickers apart. Tried FIRST and by full path: a basename hit is
    # not evidence of anything when 3,907 basenames are ambiguous.
    folder = kit_dirs.get(str(kit)) if kit is not None else None
    if folder:
        hit = in_kit(kit, s)
        if hit:
            return hit, None, "kit"
        m = TINT.search(s)
        if m:
            hit = in_kit(kit, s[: m.start()])
            if hit:
                return hit, m.group(1), "kit-tint"
        # The folder is known and the art is not in it: the item is newer than
        # the installed game (the 20 Budapest 2025 slabs on build 14116). Falling
        # through to the basename rules would find a SAME-NAMED sticker from
        # another event and publish it as this one — the wrong-art-that-looks-
        # right failure the gloves comment below is about. Report it instead.
        return None, None, "absent"
    if s in by_name:
        return by_name[s], None, "exact"
    # Weapon skin icons ship one per wear tier; they differ only in the amount
    # of battle-scarring drawn on. `light` is the cleanest and reads best small.
    for tier in ("light", "medium", "heavy"):
        if f"{s}_{tier}" in by_name:
            return by_name[f"{s}_{tier}"], None, "wear"
    # Graffiti: cs2-lib mints one item per TINT, appending the rgb hex to the
    # base name. The archive only ships the untinted white stencil.
    m = TINT.search(s)
    if m and s[: m.start()] in by_name:
        return by_name[s[: m.start()]], m.group(1), "tint"
    # Sticker art appends a `_<schema>_<id>` tail cs2-lib drops, so a UNIQUE
    # prefix match is that same asset. Several matches is not a near-miss to be
    # broken by "shortest wins": the vanilla gloves land here, and the archive
    # only ships their SKINNED variants (sporty_gloves -> 57 of them). Guessing
    # publishes a random skin as the vanilla item, which reads as correct and is
    # wrong — strictly worse than the blank tile. Report it instead.
    cands = by_prefix.get(s)
    if cands and len(cands) == 1:
        return by_name[cands[0]], None, "prefix"
    return None, None, ("ambiguous" if cands else "absent")

wanted = defaultdict(list)   # archive path -> [(out name, tint)]
missing = []
for entry in manifest:
    path, tint, reason = resolve(entry["stem"], entry.get("kit"))
    if path is None:
        missing.append(dict(entry, reason=reason))
        continue
    wanted[path].append((entry["out"], tint))

print(f"---   {len(manifest)} icons wanted, {len(wanted)} distinct archive assets")

# ---- extract + convert ---------------------------------------------------
# `-f` takes a COMMA-SEPARATED LIST and accepts exact file paths, so a single
# process extracts exactly the icons we want. It only honours exact paths when
# `-e` is OMITTED — with an extension filter it silently matches nothing.
#
# The previous approach unpacked whole econ subtrees, which decompiled ~19k
# assets we never use (and made `stickers` a single 8.5k-asset serial stall).

def convert(src, out, tint, crop=False):
    dst = os.path.join(dest, out)
    # CHARM icons are a narrow vertical charm floating in a 512x384 landscape
    # canvas — measured, the art is 26% of the width and 74% of the height, and
    # on the crystal only 22% wide. Fitted into a square UI tile that letterboxes
    # to 32x24 and then draws the charm at about 8x18: a seventh of the tile,
    # which is why an equipped charm was unreadable at every size we show it.
    #
    # Trimmed here rather than zoomed in CSS because the padding is not uniform
    # across charms (the USP jewel is 50% x 53%), so any fixed transform that
    # fills one clips another. Trimming makes the icon BE the charm, and every
    # surface — slot, picker, tile chip — gets it for free.
    trim = ["-bordercolor", "none", "-fuzz", "1%", "-trim", "+repage",
            "-bordercolor", "none", "-border", "3%"] if crop else []
    if tint:
        # Multiply, not -colorize: the stencils carry internal shading (measured
        # weighted luminance 0.49, not a flat 1.0), and colorize would flatten
        # it to a solid slab. Alpha is re-attached because the composite drops
        # it, which showed up as NaN coverage.
        cmd = ["convert", src, "-colorspace", "sRGB",
               "(", "+clone", "-alpha", "off", "-fill", f"#{tint}", "-colorize", "100", ")",
               "-compose", "Multiply", "-composite",
               "(", src, "-alpha", "extract", ")", "-compose", "CopyOpacity", "-composite",
               *trim, "-quality", "85", dst]
    else:
        cmd = ["convert", src, *trim, "-quality", "85", dst]
    try:
        subprocess.run(cmd, check=True, capture_output=True)
        return True
    except Exception:
        return False

have_convert = shutil.which("convert") is not None
if not have_convert:
    print("!!  ImageMagick `convert` not found — writing PNG instead of webp "
          "(~8x larger). Install imagemagick for the real output.")


# Unit-level progress for the panel. Written to the same file the shell uses —
# see the `progress` helper there for why it is a file and not stdout.

def progress(step, done, total, state="running", secs=None):
    """Update this step's unit count in the shared progress file. Read-modify-
    write because the file holds every step, not just the current one.

    `state="done"` with `secs` closes a step the way the shell's `step` helper
    does, for a program that spans more than one step."""
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        try:
            with open(pf) as fh:
                doc = json.load(fh)
        except Exception:
            doc = {"steps": []}
        for s in doc.get("steps", []):
            if s["name"] == step:
                s["state"] = state
                s["done"], s["total"] = done, total
                if secs is not None:
                    s["secs"] = secs
                break
        else:
            # The step id must exist in the shell's STEPS list or the update
            # lands nowhere and the row sits indeterminate forever — which is
            # exactly how "paint-textures" vs "paint-chain" hid for a whole run.
            print(f"!! progress: no step named {step!r} — check STEPS in the shell",
                  file=__import__("sys").stderr)
        doc["at"] = __import__("datetime").datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

written, failed = 0, []
todo_paths = sorted(wanted)
# Publish the denominator BEFORE the first batch. Progress is otherwise only
# reported once a 150-item batch finishes, and until the first one lands the
# panel sees a running step with no total — which it renders as an
# indeterminate bar, indistinguishable from stuck. Matters most when there is
# nothing to do: the loop never runs, so nothing was ever reported at all.
progress("econ-icons", 0, len(manifest))
BATCH = 150
for bi in range(0, len(todo_paths), BATCH):
    batch = todo_paths[bi:bi + BATCH]
    shutil.rmtree(raw, ignore_errors=True)
    os.makedirs(raw, exist_ok=True)
    workers = pool_size()
    stride = max(1, (len(batch) + workers - 1) // workers)
    slices = [batch[i:i + stride] for i in range(0, len(batch), stride)]

    def grab(paths):
        subprocess.run([cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(paths)],
                       capture_output=True)

    with ThreadPoolExecutor(max_workers=len(slices)) as pool:
        list(pool.map(grab, slices))

    jobs = []
    for path in batch:
        # The CLI picks the container from the texture format, and a handful of
        # econ assets are .vsvg_c rather than .vtex_c — probe by glob so a
        # silent skip can't pass for "no such icon".
        stem = os.path.join(raw, re.sub(r"\.vtex_c$|\.vsvg_c$", "", path))
        src = next(iter(sorted(glob.glob(glob.escape(stem) + ".*"))), None)
        if src is None:
            failed.extend(o for o, _ in wanted[path])
            continue
        # `econ/keychains/...` is the charm namespace in the econ schema.
        crop = "/keychains/" in path
        for out, tint in wanted[path]:
            if not have_convert:
                shutil.copyfile(src, os.path.join(dest, out.replace(".webp", ".png")))
                written += 1
            else:
                jobs.append((src, out, tint, crop))

    if jobs:
        with ThreadPoolExecutor(max_workers=pool_size(CORES)) as pool:
            for ok, (_, out, _, _) in zip(pool.map(lambda j: convert(*j), jobs), jobs):
                if ok:
                    written += 1
                else:
                    failed.append(out)
    print(f"---   icons {written}/{len(manifest)}", flush=True)
    progress("econ-icons", written, len(manifest))

shutil.rmtree(raw, ignore_errors=True)
print(f"--- Wrote {written} icons to {dest}")

# Two very different failures. A 3D-rendered type degrades to "slow" (the bake
# still draws it); anything else degrades to a permanently blank tile — so the
# counts are reported apart rather than as one reassuring total.
blocking = [m for m in missing if not m["placeholderOnly"]]
placeholder = [m for m in missing if m["placeholderOnly"]]
if placeholder:
    print(f"--- {len(placeholder)} unresolved icons are 3D-rendered types "
          f"(placeholder only — cards still bake)")
if blocking:
    by_type = defaultdict(int)
    for m in blocking:
        by_type[m["type"]] += 1
    print(f"!!! {len(blocking)} icons have NO other source and will render blank: "
          + ", ".join(f"{t}x{n}" for t, n in sorted(by_type.items())))
    # Two different causes, two different fixes — don't report them as one.
    absent = [m for m in blocking if m["reason"] == "absent"]
    ambiguous = [m for m in blocking if m["reason"] == "ambiguous"]
    if absent:
        print(f"!!!   {len(absent)} absent from the archive, e.g. "
              + ", ".join(m["out"] for m in absent[:4]))
        print("!!!   Usually means the installed CS2 build predates these items.")
    if ambiguous:
        print(f"!!!   {len(ambiguous)} matched several assets and were NOT guessed, e.g. "
              + ", ".join(m["out"] for m in ambiguous[:4]))
        print("!!!   Mostly vanilla gloves: the archive ships only skinned variants, "
              "so any pick would be a wrong image dressed up as the right one.")
if failed:
    print(f"!!! {len(failed)} icons failed to convert, e.g. {failed[:5]}")
PYEOF

  # ---- 5. Paint chain --------------------------------------------------------
  # The skin finishes themselves: a vcompmat per paint (loose per-skin values)
  # pointing at a shared template vmat, which in turn names the pattern/normal/
  # mask textures. Without these the compositor falls back to defaults and every
  # skin renders untextured white.
  #
  # cs2-lib publishes these as JSON — a KV3 dump with scalars stringified and
  # resource references rewritten to asset paths. We reproduce that from the
  # archive: `-b DATA` gives the KV3 text, we parse it, rewrite the references to
  # our own filenames, and emit the same shape. Only the ENTRY filenames have to
  # match cs2-lib (the catalog's `paintMaterial`); includes and textures are
  # referenced from inside the JSON we write, so those names are ours to choose.
  #
  # Verified against the pre-cut mirror: our output is semantically identical.
  # Floats differ in TEXT only — VRF prints 0.24 where cs2-lib had
  # 0.23999999463558197, the same float32 — so compare numerically, not bytewise.
  step "paint-chain"
  echo ""
  echo "--- Extracting paint chain…"
  RAW_PAINTS="$WORK/raw_paints"
  rm -rf "$RAW_PAINTS"
  CLI="$CLI" VPK="$VPK" VPK_LIST="$VPK_LIST" RAW_PAINTS="$RAW_PAINTS" \
  CHARM_MATS="$WORK/charm-materials.json" CHARM_TEXTURES="$WORK/charm-textures.json" \
  PATCH_MATS="$WORK/patch-materials.json" STICKER_KITS="$STICKER_KITS" \
  ASSET_MANIFEST="$ASSET_MANIFEST" PAINT_DEST="$PAINT_DEST" python3 - <<'PYEOF'
import glob, hashlib, json, os, re, shutil, subprocess, time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

STARTED = time.time()
cli, vpk = os.environ["CLI"], os.environ["VPK"]
raw, dest = os.environ["RAW_PAINTS"], os.environ["PAINT_DEST"]
manifest = json.load(open(os.environ["ASSET_MANIFEST"])).get("paints", [])
# Charm materials, handed over by the charm-models step (§3e). They are entry
# points like any other, but they do not come from cs2-lib — a charm has no
# paintMaterial, its material is named by the econ schema — so they arrive as
# raw archive paths rather than manifest entries. 23 materials, ~4 textures
# each: the whole reason the community charms can render at all, since their
# model is a shared blank and the material is the entire difference between one
# charm and the next.
CHARM_MATS = []
try:
    with open(os.environ.get("CHARM_MATS") or "") as fh:
        CHARM_MATS = [p for p in json.load(fh) if isinstance(p, str)]
except Exception:
    pass
# Charm TINT MASKS, from the same step: {archive path -> the filename §3e told
# charm-shading.json to expect}. These are textures with no material to reach
# them by — 58 of the 81 charms keep their art inside the GLB, so their mask has
# no entry point on the chain at all — and without them the shading map's
# tintMask URL points at a file nobody wrote and the whole charm recolours.
CHARM_TEXTURES = {}
try:
    with open(os.environ.get("CHARM_TEXTURES") or "") as fh:
        CHARM_TEXTURES = {k: v for k, v in json.load(fh).items() if isinstance(v, str)}
except Exception:
    pass
# Patch materials, handed over by step 3f, and for the SAME reason the charms
# are: cs2-lib gives a patch no paintMaterial (0 of 112), so nothing about a
# patch reaches the manifest and the chain would never see one. 112 materials,
# each pulling its own art plus the two shared embroidery maps under
# patches/shared/.
PATCH_MATS = []
try:
    with open(os.environ.get("PATCH_MATS") or "") as fh:
        PATCH_MATS = [p for p in json.load(fh) if isinstance(p, str)]
except Exception:
    pass

# ---- pool sizing ------------------------------------------------------------
# Same worker count the panel writes and the decompile loop watches, re-read
# every time a pool is built (once per batch), so raising the knob mid-run
# speeds these steps up too.
#
# Floored at 4, unlike the decompile: these extract and convert TEXTURES at
# ~0.12 GB per process, so four of them still sit under the 1.3 GB a SINGLE
# decompile worker needs — memory the run has already spent by the time it gets
# here. Dropping them to one would add minutes to the icon and paint steps to
# save headroom nothing else is using.
CORES = int(os.environ.get("CORES") or 0) or (os.cpu_count() or 4)


def pool_size(cap=8):
    try:
        with open(os.environ["JOBS_FILE"]) as fh:
            n = int(fh.read().strip())
    except Exception:
        n = int(os.environ.get("EXTRACT_JOBS") or 1)
    return max(1, min(cap, CORES, max(4, n)))


# Unit-level progress for the panel. Written to the same file the shell uses —
# see the `progress` helper there for why it is a file and not stdout.#
# This program covers TWO steps — the paint chain and the sticker art that
# follows it — so it also has to CLOSE them, with their own elapsed times. The
# shell's `step` helper can't: it sees one heredoc and would bill the whole run
# to paint-chain, leaving sticker-art showing "running" forever and hiding how
# long ~3.2k sticker textures actually take.

def progress(step, done, total, state="running", secs=None):
    """Update this step's unit count in the shared progress file. Read-modify-
    write because the file holds every step, not just the current one.

    `state="done"` with `secs` closes a step the way the shell's `step` helper
    does, for a program that spans more than one step."""
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        try:
            with open(pf) as fh:
                doc = json.load(fh)
        except Exception:
            doc = {"steps": []}
        for s in doc.get("steps", []):
            if s["name"] == step:
                s["state"] = state
                s["done"], s["total"] = done, total
                if secs is not None:
                    s["secs"] = secs
                break
        else:
            # The step id must exist in the shell's STEPS list or the update
            # lands nowhere and the row sits indeterminate forever — which is
            # exactly how "paint-textures" vs "paint-chain" hid for a whole run.
            print(f"!! progress: no step named {step!r} — check STEPS in the shell",
                  file=__import__("sys").stderr)
        doc["at"] = __import__("datetime").datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass

# ---- KV3 text parser -------------------------------------------------------
# Small on purpose: paint KV3 only uses objects, arrays, strings, numbers,
# booleans and `resource:"..."` refs. No binary blobs, no heredocs.
_TOKEN = re.compile(
    r"""
      (?P<ws>\s+)
    | (?P<comment><!--.*?-->)
    | (?P<blob>\#\[[^\]]*\])
    | (?P<punct>[\{\}\[\],=])
    | (?P<prefixed>[A-Za-z_][A-Za-z0-9_]*:"(?:[^"\\]|\\.)*")
    | (?P<string>"(?:[^"\\]|\\.)*")
    | (?P<number>[-+]?(?:\d+\.\d+(?:[eE][-+]?\d+)?|\.\d+|\d+))
    | (?P<ident>[A-Za-z_][A-Za-z0-9_.]*)
    """,
    re.X | re.S,
)


class Ref(str):
    """A `resource:"..."` value. Subclasses str so it still reads as the game
    path, but stays distinguishable so the rewrite finds every reference
    instead of sniffing for path-shaped strings."""
    __slots__ = ()


def kv3_parse(text):
    pos, end, buf = 0, len(text), []

    def pump():
        nonlocal pos
        while pos < end:
            m = _TOKEN.match(text, pos)
            if not m:
                raise ValueError(f"cannot tokenize at {text[pos:pos + 40]!r}")
            pos = m.end()
            if m.lastgroup not in ("ws", "comment"):
                return (m.lastgroup, m.group())
        return None

    def peek():
        if not buf:
            t = pump()
            if t is None:
                return None
            buf.append(t)
        return buf[0]

    def take():
        peek()
        return buf.pop(0) if buf else None

    def value():
        tok = take()
        if tok is None:
            raise ValueError("unexpected end of input")
        kind, text_ = tok
        if kind == "punct" and text_ == "{":
            obj = {}
            while True:
                nxt = peek()
                if nxt is None:
                    raise ValueError("unterminated object")
                if nxt[1] == "}":
                    take()
                    return obj
                if nxt[1] == ",":
                    take()
                    continue
                kkind, key = take()
                if kkind == "string":
                    key = key[1:-1]
                elif kkind != "ident":
                    raise ValueError(f"bad key {key!r}")
                eq = take()
                if eq is None or eq[1] != "=":
                    raise ValueError(f"expected = after {key!r}")
                obj[key] = value()
        if kind == "punct" and text_ == "[":
            arr = []
            while True:
                nxt = peek()
                if nxt is None:
                    raise ValueError("unterminated array")
                if nxt[1] == "]":
                    take()
                    return arr
                if nxt[1] == ",":
                    take()
                    continue
                arr.append(value())
        # KV3 binary blob: `#[ 07 00 00 ... ]`. Nothing here ever reads the
        # bytes — they carry compiled shader state — but the tokenizer has to
        # recognise them or the whole document fails. That is not hypothetical:
        # every charm material has one, so all 23 of them errored out with
        # "cannot tokenize at '#['" and no charm material was ever written.
        if kind == "blob":
            return None
        if kind == "string":
            return text_[1:-1]
        if kind == "prefixed":
            return Ref(text_[text_.index(":") + 1:][1:-1])
        if kind == "number":
            return float(text_) if re.search(r"[.eE]", text_) else int(text_)
        if kind == "ident":
            return {"true": True, "false": False, "null": None}.get(text_, text_)
        raise ValueError(f"unexpected token {text_!r}")

    return value()


# ---- archive index ---------------------------------------------------------
# Every compiled material, keyed "<basename>.<kind>" lowercased (the archive
# mixes case; cs2-lib lowercases). Also keyed by full path so a reference from
# inside a KV3 resolves directly.
by_key, by_path = {}, {}
for line in open(os.environ["VPK_LIST"]):
    p = line.strip()
    m = re.search(r"\.(vcompmat_c|vmat_c|vtex_c)$", p)
    if not m:
        continue
    by_path[p.lower()] = p
    kind = m.group(1)[:-2]
    base = os.path.basename(p)[: -(len(m.group(1)) + 1)]
    by_key.setdefault(f"{base}.{kind}".lower(), p)


def resolve_ref(ref):
    """A reference names the SOURCE asset ("....vmat"); the archive holds the
    COMPILED one ("....vmat_c")."""
    cand = f"{ref}_c".lower()
    if cand in by_path:
        return by_path[cand]
    m = re.search(r"\.(vcompmat|vmat|vtex)$", ref)
    return by_key.get(f"{os.path.basename(ref)[: -(len(m.group(1)) + 1)]}.{m.group(1)}".lower()) if m else None


# ---- output naming ---------------------------------------------------------
# cs2-lib's exact filename where it has one (the catalog's paintMaterial points
# at it and must resolve); otherwise our own stable name. The short hash keeps
# same-named assets in different trees apart.
#
# Sticker vmats are keyed by BASENAME in the archive index above, and sticker
# basenames are not unique — `stickers/emskatowice2014/ibuypower.vmat_c` and
# `stickers/cologne2014/ibuypower.vmat_c` are different art. This is the material
# the viewer DRAWS on the weapon, so a basename match put the wrong event's
# sticker on the gun. The kit's folder (§3f) makes it exact: 10,565/10,565.
try:
    kit_dirs = json.load(open(os.environ["STICKER_KITS"]))
except Exception:
    kit_dirs = {}

wanted_name = {}
unresolved = []
for entry in manifest:
    folder = kit_dirs.get(str(entry["kit"])) if entry.get("kit") is not None else None
    path = by_path.get(f"{folder}/{entry['stem']}.{entry['kind']}_c".lower()) if folder else None
    if path is None and not folder:
        path = by_key.get(f"{entry['stem']}.{entry['kind']}".lower())
    if path:
        wanted_name[path] = entry["out"]
    else:
        unresolved.append(entry["out"])


texture_names = {}


def out_name(path, kind):
    if kind == "vtex" and path in texture_names:
        return texture_names[path]
    if path in wanted_name:
        return wanted_name[path]
    stem = os.path.basename(path)
    stem = stem[: stem.index(".")]
    h = hashlib.sha1(path.encode()).hexdigest()[:8]
    return f"{stem}_{h}.{'webp' if kind == 'vtex' else kind + '.json'}"


def asset_url(path, kind):
    return f"/{'textures' if kind == 'vtex' else 'materials'}/{out_name(path, kind)}"


# ---- bulk DATA dump --------------------------------------------------------
# One CLI process per tree instead of ~12k: each start re-opens the 132k-entry
# archive index, which dwarfs the parsing. The trees are DERIVED from where the
# entry points actually live (paints sit under weapons/, gloves/, stickers/,
# workshop/paintkits/ and the customization tree) — hardcoding them silently
# lost every sticker vmat and the case-hardening templates.
HEADER = re.compile(r"^\[\d+/\d+\]\s+(\S+)\s*$")


def split_blocks(stdout, out):
    cur, buf = None, []
    for line in stdout.splitlines():
        m = HEADER.match(line)
        if m:
            if cur:
                out[cur] = "\n".join(buf)
            cur, buf = m.group(1), []
        elif cur is not None:
            buf.append(line)
    if cur:
        out[cur] = "\n".join(buf)
    return out


def dump(spec):
    prefix, ext = spec
    proc = subprocess.run([cli, "-i", vpk, "-f", prefix, "-e", ext, "-b", "DATA"],
                          capture_output=True, text=True, errors="replace")
    return split_blocks(proc.stdout, {})


# Entry points only live in weapons/paints/ and gloves/paints/, but every one of
# them REFERENCES a template vmat that lives somewhere else entirely:
#
#   materials/models/weapons/customization/  -> the per-skin template vmats and
#                                               default_composite_inputs
#   workshop/paintkits/                      -> shared gunsmith/case-hardening
#
# Those are structural, not incidental, so dump them as trees rather than
# leaning on the per-file fallback below — it works, but it is one CLI process
# per template, and a template that fails to resolve takes its skin down with
# it. Deagle | Blaze rendered broken for exactly this reason: its vcompmat
# pointed at aa_flames.vmat.json and nothing had written it.
TEMPLATE_TREES = {"materials/models/weapons/customization/", "workshop/paintkits/"}
# Patch entry points are raw archive paths, not manifest entries, so their tree
# has to join the bulk dump — otherwise all 112 fall through to the
# one-CLI-process-per-file path below. Charms are deliberately NOT added: there
# are only 23 of them, that path already works, and widening a working bulk dump
# is not what this change is for.
EXTRA_TREES = {"/".join(p.split("/")[:2]) + "/" for p in PATCH_MATS}
TREES = sorted({"/".join(p.split("/")[:2]) + "/" for p in wanted_name} | TEMPLATE_TREES | EXTRA_TREES)
specs = [(t, e) for t in TREES for e in ("vcompmat_c", "vmat_c")]
blocks = {}
with ThreadPoolExecutor(max_workers=max(2, min(pool_size(), len(specs)))) as pool:
    for part in pool.map(dump, specs):
        blocks.update(part)
print(f"---   dumped {len(blocks)} material blocks from {len(TREES)} trees")


def kv3_body(text):
    i = text.find('--- Data for block "DATA" ---')
    return text[text.index("\n", i) + 1:] if i >= 0 else text


# Strings that NAME a resource. Used by both the graph walk and the rewrite —
# they have to agree on what counts as a reference.
RESOURCE_SUFFIX = re.compile(r"\.(vcompmat|vmat|vtex)$")

# The only textures a csgo_weapon_sticker.vfx material contributes — see the
# cutoff in the walk below for why this is an allowlist and not the whole chain.
# Named after the shader's own params so the two can be compared by eye against
# a `-b DATA` dump.
#
#   g_tSticker0                 the square albedo (512x512, no padding)
#   g_tStickerScratches         Valve's authored wear mask, shared
#   g_tSfxMaskSticker0          which texels take the effect; per-sticker
#   g_tHoloSpectrumSticker0     holo/gold rainbow ramp, shared
#   g_tGlitterNormalSticker0    glitter sparkle normals (starmoon/magnolia/squares)
#   g_tNormalRoughnessSticker0  2-channel normal + roughness in .z
#   g_tColor                    the paper backing, shared
#
# Deliberately NOT here: g_tAmbientOcclusion / g_tMetalness / g_tNormal, which
# on a sticker material are the flat engine defaults and carry nothing.
STICKER_TEXTURES = {
    "g_tSticker0",
    "g_tStickerScratches",
    "g_tSfxMaskSticker0",
    "g_tHoloSpectrumSticker0",
    "g_tGlitterNormalSticker0",
    "g_tNormalRoughnessSticker0",
    "g_tColor",
}

# ---- walk the graph from every entry point ---------------------------------
# `sticker_textures` is a subset of `textures`, tracked so the two get their own
# progress rows and their own times — a sticker run adds thousands of files and
# billing that to the paint chain makes the paint chain look like it regressed.
docs, textures, sticker_textures, failed = {}, set(), set(), []
seen_charm = set()
queue = [p for p in wanted_name if p.endswith(("vcompmat_c", "vmat_c"))]
# Charm materials resolve by exact archive path, so they skip the by_key lookup
# the manifest entries need. out_name() falls through to its hash naming for
# them, which is what charm-models.json was written against.
for p in CHARM_MATS + PATCH_MATS:
    if p not in seen_charm:
        seen_charm.add(p)
        queue.append(p)
seen = set(queue)
while queue:
    path = queue.pop()
    body = blocks.get(path)
    if body is None:
        # Reached by reference from outside the entry-point trees — the shared
        # workshop/paintkits templates do this. Rare enough to fetch one at a
        # time rather than widen the bulk dump.
        proc = subprocess.run([cli, "-i", vpk, "-f", path, "-b", "DATA"],
                              capture_output=True, text=True, errors="replace")
        split_blocks(proc.stdout, blocks)
        body = blocks.get(path)
    if body is None:
        failed.append(f"{path} (no DATA block)")
        continue
    try:
        doc = kv3_parse(kv3_body(body))
    except Exception as e:
        failed.append(f"{path} ({e})")
        continue
    docs[path] = doc

    # STICKERS STOP HERE — but they take a NAMED SET with them, not one texture.
    #
    # A sticker/patch material is an entry point like any other, and following
    # its whole chain would quadruple the texture count. So the walk still stops
    # (the `continue` below is load-bearing); what changed in v19 is which
    # textures come along.
    #
    # It was `g_tSticker0` alone, the square albedo the game puts on the weapon.
    # That is enough to draw a sticker FLAT and nothing else: the game's own
    # wear is `g_tStickerScratches` — a real authored scratch mask — and the
    # holo/glitter/gold finishes are driven by `g_tSfxMaskSticker0` against a
    # spectrum and a glitter normal. Without them the viewer approximated wear
    # with value noise and could not draw an effect finish at all.
    #
    # The set is bounded and cheap. Everything except `g_tSfxMaskSticker0` is
    # SHARED — `materials/default/stickers/*` and
    # `materials/stickers/glitter_pattern/*`, ~13 files that dedupe by archive
    # path through out_name() no matter how many stickers name them. Only the
    # sfx mask is per-sticker, and only effect finishes have one (~1.1k).
    #
    # Recognised by shader name rather than by the manifest flag so a material
    # reached BY REFERENCE is treated the same way as one we asked for.
    if str(doc.get("m_shaderName") or "") == "csgo_weapon_sticker.vfx":
        for tp in doc.get("m_textureParams") or []:
            if isinstance(tp, dict) and tp.get("m_name") in STICKER_TEXTURES:
                target = resolve_ref(str(tp.get("m_pValue") or ""))
                if target and target.endswith("vtex_c"):
                    textures.add(target)
                    sticker_textures.add(target)
        continue

    def visit(node):
        # Follow typed `resource:` refs AND plain strings that name a resource.
        # These MUST match what convert() rewrites, or the two disagree and you
        # get a correct-looking reference to a file nothing ever wrote.
        #
        # That is not hypothetical: every skin's template vmat is referenced as
        # `m_strSpecificContainerMaterial = "materials/.../aa_flames.vmat"` — a
        # bare string, not a Ref. Walking only Refs meant no template was ever
        # queued, so Deagle | Blaze shipped a vcompmat pointing at a vmat that
        # did not exist, and rendered broken.
        if isinstance(node, (Ref, str)):
            raw = str(node)
            if not isinstance(node, Ref) and not RESOURCE_SUFFIX.search(raw):
                return
            target = resolve_ref(raw)
            if not target:
                return
            if target.endswith("vtex_c"):
                textures.add(target)
            elif target not in seen:
                seen.add(target)
                queue.append(target)
        elif isinstance(node, dict):
            for v in node.values():
                visit(v)
        elif isinstance(node, list):
            for v in node:
                visit(v)

    visit(doc)

# Charm tint masks join the texture set directly — nothing in the graph walk
# reaches them. Their names are also CHECKED here rather than trusted: §3e wrote
# the URL into charm-shading.json from the same hash rule, and a silent
# disagreement between the two is a 404 that reads as "this charm has no mask",
# which is exactly the bug the mask exists to fix.
for path, expected in CHARM_TEXTURES.items():
    textures.add(path)
    actual = out_name(path, "vtex")
    if actual != expected:
        print(f"!!! charm tint mask naming disagrees: {path} -> {actual}, shading map says {expected}")
if CHARM_TEXTURES:
    print(f"---   {len(CHARM_TEXTURES)} charm tint masks added directly")

print(f"---   {len(docs)} materials reachable, {len(textures)} textures referenced")

# ---- serialise -------------------------------------------------------------
# cs2-lib stringifies every scalar (1 -> "1", -50.0 -> "-50", true -> "1").
# Everything downstream runs Number() over these, so the exact spelling only
# matters for matching the reference format.


def scalar(v):
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        f = float(v)
        return str(int(f)) if f.is_integer() and abs(f) < 1e15 else repr(f)
    return v


def rewrite(ref):
    target = resolve_ref(ref)
    if not target:
        return ref  # dangling in the archive too — leave it legible
    return asset_url(target, "vtex" if target.endswith("vtex_c") else
                     ("vcompmat" if target.endswith("vcompmat_c") else "vmat"))


def convert(node):
    if isinstance(node, Ref):
        return rewrite(str(node))
    if isinstance(node, dict):
        return {k: convert(v) for k, v in node.items()}
    if isinstance(node, list):
        return [convert(v) for v in node]
    if node is None:
        return None
    # Plain strings that name a resource get rewritten too — m_materialName and
    # m_stringAttributes carry paths without the resource: prefix, and cs2-lib
    # rewrote those as well.
    if isinstance(node, str) and RESOURCE_SUFFIX.search(node):
        return rewrite(node)
    return scalar(node)


# ---- textures FIRST ---------------------------------------------------------
# Order matters, and it is the whole reason this step used to break the site
# mid-run. A material NAMES its textures, so writing materials first left the
# mount holding materials that pointed at files not yet extracted — for the
# several minutes the texture pass takes. Anything viewed in that window
# composited on fallbacks and rendered as a white gun.
#
# Textures first inverts that. Old textures are never deleted, so at every
# instant every material on disk resolves: either the previous material with its
# textures still present, or the new one with textures already written. The
# worst a reader sees is a material that hasn't been refreshed yet, which is a
# correct older skin rather than a broken new one.
def is_exr(file):
    try:
        with open(file, "rb") as fh:
            return fh.read(4) == b"\x76\x2f\x31\x01"
    except OSError:
        return False


def restore_float_texture_names(textures, tex_dir):
    # Reuse real EXRs on later runs. Older installations without cwebp may
    # instead contain EXR bytes under .webp; copy them under the honest name.
    # Never rename or overwrite a hardlinked live file in place.
    for path in textures:
        original = out_name(path, "vtex")
        name = os.path.splitext(original)[0] + ".exr"
        target = os.path.join(tex_dir, name)
        legacy = os.path.join(tex_dir, original)
        if is_exr(target):
            texture_names[path] = name
        elif is_exr(legacy):
            tmp = target + ".tmp"
            try:
                shutil.copyfile(legacy, tmp)
                os.replace(tmp, target)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
            texture_names[path] = name


have_cwebp = shutil.which("cwebp") is not None
tex_dir = os.path.join(dest, "textures")
restore_float_texture_names(textures, tex_dir)
missing = [t for t in sorted(textures) if not os.path.exists(os.path.join(tex_dir, out_name(t, "vtex")))]
# Two phases, two progress rows, two times: paint textures under "paint-chain"
# and sticker art under "sticker-art". Sticker art is thousands of files on a
# first run, and billing that to the paint chain makes an unchanged paint chain
# look like it doubled.
paint_todo = [t for t in missing if t not in sticker_textures]
sticker_todo = [t for t in missing if t in sticker_textures]
print(f"---   {len(paint_todo)} paint textures + {len(sticker_todo)} sticker textures to extract "
      f"({len(textures) - len(missing)} already present)")

# `-f` takes a COMMA-SEPARATED LIST and accepts exact file paths, so one process
# can extract exactly the textures we want. The catch: it only honours exact
# paths when `-e` is OMITTED — combined with an extension filter it silently
# matches nothing and writes zero files.
#
# This matters enormously. One call per texture ran at ~1.6/s (each start
# re-opens the 132k-entry index) — about 85 minutes. Unpacking whole folders
# instead was worse: some hold thousands of textures we don't need, and it was
# tracking to ~3 hours. Exact batches do neither.
BATCH = 150
converted = 0

# ---- texture formats VRF cannot decode yet ----------------------------------
# A CS2 update (build 2000924, 2026-10) re-encoded every glove TINT-ID map, and
# the 1x1 materials/default texture, as VTEX format 33, which no VRF knows —
# not 19.2, not master: "Unhandled image type for variable 'Format': 33". The
# batch writes nothing for them, and a glove with no tint map composites as its
# bare gradient: Sport Gloves | Ultra Violent came out flat cyan, and so did
# every glove of the tint-ID generation.
#
# Format 33 is one 8-bit channel, row-major, LZ4 per mip like the rest — byte
# for byte the layout of I8 (format 3), which VRF does decode. So the raw file
# is pulled, its format byte rewritten, and the loose copy decoded. Checked on
# glove_sport_neoprene_tintid: the PNG's R=G=B are exactly the decompressed
# bytes. Only formats PROVEN identical belong in this table.
SAME_LAYOUT_AS = {33: 3}  # R8 -> I8


def vtex_format_offset(buf):
    """Where the VTEX format byte sits in a compiled texture, or None."""
    table = 8 + int.from_bytes(buf[8:12], "little")
    for i in range(int.from_bytes(buf[12:16], "little")):
        p = table + i * 12
        if buf[p:p + 4] == b"DATA":
            return p + 4 + int.from_bytes(buf[p + 4:p + 8], "little") + 26
    return None


def recover_unsupported(paths):
    """Decode what the batch could not, into the same place it would have."""
    work = raw + ".recover"
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work)
    subprocess.run([cli, "-i", vpk, "-o", work, "-f", ",".join(paths)], capture_output=True)
    done = []
    for t in paths:
        try:
            buf = bytearray(open(os.path.join(work, t), "rb").read())
            at = vtex_format_offset(buf)
            fmt = buf[at] if at is not None else None
        except (OSError, IndexError):
            continue
        if fmt not in SAME_LAYOUT_AS:
            continue
        buf[at] = SAME_LAYOUT_AS[fmt]
        patched = os.path.join(work, "patched", os.path.basename(t))
        os.makedirs(os.path.dirname(patched), exist_ok=True)
        with open(patched, "wb") as fh:
            fh.write(buf)
        # A loose file with an explicit .png output is written exactly there.
        out = os.path.join(raw, re.sub(r"\.vtex_c$", "", t) + ".png")
        subprocess.run([cli, "-i", patched, "-o", out, "-d"], capture_output=True)
        if os.path.exists(out):
            done.append(t)
    shutil.rmtree(work, ignore_errors=True)
    if done:
        print(f"---   recovered {len(done)} texture(s) in a format VRF cannot read: "
              f"{', '.join(os.path.basename(t) for t in done)}", flush=True)
    return done


def extract_textures(todo, step, close=False):
  """Pull and convert one phase's textures, reporting under `step`.

  `close` marks the step finished with its own elapsed time — the sticker phase
  ends here, while the paint phase still has its materials to write."""
  global converted
  started = time.time()
  converted = 0
  # See the econ-icons pass: publish the denominator before the first batch so
  # the panel has a determinate bar from the start.
  progress(step, 0, len(todo))
  for bi in range(0, len(todo), BATCH):
    batch = todo[bi:bi + BATCH]
    shutil.rmtree(raw, ignore_errors=True)
    os.makedirs(raw, exist_ok=True)
    # Split across cores; each sub-batch is still one process for many files.
    workers = pool_size()
    stride = max(1, (len(batch) + workers - 1) // workers)
    slices = [batch[i:i + stride] for i in range(0, len(batch), stride)]

    def grab(paths):
        subprocess.run([cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(paths)],
                       capture_output=True)

    with ThreadPoolExecutor(max_workers=len(slices)) as pool:
        list(pool.map(grab, slices))
    unwritten = [t for t in batch
                 if not glob.glob(glob.escape(os.path.join(raw, re.sub(r"\.vtex_c$", "", t))) + ".*")]
    if unwritten:
        recover_unsupported(unwritten)
    jobs = []
    for t in batch:
        # The CLI picks the container from the texture FORMAT, so 8-bit maps
        # land as .png but float ones (position/PFM) come out .exr. Probe by
        # glob rather than guessing the list — a silent skip here is a texture
        # the compositor then substitutes a default for.
        stem = os.path.join(raw, re.sub(r"\.vtex_c$", "", t))
        src = next(iter(sorted(glob.glob(glob.escape(stem) + ".*"))), None)
        if src is None:
            failed.append(f"{t} (no image written)")
            continue
        name = out_name(t, "vtex")
        if is_exr(src):
            name = os.path.splitext(name)[0] + ".exr"
        jobs.append((t, src, os.path.join(tex_dir, name)))

    def to_webp(job):
        _, src, dst = job
        # Write to a temp and rename. Staging is seeded with HARDLINKS to the
        # live copy, so writing a texture in place would mutate the file being
        # served right now. Today the skip-existing filter above means we never
        # touch an existing texture — but that is an accident of ordering, and
        # this makes it safe by construction. It also means a reader can never
        # catch a half-written image.
        tmp = dst + ".tmp"
        try:
            if is_exr(src):
                # Preserve floating-point data exactly; cwebp cannot decode
                # EXR, and an 8-bit intermediary would lose precision or clamp
                # values outside its range.
                shutil.copyfile(src, tmp)
            elif not have_cwebp:
                # Copy the PNG bytes under the .webp name. Ugly, but it is what
                # this line did for its whole life before v10 and it renders
                # CORRECTLY — browsers sniff the content. Never fall back to
                # ImageMagick's WebP writer: see below.
                shutil.copyfile(src, tmp)
            else:
                # Three corrections to one line, all from 2026-07-28. The first
                # two were found by inspection; the third by a skin going wrong
                # in production, which is the only reason the others mattered.
                #
                # 1. Written via cwebp, not ImageMagick. IM's WebP writer ZEROES
                #    the RGB of fully-transparent texels — fine for a picture,
                #    fatal here. These are DATA: the compositor samples
                #    pattern.rgb independently of pattern.a, and case hardening
                #    reads pattern.g as a ramp lookup coordinate, so colour under
                #    zero alpha decides what colour the gun is. Zeroing it
                #    rendered Glock | AXIA's slide as chrome instead of dark
                #    steel — the exact symptom the compositor's own comments warn
                #    about. `-exact` is the flag that stops it; IM's equivalent
                #    (`-define webp:exact`) only exists in ImageMagick 7 and
                #    bookworm ships 6.9.11.
                #
                # 2. The output previously went to "<name>.webp.tmp", and
                #    ImageMagick reads the format off the extension — ".tmp" is
                #    unknown, so it fell back to the INPUT format and wrote a PNG
                #    the rename then dressed up as .webp. Every paint texture on
                #    every mount was a misnamed PNG, which is why
                #    /paints/textures sat at 3.4GB.
                #
                # 3. LOSSLESS, where this said `-quality 90`. That lossy intent
                #    never actually executed — because of (2) — so every skin
                #    ever rendered here, and every shadertest calibration against
                #    the official art, used lossless input. Fixing the format
                #    while leaving q90 would have silently changed the pixels of
                #    all 2106 finishes.
                subprocess.run(
                    ["cwebp", "-exact", "-lossless", "-q", "100", src, "-o", tmp],
                    check=True, capture_output=True,
                )
            os.replace(tmp, dst)
            return True
        except Exception:
            try:
                os.remove(tmp)
            except OSError:
                pass
            return False

    with ThreadPoolExecutor(max_workers=pool_size(CORES)) as pool:
        for ok, (path, _, dst) in zip(pool.map(to_webp, jobs), jobs):
            if ok:
                texture_names[path] = os.path.basename(dst)
                converted += 1
            else:
                if dst.endswith(".exr"):
                    raise RuntimeError(f"Failed to preserve float texture: {path}")
                failed.append(f"{os.path.basename(dst)} (convert failed)")
    print(f"---   {step} {converted}/{len(todo)}", flush=True)
    progress(step, converted, len(todo))
  secs = int(time.time() - started)
  print(f"--- [{step}] {converted} textures in {secs // 60}m{secs % 60:02d}s", flush=True)
  if close:
    # The shell's `step` helper only knows about one heredoc, so this program
    # closes the step it owns outright.
    progress(step, converted, len(todo), state="done", secs=secs)
  return converted, secs


paint_done, _ = extract_textures(paint_todo, "paint-chain")
sticker_done, sticker_secs = extract_textures(sticker_todo, "sticker-art", close=True)
converted = paint_done + sticker_done
todo = paint_todo + sticker_todo

shutil.rmtree(raw, ignore_errors=True)

# ---- materials LAST ---------------------------------------------------------
# Every texture these reference is on disk by now — see the note above the
# texture pass for why that ordering is load-bearing.
written = 0
# The textures pass left the bar at its own denominator; hand over to this
# one immediately rather than after the first 250.
progress("paint-chain", 0, len(docs))
for path, doc in docs.items():
    kind = "vcompmat" if path.endswith("vcompmat_c") else "vmat"
    out_path = os.path.join(dest, "materials", out_name(path, kind))
    # Write-then-rename: a reader must never catch a half-written material, and
    # os.replace is atomic within a filesystem.
    tmp = out_path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(convert(doc), fh, separators=(",", ":"))
    os.replace(tmp, out_path)
    written += 1
    if written % 250 == 0:
        progress("paint-chain", written, len(docs))
# Final exact count: the throttle above leaves the bar short of 100% whenever
# the total is not a multiple of 250 (or is under it, where it never fired).
progress("paint-chain", written, len(docs))
print(f"---   wrote {written} material JSON files")

# ---- prune, one generation behind -------------------------------------------
# Delete textures nothing references any more — but keep whatever the PREVIOUS
# run referenced too. A browser that cached a material before this run holds
# immutable URLs for the texture names that material used; dropping them the
# moment they go unreferenced would 404 those and render that tab's guns white,
# which is exactly the interruption staging exists to avoid. One run of grace is
# enough — a tab that old has reloaded.
# A SCOPED RUN MUST NOT PRUNE. `textures` is only what THIS run walked, so on a
# partial run it is a tiny fraction of the catalogue and pruning against it
# deletes everything else. That is not hypothetical: a two-step run on
# 2026-08-05 took the live mount from ~16,800 textures to 262 and every skin
# rendered white. Staging is seeded from live, so skipping the prune simply
# leaves the untouched files in place — and referenced.json keeps the FULL run's
# answer, which is what the next full run needs to prune correctly.
if os.environ.get("PARTIAL_RUN") == "1":
    print("---   scoped run: no prune, referenced.json left alone")
else:
    keep = {out_name(t, "vtex") for t in textures}
    prev_file = os.path.join(dest, "referenced.json")
    try:
        with open(prev_file) as fh:
            keep |= set(json.load(fh))
    except Exception:
        pass  # first run, or unreadable — prune nothing this time
    removed = 0
    for f in os.listdir(tex_dir):
        if f not in keep:
            try:
                os.remove(os.path.join(tex_dir, f))
                removed += 1
            except OSError:
                pass
    with open(prev_file, "w") as fh:
        json.dump(sorted(out_name(t, "vtex") for t in textures), fh)
    if removed:
        print(f"---   pruned {removed} textures no longer referenced by this or the previous run")

print(f"--- Paint chain: {written} materials, {len(textures)} textures -> {dest}")
if unresolved:
    print(f"!!! {len(unresolved)} paint materials are not in this CS2 build "
          f"(those skins render white), e.g. {', '.join(unresolved[:4])}")
if failed:
    print(f"!!! {len(failed)} paint assets failed: {failed[:5]}")


def publishable(failed_count, total):
    return failed_count * 50 <= total


if not publishable(len(failed), len(textures)):
    raise SystemExit(f"!! {len(failed)} of {len(textures)} paint textures failed to decode, "
                     "so the live paints are kept. Run the extraction again.")
PYEOF

  # ---- swap staging into place ------------------------------------------------
  # `set -e` means we only reach here if the step above succeeded, so the live
  # copy is only ever replaced by a COMPLETE one. Two renames within the same
  # filesystem, so each is atomic and no request ever sees a half-built mix.
  # Readers already holding an open fd finish against the inode they opened.
  #
  # NOT one atomic swap, though, and the comment here used to claim it was: for
  # the instant between the two renames the live path does not exist at all, and
  # a request landing in it 404s. rename(2) cannot replace a non-empty directory,
  # so closing that window for real means making the live path a SYMLINK and
  # flipping it — a change to the on-disk layout of the mount, which the panel
  # repo's manifests own rather than this one. What made the window matter was
  # the asset routes handing those 404s a year-long immutable Cache-Control (see
  # serveAssetDir); they no longer do, so a request unlucky enough to land in it
  # retries and succeeds instead of caching the miss forever.
  if cs2_changed; then
    echo "!! CS2 was updated while the paints were built, so the live paints are kept. Run the extraction again." >&2
    exit 1
  fi
  echo "--- Swapping paints into place…"
  rm -rf "$PAINT_LIVE.old"
  mv "$PAINT_LIVE" "$PAINT_LIVE.old"
  mv "$PAINT_DEST" "$PAINT_LIVE"
  # Hardlinked from the new copy where nothing changed, so this frees only the
  # files this run actually replaced.
  rm -rf "$PAINT_LIVE.old"
  echo "--- Paints live: $(find "$PAINT_LIVE/materials" -type f | wc -l | tr -d "[:space:]") materials, $(find "$PAINT_LIVE/textures" -type f | wc -l | tr -d "[:space:]") textures"
  # sticker-art is closed by the python above (it alone knows that phase's
  # duration); paint-chain stays with the shell so the run stamp still records a
  # time for it. Clearing STEP_NAME here instead dropped BOTH from the stamp.
fi

fi

# ---- 5b. Music kit audio -----------------------------------------------------
if step_if "music-audio"; then
# A music kit IS its sound, and until this step there was no preview of any kind
# — you picked one by reading the artist's name. This decodes each kit's menu
# theme out of this instance's own CS2 install, exactly like every other asset
# here: licensed music, mirrored locally, never fetched from anyone else.
#
# THE MAPPING IS `variantIndex`, NOT `definitionIndex`. items_game.txt's
# `music_definitions` is keyed by cs2-lib's variantIndex and its `name` is the
# sound folder ("1" -> valve_cs2_01, "3" -> danielsadowski_01, "4" -> noisia_01,
# checked against the catalogue). definitionIndex is 1314 for EVERY kit — it says
# "this is a music kit", not which one — so keying on it collapses all 100 kits
# onto one folder and every kit plays the same song.
#
# `mainmenu` of the 13-22 files a kit ships (bombplanted, deathcam,
# roundmvpanthem, startround...) because it is the menu theme, i.e. the part
# people recognise; all 101 folders on this build have one.
#
# No transcode: Source2Viewer writes .vsnd_c straight out as .mp3. The output
# extension is still PROBED rather than assumed — the CLI picks the container
# from the codec inside the .vsnd_c, so a kit stored as PCM lands as .wav, and
# assuming .mp3 would drop it silently rather than serve it.
echo ""
echo "--- Extracting music kit audio…"
if [[ -n "$OUT_DIR" ]]; then MUSIC_LIVE="$OUT_DIR/music"; else MUSIC_LIVE="$WORK/music"; fi
# Staged like the paints, and for a sharper reason: an mp3 is written
# PROGRESSIVELY, and the browser range-requests it. A viewer who hits a file
# mid-write gets a truncated body, and a truncated decode is what an <audio>
# element caches — so it stays broken for that session even after the file is
# whole. The live directory is only ever replaced by a complete one.
MUSIC_DEST="$MUSIC_LIVE.next"
rm -rf "$MUSIC_DEST"
mkdir -p "$MUSIC_DEST" "$MUSIC_LIVE"

CLI="$CLI" VPK="$VPK" ITEMS_GAME="$ITEMS_GAME" MUSIC_DEST="$MUSIC_DEST" \
RAW_MUSIC="$WORK/raw_music" python3 - <<'PYEOF'
import glob, json, os, re, shutil, subprocess
from concurrent.futures import ThreadPoolExecutor

cli, vpk = os.environ["CLI"], os.environ["VPK"]
src, dest, raw = os.environ.get("ITEMS_GAME", ""), os.environ["MUSIC_DEST"], os.environ["RAW_MUSIC"]

CORES = int(os.environ.get("CORES") or 0) or (os.cpu_count() or 4)


def pool_size(cap=8):
    """Same knob the panel writes and every other step reads, re-read here so
    raising it mid-run speeds this step up too."""
    try:
        with open(os.environ["JOBS_FILE"]) as fh:
            n = int(fh.read().strip())
    except Exception:
        n = int(os.environ.get("EXTRACT_JOBS") or 1)
    return max(1, min(cap, CORES, max(4, n)))


def progress(step, done, total, state="running"):
    """Unit counts for the panel — a file, not stdout, so it survives a backend
    restart mid-run. See the shell's `prog` helper for the whole story."""
    pf = os.environ.get("PROGRESS_FILE")
    if not pf:
        return
    try:
        try:
            with open(pf) as fh:
                doc = json.load(fh)
        except Exception:
            doc = {"steps": []}
        for s in doc.get("steps", []):
            if s["name"] == step:
                s["state"], s["done"], s["total"] = state, done, total
                break
        doc["at"] = __import__("datetime").datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        with open(pf, "w") as fh:
            json.dump(doc, fh)
    except Exception:
        pass


# ---- the mapping ------------------------------------------------------------
# Same depth walker the sticker_kits block uses: the table arrives as
#   "music_definitions" { "1" { "name" "valve_cs2_01" ... } ... }
# and, like keychain_definitions, may arrive in more than one block — so entries
# are merged rather than the first block winning.
KV = re.compile(r'^\s*"([^"]+)"\s+"([^"]*)"\s*$')
INDEX = re.compile(r'^"(\d+)"$')
# The folder name becomes a filename on a public route, so it is validated here
# rather than trusted: items_game.txt is game data, but this is the one value in
# this step that crosses into a path.
FOLDER = re.compile(r"^[A-Za-z0-9_.-]+$")

kits = {}
if src and os.path.exists(src):
    lines = open(src, encoding="utf8", errors="replace").read().splitlines()
    i = 0
    while i < len(lines):
        if lines[i].strip() != '"music_definitions"':
            i += 1
            continue
        j = i + 1
        while j < len(lines) and lines[j].strip() != "{":
            j += 1
        depth, j = 1, j + 1
        cur, entry = None, None
        while j < len(lines) and depth > 0:
            stripped = lines[j].strip()
            if stripped == "{":
                depth += 1
            elif stripped == "}":
                depth -= 1
                if depth == 1 and cur is not None:
                    name = (entry or {}).get("name")
                    if name and FOLDER.match(name):
                        kits[cur] = name
                    cur, entry = None, None
            elif depth == 1:
                m = INDEX.match(stripped)
                if m:
                    cur, entry = m.group(1), {}
            elif depth == 2 and entry is not None:
                m = KV.match(lines[j])
                if m:
                    entry[m.group(1)] = m.group(2)
            j += 1
        i = j

if not kits:
    print("!!! No music_definitions recovered — every music kit stays previewless. "
          "Check that scripts/items/items_game.txt extracted.")

# Deduplicated: the manifest is index -> file, but two indices naming the same
# folder must not decode the same 3.5MB twice.
folders = sorted(set(kits.values()))
progress("music-audio", 0, len(folders))

# ---- decode -----------------------------------------------------------------
# `-f` takes a COMMA-SEPARATED LIST of exact archive paths and honours them only
# while `-e` is omitted — one process extracts exactly the files asked for. That
# is the difference between ~100 process launches and a handful, and it is why
# nothing here unpacks a folder (a kit folder holds 13-22 files and we want one).
shutil.rmtree(raw, ignore_errors=True)
os.makedirs(raw, exist_ok=True)
wanted = [f"sounds/music/{name}/mainmenu.vsnd_c" for name in folders]
workers = pool_size()
stride = max(1, (len(wanted) + workers - 1) // workers)
slices = [wanted[i:i + stride] for i in range(0, len(wanted), stride)]


def grab(paths):
    subprocess.run([cli, "-i", vpk, "-o", raw, "-d", "-f", ",".join(paths)], capture_output=True)


if slices:
    with ThreadPoolExecutor(max_workers=len(slices)) as pool:
        list(pool.map(grab, slices))

# ---- collect ----------------------------------------------------------------
# Probed by glob for the reason in the step comment: the container is chosen by
# the codec, not by us.
written, missing = {}, []
for name in folders:
    stem = os.path.join(raw, "sounds", "music", name, "mainmenu")
    hit = next(iter(sorted(glob.glob(glob.escape(stem) + ".*"))), None)
    if hit is None:
        missing.append(name)
        continue
    out = name + os.path.splitext(hit)[1].lower()
    shutil.move(hit, os.path.join(dest, out))
    written[name] = out
    progress("music-audio", len(written), len(folders))
shutil.rmtree(raw, ignore_errors=True)

# The manifest lives WITH the audio rather than in models/, so the atomic swap
# below moves both together — a manifest that promised a file the swap had not
# published yet would advertise a preview that 404s. Keyed by variantIndex,
# which is the number the backend has in hand for a kit.
index = {idx: written[name] for idx, name in kits.items() if name in written}
with open(os.path.join(dest, "music-kits.json"), "w") as fh:
    json.dump(index, fh, indent=1, sort_keys=True)

print(f"--- Music kits: {len(written)}/{len(folders)} themes -> {dest} ({len(index)} kits mapped)")
if missing:
    print(f"!!! {len(missing)} kits have no mainmenu track in this build, e.g. {missing[:4]}")

# ---- MVP anthems ---------------------------------------------------------------
# The clip played when you are the round's MVP, one per kit beside the menu
# theme. A separate pass, after the themes are safely written: `-f` takes exact
# paths, and a name that does not exist must not be able to cost a kit its
# theme. Named roundmvpanthem_01 in every kit folder seen; plain roundmvpanthem
# is tried for whatever the first pass missed.
mvp_written = {}
for cand in ("roundmvpanthem_01", "roundmvpanthem"):
    todo = [name for name in folders if name not in mvp_written]
    if not todo:
        break
    shutil.rmtree(raw, ignore_errors=True)
    os.makedirs(raw, exist_ok=True)
    paths = [f"sounds/music/{name}/{cand}.vsnd_c" for name in todo]
    stride = max(1, (len(paths) + workers - 1) // workers)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(grab, [paths[i:i + stride] for i in range(0, len(paths), stride)]))
    for name in todo:
        stem = os.path.join(raw, "sounds", "music", name, cand)
        hit = next(iter(sorted(glob.glob(glob.escape(stem) + ".*"))), None)
        if hit is None:
            continue
        out = name + ".mvp" + os.path.splitext(hit)[1].lower()
        shutil.move(hit, os.path.join(dest, out))
        mvp_written[name] = out
shutil.rmtree(raw, ignore_errors=True)
mvp_index = {idx: mvp_written[name] for idx, name in kits.items() if name in mvp_written}
with open(os.path.join(dest, "music-mvp.json"), "w") as fh:
    json.dump(mvp_index, fh, indent=1, sort_keys=True)
print(f"--- Music kits: {len(mvp_written)}/{len(folders)} MVP anthems ({len(mvp_index)} kits mapped)")
PYEOF

# ---- swap staging into place -------------------------------------------------
# Guarded on the staging directory having something in it, which the paint swap
# does not need: paints run under `set -e` behind a step that fails loudly, while
# this one degrades quietly — no items_game.txt means zero kits resolved and the
# python above still exits 0. Swapping then would DELETE a good previous run's
# audio and replace it with an empty directory. Leaving the old copy live is the
# honest failure: the previews keep working and the warning above says why.
staged=$(find "$MUSIC_DEST" -type f -name '*.mp3' -o -type f -name '*.wav' | wc -l | tr -d "[:space:]")
if (( staged > 0 )); then
  # Two renames within one filesystem, so each is atomic — no request ever sees a
  # half-written file. See the paint swap above for the window BETWEEN them, why
  # it cannot be closed without turning the live path into a symlink, and why it
  # stopped being permanent once 404s lost their immutable Cache-Control.
  rm -rf "$MUSIC_LIVE.old"
  mv "$MUSIC_LIVE" "$MUSIC_LIVE.old"
  mv "$MUSIC_DEST" "$MUSIC_LIVE"
  rm -rf "$MUSIC_LIVE.old"
  echo "--- Music live: $staged themes ($(du -sh "$MUSIC_LIVE" | cut -f1))"
else
  rm -rf "$MUSIC_DEST"
  echo "!! No music decoded — keeping the previously extracted audio (if any) rather than emptying it."
fi

fi

# ---- 5c. First-person viewmodel animations, sounds and UI icons ---------------
if step_if "viewmodel-anims"; then
# WHAT THE FIRST-PERSON VIEW IS MADE OF. Everything under /anims: each weapon's
# own viewmodel clips (idle, draw, reload, fire, inspect), the sounds those clips
# ask for at the frames they ask for them, the muzzle-flash textures, and CS2's
# equipment icon set. Without them a weapon still renders and can still be held —
# and then does nothing at all when you press fire, because there is no clip to
# play, no sound to play it with and no flash to draw.
#
# THIS STEP EXISTED AS A SCRIPT LONG BEFORE IT EXISTED AS A STEP, which is the
# whole reason it is here: the extractor was run BY HAND on one instance while
# every other install produced no /anims at all. The symptom on those was
# "firing doesn't work", and nothing about it pointed at a missing asset — the
# UI offered the button either way. An asset the app depends on belongs in the
# pipeline that produces assets.
echo ""
echo "--- Extracting first-person viewmodel clips, sounds and icons…"
ANIMS_DEST="${OUT_DIR:-$WORK}/anims"
# EVERY PATH IS PASSED, none guessed: the script's own defaults were the
# hand-run layout (/app/cs2-model-extract/cli/…) and in the container the CLI is
# under WORK_DIR — it was "spawnSync ENOENT" on every image install, and only
# the one instance it was first run on by hand ever had clips. This script
# already resolved all four; the child gets them.
if node "$(dirname "$0")/extract-viewmodel-anims.mjs" \
    --cli "$CLI" --vpk "$VPK" --models "$DEST" --out "$ANIMS_DEST" 2>&1 | tail -20; then
  echo "--- Viewmodel assets: $(du -sh "$ANIMS_DEST" 2>/dev/null | cut -f1)"
else
  # Not fatal. A weapon with no clip falls back to the item view, which is what
  # this app did for its whole life before first person existed.
  echo "!! Viewmodel extraction failed — first person will have no animations on this instance."
fi

fi

# ---- 5c2. LCrew fork: 2048 copies of the big textures, for the viewer ----------
# A weapon's own maps and a custom finish's normal map are 4096² lossless WebP,
# 12-20MB each, and the 3D view waited for all of them: the Galil AR | Control
# downloaded 60.6MB before it appeared, 45MB of it three such files, each 85MB
# on the GPU with its mips. At the size a weapon opens at, the GPU samples them
# at their 2048 mip or smaller, so this writes that mip as a file —
# <root>/lod2k/<same path>, listed in <root>/lod2k/manifest.json, under both
# models/ and paints/ — and the viewer loads it, fetching the original only when
# a zoom would show the difference (src/textureLod.ts). 45MB becomes ~10MB.
#
# ADDITIVE, AND NO VERSION BUMP. Nothing existing is renamed, rewritten or
# re-encoded; the copies are in directories of their own that no other reader
# looks in. The installed plugin shares this mount and keeps loading exactly
# what it loads today, and so does a client of this fork with no manifest to
# read. Card bakes read the originals too (GltfVariant.full).
#
# AFTER the paint chain, deliberately: that step replaces the whole paints tree
# (and rebuilds it from scratch on a CS2 build change), so copies made before it
# would be gone, or made from textures it was about to replace. Before
# precompress, which gzips the models manifest.
#
# Cheap enough to sit in every run: a copy is rebuilt only when its source
# changed, so after the first time it stats the files and exits. The first time
# is a few seconds a texture, niced, three at a time (SIDECAR_JOBS), holding
# back while the machine is short of memory. See scripts/lighten-assets.mjs.
if step_if "texture-sidecars"; then
  echo ""
  echo "--- Making 2048 copies of the larger model textures and paint normal maps…"
  # Not fatal: without the copies every client loads the full-size textures,
  # which is what they did before this step existed.
  if ! node "$(dirname "$0")/lighten-assets.mjs" texture-sidecars \
      --models "$DEST" --paints "${OUT_DIR:-$WORK}/paints" --step texture-sidecars; then
    echo "!! Texture copies failed — clients load the full-size textures."
  fi
fi

# ---- 5d. Precompressed siblings ----------------------------------------------
# v39. <file>.gz (gzip -9) beside every .glb and .json over 1KB on /models, which
# nginx (gzip_static) and the Node servers send in place of the raw file when the
# browser accepts gzip. GLBs went out uncompressed before this: ak47.glb is 3.3MB
# raw and 1.1MB here; sticker-markup.json 559KB -> 24KB. PNG/WebP/EXR and audio
# are never precompressed (already compressed, or range-streamed).
#
# LAST, after every step that writes a GLB or a JSON, because a .gz is only right
# for as long as its original does not change — and the run deleted every .gz up
# front for exactly that reason. So unlike the other steps this one runs on a
# SCOPED run too (ONLY_STEPS does not skip it; SKIP_STEPS=precompress does, and
# then the mount is simply served uncompressed).
if [[ ",${SKIP_STEPS:-}," != *",precompress,"* ]]; then
  step "precompress"
  if ! node "$(dirname "$0")/lighten-assets.mjs" gzip --models "$DEST" --step precompress; then
    echo "!! Precompression failed — the servers send the uncompressed files."
  fi
else
  echo "--- [precompress] SKIPPED (SKIP_STEPS)"
  prog "precompress" done
fi

# ---- 6. Stamp the pipeline version -------------------------------------------
# Written last, and only here: `set -e` means reaching this line is what makes
# the run a success, so the stamp can never claim output that wasn't produced.
# JSON helpers: a number when we have one, `null` otherwise (unquoted); a quoted
# string or `null`. Keeps the stamp valid even on a CS2 install with no steam.inf.
json_num() { [[ "$1" =~ ^[0-9]+$ ]] && printf '%s' "$1" || printf 'null'; }
json_str() { [[ -n "$1" ]] && printf '"%s"' "$1" || printf 'null'; }
step "stamp"          # closes the last real step so its time is reported
if cs2_changed; then
  echo "!! CS2 was updated during this run, so its output mixes two builds. Not stamping: run the extraction again." >&2
  exit 1
fi
RUN_SECONDS=$(( $(date +%s) - RUN_START ))
# Per-step seconds as a JSON object, so the panel can show where the time went
# rather than just a total that nobody can act on.
steps_json() {
  local out="{" first=1
  for entry in "${STEP_TIMES[@]}"; do
    [[ $first == 1 ]] || out+=","
    first=0
    out+="\"${entry%%=*}\":${entry##*=}"
  done
  printf '%s}' "$out"
}
# A SCOPED RUN DOES NOT STAMP.
#
# The version means "this mount has everything the pipeline at vN produces", and
# a run that skipped steps has not earned that. Leaving the mount stale is the
# safe direction: the next full run still happens, and nothing downstream is
# fooled into treating a partial mount as complete. It also keeps the dev loop
# honest — a scoped run is for iterating, not for shipping a version.
if [[ "$PARTIAL_RUN" == "1" ]]; then
  echo "--- Total run time: $(fmt_dur "$RUN_SECONDS")"
  echo "--- Scoped run — NOT stamping extract-version.json (mount stays stale on purpose)"
else
cat >"$DEST/extract-version.json" <<JSON
{
 "version": $EXTRACT_VERSION,
 "gameBuild": $(json_num "$GAME_BUILD"),
 "gamePatch": $(json_str "$GAME_PATCH"),
 "gameDate": $(json_str "$GAME_DATE"),
 "extractedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
 "durationSeconds": $RUN_SECONDS,
 "steps": $(steps_json)
}
JSON
echo "--- Total run time: $(fmt_dur "$RUN_SECONDS")"
echo "--- Stamped extract-version.json (pipeline v$EXTRACT_VERSION, CS2 build ${GAME_BUILD:-unknown})"
fi

# ---- 7. Bundle ---------------------------------------------------------------
if [[ -n "$OUT_DIR" ]]; then
  echo ""
  echo "=== Done: models written to $DEST ($(du -sh "$DEST" | cut -f1))"
  echo "    Served directly from the mount — no restart needed."
else
  tar -czf cs2-models-glb.tar.gz -C "$DEST" .
  echo ""
  echo "=== Done: $(pwd)/cs2-models-glb.tar.gz"
  echo "    Copy into the plugin, e.g.:"
  echo "      scp cs2-models-glb.tar.gz you@dev:/tmp/ "
  echo "      tar -xzf /tmp/cs2-models-glb.tar.gz -C 5stack-inventory-plugin/public/models/"
  echo "    then restart dev:ui (vite's watch doesn't rebuild on public/ changes)."
fi

# There is no next step to close stamp. Only finish it after the final output
# operation succeeds, so a failed stamp or bundle cannot report completion.
finish_step
