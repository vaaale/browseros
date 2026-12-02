import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import type { Config } from "./config";
import { volumeBaseHost } from "./config";
import { isShallowRepo, trustedGit } from "./source-git";

// The deployment's source, as every user's sandbox sees it.
//
// A user's checkout fetches `bos-default` from `cfg.bosRepoPath` (/bos-src),
// and that fetch now runs in the user's sandbox (./user-sandbox), not in the
// Bastion. The sandbox must not be given the deployment checkout itself:
// Dokploy clones it with an OAuth token in `remote.origin.url`, and its tree
// holds whatever the platform wrote there (a compose .env, for one). So the
// Bastion keeps a bare MIRROR of it — refs and objects only, its own config —
// and mounts that, read-only, at the same path. Both repositories are the
// Bastion's own, so git runs on them here, as root, with nothing a user wrote.

const execFileAsync = promisify(execFile);

/** The mirror, as the Bastion addresses it. Beside the per-user directories,
 *  which no user container mounts; no username can start with ".". */
export function sourceMirrorDir(cfg: Pick<Config, "volumeBase">): string {
  return path.join(cfg.volumeBase, ".bos-src.git");
}

/** The mirror's host path, for a bind mount (Docker resolves binds on the host). */
export function sourceMirrorHostDir(cfg: Pick<Config, "bosVolumeBaseHost" | "bosVolumeBaseHostError">): string {
  return `${volumeBaseHost(cfg)}/.bos-src.git`;
}

// One refresh at a time: two concurrent fetches into one mirror race on its
// ref locks. A caller that arrives while one runs joins it.
let inFlight: Promise<void> | null = null;

/** Bring the mirror up to date with the deployment checkout (creating it the
 *  first time). Every failure propagates: a sandbox on a stale or missing
 *  mirror would fetch the wrong source without saying so. */
export function refreshSourceMirror(cfg: Config): Promise<void> {
  if (!inFlight) {
    inFlight = refresh(cfg).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function refresh(cfg: Config): Promise<void> {
  const mirror = sourceMirrorDir(cfg);
  if (!fs.existsSync(path.join(mirror, "HEAD"))) {
    // A missing mirror, or one a crash left half-made: build it aside and
    // move it into place whole.
    fs.rmSync(mirror, { recursive: true, force: true });
    const tmp = `${mirror}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await execFileAsync("git", ["clone", "--quiet", "--mirror", "--", cfg.bosRepoPath, tmp], { timeout: 600_000 });
      fs.renameSync(tmp, mirror);
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error(`could not mirror the deployment checkout ${cfg.bosRepoPath}: ${(err as Error).message}`, { cause: err });
    }
    return;
  }
  const mirrorGit = trustedGit(mirror);
  // A mirror cloned while the deployment checkout was still shallow (Dokploy
  // re-clones it --depth 1 on every deploy; ensureSourceRepoHasHistory deepens
  // it at start) is deepened once the checkout has history to give.
  const deepen = (await isShallowRepo(mirrorGit)) && !(await isShallowRepo(trustedGit(cfg.bosRepoPath)));
  try {
    await mirrorGit(["fetch", "--quiet", "--prune", "--update-shallow", ...(deepen ? ["--unshallow"] : []), "origin"], {
      timeoutMs: 600_000,
    });
  } catch (err) {
    throw new Error(`could not refresh the mirror of ${cfg.bosRepoPath}: ${(err as Error).message}`, { cause: err });
  }
}
