import "server-only";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { execFile, start, runOnServerExit, cancelRunOnServerExit, type ExecFileError } from "@/lib/process";
import { IntegrationAuthError } from "@/lib/integrations/errors";
import { orAbsent } from "@/os/path-exists";
import { hostPath, NoHostPathError } from "@/os/vfs";
import { PathEscapeError } from "@/os/path-jail";
import { readNamespace } from "@/lib/config/store";
import { stageSkillDir, stageSkillFiles } from "@/lib/agent/skills/store";
import { logger } from "@/lib/logging";
import { newlyDirtyPaths, type DirtyTree } from "./repo-dirt";
import { watchedTrees, type WatchedTree } from "./watched-trees";
import { behindBastion } from "./bastion";

const CONTAINER_LABEL = "bos.run-command=1";

// Sandboxed command execution for the assistant and sub-agents. Two backends:
//  - "docker": each (browser-session, agent) gets its own long-lived container
//    (kept alive across the session); commands run via `docker exec`. Real
//    isolation (namespaces + cgroups + image fs), non-root, workspace-only rw.
//  - "local": runs directly on the host — intended for when BOS itself already
//    runs inside a container. Gated behind the same `enabled` switch.
// A `bwrap` backend can slot in later behind the same interface.
//
// Safety: off by default; per-call GLOBAL max timeout AND an inter-output IDLE
// watchdog (kills a process that stops producing output); output buffer caps.

export const NAMESPACE = "run-command";

const DEFAULT_IDLE_SEC = 120;
const DEFAULT_MAX_SEC = 600;
const MAX_COLLECT_BYTES = 8 * 1024 * 1024;
const TRUNCATE_TO_BYTES = 16 * 1024;
// Reap a sandbox container 15 min after its last command ENDED — never while a
// command runs in it. Counted from the start, a command longer than this was
// SIGKILLed by the reaper's `docker rm -f` (exit 137, neither watchdog fired)
// whatever the configured timeouts said (tests/assistant/run-command-reaper.test.ts).
const CONTAINER_TTL_MS = 15 * 60_000;

const LOG_COMPONENT = "run-command";

export interface RunResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  backend: string;
  timedOut?: boolean;
  idleTimedOut?: boolean;
  /** Porcelain lines this command added to BOS's own checkout (local backend
   *  only). Present only when it actually dirtied the repo. */
  repoDirtied?: DirtyTree[];
}

export interface VfsMount {
  /** VFS path, e.g. "/workspace" or "/Documents" */
  vfsPath: string;
  /** Path inside the sandbox, e.g. "/workspace" or "/Documents" */
  containerPath: string;
  mode: "rw" | "ro";
  enabled: boolean;
}

/** The sandbox image docker/run-command/Dockerfile builds. Nothing publishes
 *  it, so it is never pulled: `docker run`'s default would fetch whatever
 *  anyone published under this name on Docker Hub, on any host that never
 *  built it (tests/assistant/run-command-image-pull.test.ts). */
export const DEFAULT_SANDBOX_IMAGE = "browseros/run-command:latest";
const BUILD_SANDBOX_IMAGE = `docker build -t ${DEFAULT_SANDBOX_IMAGE} docker/run-command`;

export const DEFAULT_MOUNTS: VfsMount[] = [
  { vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true },
  { vfsPath: "/Documents", containerPath: "/Documents", mode: "rw", enabled: true },
];

interface RcConfig {
  enabled: boolean;
  backend: "local" | "docker";
  dockerImage: string;
  vfsMounts: VfsMount[];
  network: boolean;
  idleTimeoutMs: number;
  maxTimeoutMs: number;
}

function positive(v: unknown, dflt: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function parseVfsMounts(raw: unknown): VfsMount[] {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_MOUNTS;
  const mounts: VfsMount[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.vfsPath === "string" &&
      typeof item.containerPath === "string" &&
      (item.mode === "rw" || item.mode === "ro") &&
      typeof item.enabled === "boolean"
    ) {
      mounts.push(item as VfsMount);
    }
  }
  return mounts.length > 0 ? mounts : DEFAULT_MOUNTS;
}

