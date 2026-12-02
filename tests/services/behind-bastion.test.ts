// Reproduction: a locally supervised BOS believed it was a Bastion user
// container, so run_command ignored the configured Docker backend.
//
//   npm run test:unit -- tests/services/behind-bastion.test.ts
//
// Local BOS, 2026-11-05. run-command.json said `"backend": "docker"`, yet
// every command went to the local backend and began:
//
//   [/workspace was not linked to /workspace: sudo: A terminal is required to authenticate]
//   [/Documents was not linked to /Documents: sudo: A terminal is required to authenticate]
//
// — the local backend's `sudo bos-vfs-link`, which only the BOS image installs.
// The agent then worked around the "down" sandbox by hand. The cause:
//
//     const bastionMode = !!process.env.BOS_PUBLIC_PORT;      (run-command.ts)
//
// BOS_PUBLIC_PORT is the SUPERVISOR's public port. The bastion sets it for a
// user container, but run-dev-supervisor.sh sets it too (:8090) — so every
// supervised BOS, not just a Bastion container, took that branch. The same
// check was copied into auth-scope.ts (multiUserMode) and the session route,
// where it made a local BOS demand a Bastion-asserted scope header no local
// proxy ever sends: session-only actions (minting a service secret) refused.
//
// The contract: "behind Bastion" is one question with one answer
// (behindBastion), told by the flag the bastion sets — BOS_BASTION=1 — and,
// for a container created before that flag existed (a stopped container is
// restarted with its ORIGINAL env, and promote is code-only), by the data dir
// every bastion container has had from the start: /app/data.

import "./_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import type { NextRequest } from "next/server";
import { behindBastion } from "../../src/lib/system/bastion";
import { loadRcConfig, NAMESPACE } from "../../src/lib/system/run-command";
import { hasSessionScope } from "../../src/lib/secrets/auth-scope";
import { GET as getSession } from "../../src/app/api/system/session/route";
import { writeNamespace } from "../../src/lib/config/store";
import { useTestDataDir } from "./_test-env";

const VARS = ["BOS_PUBLIC_PORT", "BOS_BASTION", "BOS_DATA_DIR"] as const;

/** Run `fn` with exactly these deployment variables, restoring the rest. */
async function withEnv(vars: Partial<Record<(typeof VARS)[number], string>>, fn: () => Promise<void> | void): Promise<void> {
  const saved = VARS.map((k) => [k, process.env[k]] as const);
  for (const k of ["BOS_PUBLIC_PORT", "BOS_BASTION"] as const) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** What run-dev-supervisor.sh gives every process it supervises. */
const LOCAL_SUPERVISOR = { BOS_PUBLIC_PORT: "8090" };

function noScopeHeader(): NextRequest {
  return { headers: { get: () => null } } as unknown as NextRequest;
}

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("behind-bastion");
  await writeNamespace(NAMESPACE, { enabled: true, backend: "docker" });
});
test.afterEach(async () => {
  await env.cleanup();
});

test("a locally supervised BOS is not behind Bastion", async () => {
  await withEnv(LOCAL_SUPERVISOR, () => {
    expect(behindBastion()).toBe(false);
  });
});

test("run_command keeps the configured Docker backend under a local Supervisor", async () => {
  await withEnv(LOCAL_SUPERVISOR, async () => {
    expect((await loadRcConfig()).backend).toBe("docker");
  });
});

test("a session-only action is allowed under a local Supervisor, which asserts no scope", async () => {
  await withEnv(LOCAL_SUPERVISOR, () => {
    expect(hasSessionScope(noScopeHeader())).toBe(true);
  });
});

test("the session route does not report a local Supervisor as multi-user", async () => {
  await withEnv(LOCAL_SUPERVISOR, async () => {
    const res = await getSession(noScopeHeader());
    expect(await res.json()).toEqual({ multiUser: false, username: null });
  });
});

test("a container the bastion flags is behind Bastion, and run_command uses the container itself", async () => {
  await withEnv({ BOS_PUBLIC_PORT: "8090", BOS_BASTION: "1" }, async () => {
    expect(behindBastion()).toBe(true);
    expect((await loadRcConfig()).backend).toBe("local");
    expect(hasSessionScope(noScopeHeader())).toBe(false);
  });
});

test("a container created before the flag existed is still recognised by its data dir", async () => {
  await withEnv({ BOS_PUBLIC_PORT: "8090", BOS_DATA_DIR: "/app/data" }, () => {
    expect(behindBastion()).toBe(true);
  });
});

test("the bastion sets the flag on every user container it creates", () => {
  const dockerTs = readFileSync(join(__dirname, "..", "..", "bastion", "src", "docker.ts"), "utf8");
  expect(dockerTs).toContain("`BOS_BASTION=1`");
});
