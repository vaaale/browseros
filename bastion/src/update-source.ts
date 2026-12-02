import fs from "fs";
import path from "path";
import { readUserFile, writeUserFileAtomic, type FileOwner } from "./user-files";

// Which remote and branch "Pull / Update Source" uses — ONE rule, read by the
// update itself (provision.ts) and by the account page that shows and changes
// it (routers/account.ts). They used to answer separately and disagree: with
// nothing saved, the update took the user's registered source remote while
// the page showed `bos-default` as selected, and saving the page pinned the
// instance to the deployment checkout (tests/bastion/update-source.test.ts).

/** The deployment's own source checkout (`/bos-src`), always available. It
 *  only moves when the deployment itself is redeployed. */
export const BOS_DEFAULT_REMOTE = "bos-default";

/** Source filesystem id — matches SOURCE_FS_ID in src/lib/gitops/filesystems.ts. */
export const SOURCE_FS_ID = "bos-src";

const PREFERENCE_FILE = "bos-update-source.json";

export interface GitRemoteEntry {
  name: string;
  url: string;
  authType?: "oauth" | "token" | "ssh";
  provider?: string;
  filesystem?: string;
  defaultBranch?: string;
}

export interface UpdateSource {
  remote: string;
  /** Null means use the local checkout's current branch, as in Settings. */
  branch: string | null;
  branchOverride?: string;
  /** True when the user saved this choice; false when it follows the rule. */
  explicit: boolean;
}

/** A JSON file in the user's data dir, or `undefined` when it does not exist.
 *  Anything else — unreadable, not JSON — is an error naming the file: read
 *  as "absent", a damaged file silently changed where the update pulls from.
 *  Read through ./user-files: the Bastion is root and the data dir is the
 *  user's, so a link there (into another user's data, say) is refused. */
function readJson(dataDir: string, rel: string): unknown {
  const file = path.join(dataDir, rel);
  let raw: Buffer | undefined;
  try {
    raw = readUserFile(dataDir, rel);
  } catch (err) {
    throw new Error(`${path.basename(file)} could not be read: ${(err as Error).message}`);
  }
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new Error(`${path.basename(file)} is not valid JSON (${file}): ${(err as Error).message}`);
  }
}

/** The remotes the user registered for the BOS source (`git-remotes.json`,
 *  the same file Settings → Repositories writes). An entry with no
 *  `filesystem` is a legacy source-repo remote. */
export function readSourceRemotes(dataDir: string): GitRemoteEntry[] {
  const file = path.join(dataDir, "config", "git-remotes.json");
  const all = readJson(dataDir, "config/git-remotes.json");
  if (all === undefined) return [];
  if (!Array.isArray(all)) throw new Error(`git-remotes.json is not a list (${file})`);
  return (all as GitRemoteEntry[]).filter((r) => (r.filesystem ?? SOURCE_FS_ID) === SOURCE_FS_ID);
}

/**
 * The source an update uses. A saved choice (`bos-update-source.json`) wins.
 * Otherwise the remote the user registered for the BOS source — `origin` if
 * there are several, else the first — on its default branch: the same remote
 * Settings → Repositories → Pull uses, so the two never pull from different
 * places by default. Otherwise the deployment checkout, `bos-default`.
 */
export function resolveUpdateSource(dataDir: string, baseRef: string): UpdateSource {
  const saved = readJson(dataDir, PREFERENCE_FILE) as { remote?: string; branch?: string } | undefined;
  if (saved !== undefined) {
    if (typeof saved?.remote !== "string" || !saved.remote) {
      throw new Error(`${PREFERENCE_FILE} names no remote (${path.join(dataDir, PREFERENCE_FILE)})`);
    }
    const branchOverride = saved.branch || undefined;
    const defaultBranch = saved.remote === BOS_DEFAULT_REMOTE
      ? baseRef
      : readSourceRemotes(dataDir).find((remote) => remote.name === saved.remote)?.defaultBranch;
    return { remote: saved.remote, branch: branchOverride || defaultBranch || null,
      ...(branchOverride ? { branchOverride } : {}), explicit: true };
  }
  const registered = readSourceRemotes(dataDir).filter((r) => r.name !== BOS_DEFAULT_REMOTE);
  const preferred = registered.find((r) => r.name === "origin") ?? registered[0];
  if (preferred) return { remote: preferred.name, branch: preferred.defaultBranch || null, explicit: false };
  return { remote: BOS_DEFAULT_REMOTE, branch: baseRef, explicit: false };
}

/** Save the user's choice, or — with `null` — clear it, so the rule above
 *  applies again. The file is written as `owner`'s (the container's account,
 *  containerOwner), atomically and never through a link. */
export function saveUpdateSource(
  dataDir: string,
  choice: { remote: string; branch?: string } | null,
  owner: FileOwner,
): void {
  if (choice === null) {
    // rm acts on the name itself: a link there is removed, its target untouched.
    fs.rmSync(path.join(dataDir, PREFERENCE_FILE), { force: true });
    return;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const body = JSON.stringify({ remote: choice.remote, ...(choice.branch ? { branch: choice.branch } : {}) }, null, 2);
  writeUserFileAtomic(dataDir, PREFERENCE_FILE, body, { owner, mode: 0o644 });
}
