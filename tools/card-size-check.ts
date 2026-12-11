// Are cards asked for, made and served at the widths they are drawn at?
//
// Run: node --experimental-strip-types tools/card-size-check.ts
//
// A grid draws a 1000-1800px card 60-330 CSS pixels wide, so ItemArt asks for
// it with `?w=` (src/cardSize.ts) and the backend answers with a copy made from
// the stored card (readCardAt in backend/src/cardStore.ts). This pins both
// ends: the two lists of widths agree, a width snaps the same way on each side,
// the URL keeps the bake stamp and never touches anything that is not a stored
// card, and a copy is made once, kept, re-made when its card is re-baked,
// never wider than the card, and pruned with its card's version.
//
// The resizing half needs cwebp (the backend image has it); without it, what
// is checked is that the stored card itself is served instead.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CARD_WIDTHS as SERVER_WIDTHS,
  cardCopyDir,
  cardCopyWidth,
  cardPixelSize,
  pruneCardCopies,
  readCardAt,
  storeCard,
} from "../backend/src/cardStore.ts";
import {
  CARD_WIDTHS,
  cardWidthFor,
  cardWidthRank,
  isStoredCardUrl,
  sizedCardUrl,
  unsizedCardUrl,
} from "../src/cardSize.ts";

let failures = 0;
function check(label: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) {
    console.error(`FAIL ${label}\n  got  ${g}\n  want ${w}`);
    failures++;
  } else {
    console.log(`ok   ${label}  ${g}`);
  }
}

// ---- the two ends agree ------------------------------------------------------
check("client and server widths are one list", CARD_WIDTHS, SERVER_WIDTHS);
check("widths are ascending", [...CARD_WIDTHS].sort((a, b) => a - b), CARD_WIDTHS);
// Every width the client can ask for is answered as exactly that copy.
check("each client width is a server width", CARD_WIDTHS.map((w) => cardCopyWidth(String(w))), CARD_WIDTHS);

// ---- what the server makes of `w` ---------------------------------------------
check("no w: the card", cardCopyWidth(undefined), null);
check("empty w: the card", cardCopyWidth(""), null);
check("w=0: the card", cardCopyWidth("0"), null);
check("negative: the card", cardCopyWidth("-5"), null);
check("not a number: the card", cardCopyWidth("abc"), null);
check("exponent: the card", cardCopyWidth("1e3"), null);
check("fraction: the card", cardCopyWidth("300.5"), null);
check("repeated w (an array): the card", cardCopyWidth(["384", "512"]), null);
check("huge: the card", cardCopyWidth("99999999"), null);
check("w=1 snaps up", cardCopyWidth("1"), 256);
check("w=257 snaps up", cardCopyWidth("257"), 384);
check("w=600 snaps up", cardCopyWidth("600"), 768);
check("past the widest: the card", cardCopyWidth("769"), null);

// ---- what the client asks for --------------------------------------------------
check("inventory tile, 160px at 2x", cardWidthFor(160, 2), 384);
check("loadout cell, 330px at 2x", cardWidthFor(330, 2), 768);
check("small row thumb, 56px at 2x", cardWidthFor(56, 2), 256);
check("exactly 256 device px", cardWidthFor(128, 2), 256);
check("a hair over", cardWidthFor(128.5, 2), 384);
check("160px at 1x", cardWidthFor(160, 1), 256);
check("focus stage, 520px at 2x: the card", cardWidthFor(520, 2), 0);
check("no box: the card", cardWidthFor(0, 2), 0);
check("no pixel ratio reads as 1x", cardWidthFor(160, 0), 256);
check("the card ranks widest", [0, 768, 256].sort((a, b) => cardWidthRank(a) - cardWidthRank(b)), [256, 768, 0]);

const API = "https://inventory.example.com/api/renders";
const CARD = `${API}/inst-1512-0.0849-1-v41.png`;
check("a stored card", isStoredCardUrl(CARD), true);
check("a stored card with its bake stamp", isStoredCardUrl(`${CARD}?t=123`), true);
check("a catalog card", isStoredCardUrl(`${API}/cat-77-v41.png`), true);
check("same-origin path", isStoredCardUrl("/api/renders/inst-1-0.0000-0-v41.png"), true);
check("not a bake made in this tab", isStoredCardUrl("blob:https://x/1234-5678"), false);
check("not catalog art", isStoredCardUrl("https://inventory.example.com/images/econ/x_1234abcd.webp?v=41"), false);
check("not the share image", isStoredCardUrl("https://inventory.example.com/api/share/image?l=1"), false);
check("nothing", isStoredCardUrl(undefined), false);
check("sized", sizedCardUrl(CARD, 384), `${CARD}?w=384`);
check("sized after the bake stamp", sizedCardUrl(`${CARD}?t=123`, 384), `${CARD}?t=123&w=384`);
check("re-sized, not doubled", sizedCardUrl(`${CARD}?t=123&w=256`, 512), `${CARD}?t=123&w=512`);
check("width 0 is the card", sizedCardUrl(`${CARD}?t=123`, 0), `${CARD}?t=123`);
check("blob untouched", sizedCardUrl("blob:https://x/1", 384), "blob:https://x/1");
check("catalog art untouched", sizedCardUrl("/images/a.webp?v=1", 384), "/images/a.webp?v=1");
check("unsized", unsizedCardUrl(`${CARD}?w=384`), CARD);
check("unsized keeps the stamp", unsizedCardUrl(`${CARD}?t=123&w=384`), `${CARD}?t=123`);
check("unsized keeps a stamp after it", unsizedCardUrl(`${CARD}?w=384&t=123`), `${CARD}?t=123`);
check("another URL's own w untouched", unsizedCardUrl("/models/x/meta.json?v=1&w=3"), "/models/x/meta.json?v=1&w=3");

