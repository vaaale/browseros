// Reproduction — Settings → Repositories → "Clone existing" could not clone any
// private HTTPS repository:
//
//   Command failed: git clone -- https://gitlab.example.com/alex/app.git /app/data/repositories/App
//   fatal: could not read Username for 'https://gitlab.example.com': No such device or address
//
// `registerRepository` shelled out to git directly:
//
//   await exec("git", ["clone", "--", input.url, repoRoot]);      // repositories.ts
//
// — no credential helper, no auth resolution, not even GIT_TERMINAL_PROMPT=0.
// Every other HTTPS git operation in BOS goes through `runGit`/`cloneRepo`
// (src/lib/gitops/git-ops.ts), which wires up the shared credential helper
// (src/lib/gitops/git-credential-helper.ts). This one path did not, so git fell
// back to prompting on a TTY that does not exist.
//
//   npm run test:unit -- tests/specs/repositories-clone-auth.test.ts
//
// Hermetic: a `git` shim is put at the head of PATH. It records what the clone
// was actually invoked with (argv + the credential environment), then either
// clones a LOCAL origin instead of the URL, or fails with the exact message the
// user reported. No request leaves the process.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { registerRepository, repositoriesDir } from "../../src/lib/specs/repositories";
import { registerMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { loadBuiltinDescriptor } from "../../src/lib/specs/method/builtin-pack";
import { _resetKeyCache } from "../../src/lib/integrations/secrets/keyfile";
import { setProviderOAuthToken, setRemoteToken } from "../../src/lib/gitops/git-credential-helper";
import { addRemoteConfig } from "../../src/lib/gitops/remote-config";

const SPEC_KIT = loadBuiltinDescriptor();

function withMethods(): void {
  __resetMethodsForTest();
  registerMethod(SPEC_KIT);
}

/** A real local repository for the shim to clone in place of the URL. */
function originRepo(dir: string): string {
  const src = join(dir, "origin-src");
  mkdirSync(src, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: src });
  writeFileSync(join(src, "README.md"), "# app\n");
  execFileSync("git", ["add", "-A"], { cwd: src });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: src });
  return src;
}

interface CloneInvocation {
  args: string[];
  env: Record<string, string | undefined>;
}

interface GitShim {
  /** Every `git clone` BOS ran, in order. */
  clones: () => CloneInvocation[];
  restore: () => void;
}

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/**
 * Put a recording `git` at the head of PATH for the duration of one test.
 *
 * `cloneFrom` — clone this local path instead of whatever URL BOS passed, so an
 * https:// URL can be exercised end to end without a network.
 * `failWith` — instead, exit 128 with this on stderr.
 */
function installGitShim(dir: string, opts: { cloneFrom?: string; failWith?: string }): GitShim {
  const shimDir = join(dir, "git-shim");
  mkdirSync(shimDir, { recursive: true });
  const logPath = join(shimDir, "clones.jsonl");
  const scriptPath = join(shimDir, "git-shim.cjs");

  writeFileSync(
    scriptPath,
    `"use strict";
const fs = require("fs");
const { spawnSync } = require("child_process");
const args = process.argv.slice(2);

// The subcommand is the first argument that is neither a \`-c\` flag nor its value.
let sub = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  sub = args[i];
  break;
}

if (sub !== "clone") {
  const r = spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: "inherit" });
  process.exit(r.status === null ? 1 : r.status);
}

fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  env: {
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
    BOS_GIT_CRED_USERNAME: process.env.BOS_GIT_CRED_USERNAME,
    BOS_GIT_CRED_PASSWORD: process.env.BOS_GIT_CRED_PASSWORD,
  },
}) + "\\n");

const failWith = ${JSON.stringify(opts.failWith ?? null)};
if (failWith !== null) {
  process.stderr.write(failWith + "\\n");
  process.exit(128);
}

// Clone the local origin instead of the URL: the last two positional arguments
// are <url> <target>, and the URL is what we substitute.
const cloneFrom = ${JSON.stringify(opts.cloneFrom ?? null)};
const target = args[args.length - 1];
const r = spawnSync(${JSON.stringify(REAL_GIT)}, ["clone", "-q", "--", cloneFrom, target], { stdio: "inherit" });
process.exit(r.status === null ? 1 : r.status);
`,
  );

  const shimBin = join(shimDir, "git");
  // NODE_OPTIONS is cleared for the shim's own node process only: the unit
  // suite sets `--require ./tests/…` with repo-relative paths, and BOS runs git
  // with cwd set to the repository it is operating on, where those paths do not
  // resolve. The shim itself opens no sockets; the guard still governs the test.
  writeFileSync(shimBin, `#!/bin/sh\nNODE_OPTIONS= exec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(shimBin, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${previousPath ?? ""}`;

  return {
    clones: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as CloneInvocation)
        : [],
    restore: () => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    },
  };
}

/** The `-c credential.helper=...` pair git was given, if any. */
function credentialHelperArg(inv: CloneInvocation): string | undefined {
  for (let i = 0; i < inv.args.length - 1; i++) {
    if (inv.args[i] === "-c" && inv.args[i + 1].startsWith("credential.helper=") && inv.args[i + 1].length > "credential.helper=".length) {
      return inv.args[i + 1];
    }
  }
  return undefined;
}

// ── The credential actually reaches git ──────────────────────────────────────

