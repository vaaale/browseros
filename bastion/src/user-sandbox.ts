import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import type { Readable } from "stream";
import type Dockerode from "dockerode";
import type { Config } from "./config";
import { volumeBaseHost } from "./config";
import { dockerClient, ensureBosImage, ensureUserNetwork, userNetworkName } from "./docker";
import type { GitOutput, GitRunner, GitRunOptions } from "./source-git";
import { refreshSourceMirror, sourceMirrorHostDir } from "./source-mirror";
import { containerOwner } from "./user-files";

// Where git runs on a user's checkout: never in the Bastion.
//
// The Bastion is root and holds the Docker socket — root on the host. A user's
// `src/` is the user's: BOS (and every agent it runs) can rewrite its
// `.git/config`, and git obeys it — core.fsmonitor, hooks, filter drivers,
// core.sshCommand, credential helpers, include.path, core.worktree. No set of
// `-c` overrides closes all of those, so git on a user's checkout does not
// run here at all (tests/bastion/user-git-sandbox.test.ts). It runs in a
// one-shot container of the user's own image that is no more than the user
// already has:
//
// - as the container's account (BOS_UID:BOS_GID), with the image's
//   entrypoint — root — replaced, every capability dropped and
//   no-new-privileges (the image's sudo rule for bos-vfs-link included);
// - with exactly two mounts: this user's `src/` at /app, and the Bastion's
//   read-only mirror of the deployment checkout at `cfg.bosRepoPath`, the URL
//   every checkout's `bos-default` remote names (./source-mirror);
// - on the users' network, as the user's own container is, to reach the
//   user's remotes.
//
// Whatever the checkout's config makes git run, it runs there, as the user,
// over files the user already owns. A container rather than `docker exec` into
// the user's own: an update stops that container first, and "Update source"
// exists to recover one that will not start.

/** Hard cap on a sandbox's life: its main process is `sleep`, and it is
 *  created AutoRemove, so one a crashed Bastion never removed goes by itself. */
const SANDBOX_LIFETIME_S = 2 * 60 * 60;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

export interface UserSandbox {
  /** git in the user's checkout (/app), as the container's account. */
  git: GitRunner;
  /** Any command in the user's checkout (/app), as the container's account. */
  run(argv: string[], opts?: GitRunOptions): Promise<GitOutput>;
}

/** Split Docker's multiplexed attach stream: 8-byte frames, byte 0 the stream
 *  (1 stdout, 2 stderr), bytes 4–7 the payload length, big-endian. */
