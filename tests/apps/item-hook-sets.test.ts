// An installed item's plugin takes part in assistant runs through hook sets in
// the ONE plugin registry, enabled at install after BOS's own (spec 057 FR-001,
// FR-005b, AS1.1–1.2; design §3.2, §8 rows 2 and 9).
//
//   npm run test:unit -- tests/apps/item-hook-sets.test.ts
//
// Before 057 the item SDK offered no hook registration at all: run hooks came
// only from BOS's built-in plugins (registerPlugin in src/plugins/*/init.ts).
// The role-play item's whole turn is hooks, which is why this is the
// platform's first story.
//
// Real items on disk, installed through installItem and booted through
// loadAllPlugins; the run is a real chat run (startAssistantRun) with the
// scripted provider. The probe hook records each call on globalThis, so the
// test sees exactly when the item's set ran.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { loadAllPlugins, unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { uninstallItem } from "../../src/system/items/uninstall";
import { listPlugins, readPluginsConfig } from "../../src/lib/plugins/registry";
import { savePluginSettings, ensureDefaultPlugins } from "../../src/lib/plugins/settings";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent, getAgentById } from "../../src/lib/agent/subagents/store";
import { GET as getPlugins } from "../../src/app/api/plugins/route";
import { BUILTIN_PLUGIN_IDS } from "../../src/plugins/builtins";

type Call = { set: string; conversationId: string };
const g = globalThis as unknown as { __itemHookCalls?: Call[] };

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("item-hook-sets");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  g.__itemHookCalls = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  delete g.__itemHookCalls;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** A plugin that registers one probe set per name, each recording its calls. */
function probePlugin(...sets: string[]): string {
  const registrations = sets
    .map(
      (set) => `
      sdk.registerHooks({
        id: ${JSON.stringify(set)},
        description: "a probe",
        hooks: {
          extendSystemPrompt: async (ctx) => {
            (globalThis.__itemHookCalls ??= []).push({ set: id + ":" + ${JSON.stringify(set)}, conversationId: ctx.conversationId });
            return undefined;
          },
        },
      });`,
    )
    .join("");
  return `  return { activate: async () => {${registrations}\n  } };`;
}

async function installAndBoot(id: string, ...sets: string[]): Promise<void> {
  await installOwnItem({ id, plugin: probePlugin(...sets) });
  const { failed } = await loadAllPlugins();
  if (failed.length) throw new Error(`boot failed: ${JSON.stringify(failed)}`);
}

async function chatTurn(conversationId: string): Promise<void> {
  // Created once per data dir: creating never replaces an agent (an existing
  // id is refused), so a second turn reuses the first turn's agent.
  const agent =
    (await getAgentById("item-hooks-probe")) ??
    (await createSubAgent({ name: "Item Hooks Probe", description: "fixture", systemPrompt: "fixture", tools: [] }));
  const { run } = await startAssistantRun({ conversationId, agentId: agent.id, message: '@@e2e {"turns":[{"text":"done"}]}' });
  await run.done;
}

async function settingsIds(): Promise<string[]> {
  const body = (await (await getPlugins()).json()) as { plugins: { id: string }[] };
  return body.plugins.map((p) => p.id);
}

test("an item's hook set is a plugin named <item>:<set>, runs in a BOS chat, and leaves with the item", async () => {
  const id = uid("hooks-item");
  await installAndBoot(id, "probe");

  expect(listPlugins().map((p) => p.manifest.id)).toContain(`${id}:probe`);
  expect(await settingsIds()).toContain(`${id}:probe`);

  await chatTurn("c-item-hooks-1");
  expect(g.__itemHookCalls).toEqual([{ set: `${id}:probe`, conversationId: "c-item-hooks-1" }]);

  await uninstallItem(id);
  expect(listPlugins().map((p) => p.manifest.id)).not.toContain(`${id}:probe`);
  expect(await settingsIds()).not.toContain(`${id}:probe`);

  await chatTurn("c-item-hooks-2");
  expect(g.__itemHookCalls).toHaveLength(1);
});

