// Settings → Plugins decides which plugin hooks run, and in what order.
//
//   npm run test:unit -- tests/assistant/plugin-hooks-settings.test.ts
//
// The bug: `startAssistantRun` composed EVERY registered plugin into the run —
//
//     const pluginHooksList = listPlugins();            // start-run.ts
//     composePluginHooks(pluginHooksList, …)
//
// `listPlugins()` is the in-memory registry in registration order. It knows
// nothing about `plugins.json`'s `active` list, which Settings → Plugins writes
// ("Ordered list of active plugin IDs. Execution order follows array order." —
// src/lib/plugins/types.ts). So switching a plugin off only skipped its
// `initialize()`; its hooks kept running on every chat, and dragging plugins
// into a different order changed nothing.
//
// Driven through startAssistantRun with the scripted provider, because that is
// where the composition happens — a test of a listing helper would pass while
// the run kept calling listPlugins().

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { registerPlugin, unregisterPlugin, writePluginsConfig } from "../../src/lib/plugins/registry";
import type { PluginDefinition } from "../../src/lib/plugins/types";

const PROBES = ["probe-first", "probe-second", "probe-off"];

function probe(id: string, calls: string[]): PluginDefinition {
  return {
    manifest: { id, name: id, version: "0.0.0", type: "server-plugin", provides: ["extendSystemPrompt"] },
    hooks: {
      extendSystemPrompt: async () => {
        calls.push(id);
        return undefined;
      },
    },
  };
}

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("plugin-hooks-settings");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});

test.afterEach(async () => {
  for (const id of PROBES) await unregisterPlugin(id);
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

test("only plugins switched on in Settings run their hooks, in the configured order", async () => {
  const calls: string[] = [];
  // Registered in the OPPOSITE order to the configured one, so registration
  // order and configured order disagree.
  registerPlugin(probe("probe-second", calls));
  registerPlugin(probe("probe-off", calls));
  registerPlugin(probe("probe-first", calls));
  await writePluginsConfig({ active: ["probe-first", "probe-second"], config: {} });

  const agent = await createSubAgent({
    name: "Hook Probe",
    description: "fixture agent for plugin hook composition",
    systemPrompt: "You are a fixture.",
    tools: [],
  });

  const { run } = await startAssistantRun({
    conversationId: "c-plugin-hooks-settings",
    agentId: agent.id,
    message: '@@e2e {"turns":[{"text":"done"}]}',
  });
  await run.done;

  expect(run.status).toBe("completed");
  expect(calls).toEqual(["probe-first", "probe-second"]);
});
