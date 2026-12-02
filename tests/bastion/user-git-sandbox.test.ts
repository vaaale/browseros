// Nothing a user controls is executed by the Bastion — which is root on the
// host, since it holds the Docker socket.
//
//   npm run test:unit -- tests/bastion/user-git-sandbox.test.ts
//
// Reproduction (S2, a user runs commands as root on the host): the Bastion ran
// `git` itself, as root, inside the user's `src/` —
//
//   execFileAsync("git", ["-C", src, "status", "--porcelain"])        // source-git.ts
//   execFileAsync("git", [...credArgs, "-C", src, "fetch", …])        // provision.ts
//   execFileAsync("git", ["-C", src, "reset", "--hard", "FETCH_HEAD"])
//
// with `git config --global safe.directory '*'` baked into its image. `src/`
// is bind-mounted read-write into the user's container at /app and /bos/src,
// and git obeys that repository's own `.git/config`: core.fsmonitor, hooks,
// filter drivers, core.sshCommand, credential helpers, include.path,
// core.worktree… So `git config core.fsmonitor '<anything>'` from inside BOS
// (an agent's run_command is enough) and one click on "Update source" ran
// <anything> as root next to the Docker socket. A second way in:
// ensureCredentialHelper wrote and chmod'ed a script in the user's
// `data/.git-cred/` — following any symlink there — and git then ran it as root.
//
// The fix runs every git operation on a user's checkout inside a one-shot
// container of the user's own image, as the container's account, with only
// that user's src/ and a read-only mirror of the deployment checkout mounted.
// This test stands a fake Docker daemon in for the socket (the unit suite
// never reaches a real one); it EXECUTES each sandboxed command locally,
// mapping the container's mounts back to the host paths, with
// BOS_TEST_RUNNER=sandbox in its environment. A planted core.fsmonitor then
// writes which side ran it: "bastion" — the Bastion's own process — is the
// defect.

import { test, expect } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createCipheriv, randomBytes } from "node:crypto";
import { _setDockerForTests, userNetworkName } from "../../bastion/src/docker";
import { proofFor } from "../../bastion/src/bastion-proof";
import { initLogStore } from "../../bastion/src/log-store";
import { provisionUser, reprovisionUpdateSrc } from "../../bastion/src/provision";
import type { Config } from "../../bastion/src/config";

const USER = "alice";
const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;

let root: string;
let volumeBase: string;
let deploy: string; // the deployment's checkout (cfg.bosRepoPath)
let marker: string;
let cfg: Config;
let fake: FakeDocker;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
const srcDir = () => path.join(volumeBase, USER, "src");
const dataDir = () => path.join(volumeBase, USER, "data");

// ── A fake Docker daemon that runs a sandbox's execs on this machine ─────────

interface CreateSpec {
  name?: string;
  Image?: string;
  Entrypoint?: string[];
  Cmd?: string[];
  User?: string;
  WorkingDir?: string;
  Env?: string[];
  HostConfig?: {
    Binds?: string[];
    Mounts?: Array<{ Source?: string; Target?: string }>;
    CapDrop?: string[];
    SecurityOpt?: string[];
    Privileged?: boolean;
    NetworkMode?: string;
  };
}
interface ExecOpts { Cmd: string[]; Env?: string[]; User?: string; WorkingDir?: string }