export function demuxDockerStream(raw: Buffer): GitOutput {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let i = 0;
  while (i + 8 <= raw.length) {
    const kind = raw[i];
    const len = raw.readUInt32BE(i + 4);
    const payload = raw.subarray(i + 8, i + 8 + len);
    (kind === 2 ? err : out).push(payload);
    i += 8 + len;
  }
  if (i !== raw.length) throw new Error(`truncated Docker stream: ${raw.length - i} trailing byte(s)`);
  return { stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
}

function collect(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Run `fn` with a sandbox on `username`'s checkout; the sandbox is removed
 * afterwards, whatever `fn` did. `src/` must exist: Docker would create a
 * missing bind source itself, as root. `onProgress` hears about an image
 * build the sandbox has to wait for (ensureBosImage) — on a fresh deployment
 * the first provision's clone is what triggers it.
 */
export async function withUserSandbox<T>(
  username: string,
  cfg: Config,
  fn: (sandbox: UserSandbox) => Promise<T>,
  onProgress?: (msg: string) => void,
): Promise<T> {
  const srcInside = path.join(cfg.volumeBase, username, "src");
  if (!fs.existsSync(srcInside)) throw new Error(`${srcInside} does not exist — nothing to run git in`);

  await ensureBosImage(username, cfg, onProgress);
  await refreshSourceMirror(cfg);
  // The user's own network, like their container: a sandbox fetches remotes
  // (internet) but reaches no other user's container, nor bos-net's services.
  await ensureUserNetwork(username);

  const { uid, gid } = containerOwner(cfg);
  const user = `${uid}:${gid}`;
  const docker = dockerClient();
  const container = await docker.createContainer({
    // Never `bos-*`: every container named so is adopted as a user instance.
    name: `bastion-git-${username}-${randomBytes(4).toString("hex")}`,
    Image: cfg.bosImage,
    Entrypoint: ["sleep"],
    Cmd: [String(SANDBOX_LIFETIME_S)],
    User: user,
    WorkingDir: "/app",
    // HOME on the tmpfs: git's global config is the sandbox's own.
    Env: ["HOME=/tmp", "GIT_TERMINAL_PROMPT=0"],
    Labels: { "bos.bastion.sandbox": username },
    HostConfig: {
      NetworkMode: userNetworkName(username),
      Binds: [
        `${volumeBaseHost(cfg)}/${username}/src:/app`,
        `${sourceMirrorHostDir(cfg)}:${cfg.bosRepoPath}:ro`,
      ],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=256m" },
      AutoRemove: true,
      Init: true,
    },
  });

  const run = async (argv: string[], opts: GitRunOptions = {}): Promise<GitOutput> => {
    const exec = await container.exec({
      Cmd: argv,
      Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
      User: user,
      WorkingDir: "/app",
      AttachStdout: true,
      AttachStderr: true,
    });
    const stream = (await exec.start({ hijack: true, stdin: false })) as unknown as Readable;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Killing the sandbox kills the command; AutoRemove then removes it.
        container.kill().then(
          () => undefined,
          (killErr: unknown) => console.error(`[bastion] [${username}] could not kill the timed-out sandbox:`, killErr),
        );
        reject(new Error(`${argv.slice(0, 2).join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s in ${username}'s sandbox`));
      }, timeoutMs);
    });
    let raw: Buffer;
    try {
      raw = await Promise.race([collect(stream), timedOut]);
    } finally {
      clearTimeout(timer);
    }
    const { stdout, stderr } = demuxDockerStream(raw);
    // The stream ends as the command exits; the daemon may record the exit a
    // moment later.
    let info = await exec.inspect();
    for (let i = 0; info.Running && i < 50; i++) {
      await sleep(100);
      info = await exec.inspect();
    }
    if (info.Running || typeof info.ExitCode !== "number") {
      throw new Error(`${argv.slice(0, 2).join(" ")} in ${username}'s sandbox: the daemon reported no exit code`);
    }
    if (info.ExitCode !== 0) {
      throw Object.assign(new Error(`Command failed: ${argv.join(" ")}\n${stderr}`), {
        code: info.ExitCode,
        stdout,
        stderr,
      });
    }
    return { stdout, stderr };
  };

  try {
    await container.start();
    // The mirror is root's (it is the Bastion's), and git refuses a
    // repository another account owns unless told it is safe — in the
    // sandbox's own global config, since a local fetch's upload-pack does not
    // inherit `-c` settings.
    await run(["git", "config", "--global", "--add", "safe.directory", cfg.bosRepoPath]);
    return await fn({ git: (args, opts) => run(["git", ...args], opts), run });
  } finally {
    await removeSandbox(container, username);
  }
}

async function removeSandbox(container: Dockerode.Container, username: string): Promise<void> {
  try {
    await container.remove({ force: true });
  } catch (err) {
    // 404: AutoRemove got there first; 409: its removal is already under way.
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 409) return;
    // Contained, deliberately: the sandbox's work is done (or has already
    // failed with its own error), and a sandbox left behind removes itself
    // when its `sleep` ends — so this is logged with its cause, not thrown
    // over the outcome the caller needs.
    console.error(`[bastion] [${username}] could not remove the git sandbox ${container.id}:`, err);
  }
}
