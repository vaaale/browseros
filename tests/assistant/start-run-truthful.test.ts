// Starting a run never turns "could not read" into a plausible default.
//
//   npm run test:unit -- tests/assistant/start-run-truthful.test.ts
//
// The bugs (src/lib/assistant/start-run.ts):
//
//   getConfigValue("tools", "toolCallTimeoutSec").catch(() => undefined)
//       a damaged tools.json silently became the 600 s default timeout;
//   getConversationActiveFeatureBranch(…).catch(() => undefined)
//       (the feature-branch prompt hook) a conversation whose stored branch is
//       invalid read as "no active branch", with nothing in the log;
//   listDelegatableAgents().catch(() => [])
//       the backstop that stops a window's surface agent from shadowing a
//       persisted agent's id ran with an EMPTY list when listing failed — i.e.
//       it was switched off exactly when it could not check.
//
// Driven through startAssistantRun with the scripted provider.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { logger } from "../../src/lib/logging";

const SCRIPT = '@@e2e {"turns":[{"text":"done"}]}';
let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("start-run-truthful");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const fixtureAgent = () => createSubAgent({ name: "Run Probe", description: "fixture", systemPrompt: "fixture", tools: [] });

test("a damaged tools.json fails the run start instead of using the default timeout", async () => {
  const agent = await fixtureAgent();
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "tools.json"), '{"toolCallTimeoutSec": 9');

  await expect(startAssistantRun({ conversationId: "c-tools", agentId: agent.id, message: SCRIPT })).rejects.toThrow(
    /tools\.json/,
  );
});

test("a conversation whose stored branch is invalid is reported in the log, not read as 'no branch'", async () => {
  const agent = await fixtureAgent();
  await vfs.mkdir(CHATS_DIR);
  await vfs.writeText(
    conversationPath("c-bad-branch"),
    JSON.stringify({ id: "c-bad-branch", agentId: agent.id, activeFeatureBranch: "Not A Branch!", messages: [] }),
  );

  const { run } = await startAssistantRun({ conversationId: "c-bad-branch", agentId: agent.id, message: SCRIPT });
  await run.done;
  await logger().flush();

  const logs = readdirSync(join(env.dir, "logs"))
    .filter((f) => f.startsWith("timeline-"))
    .map((f) => readFileSync(join(env.dir, "logs", f), "utf8"))
    .join("");
  expect(logs).toContain("Invalid feature branch");
});
