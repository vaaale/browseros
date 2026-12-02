import Dockerode from "dockerode";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import type { Config } from "./config";
import { volumeBaseHost } from "./config";
import * as logStore from "./log-store";
import { PROOF_ENV, PROOF_HEADER, behindBastion } from "./gateway-contract.cjs";
import { proofFor } from "./bastion-proof";
import { containerOwner, ensureContainerDir } from "./user-files";

const realDocker = new Dockerode({ socketPath: "/var/run/docker.sock" });
let docker: Dockerode = realDocker;

/** The Docker client every function here — and user-sandbox.ts — uses: the
 *  daemon on the socket, or a test's stand-in. The one Docker client seam. */
export function dockerClient(): Dockerode {
  return docker;
}

/** Tests only: stand a fake daemon in for the socket (`null` restores it), so
 *  the provisioning paths run hermetically — the unit suite must never reach
 *  a real Docker daemon. Returns the restore function, for `finally`. */
export function _setDockerForTests(client: Dockerode | null): () => void {
  const previous = docker;
  docker = client ?? realDocker;
  return () => { docker = previous; };
}

export function containerName(username: string): string {
  return `bos-${username}`;
}

/** The one place the Bastion's address for a user's container is decided —
 *  the proxy and every probe (health, Supervisor health) reach the container
 *  through it. Docker's embedded DNS resolves the container name on the
 *  user's own network, which the Bastion is attached to. */
let originFor = (username: string): string => `http://${containerName(username)}:8090`;

export function containerOrigin(username: string): string {
  return originFor(username);
}

/** Point the container origin elsewhere for a test (a loopback server standing
 *  in for the container). Returns the restore function. */
export function _setContainerOriginForTests(fn: (username: string) => string): () => void {
  const previous = originFor;
  originFor = fn;
  return () => { originFor = previous; };
}

/** The user's own Docker network — its only other member is the Bastion. */
export function userNetworkName(username: string): string {
  return `bos-user-${username}`;
}

export function volumeName(username: string): string {
  return `bos-nm-${username}`;
}

/** Whether this process runs in a container: the runtime's own marker —
 *  Docker's /.dockerenv, Podman's /run/.containerenv. Only a missing file is
 *  "no"; a marker that cannot be looked at is an error. */