export async function loadRcConfig(): Promise<RcConfig> {
  const s = await readNamespace(NAMESPACE);
  // Behind Bastion, force the local backend — the user container IS the sandbox.
  const backend = behindBastion() ? "local" : (s.backend === "local" ? "local" : "docker");
  return {
    enabled: s.enabled === true,
    backend,
    dockerImage: typeof s.dockerImage === "string" && s.dockerImage.trim() ? s.dockerImage.trim() : DEFAULT_SANDBOX_IMAGE,
    vfsMounts: parseVfsMounts(s.vfsMounts),
    network: s.network === true,
    idleTimeoutMs: positive(s.idleTimeoutSec, DEFAULT_IDLE_SEC) * 1000,
    maxTimeoutMs: positive(s.maxTimeoutSec, DEFAULT_MAX_SEC) * 1000,
  };
}

/**
 * The uid:gid the run_command sandbox container runs as, matching THIS
 * process's own live uid/gid — which, inside the browseros container, is the
 * "user" account docker-entrypoint.sh creates from CONTAINER_UID/CONTAINER_GID
 * (the host user's ids). Passed as a numeric --user, so no matching account
 * needs to exist inside the sandbox image itself.
 */
function sandboxUser(): string {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  return `${uid}:${gid}`;
}

function truncateTail(buf: Buffer): string {
  if (buf.length <= TRUNCATE_TO_BYTES) return buf.toString("utf8");
  return "\n[truncated]\n" + buf.subarray(buf.length - TRUNCATE_TO_BYTES).toString("utf8");
}

function safeKey(sessionKey: string): string {
  return createHash("sha1").update(sessionKey).digest("hex").slice(0, 16);
}

/**
 * Hand the Google Workspace CLI (`gws`) the account BOS is already connected to.
 *
 * `gws` reads GOOGLE_WORKSPACE_CLI_TOKEN ahead of every other auth source
 * precisely so a host tool can mint the token, so this needs no second OAuth
 * flow and no consent of its own. The token is minted per invocation and
 * refreshed by getValidToken() when it is within 60 s of expiring — deliberately
 * NOT `gws auth import`, which would write the refresh token and client secret in
 * plaintext to ~/.config/gws/credentials.json and undo BOS's encryption at rest.
 *
 * The grant is whatever the gsuite integration asked for (Gmail, Calendar,
 * Contacts, Photos, partial Drive), so `gws sheets|docs|admin …` will get a 403
 * until those scopes are added to the integration manifest and re-consented.
 *
 * Absent or unusable credentials yield no variable at all, so `gws` falls back to
 * its own auth and says "not authenticated" instead of failing on a bad token.
 */
async function googleWorkspaceCliEnv(): Promise<Record<string, string>> {
  try {
    const { getOAuthManager } = await import("@/lib/integrations/oauth/manager");
    const token = await getOAuthManager().getValidToken("gsuite");
    return token ? { GOOGLE_WORKSPACE_CLI_TOKEN: token } : {};
  } catch (err) {
    // Not connected, no refresh_token, refresh rejected: the integration's own
    // "no token" answers, recorded on the integration by the manager itself.
    if (err instanceof IntegrationAuthError) return {};
    // Anything else is a failure — contained, because a broken token must not
    // block run_command, which then runs with gws's own auth. Logged with its
    // cause.
    logger().warn(LOG_COMPONENT, "the Google Workspace token could not be read; gws runs without it", { error: (err as Error).message });
    return {};
  }
}