test("two items with a set of the same name coexist", async () => {
  const a = uid("hooks-a");
  const b = uid("hooks-b");
  await installAndBoot(a, "probe");
  await installAndBoot(b, "probe");

  await chatTurn("c-item-hooks-both");
  expect(g.__itemHookCalls!.map((c) => c.set).sort()).toEqual([`${a}:probe`, `${b}:probe`].sort());
});

test("an item's sets are switched on at install, after BOS's own, and a set the user switched off stays off (FR-005b)", async () => {
  await ensureDefaultPlugins();
  const id = uid("hooks-order");
  await installAndBoot(id, "a", "b");

  const first = (await readPluginsConfig()).active;
  expect(first.slice(-2)).toEqual([`${id}:a`, `${id}:b`]);
  for (const builtin of BUILTIN_PLUGIN_IDS) expect(first.indexOf(builtin)).toBeLessThan(first.indexOf(`${id}:a`));

  await savePluginSettings(`${id}:b`, { active: false });
  await uninstallItem(id);
  await installAndBoot(id, "a", "b");
  expect((await readPluginsConfig()).active.slice(-1)).toEqual([`${id}:a`]);

  // A restart: the plugin is gone from memory and loads again at boot.
  await unloadItemPlugin(id);
  await loadAllPlugins();
  const after = await readPluginsConfig();
  expect(after.active.slice(-1)).toEqual([`${id}:a`]);
  expect(after.disabled).toContain(`${id}:b`);
});

// ── Budgets: a longer limit, for prepareTurn only (067 ADR-4) ────────────────
// Before: `budgets` was accepted and dropped, so a set that needed minutes to
// prepare ran under 15 s — and a typo'd budget silently did nothing.

/** Install an item whose set `turn` declares `budgets` (a JS expression) and
 *  `hooks`; the install's or the boot's first error, if any. */
async function installWithBudget(id: string, budgets: string, hooks = "prepareTurn: async () => undefined"): Promise<string | undefined> {
  try {
    await installOwnItem({
      id,
      plugin: `  return { activate: async () => { sdk.registerHooks({ id: "turn", budgets: ${budgets}, hooks: { ${hooks} } }); } };`,
    });
  } catch (err) {
    return (err as Error).message;
  }
  const { failed } = await loadAllPlugins();
  return failed.find((f) => f.id === id)?.error;
}

const REFUSALS: [string, string, string | undefined, RegExp][] = [
  ["another point", "{ composeSystemPrompt: 60000 }", "composeSystemPrompt: async () => undefined", /only prepareTurn takes a budget — every other hook keeps 15000 ms/],
  ["an undeclared prepareTurn", "{ prepareTurn: 60000 }", "extendSystemPrompt: async () => undefined", /it gives a budget for prepareTurn, which it does not declare/],
  ["zero", "{ prepareTurn: 0 }", undefined, /its prepareTurn budget must be a whole number of milliseconds above 0/],
  ["a fraction", "{ prepareTurn: 1.5 }", undefined, /its prepareTurn budget must be a whole number of milliseconds above 0/],
  ["above the ceiling", "{ prepareTurn: 900000 }", undefined, /its prepareTurn budget 900000 ms is above BOS's ceiling of 600000 ms \(10 min\)/],
];

for (const [what, budgets, hooks, why] of REFUSALS) {
  test(`a budget for ${what} is refused by name, and the load fails with that cause`, async () => {
    const id = uid("budget-refused");
    const error = await installWithBudget(id, budgets, hooks);
    expect(error).toMatch(why);
    expect(listPlugins().some((p) => p.manifest.id === `${id}:turn`)).toBe(false);
  });
}

test("a valid prepareTurn budget reaches the run's set and Settings → Hooks", async () => {
  const { pluginHookSets, activePlugins } = await import("../../src/lib/plugins/registry");
  const id = uid("budget-ok");
  expect(await installWithBudget(id, "{ prepareTurn: 300000 }")).toBeUndefined();
  const set = pluginHookSets(await activePlugins()).find((s) => s.id === `${id}:turn`);
  expect(set?.budgets).toEqual({ prepareTurn: 300000 });

  const res = await getPlugins();
  const status = ((await res.json()) as { plugins: { id: string; budgets?: unknown }[] }).plugins.find((p) => p.id === `${id}:turn`);
  expect(status?.budgets).toEqual({ prepareTurn: 300000 });
});