function runsInContainer(): boolean {
  for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
    try {
      fs.lstatSync(marker);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return false;
}

/**
 * The HOST-absolute path bind-mounted at `containerPath` inside our OWN
 * container, from Docker — Docker sets a container's hostname to its own
 * (short) id by default and the API accepts id prefixes, so `os.hostname()`
 * names "this container" without any operator configuration (024 FR-020: an
 * operator-supplied equivalent once pointed a spawned container's bind mount
 * at the wrong host directory). Throws, naming the cause, when Docker cannot
 * say: an inspect that fails (a 404 included — the hostname is not the
 * container's id), or a path that is not a mount.
 */
export async function resolveOwnMountSource(containerPath: string): Promise<string> {
  const self = os.hostname();
  let info: Dockerode.ContainerInspectInfo;
  try {
    info = await docker.getContainer(self).inspect();
  } catch (err) {
    throw new Error(`Docker could not inspect the Bastion's own container "${self}" (its hostname): ${errorMessage(err)}`, { cause: err });
  }
  const mount = info.Mounts?.find((m) => m.Destination === containerPath);
  if (!mount?.Source) throw new Error(`${containerPath} is not a mount of the Bastion's container "${self}"`);
  return mount.Source;
}

/**
 * Set the host path of /user-data (`cfg.bosVolumeBaseHost`), once, at start.
 * Outside a container (local dev) the host path and this process's own are
 * the same, and the configured default stands. In a container only Docker's
 * answer will do: when it cannot be had, the cause is recorded in
 * `cfg.bosVolumeBaseHostError` and every container creation fails naming it
 * (`volumeBaseHost`) — never a placeholder path bound into a user's container.
 * Sign-in and the portal keep working, so the admin can read why.
 */
export async function resolveVolumeBaseHost(
  cfg: Config,
  opts: { inContainer?: () => boolean } = {},
): Promise<void> {
  if (!(opts.inContainer ?? runsInContainer)()) {
    console.log(`[bastion] Not running in a container — using ${cfg.bosVolumeBaseHost} for host-side paths.`);
    return;
  }
  try {
    cfg.bosVolumeBaseHost = await resolveOwnMountSource(cfg.volumeBase);
    cfg.bosVolumeBaseHostError = undefined;
    console.log(`[bastion] Resolved host path for ${cfg.volumeBase}: ${cfg.bosVolumeBaseHost}`);
  } catch (err) {
    cfg.bosVolumeBaseHostError = errorMessage(err);
    console.error(`[bastion] The host path of ${cfg.volumeBase} is unknown — no user container can be created until the Bastion restarts with it resolved:`, err);
  }
}

/** A Docker "no such …" answer — the one failure that means "absent". */
function isNotFound(err: unknown): boolean {
  return (err as { statusCode?: number } | null)?.statusCode === 404;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── Network isolation ─────────────────────────────────────────────────────────
//
// Every user's container lives on a Docker network of its OWN, whose only other
// member is the Bastion. A Docker bridge lets its members talk to each other,
// and BOS has no login of its own — behind the Bastion it trusts what arrives
// — so when every user shared `bos-net`, any user's container could drive any
// other's BOS (`curl http://bos-bob:8090/api/fs…`). On its own network a
// container reaches the Bastion and, through the bridge's NAT, the internet
// (models, npm, run_command) — an ordinary bridge, never `Internal` — and no
// other user's container: Docker isolates bridge networks from each other.
//
// The Bastion is attached to every user's network, so it still reaches each
// container by name, and stays on `bos-net` (compose's network) for the
// infrastructure it talks to — Keycloak, voice services — which no user
// container is on any more.

/** The Bastion's own container. Docker sets a container's hostname to its own
 *  short id by default and the API accepts id prefixes — the same
 *  self-discovery resolveOwnMountSource relies on. */
function ownContainerId(): string {
  return os.hostname();
}

function envOf(info: Dockerode.ContainerInspectInfo): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of info.Config?.Env ?? []) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** A container named like `username`'s that the Bastion did not create. */
export class NotAUserContainerError extends Error {}

/**
 * Did the Bastion create this container for `username`? Its name is the
 * user's, it is not the Bastion's own, and its env says it runs behind the
 * Bastion (behindBastion — BOS_BASTION=1, or /app/data for one older than the
 * flag). A name alone is not enough: Compose names containers
 * <project>-<service>-N, so under a project called "bos" the Bastion's own
 * container (bos-bastion-1) and Keycloak's look like user containers — and
 * moving one off bos-net, stopping or evicting it would cut the Bastion off.
 */
function isUserContainer(info: Dockerode.ContainerInspectInfo, username: string): boolean {
  return info.Name === `/${containerName(username)}` && !info.Id.startsWith(ownContainerId()) && behindBastion(envOf(info));
}

function assertUserContainer(info: Dockerode.ContainerInspectInfo, username: string): void {
  if (!isUserContainer(info, username)) {
    throw new NotAUserContainerError(
      `${info.Name.replace(/^\//, "")} is not a container the Bastion created for ${username} — refusing to touch it`,
    );
  }
}

/** Every user container the Bastion created, by user. */
export async function listUserContainers(): Promise<Array<{ username: string; id: string; status: string }>> {
  const found: Array<{ username: string; id: string; status: string }> = [];
  for (const c of await listBosContainers()) {
    const username = c.name.replace(/^bos-/, "");
    if (!/^[a-z0-9_-]+$/.test(username)) continue;
    const info = await inspectContainer(c.id);
    if (info && isUserContainer(info, username)) found.push({ username, id: c.id, status: c.status });
  }
  return found;
}

/** Ensure `username`'s own network exists and the Bastion is attached to it. */
export async function ensureUserNetwork(username: string): Promise<void> {
  const name = userNetworkName(username);
  let networkId: string;
  try {
    networkId = (await docker.getNetwork(name).inspect()).Id;
  } catch (err) {
    if (!isNotFound(err)) throw err;
    try {
      await docker.createNetwork({ Name: name, Driver: "bridge", CheckDuplicate: true, Labels: { "bos.user": username } });
    } catch (createErr) {
      // Docker's default address pools hold about 30 bridge networks; past that
      // it answers "could not find an available, non-overlapping IPv4 address
      // pool". docs/dev/deployment.md § "User networks" has the daemon setting.
      throw new Error(`Could not create ${name}, ${username}'s own network: ${errorMessage(createErr)}`, { cause: createErr });
    }
    networkId = (await docker.getNetwork(name).inspect()).Id;
  }

  let own: Dockerode.ContainerInspectInfo;
  try {
    own = await docker.getContainer(ownContainerId()).inspect();
  } catch (err) {
    if (!isNotFound(err)) throw err;
    throw new Error(
      `The Bastion cannot join ${name}: it is not running in a Docker container (no container "${ownContainerId()}"), ` +
        `so it could not reach ${containerName(username)} by name either.`,
      { cause: err },
    );
  }
  if (own.NetworkSettings.Networks?.[name]?.NetworkID === networkId) return;
  await docker.getNetwork(name).connect({ Container: own.Id });
}

/**
 * Put an existing container on its user's own network and take it off every
 * other — `bos-net` for a container an older Bastion created. Works on a
 * running container (Docker connects and disconnects live) and a stopped one.
 * Also repairs an attachment whose network was recreated under the same name
 * (Docker refuses to start a container whose stored network id is gone).
 */
export async function placeOnUserNetwork(containerId: string, username: string): Promise<void> {
  const info = await docker.getContainer(containerId).inspect();
  assertUserContainer(info, username);
  await ensureUserNetwork(username);
  const own = userNetworkName(username);
  const ownId = (await docker.getNetwork(own).inspect()).Id;
  const attached = info.NetworkSettings.Networks ?? {};
  if (attached[own]?.NetworkID !== ownId) await docker.getNetwork(own).connect({ Container: containerId });
  for (const name of Object.keys(attached)) {
    if (name === own) continue;
    try {
      await docker.getNetwork(name).disconnect({ Container: containerId, Force: true });
    } catch (err) {
      // A network that no longer exists holds nobody; anything else is a
      // container we could not isolate, and the caller must hear it.
      if (!isNotFound(err)) {
        throw new Error(`Could not take ${containerName(username)} off network ${name}: ${errorMessage(err)}`, { cause: err });
      }
    }
  }
}

/** Remove `username`'s own network (after their container is gone), so a
 *  deleted user does not keep one of the daemon's limited address pools. */
export async function removeUserNetwork(username: string): Promise<void> {
  const name = userNetworkName(username);
  const network = docker.getNetwork(name);
  try {
    await network.disconnect({ Container: ownContainerId(), Force: true });
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  try {
    await network.remove();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** Was this container created with `username`'s current Bastion proof? */
function carriesProof(info: Dockerode.ContainerInspectInfo, username: string, cfg: Config): boolean {
  return (info.Config?.Env ?? []).includes(`${PROOF_ENV}=${proofFor(username, cfg)}`);
}

/**
 * Start `username`'s container — the ONE path every start of an existing
 * container takes (login, restart, every re-provision), so none of them can
 * bring a container up the old way. With no container yet, one is created.
 */
export async function startUserContainer(
  username: string,
  cfg: Config,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const info = await inspectContainer(containerName(username));
  if (info) assertUserContainer(info, username);
  // A container's env cannot change in place, so one created without this
  // Bastion's proof — by an older Bastion, or before JWT_SECRET changed — is
  // recreated (bind mounts keep src/ and data/). Its front door would refuse
  // the Bastion otherwise, or, running code older than the proof, check none.
  if (!info || !carriesProof(info, username, cfg)) {
    if (info) {
      const msg = "Container was created without this Bastion's proof — recreating it (src/ and data/ are kept)…";
      logStore.append(username, msg);
      onProgress?.(msg);
    }
    const id = await createBosContainer(username, cfg, onProgress);
    await startContainer(id);
    return id;
  }
  await placeOnUserNetwork(info.Id, username);
  await startContainer(info.Id);
  return info.Id;
}

export async function createBosContainer(
  username: string,
  cfg: Config,
  onProgress?: (msg: string) => void,
): Promise<string> {
  const name = containerName(username);
  // Before anything else (an image build can take minutes): with the host
  // path of /user-data unknown there is nothing safe to bind.
  const hostBase = volumeBaseHost(cfg);
  // The image is the one prerequisite a container cannot be created without,
  // and this is the only place cfg.bosImage is ever used — so establishing it
  // here covers every caller by construction rather than relying on each of
  // them to remember. Long-running on a cold deployment; `onProgress` is how
  // the caller surfaces that to the user (see ensureBosImage).
  await ensureBosImage(username, cfg, onProgress);
  // Docker resolves bind mount sources against the HOST filesystem, not the
  // bastion container's filesystem. Use bosVolumeBaseHost (the host-side path,
  // self-discovered — see resolveOwnMountSource) for mounts, and cfg.volumeBase
  // (the bastion-internal path) for file ops. Every user is provisioned via
  // their own isolated clone — no direct/shared mount of the operator's own
  // checkout (024 FR-020).
  const userPath      = `${hostBase}/${username}`;
  const srcPath       = `${userPath}/src`;
  const dataPath      = `${userPath}/data`;
  const worktreesPath = `${userPath}/worktrees`;
  const nmVol = volumeName(username);

  // Worktrees and data-clones must live outside /app (the src bind-mount) so
  // that chown -R /app never traverses them (worktrees contain a full source
  // tree + node_modules; clones contain a full copy of /app/data). The
  // Supervisor writes both as the container's account, and nothing in the
  // container hands them over, so the Bastion makes them (as root, inside the
  // user's root-owned directory) and gives them to that account — never
  // through a link, and a failure is the caller's, before any container
  // exists (tests/bastion/container-dirs-ownership.test.ts).
  const userDir = path.join(cfg.volumeBase, username);
  fs.mkdirSync(userDir, { recursive: true });
  for (const subdir of ["worktrees", "data-clones"]) {
    ensureContainerDir(path.join(userDir, subdir), containerOwner(cfg));
  }

  // Derive allowed dev origins from PUBLIC_URL so Next.js dev accepts
  // cross-origin HMR/dev requests when BOS is reached via a LAN hostname.
  const publicHostname = (() => {
    try {
      return new URL(cfg.publicUrl).hostname;
    } catch (err) {
      if (err instanceof TypeError) return ""; // not a URL: no origin to allow
      throw err;
    }
  })();

  // The user's own network (and the Bastion on it) before any container.
  await ensureUserNetwork(username);

  // Evict any existing container with this name (leftover from a failed
  // provision or partial reprovision) before creating a fresh one — only ever
  // one the Bastion created for this user.
  await removeUserContainer(username);

  const container = await docker.createContainer({
    name,
    Image: cfg.bosImage,
    Env: [
      `BOS_DATA_DIR=/app/data`,
      `BOS_WORKTREES=/worktrees`,     // outside /app — not traversed by the entrypoint's chown -R /app
      `BOS_DATA_CLONES=/bos/data-clones`,
      // The SAME directory /app/data names, reached through the /bos bind so
      // it shares a mount with the clone root. link(2) refuses to cross a
      // mount even on one filesystem, so with `…/data -> /app/data` and
      // `…/data-clones -> /data-clones` as two separate binds, `cp -al` failed
      // with EXDEV on every file and every preview clone was a full copy of
      // the user's data dir — which is how a production host filled 155 GB.
      // Only the Supervisor's clone layer reads this; BOS still uses
      // /app/data, so no stored absolute path (installItemLink's
      // `data/system/<id>` symlinks in particular) has to change.
      `BOS_CLONE_SOURCE=/bos/data`,
      `BOS_PUBLIC_PORT=8090`,   // bastion proxies to this port
      // "Behind Bastion" — src/lib/system/bastion.ts. Not BOS_PUBLIC_PORT: a
      // locally supervised BOS sets that too (run-dev-supervisor.sh).
      `BOS_BASTION=1`,
      // This container's own Bastion proof — its front door refuses any
      // non-loopback request without it (gateway-contract.cjs).
      `${PROOF_ENV}=${proofFor(username, cfg)}`,
      `BOS_PORT_BASE=3000`,     // base server internal port
      // 0 → the Supervisor builds base and serves it with `next start`.
      // NEVER set this to 1 here: `next dev` keeps Turbopack's compiler resident,
      // and on Next 16.2.9 it leaked ~0.8 MB per page render with no plateau
      // (React's dev-only async-debug tracking, react#36836; 16.4 bounds it —
      // see DEV_MAX_OLD_SPACE_MB in tools/supervisor/lib/config.mjs). Measured
      // then: 2.2 GB at boot, 7.1 GB after 4 min of light load, vs 130 MB /
      // 249 MB steady-state for `next start`. Even without the leak, a dev
      // server is a compiler kept resident per user. On a shared host that ends in the kernel OOM killer
      // reaping the base server and taking the whole box down with it.
      `BOS_BASE_DEV=0`,
      ...(publicHostname && publicHostname !== "localhost" ? [`BOS_DEV_ORIGINS=${publicHostname}`] : []),
      ...(cfg.containerUid != null ? [`BOS_UID=${cfg.containerUid}`] : []),
      ...(cfg.containerGid != null ? [`BOS_GID=${cfg.containerGid}`] : []),
    ],
    HostConfig: {
      // The user's own network — never the shared bos-net (see above).
      NetworkMode: userNetworkName(username),
      Binds: [
        // Mount the full clone at /app so the Supervisor runs inside a real
        // git repo. /app/data and /app/node_modules shadow the subdirectories
        // inside that clone with their own per-user volumes.
        `${srcPath}:/app`,
        `${dataPath}:/app/data`,
        // Supervisor ephemeral dirs — separate from /app so the entrypoint's chown -R /app is fast.
        `${worktreesPath}:/worktrees`,
        // The user's own directory, covering `data/` and `data-clones/` in ONE
        // mount. This is what makes the DataFS hardlink farm possible at all
        // (see BOS_CLONE_SOURCE above). /app/data stays exactly where it is,
        // so nothing else has to be re-addressed; the clone root is now only
        // reached as /bos/data-clones, the same host directory as before.
        `${userPath}:/bos`,
      ],
      Mounts: [
        {
          Type: "volume",
          Source: nmVol,
          Target: "/app/node_modules",
        },
      ],
      RestartPolicy: { Name: "no" },
      // The Supervisor runs as PID 1 inside this container (by design — it
      // must survive the base Next.js server dying). A plain Node process as
      // PID 1 never reaps orphaned grandchildren (e.g. a browser-automation
      // Chromium process left behind when its immediate parent is killed) —
      // they pile up as permanent <defunct> zombies. Init:true attaches
      // Docker's built-in tini ahead of PID 1 to reap them.
      Init: true,
      // Default 64MB /dev/shm starves headless Chromium in this container
      // (no host privileges to raise it via --shm-size after the fact),
      // causing browser-automation sessions to crash or hang.
      ShmSize: 1024 * 1024 * 1024,
    },
  });
  return container.id;
}

export async function startContainer(containerId: string): Promise<void> {
  const c = docker.getContainer(containerId);
  await c.start();
}

/** Stop a container. Already stopped (304) or gone (404) is done; any other
 *  answer is the caller's — read as "stopped", it once let a data wipe run
 *  under a BOS that was still running (tests/bastion/docker-absence.test.ts). */
export async function stopContainer(containerId: string): Promise<void> {
  const c = docker.getContainer(containerId);
  await c.stop({ t: 10 }).catch((err: unknown) => {
    const code = (err as { statusCode?: number } | null)?.statusCode;
    if (code !== 304 && code !== 404) throw err;
  });
}

/** Remove a container. Gone (404) is done; any other answer is the caller's. */
export async function removeContainer(containerId: string): Promise<void> {
  const c = docker.getContainer(containerId);
  await c.remove({ force: true }).catch((err: unknown) => {
    if (!isNotFound(err)) throw err;
  });
}

/**
 * Stop and remove `username`'s container — only ever one the Bastion created
 * for them (NotAUserContainerError otherwise, before anything is touched). No
 * container is done. Every removal of a user's container goes through here:
 * the eviction before a create, a deprovision, and Rebuild dependencies, which
 * must remove it before its node_modules volume — Docker refuses (409) to
 * remove a volume any container still mounts, running or stopped.
 */
export async function removeUserContainer(username: string): Promise<void> {
  const info = await inspectContainer(containerName(username));
  if (!info) return;
  assertUserContainer(info, username);
  await stopContainer(info.Id);
  await removeContainer(info.Id);
}

/** The container, or `null` when the daemon says there is none (404). A
 *  daemon that fails is an error, never "no container". */
export async function inspectContainer(
  nameOrId: string,
): Promise<Dockerode.ContainerInspectInfo | null> {
  try {
    return await docker.getContainer(nameOrId).inspect();
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function createNmVolume(username: string): Promise<void> {
  const name = volumeName(username);
  try {
    await docker.getVolume(name).inspect();
  } catch (err) {
    if (!isNotFound(err)) throw err;
    await docker.createVolume({ Name: name });
  }
}

/** Remove the user's node_modules volume. Gone (404) is done. */
export async function removeNmVolume(username: string): Promise<void> {
  try {
    await docker.getVolume(volumeName(username)).remove();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

export async function listBosContainers(): Promise<Array<{ name: string; id: string; status: string }>> {
  const containers = await docker.listContainers({ all: true });
  return containers
    .filter((c) => c.Names.some((n) => n.startsWith("/bos-")))
    .map((c) => ({
      name: c.Names[0].replace(/^\//, ""),
      id: c.Id,
      status: c.State,
    }));
}

export async function killContainer(username: string): Promise<void> {
  const name = containerName(username);
  try {
    const c = docker.getContainer(name);
    await c.remove({ force: true });
  } catch (e: unknown) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code !== 404) throw e;
  }
}

export async function listBosImages(): Promise<Array<{ id: string; tags: string[]; sizeMb: number; created: number }>> {
  const images = await docker.listImages({ all: false });
  return images
    // Drop untagged / dangling images (RepoTags null or "<none>:<none>").
    .filter((img) => (img.RepoTags ?? []).some((t) => t && t !== "<none>:<none>"))
    .map((img) => ({
      id: img.Id.slice(7, 19), // strip "sha256:" prefix, keep 12 chars
      tags: (img.RepoTags ?? []).filter((t) => t && t !== "<none>:<none>"),
      sizeMb: Math.round(img.Size / 1024 / 1024),
      created: img.Created,
    }));
}

// Directories/files that must never enter the build context. Mirrors
// .dockerignore — packing data/ or user-data/ (live container state, sockets,
// concurrently-written files) is what causes "Error in input stream".
const BUILD_IGNORE_DIRS = new Set([
  "node_modules", ".next", ".git", "data", "bos-worktrees", "bos-data-clones", "user-data",
  "apps", "specs", "playwright-report", "test-results", "dist",
]);
const BUILD_IGNORE_FILES = new Set([".env", ".env.local"]);

/** Does this image tag exist in the local daemon? */
export async function imageExists(tag: string): Promise<boolean> {
  try {
    await docker.getImage(tag).inspect();
    return true;
  } catch {
    return false;
  }
}

// One in-flight build per tag, shared by EVERY caller — the admin portal's
// explicit "Build image" action and the automatic build a container creation
// triggers when the image is missing. Building the same tag twice at once
// duplicates a job that takes minutes and races on the resulting tag, so
// same-tag callers join the running build instead of starting a second one.
const inFlightBuilds = new Map<string, Promise<void>>();

/** True while ANY image build is running, whichever caller started it. */
export function isBuildInProgress(): boolean {
  return inFlightBuilds.size > 0;
}

/**
 * buildImage, with concurrent same-tag callers coalesced onto one build.
 * A joining caller does NOT receive `onEvent` progress (only the caller that
 * actually started the build does) — it just awaits the same outcome.
 */
export function buildImageCoalesced(
  repoPath: string,
  dockerfile: string,
  tag: string,
  onEvent: (event: { line?: string; error?: string; status?: string }) => void,
): Promise<void> {
  const running = inFlightBuilds.get(tag);
  if (running) return running;
  const work = buildImage(repoPath, dockerfile, tag, onEvent).finally(() => {
    inFlightBuilds.delete(tag);
  });
  inFlightBuilds.set(tag, work);
  return work;
}

/**
 * Guarantee `cfg.bosImage` exists before anything tries to create a container
 * from it, building it from the deployment's source checkout if it doesn't.
 *
 * Without this, a freshly created user's first login died at
 * `docker.createContainer` with the daemon's "No such image: <tag>" — the
 * image is a deployment-wide prerequisite that nothing established
 * automatically, so an operator had to notice the failure and press "Build
 * image" in the admin portal by hand before ANY user could log in. Creating a
 * user in the admin portal and logging in as them is a complete, self-
 * contained flow; it must not depend on that out-of-band step.
 *
 * Called from createBosContainer, the single place `cfg.bosImage` is ever
 * used, so every path that makes a container is covered by construction:
 * first provision, re-provision, and stale-container self-heal alike.
 */
export async function ensureBosImage(
  username: string,
  cfg: Config,
  onProgress?: (msg: string) => void,
): Promise<void> {
  if (await imageExists(cfg.bosImage)) return;

  const report = (msg: string): void => {
    logStore.append(username, `[image] ${msg}`);
    onProgress?.(msg);
  };

  // A build already running for this tag (e.g. two users logging in for the
  // first time at once, or an admin build racing a login) is joined rather
  // than duplicated — but only the starter streams progress, so say which
  // case this is instead of looking stalled.
  const joining = isBuildInProgress();
  report(
    joining
      ? `Image ${cfg.bosImage} is missing and a build is already running — waiting for it to finish…`
      : `Image ${cfg.bosImage} not found — building it from ${cfg.bosRepoPath} now (this takes several minutes)…`,
  );

  // Only build lines worth reading are surfaced: Docker emits a torrent of
  // layer chatter, and every line here also becomes a provisionLog update.
  let lastStep = "";
  try {
    await buildImageCoalesced(cfg.bosRepoPath, "Dockerfile", cfg.bosImage, (event) => {
      if (event.error) {
        report(`build error: ${event.error}`);
        return;
      }
      const line = event.line?.trim();
      if (!line) return;
      const step = /^(Step\s+\d+\/\d+)/.exec(line)?.[1];
      if (step && step !== lastStep) {
        lastStep = step;
        report(`building ${cfg.bosImage} — ${line}`);
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    report(`build of ${cfg.bosImage} FAILED: ${msg}`);
    throw new Error(
      `Image "${cfg.bosImage}" is missing and could not be built automatically from ${cfg.bosRepoPath}: ${msg}`,
      { cause: err },
    );
  }

  // Trust the daemon, not the build's exit status: a build can report success
  // while tagging something other than what we asked for (e.g. a changed
  // bosImage that the Dockerfile does not produce), and failing here with a
  // clear message beats failing at createContainer with "No such image".
  if (!(await imageExists(cfg.bosImage))) {
    const msg = `Build of "${cfg.bosImage}" reported success but the tag still does not exist`;
    report(msg);
    throw new Error(msg);
  }
  report(`Image ${cfg.bosImage} is ready.`);
}

export async function buildImage(
  repoPath: string,
  dockerfile: string,
  tag: string,
  onEvent: (event: { line?: string; error?: string; status?: string }) => void,
): Promise<void> {
  const path = await import("path");
  const os = await import("os");
  const fs = await import("fs");
  const tarFs = await import("tar-fs");
  const { pipeline } = await import("stream/promises");

  // Pack the build context to a temp FILE first, rather than streaming tar-fs
  // straight to the daemon. This is the key robustness fix: if packing errors
  // (e.g. a special file), pipeline() rejects here — before any daemon
  // interaction — so we never send a truncated stream that the daemon reports
  // as the cryptic "Error in input stream". The daemon then always receives a
  // complete, valid tar.
  const tmpTar = path.join(os.tmpdir(), `bos-build-${Date.now()}-${Math.random().toString(36).slice(2)}.tar`);

  try {
    const tarStream = tarFs.default.pack(repoPath, {
      strict: false, // skip unsupported file types instead of aborting
      ignore: (fullPath: string) => {
        const rel = path.relative(repoPath, fullPath);
        const segments = rel.split(path.sep);
        if (segments.some((seg) => BUILD_IGNORE_DIRS.has(seg))) return true;
        if (BUILD_IGNORE_FILES.has(path.basename(fullPath))) return true;
        return false;
      },
    });

    try {
      await pipeline(tarStream, fs.createWriteStream(tmpTar));
    } catch (err) {
      console.error("[bastion] build context packing failed:", err);
      onEvent({ error: `Failed to pack build context: ${String(err)}` });
      throw err;
    }

    await new Promise<void>((resolve, reject) => {
      let daemonError: string | null = null;

      docker.buildImage(fs.createReadStream(tmpTar), { t: tag, dockerfile })
        .then((buildStream) => {
          docker.modem.followProgress(
            buildStream,
            (err: Error | null) => {
              if (err) { console.error("[bastion] build stream error:", err); reject(err); }
              else if (daemonError) { reject(new Error(daemonError)); }
              else resolve();
            },
            (event: { stream?: string; error?: string; errorDetail?: { message?: string } }) => {
              if (event.error || event.errorDetail?.message) {
                const msg = event.errorDetail?.message ?? event.error ?? "build error";
                daemonError = msg;
                console.error("[bastion] build error event:", msg);
                onEvent({ error: msg });
              } else if (event.stream) {
                const line = event.stream.replace(/\n$/, "");
                if (line) onEvent({ line });
              }
            },
          );
        })
        .catch((err: Error) => { console.error("[bastion] buildImage failed:", err); reject(err); });
    });
  } finally {
    fs.promises.unlink(tmpTar).catch(() => { /* temp file may not exist */ });
  }
}

/** Fetch the recent stdout/stderr from a user's container (for diagnostics). */
export async function getContainerLogs(username: string, tailLines = 60): Promise<string> {
  try {
    const c = docker.getContainer(containerName(username));
    const buf = await c.logs({ stdout: true, stderr: true, tail: tailLines, timestamps: false });
    // Strip Docker's 8-byte multiplexing headers and non-printable bytes.
    return buf.toString("utf8").replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "").trim();
  } catch {
    return "";
  }
}

// ── Real-state probes (System Monitor / health tracking) ──────────────────────
//
// "Container is running" is NOT the same as "BOS is serving": the Supervisor is
// PID 1 inside the container, so it survives the death of the base Next.js
// server. Everything below exists to tell those two states apart, and to expose
// the metrics that actually diagnose failures (memory headroom, OOM kills,
// restart counts) rather than just liveness.

export interface SupervisorHealth {
  ok: boolean;
  serving: boolean;
  base: {
    state: string; port: number; branch: string | null; commit: string | null;
    dev: boolean; reused: boolean; owned: boolean;
    pid: number | null; procAlive: boolean; buildError: string | null;
  } | null;
  supervision: {
    restarts: number; consecutiveFailures: number; givenUp: boolean;
    lastRestartAt: number | null;
    lastExit: { code: number | null; signal: string | null; at: number; expected: boolean; oomSuspected: boolean } | null;
  };
  previews: Array<{ branch: string; port: number; state: string; procAlive: boolean }>;
  supervisor: { pid: number; uptimeSeconds: number; rssBytes: number; heapUsedBytes: number };
  baseBranch: string;
}

/** Ask the container's Supervisor for the truth about what it is serving. */
export function fetchSupervisorHealth(username: string, cfg: Config, timeoutMs = 5000): Promise<SupervisorHealth | null> {
  return new Promise((resolve) => {
    const req = http.get(
      `${containerOrigin(username)}/__supervisor/health`,
      { timeout: timeoutMs, headers: { [PROOF_HEADER]: proofFor(username, cfg) } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode !== 200) { resolve(null); return; }
          try { resolve(JSON.parse(body) as SupervisorHealth); } catch { resolve(null); }
        });
      },
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

export interface ContainerRuntime {
  id: string;
  status: string;
  running: boolean;
  /** Docker HEALTHCHECK verdict: starting | healthy | unhealthy | none. */
  health: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  oomKilled: boolean;
  restartCount: number;
  /** 0 / null means "no limit" — the container may consume the whole host. */
  memoryLimitBytes: number | null;
}

export async function getContainerRuntime(username: string): Promise<ContainerRuntime | null> {
  const info = await inspectContainer(containerName(username));
  if (!info) return null;
  return {
    id: info.Id.slice(0, 12),
    status: info.State.Status,
    running: info.State.Running,
    health: info.State.Health?.Status ?? "none",
    startedAt: info.State.StartedAt ?? null,
    finishedAt: info.State.FinishedAt ?? null,
    exitCode: typeof info.State.ExitCode === "number" ? info.State.ExitCode : null,
    oomKilled: !!info.State.OOMKilled,
    restartCount: info.RestartCount ?? 0,
    memoryLimitBytes: info.HostConfig?.Memory ? info.HostConfig.Memory : null,
  };
}

export interface ContainerUsage {
  memUsageBytes: number | null;
  memLimitBytes: number | null;
  cpuPercent: number | null;
}

/** One-shot resource sample (the same numbers `docker stats` shows). */
export async function getContainerUsage(username: string): Promise<ContainerUsage> {
  const empty: ContainerUsage = { memUsageBytes: null, memLimitBytes: null, cpuPercent: null };
  try {
    const c = docker.getContainer(containerName(username));
    const raw = (await c.stats({ stream: false })) as unknown as {
      memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
      cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
      precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
    };
    // Docker's own `docker stats` subtracts inactive_file from usage; match it so
    // the number the admin sees here equals the number on the CLI.
    const usage = raw.memory_stats?.usage ?? null;
    const inactive = raw.memory_stats?.stats?.inactive_file ?? 0;
    const memUsageBytes = usage != null ? Math.max(0, usage - inactive) : null;

    const cpuDelta = (raw.cpu_stats?.cpu_usage?.total_usage ?? 0) - (raw.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const sysDelta = (raw.cpu_stats?.system_cpu_usage ?? 0) - (raw.precpu_stats?.system_cpu_usage ?? 0);
    const cpus = raw.cpu_stats?.online_cpus ?? 1;
    const cpuPercent = sysDelta > 0 && cpuDelta >= 0 ? (cpuDelta / sysDelta) * cpus * 100 : null;

    return { memUsageBytes, memLimitBytes: raw.memory_stats?.limit ?? null, cpuPercent };
  } catch {
    return empty;
  }
}

/**
 * Read the container's cgroup memory counters. `oom_kill` is the counter that
 * proves the kernel reaped a process inside the container, and `oom`/`max`
 * staying at 0 while `oom_kill` is non-zero proves it was the HOST running out
 * rather than the container hitting its own limit — the exact distinction that
 * diagnosed the 2026-07-29 outage. Best-effort: returns nulls if unreadable.
 */
export async function getCgroupMemoryEvents(username: string): Promise<{ oomKill: number | null; oom: number | null; peakBytes: number | null; maxBytes: string | null }> {
  const empty = { oomKill: null, oom: null, peakBytes: null, maxBytes: null };
  try {
    const c = docker.getContainer(containerName(username));
    const exec = await c.exec({
      Cmd: ["sh", "-c", "cat /sys/fs/cgroup/memory.events 2>/dev/null; echo ---; cat /sys/fs/cgroup/memory.peak 2>/dev/null; echo ---; cat /sys/fs/cgroup/memory.max 2>/dev/null"],
      AttachStdout: true, AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const out = await new Promise<string>((resolve) => {
      let buf = "";
      stream.on("data", (chunk: Buffer) => { buf += chunk.toString("utf8"); });
      stream.on("end", () => resolve(buf));
      stream.on("error", () => resolve(buf));
      setTimeout(() => resolve(buf), 4000);
    });
    // Strip Docker's 8-byte stream-multiplexing frame headers.
    const text = out.replace(/[^\x09\x0a\x0d\x20-\x7e]/g, "");
    const [eventsPart = "", peakPart = "", maxPart = ""] = text.split("---");
    const num = (re: RegExp): number | null => {
      const m = re.exec(eventsPart);
      return m ? Number(m[1]) : null;
    };
    const peak = /(\d{3,})/.exec(peakPart);
    const max = /(max|\d{3,})/.exec(maxPart);
    return {
      oomKill: num(/oom_kill\s+(\d+)/),
      oom: num(/oom\s+(\d+)/),
      peakBytes: peak ? Number(peak[1]) : null,
      maxBytes: max ? max[1] : null,
    };
  } catch {
    return empty;
  }
}

export interface HostInfo {
  memTotalBytes: number | null;
  ncpu: number | null;
  dockerVersion: string | null;
  containersRunning: number | null;
  containersStopped: number | null;
}

export async function getHostInfo(): Promise<HostInfo> {
  try {
    const info = (await docker.info()) as {
      MemTotal?: number; NCPU?: number; ServerVersion?: string;
      ContainersRunning?: number; ContainersStopped?: number;
    };
    return {
      memTotalBytes: info.MemTotal ?? null,
      ncpu: info.NCPU ?? null,
      dockerVersion: info.ServerVersion ?? null,
      containersRunning: info.ContainersRunning ?? null,
      containersStopped: info.ContainersStopped ?? null,
    };
  } catch {
    return { memTotalBytes: null, ncpu: null, dockerVersion: null, containersRunning: null, containersStopped: null };
  }
}

export async function waitForHealthy(username: string, cfg: Config, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const hostname = containerName(username);

  while (Date.now() < deadline) {
    const ok = await probe(username, cfg);
    if (ok) return;

    // Fail fast if the container has died instead of polling a dead container
    // for the full timeout (the "provisioning… with no feedback" symptom).
    // Not knowing is not dying: keep polling to the deadline, and say why.
    const info = await inspectContainer(hostname).catch((err: unknown) => {
      console.error(`[bastion] [${username}] could not inspect ${hostname} while waiting for it to become healthy:`, err);
      return null;
    });
    if (info && !info.State.Running && !info.State.Restarting &&
        info.State.Status !== "created") {
      const logs = await getContainerLogs(username, 60);
      // Full logs go to server console only — the thrown message stays short.
      console.error(
        `[bastion] [${username}] Container exited during startup ` +
        `(status=${info.State.Status}, exitCode=${info.State.ExitCode}).\n` +
        `Recent container logs:\n${logs || "(no logs captured)"}`,
      );
      throw new Error(
        `Container exited during startup (status=${info.State.Status}, exitCode=${info.State.ExitCode}). ` +
        `See server logs for container output.`,
      );
    }

    await sleep(2000);
  }
  const logs = await getContainerLogs(username, 60);
  // Full logs go to server console only — the thrown message stays short.
  console.error(
    `[bastion] [${username}] Container did not become healthy within ${Math.round(timeoutMs / 1000)}s.\n` +
    `Recent container logs:\n${logs || "(no logs captured)"}`,
  );
  throw new Error(
    `Container did not become healthy within ${Math.round(timeoutMs / 1000)}s. ` +
    `See server logs for container output.`,
  );
}

function probe(username: string, cfg: Config): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      `${containerOrigin(username)}/api/health`,
      { timeout: 3000, headers: { [PROOF_HEADER]: proofFor(username, cfg) } },
      (res) => { resolve(res.statusCode === 200); },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => { req.destroy(); resolve(false); });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