// Start a child through the process helper, merging stdout+stderr, enforcing an
// idle (inter-output) watchdog AND a global max timeout, with output buffer
// caps. Resolves for every outcome: a child that could not run, or whose helper
// died under it, is a failed result whose output says why.
function runChild(
  prog: string,
  args: string[],
  o: { cwd?: string; idleMs: number; maxMs: number; backend: string; env?: Record<string, string> },
): Promise<RunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = start(prog, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdin: "ignore" });

    let buf = Buffer.alloc(0);
    let timedOut = false;
    let idleTimedOut = false;
    let failure: Error | undefined;

    const finish = (exitCode: number | null) => {
      clearTimeout(maxTimer);
      clearTimeout(idleTimer);
      const output = truncateTail(buf);
      resolve({
        ok: exitCode === 0 && !timedOut && !idleTimedOut && !failure,
        exitCode,
        output: failure ? `${output}${output ? "\n" : ""}[the command could not run: ${failure.message}]` : output,
        durationMs: Date.now() - startedAt,
        backend: o.backend,
        timedOut,
        idleTimedOut,
      });
    };

    let idleTimer = setTimeout(() => {
      idleTimedOut = true;
      child.kill("SIGKILL");
    }, o.idleMs);

    const maxTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, o.maxMs);

    const onData = (chunk: Buffer) => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        child.kill("SIGKILL");
      }, o.idleMs);
      if (buf.length < MAX_COLLECT_BYTES) {
        buf = Buffer.concat([buf, chunk]);
      }
    };

    child.stdout.on("data", onData);
    child.stderr?.on("data", onData);
    // 'error' is always followed by 'close' (Node's order, kept by the helper).
    child.on("error", (err) => {
      failure = err;
    });
    child.on("close", (code) => finish(code));
  });
}

// ── Global container registry (survives hot-reloads via globalThis) ──────────
/** A session's sandbox container: when its last command ended (or it was
 *  created), and how many commands run in it now. */
/** `mounts`: the extra mounts the container was created with — part of its
 *  identity, so a session whose work moved to another Project gets a sandbox
 *  with THAT Project, never the last one's (079). */
type Sandbox = { name: string; lastUsed: number; inUse: number; mounts?: string };

/** A directory outside the Files mounts a run needs in its sandbox (079: the
 *  work's `{project-root}`), mounted at its own absolute path. */
export interface ExtraMount {
  path: string;
  mode: "rw" | "ro";
}

const mountsKey = (extra: ExtraMount[]) => extra.map((m) => `${m.path}:${m.mode}`).sort().join("|");
declare global {
  var __bosRcContainers: Map<string, Sandbox> | undefined;
  var __bosRcReaper: ReturnType<typeof setInterval> | undefined;
  var __bosRcCreating: Map<string, Promise<Sandbox>> | undefined;
  var __bosRcReaping: Map<string, Promise<void>> | undefined;
  var __bosRcSymlinkSync: Promise<string[]> | undefined;
}
const g = globalThis as typeof globalThis & {
  __bosRcContainers?: Map<string, Sandbox>;
  __bosRcReaper?: ReturnType<typeof setInterval>;
  __bosRcCreating?: Map<string, Promise<Sandbox>>;
  __bosRcReaping?: Map<string, Promise<void>>;
  __bosRcSymlinkSync?: Promise<string[]>;
};
if (!g.__bosRcContainers) g.__bosRcContainers = new Map();
const containers = g.__bosRcContainers;
// The reaper's removals in flight, keyed by sessionKey. It drops a container
// from the registry before its `docker rm -f` has finished, so a command
// arriving meanwhile must wait for that removal: its own `docker rm -f` of the
// same name is refused ("removal of container … is already in progress").
if (!g.__bosRcReaping) g.__bosRcReaping = new Map();
const reaping = g.__bosRcReaping;
// In-flight container creations, keyed by sessionKey. Needed once tool calls
// can run concurrently (agent-loop's parallel batching): two overlapping
// runCommand() calls for the same session would otherwise both miss the
// registry, both `docker rm -f` the same name, and both `docker run --name
// <same>` — the second failing outright, or worse, one tearing down the
// container the other just created and is about to exec into.
if (!g.__bosRcCreating) g.__bosRcCreating = new Map();
const creating = g.__bosRcCreating;

function containerName(sessionKey: string): string {
  return "bos-rc-" + safeKey(sessionKey);
}

