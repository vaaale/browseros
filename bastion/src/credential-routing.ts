import { promises as fs } from "fs";
import path from "path";
import { createHash } from "crypto";
import { readUserFile } from "./user-files";

// Bastion's protocol-agnostic credential routing (034-secrets-authentication,
// FR-005/FR-006). Resolves a presented raw secret to the user's container it
// belongs to purely by hashing it and scanning every provisioned user's
// credentials-index.json — never by asking the configured identity provider
// who owns it, and never by hardcoding a per-protocol path. See plan.md's
// "Routing Flow" for the full picture; this module is only the lookup.

export interface ResolvedCredential {
  username: string;
  service: string;
}

interface CredentialsIndexEntry {
  service: string;
  createdAt: string;
}

interface CredentialsIndexFile {
  version: 1;
  entries: Record<string, CredentialsIndexEntry>;
}

// Matches config.ts's `volumeBase` fixed convention (always "/user-data",
// never an env var — see config.ts). Callers that already have a `Config`
// should pass `cfg.volumeBase` explicitly; this default only covers the case
// where none is available (e.g. this module used standalone).
const DEFAULT_USERS_ROOT = "/user-data";

// A user's data/ is the user's: BOS, its agent and run_command can replace any
// file or directory in it with a symlink, which the Bastion — root — would
// resolve in ITS filesystem, where every other user's data/ sits beside it
// under /user-data. Followed, a link from Alice's index to Bob's routed Bob's
// webhook deliveries and headless requests, secrets in their headers, into
// Alice's container. So the index is read through readUserFile (user-files.ts),
// which follows no link at any component below the user's data/ and refuses a
// non-regular file. (A user's own directory under the users' root is never a
// link: the scan below takes directories only, in a root-owned parent.)
const INDEX_REL = "system/credentials-index.json";

/** `username`'s index text, or undefined when they have none — no data/ yet,
 *  no system/, no index. A link anywhere below data/ throws, naming it. */
function readIndex(usersRoot: string, username: string): string | undefined {
  try {
    return readUserFile(path.join(usersRoot, username, "data"), INDEX_REL)?.toString("utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Resolve which user's container a presented raw secret belongs to.
 *
 * Enumerates every directory under `usersRoot` (one per provisioned
 * username), reads each one's companion credentials-index.json, and looks up
 * `sha256(rawSecret)` in its entries. Returns the one matching directory
 * name as `username`, plus the `service` that minted it. Returns `null` if no
 * provisioned user's index has a matching entry — or if more than one does
 * (refused and logged by user name, never by hash).
 *
 * A missing or corrupted index for one user must never throw and must never
 * prevent other users from being checked — each user's read is independently
 * best-effort, and a skipped one is logged. A users root that exists but
 * cannot be listed throws: no user could be checked at all. */
export async function resolveCredential(
  rawSecret: string,
  usersRoot: string = DEFAULT_USERS_ROOT,
): Promise<ResolvedCredential | null> {
  const hash = createHash("sha256").update(rawSecret, "utf8").digest("hex");

  // No users root is nobody provisioned: no match. Any other failure to list
  // it is the Bastion's, not the client's — thrown, naming the root, so the
  // caller answers 503 rather than a 401 that says "your credential is wrong".
  let entries: string[];
  try {
    entries = (await fs.readdir(usersRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot list the users root ${usersRoot} to route a credential: ${(err as Error).message}`, { cause: err });
  }

  // Every user's index is scanned, not just up to the first match: a hash held
  // by two users names no single owner (one user can write another's hash into
  // their own index), so it routes nowhere rather than to whichever user sorts
  // first.
  const matches: ResolvedCredential[] = [];
  for (const username of entries) {
    try {
      const raw = readIndex(usersRoot, username);
      if (raw === undefined) continue;
      const parsed = JSON.parse(raw) as CredentialsIndexFile;
      const match = parsed?.entries?.[hash];
      if (match) matches.push({ username, service: match.service });
    } catch (err) {
      // A corrupted index, or one reached through a link: this user's index
      // routes nothing, and the others are still checked. Said, not silent.
      console.error(`[bastion] credential routing skipped ${username}'s index:`, (err as Error).message);
      continue;
    }
  }
  if (matches.length > 1) {
    console.error(`[bastion] credential routing refused: one presented secret is registered by more than one user (${matches.map((m) => m.username).join(", ")})`);
    return null;
  }
  return matches[0] ?? null;
}