// ---- the copies themselves ------------------------------------------------------
const hasCwebp = spawnSync("cwebp", ["-version"]).status === 0;
const root = mkdtempSync(path.join(tmpdir(), "card-size-check-"));
const scratch = mkdtempSync(path.join(tmpdir(), "card-size-src-"));

/** A transparent card `w` px wide, as a WebP (through cwebp) or null. */
function makeCard(w: number, h: number, tone: number): Buffer | null {
  if (!hasCwebp) return null;
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = (x + tone) & 255;
      px[i + 1] = (y * 3) & 255;
      px[i + 2] = (x ^ y) & 255;
      px[i + 3] = (x - w / 2) ** 2 / (w / 2) ** 2 + (y - h / 2) ** 2 / (h / 2) ** 2 < 0.8 ? 255 : 0;
    }
  }
  const pam = path.join(scratch, `card-${w}-${tone}.pam`);
  const out = path.join(scratch, `card-${w}-${tone}.webp`);
  writeFileSync(pam, Buffer.concat([Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`), px]));
  if (spawnSync("cwebp", ["-quiet", "-q", "90", pam, "-o", out]).status !== 0) return null;
  return readFileSync(out);
}
const widthOf = (b: Buffer | undefined) => (b ? cardPixelSize(b.subarray(0, 30))?.width ?? null : null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  const KEY = "inst-1-0.1000-1-v41.png";
  check("no card, no copy: a miss", await readCardAt(root, KEY, 384), null);

  // A PNG card is what an old store holds, and what a dev machine without
  // cwebp stores; the copy is made from it all the same.
  const png = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(64, 7)]);
  writeFileSync(path.join(root, "inst-9-0.0000-0-v41.png"), png);
  const brokenPng = await readCardAt(root, "inst-9-0.0000-0-v41.png", 384);
  check("an unreadable card: the card itself", brokenPng?.body.equals(png), true);
  check("an unreadable card: nothing kept", existsSync(path.join(cardCopyDir(root, 384), "inst-9-0.0000-0-v41.webp")), false);

  const big = makeCard(1000, 500, 0);
  if (!big) {
    console.log("--   cwebp not installed: copies are not made here, the card is served");
    writeFileSync(path.join(root, KEY), png);
    const got = await readCardAt(root, KEY, 384);
    check("without cwebp: the card itself", got?.body.equals(png), true);
  } else {
    await storeCard(root, KEY, big);
    const copyFile = path.join(cardCopyDir(root, 384), "inst-1-0.1000-1-v41.webp");

    const first = await readCardAt(root, KEY, 384);
    check("copy is a WebP", first?.type, "image/webp");
    check("copy is the width asked for", widthOf(first?.body), 384);
    check("copy is smaller than the card", (first?.body.length ?? Infinity) < big.length, true);
    check("copy is kept beside the card", existsSync(copyFile), true);
    const keptAt = statSync(copyFile).mtimeMs;

    const again = await readCardAt(root, "inst-1-0.1000-1-v41.webp", 384);
    check("asked again (either extension): the kept copy", again?.body.equals(first!.body), true);
    check("asked again: not made again", statSync(copyFile).mtimeMs, keptAt);

    const both = await Promise.all([256, 256, 256].map((w) => readCardAt(root, KEY, w)));
    check("asked three times at once: one answer", both.every((b) => b?.body.equals(both[0]!.body)), true);
    check("asked three times at once: one file", readdirSync(cardCopyDir(root, 256)), ["inst-1-0.1000-1-v41.webp"]);

    const whole = await readCardAt(root, KEY, null);
    check("no width: the card itself", whole?.body.equals(big), true);

    // Re-baked under the same key: the copy is older than the card now.
    await sleep(20);
    const rebake = makeCard(900, 600, 99)!;
    await storeCard(root, KEY, rebake);
    const after = await readCardAt(root, KEY, 384);
    check("re-baked card: copy made again", statSync(copyFile).mtimeMs > keptAt, true);
    check("re-baked card: copy of the new card", after?.body.equals(first!.body), false);
    check("re-baked card: still the width asked for", widthOf(after?.body), 384);

    // A card no wider than the copy is its own copy.
    const SMALL = "inst-2-0.2000-2-v41.png";
    const small = makeCard(300, 200, 5)!;
    await storeCard(root, SMALL, small);
    const notWider = await readCardAt(root, SMALL, 384);
    check("card narrower than the copy: the card itself", notWider?.body.equals(small), true);
    check("card narrower than the copy: nothing kept", existsSync(path.join(cardCopyDir(root, 384), "inst-2-0.2000-2-v41.webp")), false);

    // The next extraction's prune drops the old version's copies, nothing else.
    const NEXT = "inst-3-0.3000-3-v42.png";
    await storeCard(root, NEXT, big);
    await readCardAt(root, NEXT, 384);
    await pruneCardCopies(root, "-v42");
    check("prune: the old version's copies go", readdirSync(cardCopyDir(root, 384)), ["inst-3-0.3000-3-v42.webp"]);
    check("prune: other widths too", readdirSync(cardCopyDir(root, 256)), []);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall card-size checks passed");