/** The exit command that removes a container when BOS's server goes away,
 *  however it goes (spec 058 §3.5). Registered once the container exists;
 *  cancelled by whatever removes it first. */
function exitKey(name: string): string {
  return `run-command:${name}`;
}

/** Why docker cannot be used, or undefined when it can. No docker CLI
 *  (ENOENT) and docker's own refusal (a non-zero exit — most often "Cannot
 *  connect to the Docker daemon") are answers for the user, named; anything
 *  else is a failure and propagates. */
async function dockerUnavailable(): Promise<string | undefined> {
  try {
    await execFile("docker", ["version", "--format", "{{.Server.Version}}"]);
    return undefined;
  } catch (err) {
    const e = err as ExecFileError;
    if (e.code === "ENOENT") return "the docker CLI is not installed on the host";
    if (typeof e.code === "number") return `docker is not usable: ${String(e.stderr).trim() || e.message}`;
    throw err;
  }
}

/** docker's own "no such container", from a failed `inspect` or `rm`. */
function noSuchContainer(err: unknown): boolean {
  const e = err as ExecFileError;
  return typeof e.code === "number" && /No such (object|container)/i.test(String(e.stderr));
}

async function isRunning(name: string): Promise<boolean> {
  try {
    const { stdout } = await execFile("docker", ["inspect", "-f", "{{.State.Running}}", name]);
    return stdout.trim() === "true";
  } catch (err) {
    if (noSuchContainer(err)) return false;
    throw err;
  }
}

async function reapIdleContainers(now: number): Promise<void> {
  for (const [key, c] of containers) {
    if (c.inUse > 0 || now - c.lastUsed <= CONTAINER_TTL_MS) continue;
    containers.delete(key);
    const removal = removeIdleContainer(c.name).finally(() => reaping.delete(key));
    reaping.set(key, removal);
    await removal;
  }
}

async function removeIdleContainer(name: string): Promise<void> {
  try {
    await execFile("docker", ["rm", "-f", name]);
    cancelRunOnServerExit(exitKey(name));
  } catch (err) {
    if (noSuchContainer(err)) {
      cancelRunOnServerExit(exitKey(name));
      return;
    }
    // Contained: the reaper is a timer with no caller to tell. The exit
    // command stays registered, so the container still goes with the server;
    // the next command for the session removes it or fails naming why.
    logger().warn(LOG_COMPONENT, "an idle sandbox container could not be removed", { container: name, error: (err as Error).message });
  }
}

export const _reapIdleContainersForTests = reapIdleContainers;

function scheduleReaper(): void {
  if (g.__bosRcReaper) return;
  g.__bosRcReaper = setInterval(() => void reapIdleContainers(Date.now()), 60_000);
  g.__bosRcReaper.unref?.();
}

/**
 * Get (or create) this session's sandbox container, at most once at a time.
 *
 * Concurrent callers for the same session share a single in-flight creation
 * rather than each racing to build their own; callers for DIFFERENT sessions
 * still proceed in parallel, since each owns a distinct container name.
 */
async function ensureContainer(cfg: RcConfig, sessionKey: string, extra: ExtraMount[] = []): Promise<Sandbox> {
  const pending = creating.get(sessionKey);
  if (pending) return pending;
  const attempt = createContainer(cfg, sessionKey, extra).finally(() => creating.delete(sessionKey));
  creating.set(sessionKey, attempt);
  return attempt;
}

