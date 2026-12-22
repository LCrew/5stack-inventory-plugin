/**
 * LIGHTER COPIES OF STORED COMPOSITES, for viewing (LCrew fork, 2026-12-13).
 *
 * A stored composite is lossless, and has to be: card bakes are made from it
 * and every viewer of a skin is served the same file (src/compositeStore.ts,
 * "QUALITY IS NOT NEGOTIABLE HERE"). For a weapon that is still a win in
 * bytes — its inputs are ~38 MB, its stored pair a few. For a GLOVE it is
 * not: its inputs are a few 512-1024 tiles (Hand Wraps | Giraffe: 9.5 MB) and
 * its set is three 2048 maps whose normal map is fabric noise, 10.2 MB as
 * lossless WebP (1.8 albedo, 2.2 rm, 6.2 normal). So beside each of a glove's
 * stored maps the backend keeps `<stem>.<kind>.lite.webp`, made the way the texture
 * sidecars make a viewer's copy (scripts/lighten-assets.mjs): the albedo
 * lossy at q95 with sharp YUV, the data maps (rm, normal) near-lossless at 60
 * — every channel within 2 levels, no chroma subsampling. That glove: 5.9 MB.
 * A viewer asks for the lite copy first; a card bake never does.
 *
 * Made after an upload, or on the first request for one that is not there
 * yet (that request is a 404 and the client takes the exact file); kept only
 * when it is at least LITE_WORTH smaller. One cwebp at a time, niced.
 */
import { promises as fs } from "node:fs";
import { spawn } from "node:child_process";

/** `<stem>.<kind>.lite.webp` -> stem and kind. */
export const LITE_FILE_RE = /^([\w.-]+)\.(albedo|rm|normal)\.lite\.webp$/;
/** A lite copy must be at most this share of its exact file to be kept. */
export const LITE_WORTH = 0.85;
const TIMEOUT_MS = 90_000;

export function liteArgs(kind: string): string[] {
  return kind === "albedo"
    ? ["-quiet", "-metadata", "none", "-q", "95", "-m", "4", "-sharp_yuv"]
    : ["-quiet", "-metadata", "none", "-near_lossless", "60", "-m", "4"];
}

let chain: Promise<unknown> = Promise.resolve();
let niceOk: Promise<boolean> | null = null;

function run(cmd: string, args: string[]): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const p = spawn(cmd, args, { stdio: "ignore" });
    const timer = setTimeout(() => p.kill("SIGKILL"), TIMEOUT_MS);
    p.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/**
 * Make `dst` (the lite copy) from `src` (the stored exact map, PNG or WebP).
 * Resolves true when a copy was written. Never throws; one at a time.
 */
export function makeCompositeLite(src: string, dst: string, kind: string): Promise<boolean> {
  const job = chain.then(async () => {
    const tmp = `${dst}.${process.pid}.tmp.webp`;
    try {
      niceOk ??= run("nice", ["-n", "19", "true"]);
      const args = [...liteArgs(kind), src, "-o", tmp];
      const ok = (await niceOk) ? await run("nice", ["-n", "19", "cwebp", ...args]) : await run("cwebp", args);
      if (!ok) return false;
      const [a, b] = await Promise.all([fs.stat(src), fs.stat(tmp)]);
      const head = await fs.readFile(tmp).then((buf) => buf.subarray(0, 12).toString("latin1"));
      if (!head.startsWith("RIFF") || head.slice(8, 12) !== "WEBP" || b.size > LITE_WORTH * a.size) return false;
      await fs.rename(tmp, dst);
      return true;
    } catch {
      return false;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  });
  chain = job.catch(() => {});
  return job;
}
