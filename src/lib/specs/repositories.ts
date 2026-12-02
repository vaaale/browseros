// 050 — registering a repository (FR-001 … FR-009).
//
// NO REGISTRY FILE, deliberately. Stores are already discovered by scanning
// BOS_SPECS_ROOT for a `spec-store.json`, symlinks included. A `repositories.json`
// beside that scan would be a SECOND source of truth about which repositories
// exist, and two lists that can disagree is the shape of every "my repo
// vanished" report. Registration therefore writes exactly what the scan reads:
//
//     clone or init  ->  ensure the store root  ->  write the manifest  ->  symlink
//
// Every step is inspectable on disk, and removing the symlink is a complete
// deregistration.

import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { execFile as exec } from "@/lib/process";
import { orAbsent, pathExists } from "@/os/path-exists";
import { specsRoot } from "@/os/specs-dir";
import { dataDir } from "@/os/data-dir";
import { logger } from "@/lib/logging";
import { cloneWithCredentials, recordOriginRemote } from "@/lib/gitops/clone-repository";
import { listStores, STORE_MANIFEST, type StoreManifest } from "./stores";
import { remountSpecStores } from "./spec-mount";

const COMPONENT = "specs.repositories";

/** Where BOS puts repositories it clones or creates. A repository the user
 *  already has elsewhere is reached by symlink and never moved. */
export const repositoriesDir = () => path.join(dataDir(), "repositories");

/** A registered PROJECT repository. The user's marketplaces are not registered
 *  here — they live under `user-marketplaces/` (marketplace/writable-admin.ts, 071). */
export type RepositoryKind = "arbitrary";

export interface RegisterInput {
  /** Directory name under the specs root, and the store id. */
  id: string;
  label?: string;
  kind: RepositoryKind;
  /** Clone this URL, or omit to `git init` an empty repository. */
  url?: string;
  /** Which host the URL belongs to, so pull/push can find the right
   *  credentials. Omitted ⇒ detected from the URL. */
  provider?: "github" | "gitlab" | "generic";
  /** Workflow to bind. Omitted ⇒ the global default. */
  workflow?: string;
}

export interface RegisteredRepository {
  id: string;
  repoRoot: string;
  storeRoot: string;
  kind: RepositoryKind;
  workflow?: string;
  /** The method found in the repository when none was chosen (081 D4). */
  detected?: string;
}

/** Which host a URL belongs to, so pull/push find the right credentials.
 *  github.com / gitlab.com are recognised; anything else authenticates with a
 *  per-remote token rather than provider-wide OAuth. */
export function detectProvider(url: string): "github" | "gitlab" | "generic" {
  const u = url.toLowerCase();
  if (u.includes("github.com")) return "github";
  if (u.includes("gitlab.com") || u.includes("gitlab.")) return "gitlab";
  return "generic";
}

function isSafeId(id: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(id) && !id.includes("..");
}

/** Which method a repository already uses, judged by its own layout.
 *
 *  OFFERED, never applied silently (FR-004, `design.md` R4): a repo that
 *  already has an `openspec/` folder is using OpenSpec, and imposing the
 *  default over it would write a second, unrelated spec tree beside the real
 *  one. Detection can be wrong, so the caller preselects rather than decides. */
export async function detectMethod(repoRoot: string): Promise<string | undefined> {
  const { listMethods } = await import("./method/registry");
  const methods = listMethods();
  // A MARKER identifies a method: a path only a repository laid out for it has
  // (OpenSpec's `openspec/config.yaml`, BMAD's `_bmad`, spec-kit's `.specify`).
  // 081 D4: first-folder-wins in registry (alphabetical) order read any
  // repository with `docs/` as BMAD before `openspec/` was looked at.
  const marked: string[] = [];
  for (const m of methods) {
    if (m.flavor) continue;
    for (const marker of m.detect ?? []) {
      if (await pathExists(path.join(repoRoot, marker))) {
        marked.push(m.id);
        break;
      }
    }
  }
  if (marked.length === 1) return marked[0];
  if (marked.length > 1) return undefined; // two frameworks claim it: the user says which
  // No marker: a method's storeRoot folder is evidence only when it is the
  // ONLY one present — `docs/` and `specs/` are common names, and two of them
  // is a guess, not a detection. `"."` (the repo root) is never evidence.
  // A method at the repo root (`"."`) is evidenced by its first named section
  // instead — vanilla spec-kit's `specs/` (090). A FLAVOR is never detected:
  // it is chosen by where the work lands, not by what a folder is called.
  const byFolder: string[] = [];
  for (const m of methods) {
    if (m.flavor) continue;
    const folder = m.storeRoot === "." ? m.sections.find((s) => s.rel)?.rel : m.storeRoot;
    if (folder && (await pathExists(path.join(repoRoot, folder)))) byFolder.push(m.id);
  }
  return byFolder.length === 1 ? byFolder[0] : undefined;
}