async function createContainer(cfg: RcConfig, sessionKey: string, extra: ExtraMount[]): Promise<Sandbox> {
  await reaping.get(sessionKey);
  const name = containerName(sessionKey);
  const existing = containers.get(sessionKey);
  const wanted = mountsKey(extra);
  if (existing && (existing.mounts ?? "") !== wanted && existing.inUse > 0) {
    throw new Error("a command is still running in this conversation's sandbox for other work; retry when it finishes");
  }
  if (existing && (existing.mounts ?? "") === wanted && (await isRunning(name))) {
    // An entry from before `inUse` existed survives a hot reload in globalThis.
    existing.inUse ??= 0;
    existing.lastUsed = Date.now();
    return existing;
  }
  containers.delete(sessionKey);
  // Clear any stale container of this name; "no such container" is the
  // ordinary answer, anything else fails the creation.
  try {
    await execFile("docker", ["rm", "-f", name]);
  } catch (err) {
    if (!noSuchContainer(err)) throw err;
  }
  cancelRunOnServerExit(exitKey(name));

  // Build volume flags from enabled mounts; ensure each VFS dir exists on the host.
  const volumeArgs: string[] = [];
  for (const mount of cfg.vfsMounts.filter((m) => m.enabled)) {
    const hp = await mountHostPath(mount);
    await fs.mkdir(hp, { recursive: true });
    volumeArgs.push("-v", `${hp}:${mount.containerPath}:${mount.mode}`);
  }
  for (const m of extra) volumeArgs.push("-v", `${m.path}:${m.path}:${m.mode}`);

  const args = [
    "run", "-d", "--name", name,
    "--label", CONTAINER_LABEL,
    "--workdir", "/workspace",
    "--user", sandboxUser(),
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", "512",
    "--memory", "2g",
    "--tmpfs", "/tmp:rw,exec,size=512m",
    ...(cfg.network ? [] : ["--network", "none"]),
    ...(cfg.dockerImage === DEFAULT_SANDBOX_IMAGE ? ["--pull", "never"] : []),
    ...volumeArgs,
    cfg.dockerImage,
    "sleep", "infinity",
  ];
  try {
    await execFile("docker", args);
  } catch (err) {
    const e = err as ExecFileError;
    if (cfg.dockerImage === DEFAULT_SANDBOX_IMAGE && typeof e.code === "number" && /No such image/i.test(String(e.stderr))) {
      throw new Error(`the sandbox image ${DEFAULT_SANDBOX_IMAGE} is not built on this host — build it with \`${BUILD_SANDBOX_IMAGE}\` (it is never pulled)`, { cause: err });
    }
    throw err;
  }
  runOnServerExit(exitKey(name), "docker", ["rm", "-f", name]);
  const sandbox: Sandbox = { name, lastUsed: Date.now(), inUse: 0, mounts: wanted };
  containers.set(sessionKey, sandbox);
  scheduleReaper();
  return sandbox;
}

/** A Command Execution mount whose Files path cannot be given to a command:
 *  it has no folder on disk (a VFS mount serves it — NoHostPathError) or its
 *  real location leaves the VFS (PathEscapeError). */
class MountNotBindable extends Error {
  constructor(mount: VfsMount, cause: Error) {
    super(`the Files mount ${mount.vfsPath} → ${mount.containerPath} cannot be given to a command (${cause.message}); uncheck it in Settings → Command Execution`, { cause });
    this.name = "MountNotBindable";
  }
}

/** The host path a mount binds or links — refused, naming the mount, when
 *  its Files path has none. */
async function mountHostPath(mount: VfsMount): Promise<string> {
  try {
    return await hostPath(mount.vfsPath);
  } catch (err) {
    if (err instanceof NoHostPathError || err instanceof PathEscapeError) throw new MountNotBindable(mount, err);
    throw err;
  }
}

/**
 * Sync VFS mount symlinks for the local backend.
 * Uses `sudo /usr/local/bin/bos-vfs-link` (narrow sudoers entry) so the
 * non-root bos process can create/remove symlinks at absolute paths.
 * A link that could not be made does not stop the command, but it is invisible
 * to it — so each failure is returned, with its cause, for the command's
 * result to carry.
 */
async function syncLocalSymlinks(mounts: VfsMount[]): Promise<string[]> {
  // Coalesce concurrent syncs: the mount set is process-global config, so two
  // overlapping runCommand() calls would otherwise both shell out to the same
  // `bos-vfs-link add/remove` for the same paths. Sharing one in-flight pass
  // keeps that to a single sudo round-trip per burst.
  const pending = g.__bosRcSymlinkSync;
  if (pending) return pending;
  const attempt = syncLocalSymlinksOnce(mounts).finally(() => {
    g.__bosRcSymlinkSync = undefined;
  });
  g.__bosRcSymlinkSync = attempt;
  return attempt;
}