test("clone by URL is authenticated with the provider's stored token, through the shared credential helper", async () => {
  const { dir, cleanup } = useTestDataDir("repos-clone-auth-oauth");
  const shim = installGitShim(dir, { cloneFrom: originRepo(dir) });
  try {
    withMethods();
    _resetKeyCache();
    await setProviderOAuthToken("gitlab", { access_token: "glpat-STORED-TOKEN" });

    await registerRepository({
      id: "app",
      kind: "arbitrary",
      url: "https://gitlab.example.com/alex/app.git",
    });

    const clones = shim.clones();
    expect(clones.length, "the registration cloned exactly once").toBe(1);
    const inv = clones[0];

    // The one shared mechanism — not a second, divergent credential path.
    const helper = credentialHelperArg(inv);
    expect(helper, "the clone carries BOS's credential helper").toBeDefined();
    expect(helper!).toContain("credential-helper.cjs");
    expect(inv.args, "any inherited helper is cleared first").toContain("credential.helper=");

    // …and the token is handed to it out of band, never in argv or the URL.
    expect(inv.env.BOS_GIT_CRED_PASSWORD, "the stored token reaches the helper").toBe("glpat-STORED-TOKEN");
    expect(inv.args.join(" "), "the token is never in argv").not.toContain("glpat-STORED-TOKEN");

    // No TTY to prompt on: git must fail loudly rather than block on a read.
    expect(inv.env.GIT_TERMINAL_PROMPT).toBe("0");

    // `--` terminates options, so a URL beginning with `-` is never an option.
    const end = inv.args.slice(-3);
    expect(end).toEqual(["--", "https://gitlab.example.com/alex/app.git", join(repositoriesDir(), "app")]);
  } finally {
    shim.restore();
    __resetMethodsForTest();
    await cleanup();
  }
});

test("a generic host authenticates with the token stored for another remote on the SAME host", async () => {
  const { dir, cleanup } = useTestDataDir("repos-clone-auth-host");
  const shim = installGitShim(dir, { cloneFrom: originRepo(dir) });
  try {
    withMethods();
    _resetKeyCache();
    // A remote the user already configured, with a personal access token.
    addRemoteConfig({
      name: "git-host",
      url: "https://git.example.com/alex/other.git",
      provider: "generic",
      authType: "token",
      autoPush: false,
      filesystem: "other",
    });
    await setRemoteToken("git-host", "pat-FOR-THIS-HOST");

    await registerRepository({
      id: "app",
      kind: "arbitrary",
      provider: "generic",
      url: "https://git.example.com/alex/app.git",
    });

    const clones = shim.clones();
    expect(clones.length).toBe(1);
    expect(credentialHelperArg(clones[0]), "the same credential helper").toBeDefined();
    expect(clones[0].env.BOS_GIT_CRED_PASSWORD, "the host's stored token").toBe("pat-FOR-THIS-HOST");
  } finally {
    shim.restore();
    __resetMethodsForTest();
    await cleanup();
  }
});

// ── With no credential, the user is told what to do ──────────────────────────

test("with no credential for the host, the error names the problem instead of git's TTY failure", async () => {
  const { dir, cleanup } = useTestDataDir("repos-clone-auth-missing");
  const shim = installGitShim(dir, {
    failWith:
      "Cloning into '/data/repositories/app'...\n" +
      "fatal: could not read Username for 'https://gitlab.example.com': No such device or address",
  });
  try {
    withMethods();
    _resetKeyCache();

    let err: Error | undefined;
    await registerRepository({
      id: "app",
      kind: "arbitrary",
      url: "https://gitlab.example.com/alex/app.git",
    }).catch((e: Error) => { err = e; });

    expect(err, "the clone failed").toBeDefined();
    expect(err!.message, "the host it could not authenticate to").toContain("gitlab.example.com");
    expect(err!.message.toLowerCase(), "…and that no credential is configured for it").toContain("no credential");
    expect(err!.message, "…and where to fix it").toContain("Git Providers");

    // FR-006 still holds: a failed registration leaves nothing behind.
    expect(existsSync(join(repositoriesDir(), "app")), "no clone residue").toBe(false);
  } finally {
    shim.restore();
    __resetMethodsForTest();
    await cleanup();
  }
});

test("with a credential that the server rejects, the error says the credential was refused", async () => {
  const { dir, cleanup } = useTestDataDir("repos-clone-auth-rejected");
  const shim = installGitShim(dir, {
    failWith: "remote: HTTP Basic: Access denied\nfatal: Authentication failed for 'https://gitlab.example.com/alex/app.git/'",
  });
  try {
    withMethods();
    _resetKeyCache();
    await setProviderOAuthToken("gitlab", { access_token: "glpat-EXPIRED" });

    let err: Error | undefined;
    await registerRepository({
      id: "app",
      kind: "arbitrary",
      url: "https://gitlab.example.com/alex/app.git",
    }).catch((e: Error) => { err = e; });

    expect(err).toBeDefined();
    // Distinct from "nothing configured": reconnecting is the fix here.
    expect(err!.message.toLowerCase()).toContain("rejected");
    expect(err!.message).toContain("Git Providers");
    expect(err!.message, "never the token itself").not.toContain("glpat-EXPIRED");
  } finally {
    shim.restore();
    __resetMethodsForTest();
    await cleanup();
  }
});
