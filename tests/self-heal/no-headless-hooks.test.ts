// Self-heal's trigger hooks run in chat runs and nowhere else — never in a
// headless run, and not in a delegation either (031 FR-025; spec 057 FR-009,
// SC-002; design §8 row 13).
//
//   npm run test:unit -- tests/self-heal/no-headless-hooks.test.ts
//
// FR-025 is the self-healing mechanism's re-entrancy guarantee: its own
// Diagnostician and pipeline runs are headless, so a hook that fired there
// could diagnose its own runs without end. Before 057 it held because the
// headless runner passed no hooks at all; 057 lets other run kinds have hooks,
// so it must hold BY SCOPE instead. This test pins the outcome either way.
//
// The real plugin is registered and switched on; its afterToolCall is observed
// per call (by tool name: each run kind calls a different missing tool), so the
// probe never launches a real intake.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { runEveryRunKind, type RunKindsOutcome } from "../assistant/_run-kinds-rig";
import { getPlugin, writePluginsConfig } from "../../src/lib/plugins/registry";
import "../../src/plugins/self-heal/init";

let env: ReturnType<typeof useTestDataDir>;
let outcome: RunKindsOutcome | undefined;
let restore: (() => void) | undefined;
test.beforeEach(() => {
  env = useTestDataDir("no-headless-hooks");
});
test.afterEach(async () => {
  restore?.();
  restore = undefined;
  await outcome?.stub.close();
  outcome = undefined;
  await env.cleanup();
});

test("self-heal's afterToolCall sees the chat's tool calls and none from a delegation or a headless run", async () => {
  const selfHeal = getPlugin("bos-self-heal");
  if (!selfHeal?.hooks.afterToolCall) throw new Error("the self-heal plugin is not registered with an afterToolCall hook");
  const original = selfHeal.hooks.afterToolCall;
  const seen: string[] = [];
  selfHeal.hooks.afterToolCall = async (call) => {
    seen.push(call.name);
  };
  restore = () => {
    selfHeal.hooks.afterToolCall = original;
  };
  await writePluginsConfig({ active: ["bos-self-heal"], disabled: [], config: {} });

  outcome = await runEveryRunKind(env.dir);

  expect(seen).toContain("missing_tool_chat");
  expect(seen.filter((name) => name.startsWith("missing_tool_") && name !== "missing_tool_chat")).toEqual([]);
});