async function syncLocalSymlinksOnce(mounts: VfsMount[]): Promise<string[]> {
  const problems: string[] = [];
  const vfsLink = async (args: string[], what: string) => {
    try {
      await execFile("sudo", ["/usr/local/bin/bos-vfs-link", ...args]);
    } catch (err) {
      const e = err as ExecFileError;
      problems.push(`${what}: ${String(e.stderr ?? "").trim() || e.message}`);
    }
  };
  for (const mount of mounts) {
    const link = mount.containerPath;
    if (mount.enabled) {
      let target: string;
      try {
        target = await mountHostPath(mount);
      } catch (err) {
        // A Files path with no folder on disk behind it (or one escaping the
        // VFS) cannot be linked: reported in the command's output, like any
        // other link that could not be made — never a stub linked in its place.
        if (err instanceof MountNotBindable) {
          problems.push(`${link} was not linked: ${err.message}`);
          continue;
        }
        throw err;
      }
      await fs.mkdir(target, { recursive: true });
      // Only call sudo if the symlink doesn't already point to the right place.
      if ((await currentLinkTarget(link)) !== target) await vfsLink(["add", link, target], `${link} was not linked to ${mount.vfsPath}`);
    } else {
      const st = await orAbsent(fs.lstat(link));
      if (st?.isSymbolicLink()) await vfsLink(["remove", link], `${link} was not unlinked`);
    }
  }
  return problems;
}

/** Where `link` points; undefined when nothing is there (ENOENT) or it is not
 *  a symlink (EINVAL). Any other failure propagates. */
async function currentLinkTarget(link: string): Promise<string | undefined> {
  try {
    return await orAbsent(fs.readlink(link));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EINVAL") return undefined;
    throw err;
  }
}

/** Run one command in the (session, agent) sandbox. The command's own failure
 *  — including one it could not even start — is a result; a sandbox that could
 *  not be prepared throws.
 *
 *  If `skill` is given, that skill's bundled files are staged into the workspace
 *  (CWD) first, so a SKILL.md command like `python scripts/office/unpack.py`
 *  resolves against the workspace root exactly as the skill's docs assume. */