function frame(type: 1 | 2, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

class FakeDocker {
  creates: CreateSpec[] = [];
  execs: Array<{ container: string; opts: ExecOpts }> = [];
  userContainerRunning = true;
  userContainerExists = true;
  private specs = new Map<string, CreateSpec>();
  private n = 0;

  getImage() {
    return { inspect: async () => ({}) };
  }
  getNetwork() {
    return { inspect: async () => ({ Id: "net" }), connect: async () => undefined };
  }
  getVolume() {
    return { inspect: async () => ({}), remove: async () => undefined };
  }
  async createNetwork() {
    return {};
  }
  async createContainer(spec: CreateSpec) {
    this.creates.push(spec);
    const id = `fake-${++this.n}`;
    this.specs.set(id, spec);
    if (spec.name) this.specs.set(spec.name, spec);
    if (spec.name === `bos-${USER}`) this.userContainerExists = true;
    return this.getContainer(id);
  }
  getContainer(nameOrId: string) {
    const notFound = async () => {
      throw Object.assign(new Error(`no such container: ${nameOrId}`), { statusCode: 404 });
    };
    // The Bastion's own container (its hostname is its id), which joins each
    // user's network (docker.ts, ensureUserNetwork).
    if (nameOrId === os.hostname()) {
      return { id: nameOrId, inspect: async () => ({ Id: nameOrId, Name: "/bastion", NetworkSettings: { Networks: {} } }) };
    }
    if (nameOrId === `bos-${USER}` || nameOrId === "bos-alice-id") {
      return {
        id: "bos-alice-id",
        inspect: async () => {
          if (!this.userContainerExists) return notFound();
          // A user container as the current Bastion creates it: its env says
          // so and carries its proof (docker.ts, startUserContainer).
          return {
            Id: "bos-alice-id",
            Name: `/bos-${USER}`,
            Config: { Env: ["BOS_BASTION=1", `BOS_BASTION_PROOF=${proofFor(USER, cfg)}`] },
            NetworkSettings: { Networks: {} },
            State: { Running: this.userContainerRunning, Status: "running" },
          };
        },
        stop: async () => { this.userContainerRunning = false; },
        start: async () => { this.userContainerRunning = true; },
        remove: async () => { this.userContainerExists = false; },
      };
    }
    const spec = this.specs.get(nameOrId);
    if (!spec) return { id: nameOrId, inspect: notFound, stop: notFound, remove: notFound, kill: notFound, start: notFound };
    return {
      id: nameOrId,
      inspect: async () => ({ Id: nameOrId, State: { Running: true } }),
      start: async () => undefined,
      stop: async () => undefined,
      kill: async () => undefined,
      remove: async () => undefined,
      exec: async (opts: ExecOpts) => {
        this.execs.push({ container: nameOrId, opts });
        let exitCode: number | null = null;
        return {
          start: async () => this.run(spec, opts, (code) => { exitCode = code; }),
          inspect: async () => ({ ExitCode: exitCode, Running: exitCode === null }),
        };
      },
    };
  }

  /** Map a container path back to the host through the spec's binds. */
  private toHost(spec: CreateSpec, p: string): string {
    for (const bind of spec.HostConfig?.Binds ?? []) {
      const [host, target] = bind.split(":");
      if (p === target) return host;
      if (p.startsWith(`${target}/`)) return host + p.slice(target.length);
    }
    return p;
  }

  private run(spec: CreateSpec, opts: ExecOpts, done: (code: number) => void): PassThrough {
    const out = new PassThrough();
    const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    for (const kv of [...(spec.Env ?? []), ...(opts.Env ?? [])]) {
      const i = kv.indexOf("=");
      env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    env.HOME = path.join(root, "sandbox-home"); // the container's own (tmpfs) home
    env.BOS_TEST_RUNNER = "sandbox";
    const [cmd, ...args] = opts.Cmd.map((a) => this.toHost(spec, a));
    const child = spawn(cmd, args, { cwd: this.toHost(spec, opts.WorkingDir ?? spec.WorkingDir ?? "/"), env });
    child.stdout.on("data", (b: Buffer) => out.write(frame(1, b)));
    child.stderr.on("data", (b: Buffer) => out.write(frame(2, b)));
    child.on("error", (err) => { out.write(frame(2, Buffer.from(String(err)))); done(127); out.end(); });
    child.on("close", (code) => { done(code ?? 1); out.end(); });
    return out;
  }

  sandboxes(): CreateSpec[] {
    return this.creates.filter((c) => c.name !== `bos-${USER}`);
  }
}

// ── Fixture ──────────────────────────────────────────────────────────────────

function plantFsmonitor(repo: string): void {
  // git runs core.fsmonitor through the shell on every index refresh
  // (status, reset, checkout, merge…). It records WHO ran it.
  git(repo, "config", "core.fsmonitor", `echo "\${BOS_TEST_RUNNER:-bastion}" >> '${marker}'`);
}

async function runners(): Promise<string[]> {
  const raw = await fs.readFile(marker, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  return raw.split("\n").filter(Boolean).map((l) => l.split(" ")[0]);
}

/** The user's checkout as provisioning left it: a clone of the deployment
 *  checkout, its `origin` renamed `bos-default`. */
function provisionedSrc(): void {
  execFileSync("git", ["clone", "-q", "--branch", "main", deploy, srcDir()]);
  git(srcDir(), "remote", "rename", "origin", "bos-default");
}

function deployAdvances(): string {
  execFileSync("sh", ["-c", `echo change >> '${path.join(deploy, "a.txt")}'`]);
  git(deploy, "commit", "-q", "-am", "upstream change");
  return git(deploy, "rev-parse", "HEAD");
}

test.beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "bos-user-git-"));
  volumeBase = path.join(root, "user-data");
  deploy = path.join(root, "deploy");
  marker = path.join(root, "marker");
  await fs.mkdir(path.join(volumeBase, USER, "data"), { recursive: true });
  await fs.mkdir(path.join(root, "sandbox-home"));
  await fs.mkdir(deploy);
  git(deploy, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(deploy, "a.txt"), "base\n");
  git(deploy, "add", "-A");
  git(deploy, "commit", "-q", "-m", "base");
  // Dokploy clones the deployment checkout with its token in the URL.
  git(deploy, "remote", "add", "origin", "https://oauth2:DEPLOY-TOKEN@gitlab.example/bos.git");

  initLogStore(path.join(root, "bastion-data"));
  cfg = {
    port: 0, jwtSecret: "t", authProvider: "simple", bosImage: "browseros:test",
    volumeBase, bosVolumeBaseHost: volumeBase, maxConcurrentInstances: 5,
    bosBaseRef: "main", bosRepoPath: deploy, dataDir: path.join(root, "bastion-data"),
    bosNet: "bos-net", containerUid: uid, containerGid: gid,
    keycloakIssuer: "", keycloakClientId: "", keycloakClientSecret: "",
    keycloakUsernameClaim: "preferred_username", keycloakAdminRole: "bos-admin",
    publicUrl: "http://localhost",
  };
  fake = new FakeDocker();
  _setDockerForTests(fake as never);
});