async function assertNotAlreadyRegistered(input: RegisterInput, repoRoot: string): Promise<void> {
  const stores = await listStores();
  if (stores.some((s) => s.id === input.id)) {
    throw new Error(`A repository is already registered as "${input.id}".`);
  }

  // By RESOLVED PATH as well as by id: the same checkout reached under two
  // names is two jails over one worktree, each committing over the other's
  // branch state (FR-008).
  // A path that does not exist (yet) is compared as given; any other failure
  // to resolve it is an error, not a reason to compare the wrong spelling.
  const resolved = (await orAbsent(fs.realpath(repoRoot))) ?? repoRoot;
  for (const s of stores) {
    const other = (await orAbsent(fs.realpath(s.repoRoot))) ?? s.repoRoot;
    if (other === resolved) {
      throw new Error(`That repository is already registered as "${s.id}".`);
    }
    // FR-009: nesting is the same corruption with extra steps — two stores
    // writing one worktree, one of them unaware of the other's branch.
    const rel = path.relative(other, resolved);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      throw new Error(`That path is inside "${s.id}", which is already registered. Nested repositories are not supported.`);
    }
    const back = path.relative(resolved, other);
    if (back && !back.startsWith("..") && !path.isAbsolute(back)) {
      throw new Error(`"${s.id}" is already registered INSIDE that path. Nested repositories are not supported.`);
    }
  }
}

/** Register a repository: clone it or create it, then make it discoverable.
 *
 *  On ANY failure this leaves nothing behind (FR-006). A half-registered
 *  repository is worse than a failed one because it looks like success and
 *  blocks the retry. */
export async function registerRepository(input: RegisterInput): Promise<RegisteredRepository> {
  if (!isSafeId(input.id)) throw new Error(`"${input.id}" is not a valid repository id.`);

  const repoRoot = path.join(repositoriesDir(), input.id);
  const created: string[] = [];
  // The URL and its provider travel together, and the provider is decided
  // BEFORE the clone rather than after it: it is what picks the credential the
  // clone authenticates with, and the very same one is then recorded so
  // pull/push resolve it identically.
  const remote = input.url
    ? { url: input.url, provider: input.provider ?? detectProvider(input.url) }
    : undefined;

  if (remote) {
    const { ownerOfRemote } = await import("./remote-owner");
    const clash = await ownerOfRemote(remote.url);
    if (clash) throw new Error(`That repository is already registered as "${clash.id}".`);
  }
  if (await pathExists(repoRoot)) {
    throw new Error(`${repoRoot} already exists. Remove it first, or choose another id.`);
  }

  try {
    await fs.mkdir(repositoriesDir(), { recursive: true });

    if (remote) {
      // Through the SHARED git runner, never a bare `git clone`: it is what
      // wires up the credential helper (and GIT_TERMINAL_PROMPT=0) that every
      // other HTTPS operation in BOS authenticates with. A direct shell-out
      // here is how this path came to fail on every private repository with
      // "could not read Username" — git had no credential and no terminal to
      // ask on.
      await cloneWithCredentials(remote.url, remote.provider, repoRoot);
    } else {
      await fs.mkdir(repoRoot, { recursive: true });
      await exec("git", ["init", "-q"], { cwd: repoRoot });
    }
    created.push(repoRoot);

    await assertNotAlreadyRegistered(input, repoRoot);

    // The method decides where specs live, so its own CLI keeps working on the
    // same checkout (FR-003). None chosen: the one the repository is already
    // laid out for, when there is exactly one (050 FR-004, 081 D4). `"."` — or
    // nothing chosen or found — is the repo root itself.
    const { resolveBinding } = await import("./method/resolve");
    const detected = input.workflow ? undefined : await detectMethod(repoRoot);
    const chosen = input.workflow ?? detected;
    const wf = chosen ? resolveBinding(chosen, "arbitrary") : undefined;
    const offset = wf?.method.storeRoot;
    const storeRoot = offset && offset !== "." ? path.join(repoRoot, offset) : repoRoot;
    await fs.mkdir(storeRoot, { recursive: true });

    const manifest: StoreManifest = {
      label: input.label?.trim() || input.id,
      owner: "user",
      writable: true,
      requiresPromote: false,
      kind: input.kind,
      ...(wf ? { workflow: wf.binding } : {}),
    };
    await fs.writeFile(path.join(storeRoot, STORE_MANIFEST), JSON.stringify(manifest, null, 2) + "\n");

    // FR-005: an unborn HEAD is not a usable store — it surfaces later as
    // unrelated git errors from operations that assume a commit exists.
    await exec("git", ["add", "-A"], { cwd: repoRoot });
    const { stdout: staged } = await exec("git", ["status", "--porcelain"], { cwd: repoRoot });
    if (staged.trim()) {
      await exec("git", ["-c", "user.name=BrowserOS", "-c", "user.email=bos@local", "commit", "-q", "-m", "Register with BrowserOS"], { cwd: repoRoot });
    }

    await fs.mkdir(specsRoot(), { recursive: true });
    const link = path.join(specsRoot(), input.id);
    await fs.symlink(storeRoot, link, "dir");
    created.push(link);

    // Record the clone's remote so pull/push authenticate the same way every
    // other remote does — credentials are provider-wide and configured once in
    // Settings -> Integrations -> Git Providers. Without this the repository
    // clones fine and then cannot fetch, which reads as a broken repo rather
    // than as missing credentials.
    if (remote) {
      try {
        await recordOriginRemote({ filesystem: input.id, url: remote.url, provider: remote.provider, repoRoot });
      } catch (err) {
        // The clone succeeded; only the credential binding did not. Report it —
        // the user needs to know why the next pull will ask for a password.
        logger().warn(COMPONENT, "registered, but could not record the remote's provider", {
          id: input.id,
          error: (err as Error).message,
        });
      }
    }

    // The new store is a VFS mount too (`/Specs/<id>`) — without this it is not
    // reachable through the file_* tools until the next restart, and an
    // unmounted `/Specs/<id>` path does not fail: it falls through to the plain
    // VFS and silently writes a decoy directory there. Reported, not swallowed:
    // the registration itself succeeded, so this must not roll it back, but a
    // user whose specs are landing outside their repository needs to know.
    await remountSpecStores().catch((err) =>
      logger().error(COMPONENT, "registered, but could not mount the store at /Specs", undefined, {
        id: input.id,
        error: (err as Error).message,
      }),
    );

    logger().info(COMPONENT, "repository registered", { id: input.id, repoRoot, storeRoot, kind: input.kind });
    return { id: input.id, repoRoot, storeRoot, kind: input.kind, workflow: wf?.binding, ...(detected ? { detected } : {}) };
  } catch (err) {
    // Roll back in reverse. Reported, not swallowed: a cleanup that also fails
    // leaves residue a retry will trip over, and the user needs to know which.
    for (const p of created.reverse()) {
      await fs.rm(p, { recursive: true, force: true }).catch((rmErr) => {
        logger().error(COMPONENT, "could not clean up after a failed registration", undefined, {
          path: p,
          error: (rmErr as Error).message,
        });
      });
    }
    throw err;
  }
}