export async function runCommand(opts: {
  command: string;
  sessionKey: string;
  timeoutMs?: number;
  skill?: string;
  /** The skill's directory, already resolved for the run (073): a method's
   *  skill lives in its pack, not in the library `skill` is looked up in. */
  skillDir?: string;
  /** Directories the run needs beyond the Files mounts (079). Docker mounts
   *  them at their own path with the given mode; the local backend runs on the
   *  host's paths, where they already are. */
  extraMounts?: ExtraMount[];
}): Promise<RunResult> {
  const cfg = await loadRcConfig();
  if (!cfg.enabled) {
    return { ok: false, exitCode: null, output: "run_command is disabled. Enable it in Settings → Command Execution.", durationMs: 0, backend: "none" };
  }
  const maxMs = Math.min(positive(opts.timeoutMs, cfg.maxTimeoutMs), cfg.maxTimeoutMs);
  // Non-login, non-interactive shell so the child inherits process.env as-is.
  // Login shells (-l) source /etc/profile which typically resets PATH to the
  // system default, losing the virtualenv at /opt/venv/bin set by the Docker
  // ENV directive. The Docker ENV already provides the correct runtime
  // environment; profile scripts are not needed.
  const [prog, ...args] = ["bash", "-c", opts.command];

  // Resolve workspace: the mount whose containerPath is "/workspace".
  // Files the agent writes and command outputs show up in the Files app because
  // the workspace vfsPath is VFS-backed.
  const workspaceMount = cfg.vfsMounts.find((m) => m.containerPath === "/workspace" && m.enabled);
  const workspaceVfsPath = workspaceMount?.vfsPath ?? "/workspace";
  const workspaceHost = await hostPath(workspaceVfsPath);
  await fs.mkdir(workspaceHost, { recursive: true });

  if (opts.skillDir) {
    await stageSkillDir(opts.skillDir, workspaceHost);
  } else if (opts.skill) {
    const staged = await stageSkillFiles(opts.skill, workspaceHost);
    if (!staged) {
      return { ok: false, exitCode: null, output: `No skill "${opts.skill}" to stage into the workspace.`, durationMs: 0, backend: cfg.backend };
    }
  }

  if (cfg.backend === "docker") {
    const unavailable = await dockerUnavailable();
    if (unavailable) {
      return { ok: false, exitCode: null, output: `Docker backend selected but ${unavailable}.`, durationMs: 0, backend: "docker" };
    }
    let sandbox: Sandbox;
    try {
      sandbox = await ensureContainer(cfg, opts.sessionKey, opts.extraMounts ?? []);
    } catch (err) {
      return { ok: false, exitCode: null, output: `Failed to start sandbox container: ${(err as Error).message}`, durationMs: 0, backend: "docker" };
    }
    // Taken in the same turn as ensureContainer's answer, whose lastUsed is
    // fresh, so the reaper cannot have chosen this container in between.
    sandbox.inUse++;
    // No Google token here on purpose: `gws` is installed in the BOS user image,
    // not in the run-command sandbox image, and `docker exec -e VAR=<token>`
    // would put a live bearer token in argv where `ps` on the HOST can read it.
    // Production never takes this path anyway — in bastion mode the backend is
    // forced to "local" because the user container IS the sandbox.
    try {
      return await runChild("docker", ["exec", "-i", sandbox.name, prog, ...args], { idleMs: cfg.idleTimeoutMs, maxMs, backend: "docker" });
    } finally {
      sandbox.inUse--;
      sandbox.lastUsed = Date.now();
    }
  }

  // Local backend: sync VFS symlinks so absolute paths like /Documents resolve.
  const unlinked = await syncLocalSymlinks(cfg.vfsMounts);
  // The local backend has BOS's own git checkout writable (in bastion mode the
  // user container IS the sandbox), so a command can edit the live source by
  // accident — `cd /app && …` is all it takes, and one agent did exactly that.
  // Bracket the run with a status read and attribute the DELTA, so the agent
  // learns it on its next step instead of a human learning it at promote.
  const trees = await watchedTrees();
  const before = await treePorcelain(trees);
  const result = await runChild(prog, args, {
    cwd: workspaceHost,
    idleMs: cfg.idleTimeoutMs,
    maxMs,
    backend: "local",
    env: await googleWorkspaceCliEnv(),
  });
  const after = await treePorcelain(trees);
  if (unlinked.length > 0) result.output = `${unlinked.map((p) => `[${p}]`).join("\n")}\n${result.output}`;
  const dirtied: DirtyTree[] = [];
  for (const tree of trees) {
    // Only a tree read BOTH times can produce an attributable delta.
    if (!before.has(tree.root) || !after.has(tree.root)) continue;
    const lines = newlyDirtyPaths(before.get(tree.root) ?? "", after.get(tree.root) ?? "");
    if (lines.length) dirtied.push({ ...tree, lines });
  }
  return dirtied.length > 0 ? { ...result, repoDirtied: dirtied } : result;
}

/** `git status` for every watched tree, keyed by root. A tree that cannot be
 *  read is reported and OMITTED — never recorded as clean, which would silently
 *  attribute nothing to a command that may well have dirtied it. */
async function treePorcelain(trees: WatchedTree[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const tree of trees) {
    try {
      const { stdout } = await execFile("git", ["status", "--porcelain"], { cwd: tree.root });
      out.set(tree.root, stdout);
    } catch (err) {
      logger().warn(LOG_COMPONENT, "status check failed — a command's effect on this tree cannot be attributed", {
        tree: tree.root,
        error: (err as Error).message,
      });
    }
  }
  return out;
}