test.afterEach(async () => {
  _setDockerForTests(null);
  await fs.rm(root, { recursive: true, force: true });
});

// ── The reproduction ─────────────────────────────────────────────────────────

for (const mode of ["reset", "pull"] as const) {
  test(`update-src (${mode}): the user's git config runs only in the sandbox, never in the Bastion`, async () => {
    provisionedSrc();
    plantFsmonitor(srcDir());
    const tip = deployAdvances();

    await reprovisionUpdateSrc(USER, cfg, mode);

    const who = await runners();
    // Guard the guard: the planted config really was exercised.
    expect(who.length).toBeGreaterThan(0);
    expect(who.filter((w) => w !== "sandbox"), "the user's core.fsmonitor ran in the Bastion — as root").toEqual([]);
    // …and the update still did its job.
    expect(git(srcDir(), "rev-parse", "HEAD")).toBe(tip);
    expect(fake.userContainerRunning).toBe(true);
  });
}

test("source update follows the saved remote's configured branch and reports what was installed", async () => {
  provisionedSrc();
  const previous = git(srcDir(), "rev-parse", "HEAD");
  git(deploy, "checkout", "-qb", "claude");
  const tip = deployAdvances();
  await fs.mkdir(path.join(dataDir(), "config"));
  await fs.writeFile(path.join(dataDir(), "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: deploy, filesystem: "bos-src", defaultBranch: "claude" }]));
  await fs.writeFile(path.join(dataDir(), "bos-update-source.json"), JSON.stringify({ remote: "origin" }));

  const result = await reprovisionUpdateSrc(USER, cfg, "pull");

  expect(git(srcDir(), "rev-parse", "HEAD")).toBe(tip);
  expect(result).toEqual({ remote: "origin", branch: "claude", fetchedCommit: tip, commit: tip, changed: true });
  expect(tip).not.toBe(previous);
  expect(await reprovisionUpdateSrc(USER, cfg, "pull")).toMatchObject({ branch: "claude", commit: tip, changed: false });
});

test("every sandbox is the container's account, bypasses the image's root entrypoint, and mounts only this user's source and a read-only mirror", async () => {
  provisionedSrc();
  deployAdvances();

  await reprovisionUpdateSrc(USER, cfg, "reset");

  const sandboxes = fake.sandboxes();
  expect(sandboxes.length).toBeGreaterThan(0);
  for (const spec of sandboxes) {
    // Never named like a user container: everything named bos-* is adopted
    // into the instance registry at Bastion start.
    expect(spec.name?.startsWith("bos-")).toBe(false);
    expect(spec.Image).toBe(cfg.bosImage);
    expect(spec.User).toBe(`${uid}:${gid}`);
    // Without an Entrypoint the image's own — docker-entrypoint.sh, as root — runs.
    expect(spec.Entrypoint?.length).toBeGreaterThan(0);
    expect(spec.Entrypoint?.[0]).not.toMatch(/entrypoint/);
    expect(spec.HostConfig?.CapDrop).toContain("ALL");
    expect(spec.HostConfig?.SecurityOpt?.some((o) => o.startsWith("no-new-privileges"))).toBe(true);
    expect(spec.HostConfig?.Privileged).toBeFalsy();
    expect(spec.HostConfig?.Mounts ?? []).toEqual([]);

    const binds = spec.HostConfig?.Binds ?? [];
    expect(binds).toHaveLength(2);
    expect(binds).toContain(`${srcDir()}:/app`);
    const mirror = binds.find((b) => b !== `${srcDir()}:/app`) as string;
    const [mirrorHost, mirrorTarget, mirrorMode] = mirror.split(":");
    // The deployment checkout is never mounted itself: its .git/config holds
    // Dokploy's token, and its tree whatever the platform wrote there.
    expect(mirrorHost).not.toBe(deploy);
    expect(mirrorHost.startsWith(path.join(volumeBase, USER))).toBe(false);
    expect(mirrorTarget).toBe(cfg.bosRepoPath);
    expect(mirrorMode).toBe("ro");
    expect(binds.join(" ")).not.toContain("docker.sock");
    // On the user's own network, like their container — never bos-net, where
    // it could reach Keycloak (docs/dev/deployment.md § "User networks").
    expect(spec.HostConfig?.NetworkMode).toBe(userNetworkName(USER));
  }
  for (const { opts } of fake.execs) {
    expect(opts.User).toBe(`${uid}:${gid}`);
  }
});

test("the mirror the sandbox sees never carries the deployment checkout's token", async () => {
  provisionedSrc();
  deployAdvances();

  await reprovisionUpdateSrc(USER, cfg, "reset");

  const mirror = (fake.sandboxes()[0].HostConfig?.Binds ?? [])
    .find((b) => !b.endsWith(":/app"))?.split(":")[0] as string;
  expect(readFileSync(path.join(deploy, ".git", "config"), "utf8")).toContain("DEPLOY-TOKEN"); // guard
  const files = (await fs.readdir(mirror, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));
  expect(files.length).toBeGreaterThan(0);
  const leaks = files.filter((f) => readFileSync(f).includes("DEPLOY-TOKEN"));
  expect(leaks).toEqual([]);
});

test("the credential reaches git through the environment only — no file is written in the user's data", async () => {
  provisionedSrc();
  const tip = deployAdvances();
  // The user's registered source remote (here a path, so no network), with a
  // stored token — and data/.git-cred pointed somewhere root must not write.
  const outside = path.join(root, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(dataDir(), ".git-cred"));
  await fs.mkdir(path.join(dataDir(), "config"));
  await fs.writeFile(
    path.join(dataDir(), "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: deploy, authType: "token" }]),
  );
  const key = randomBytes(32);
  await fs.writeFile(path.join(dataDir(), ".integrations-key"), key);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(JSON.stringify({ token: "alices-token" }), "utf8"), c.final()]);
  await fs.mkdir(path.join(dataDir(), "integrations"));
  await fs.writeFile(
    path.join(dataDir(), "integrations", "secrets.json"),
    JSON.stringify({ version: 1, entries: { "git_remote:token:origin": {
      iv: iv.toString("base64url"), ciphertext: enc.toString("base64url"), tag: c.getAuthTag().toString("base64url"),
    } } }),
  );

  await reprovisionUpdateSrc(USER, cfg, "reset");

  expect(git(srcDir(), "rev-parse", "HEAD")).toBe(tip);
  expect(await fs.readdir(outside), "root wrote through the user's data/.git-cred link").toEqual([]);
  const fetch = fake.execs.find((e) => e.opts.Cmd.includes("fetch"));
  expect(fetch, "the fetch ran in the sandbox").toBeTruthy();
  expect(fetch?.opts.Env ?? []).toContain("BOS_GIT_CRED_PASSWORD=alices-token");
  expect(fetch?.opts.Cmd.some((a) => /^credential\.helper=!/.test(a))).toBe(true);
  // Never on a command line, never in a container's persisted config.
  expect(fake.execs.flatMap((e) => e.opts.Cmd).join(" ")).not.toContain("alices-token");
  expect(fake.creates.flatMap((s) => s.Env ?? []).join(" ")).not.toContain("alices-token");
});

test("a fresh provision clones in the sandbox, from the mirror, as the container's account", async () => {
  fake.userContainerExists = false;

  await provisionUser(USER, cfg);

  expect(git(srcDir(), "rev-parse", "HEAD")).toBe(git(deploy, "rev-parse", "HEAD"));
  expect(git(srcDir(), "remote")).toBe("bos-default");
  const clone = fake.execs.find((e) => e.opts.Cmd.includes("clone"));
  expect(clone, "the clone ran in a sandbox").toBeTruthy();
  expect(clone?.opts.Cmd).toContain(cfg.bosRepoPath);
});

test("a failing git command in the sandbox reports git's own words", async () => {
  provisionedSrc();
  await fs.writeFile(path.join(dataDir(), "bos-update-source.json"), JSON.stringify({ remote: "bos-default", branch: "no-such-branch" }));

  const err = await reprovisionUpdateSrc(USER, cfg, "reset").then(() => null, (e: Error) => e);

  expect(err?.message).toBe("Branch 'no-such-branch' not found on remote 'bos-default'.");
});
