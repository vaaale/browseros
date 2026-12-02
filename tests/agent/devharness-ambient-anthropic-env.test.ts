// Reproduction: the Developer agent failed with "Invalid API key · Fix external
// API key" on a local BOS started by run-dev-supervisor.sh, while the same
// Settings → Dev Harness OAuth token worked on Dokploy.
//
//   npm run test:unit -- tests/agent/devharness-ambient-anthropic-env.test.ts
//
// run-dev-supervisor.sh exports .env, and .env carries BOS's OWN provider
// seed (`ANTHROPIC_API_KEY=…`, `ANTHROPIC_BASE_URL=`). Both spawn sites built
// the harness environment as
//
//     { ...process.env, PWD: cwd, ...harnessCredentialEnv() }
//
// so the CLI inherited BOS's key — and Claude Code ranks ANTHROPIC_API_KEY
// above the CLAUDE_CODE_OAUTH_TOKEN the generated settings.json supplies. A
// new token could never fix it. The contract: when Settings → Dev Harness
// configures the harness, its Anthropic auth comes from those settings alone;
// with no Dev Harness customization at all the ambient environment is left as
// it is (local dev with a real ~/.claude, configured by the shell).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "@/lib/config/store";
import { regenerateHarnessConfigFiles } from "@/lib/devharness/generate-config";
import { getHarnessHome } from "@/lib/devharness/harness-config";
import { runClaudeAgent } from "../../src/lib/agent/subagents/claude-runner";
import type { Agent } from "../../src/lib/agent/subagents/types";

const agent: Agent = {
  id: "harness-env-probe",
  name: "Harness Env Probe",
  description: "d",
  type: "claude",
  systemPrompt: "probe",
  ephemeral: true,
} as Agent;

const AMBIENT = {
  ANTHROPIC_API_KEY: "sk-ant-bos-provider-seed",
  ANTHROPIC_BASE_URL: "",
  ANTHROPIC_AUTH_TOKEN: "bos-ambient-bearer",
  ANTHROPIC_MODEL: "bos-ambient-model",
};

/** Runs the Claude harness through a fake `claude` that records its environment. */
async function harnessChildEnv(dir: string): Promise<Record<string, string>> {
  const bin = join(dir, "bin");
  const dump = join(dir, "child-env");
  mkdirSync(bin, { recursive: true });
  // sh, not node: the unit runner's NODE_OPTIONS preloads would load into a node fake.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
env -0 > ${JSON.stringify(dump)}
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  let result: Awaited<ReturnType<typeof runClaudeAgent>>;
  try {
    result = await runClaudeAgent(agent, "Write a bos app project in a staging directory: a static page.", { contentOnly: true });
  } finally {
    process.env.PATH = path;
  }
  if (!existsSync(dump)) throw new Error(`the fake harness never ran: ${result.error}`);
  const entries = readFileSync(dump, "utf8").split("\0").filter(Boolean);
  return Object.fromEntries(entries.map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
}

let env: ReturnType<typeof useTestDataDir>;
const saved: Record<string, string | undefined> = {};
test.beforeEach(() => {
  env = useTestDataDir("harness-ambient-env");
  for (const [k, v] of Object.entries(AMBIENT)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
test.afterEach(async () => {
  for (const k of Object.keys(AMBIENT)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await env.cleanup();
});

test("an OAuth token set in Dev Harness is not outranked by BOS's own ANTHROPIC_* environment", async () => {
  await writeNamespace("dev-harness", { harness: "claude", claudeRunMode: "cli", claudeAuthMethod: "oauth-token", claudeOAuthToken: "sk-ant-oat01-test" });
  await regenerateHarnessConfigFiles();

  const child = await harnessChildEnv(env.dir);

  expect(child.HOME).toBe(getHarnessHome());
  for (const k of Object.keys(AMBIENT)) expect(child, `${k} leaked into the harness`).not.toHaveProperty(k);
});

test("with no Dev Harness customization the harness keeps the ambient environment", async () => {
  const child = await harnessChildEnv(env.dir);

  expect(child.HOME).not.toBe(getHarnessHome());
  expect(child.ANTHROPIC_API_KEY).toBe(AMBIENT.ANTHROPIC_API_KEY);
});

// The same settings drive `claude mcp serve` (Dev Harness run mode "stdio"),
// which spawned with the MCP SDK's default environment and no harness HOME — so
// the token, credential file and provider set in Settings were never read.
test("the stdio harness (`claude mcp serve`) authenticates with the Dev Harness settings too", async () => {
  await writeNamespace("dev-harness", { harness: "claude", claudeRunMode: "stdio", claudeAuthMethod: "oauth-token", claudeOAuthToken: "sk-ant-oat01-test" });
  await regenerateHarnessConfigFiles();

  const child = await harnessChildEnv(env.dir);

  expect(child.HOME).toBe(getHarnessHome());
  for (const k of Object.keys(AMBIENT)) expect(child, `${k} leaked into the harness`).not.toHaveProperty(k);
});