/** Stop tracking a repository. FORGET leaves the working copy; DELETE removes
 *  it. Named separately on purpose (FR-007): defaulting to delete loses work,
 *  defaulting to forget silently leaks disk, and a single "remove" is one of
 *  those two by accident. */
export async function deregisterRepository(id: string, mode: "forget" | "delete"): Promise<void> {
  const store = (await listStores()).find((s) => s.id === id);
  if (!store) throw new Error(`No repository registered as "${id}".`);
  if (store.owner === "system" || id === "user-specs") {
    throw new Error(`"${id}" is one of BrowserOS's own stores and cannot be removed.`);
  }

  const link = path.join(specsRoot(), id);
  await fs.rm(link, { recursive: true, force: true });

  // For BOTH modes. Forget leaves the FILES; it does not leave BOS's record of
  // where they push to. An orphaned config is listed by no page — its filesystem
  // is gone — but `getUniqueRemoteName` still counts it, so re-adding the same
  // repository named its real remote `origin-2` and left "origin" pointing at
  // the dead one.
  const { removeRemoteConfigsForFilesystem } = await import("@/lib/gitops/remote-config");
  const removed = removeRemoteConfigsForFilesystem(id);

  if (mode === "delete") {
    // Only what BOS created. A repository the user already had elsewhere is
    // reached by symlink and is not BOS's to delete.
    const managed = path.resolve(repositoriesDir());
    const repo = path.resolve(store.repoRoot);
    const rel = path.relative(managed, repo);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      await fs.rm(repo, { recursive: true, force: true });
    } else {
      logger().warn(COMPONENT, "forgot a repository BOS does not manage; files left in place", { id, repoRoot: repo });
    }
  }
  // Drop the `/Specs/<id>` mount with the store. A mount left behind is not
  // inert — it keeps the path resolvable, which reads as "still registered".
  await remountSpecStores().catch((err) =>
    logger().error(COMPONENT, "deregistered, but could not update the /Specs mounts", undefined, { id, error: (err as Error).message }),
  );
  logger().info(COMPONENT, "repository deregistered", { id, mode, remoteConfigsRemoved: removed });
}
