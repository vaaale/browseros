// A plugin that fails to start or stop says so — Settings must not report a
// toggle as done when the plugin's own lifecycle failed.
//
//   npm run test:unit -- tests/assistant/plugin-lifecycle-errors.test.ts
//
// The bugs (src/lib/plugins/settings.ts, registry.ts):
//
//  1. `savePluginSettings` wrote plugins.json FIRST, then ran initialize()/
//     dispose() inside a try that only logged:
//
//         } catch (err) { logger().error(COMPONENT, `plugin lifecycle hook failed…`) }
//
//     so PATCH /api/plugins answered 200 and Settings showed the plugin as on —
//     with hooks composed into every run — although it had never started.
//  2. `ensurePluginInitialized` recorded the plugin as initialized BEFORE
//     calling initialize(). After a failure it counted as started forever: the
//     next switch-on skipped initialize() entirely, and switch-off ran
//     dispose() on something that never started.
//  3. `unregisterPlugin` swallowed dispose() errors with an empty catch.
//
// Driven through the route handlers Settings → Plugins calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { resetSchedulerState } from "../scheduler/_test-env";
import { GET, PATCH } from "../../src/app/api/plugins/route";
import {
  registerPlugin,
  unregisterPlugin,
  writePluginsConfig,
  disposePluginIfInitialized,
  initializeActivePlugins,
} from "../../src/lib/plugins/registry";
import { enqueuePerKey } from "../../src/lib/agent/write-queue";
import type { PluginContext, PluginDefinition, PluginStatus } from "../../src/lib/plugins/types";

const ID = "probe-lifecycle";

function plugin(overrides: Partial<PluginDefinition>): PluginDefinition {
  return {
    manifest: { id: ID, name: ID, version: "0.0.0", type: "server-plugin", provides: [] },
    hooks: {},
    ...overrides,
  };
}

async function patch(active: boolean, pluginId = ID): Promise<{ status: number; error?: string }> {
  const res = await PATCH(
    new NextRequest("http://local/api/plugins", { method: "PATCH", body: JSON.stringify({ pluginId, active }) }),
  );
  const body = (await res.json()) as { error?: string };
  return { status: res.status, error: body.error };
}

async function statusOf(pluginId = ID): Promise<PluginStatus | undefined> {
  const res = await GET();
  const { plugins } = (await res.json()) as { plugins: PluginStatus[] };
  return plugins.find((p) => p.id === pluginId);
}

async function isActive(pluginId = ID): Promise<boolean | undefined> {
  return (await statusOf(pluginId))?.active;
}

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("plugin-lifecycle-errors"); });
test.afterEach(async () => {
  // Replace with a plugin whose dispose cannot throw before removing it, so a
  // test's failing fixture can't break the teardown.
  registerPlugin(plugin({}));
  await unregisterPlugin(ID);
  await env.cleanup();
});

test("a plugin whose initialize() throws is not switched on, and the cause reaches Settings", async () => {
  registerPlugin(plugin({ initialize: async () => { throw new Error("boom: cannot reach the scheduler"); } }));

  const res = await patch(true);
  expect(res.status).toBe(500);
  expect(res.error).toContain("boom: cannot reach the scheduler");
  expect(await isActive()).toBe(false);
});

test("after a failed start, switching it on again retries initialize()", async () => {
  let attempts = 0;
  registerPlugin(plugin({
    initialize: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom: first start fails");
    },
  }));

  expect((await patch(true)).status).toBe(500);
  expect((await patch(true)).status).toBe(200);
  expect(attempts).toBe(2);
  expect(await isActive()).toBe(true);
});

test("a plugin whose dispose() throws is still switched off, and the cause reaches Settings", async () => {
  registerPlugin(plugin({
    initialize: async () => {},
    dispose: async () => { throw new Error("boom: socket would not close"); },
  }));
  expect((await patch(true)).status).toBe(200);

  const res = await patch(false);
  expect(res.status).toBe(500);
  expect(res.error).toContain("boom: socket would not close");
  // The user's choice stands: its hooks must stop running.
  expect(await isActive()).toBe(false);
});

test("unregistering a started plugin whose dispose() throws reports it, and still removes the plugin", async () => {
  registerPlugin(plugin({
    initialize: async () => {},
    dispose: async () => { throw new Error("boom: dispose failed"); },
  }));
  expect((await patch(true)).status).toBe(200);

  await expect(unregisterPlugin(ID)).rejects.toThrow("boom: dispose failed");
  expect(await isActive()).toBeUndefined();
});

// The memory plugin's own lifecycle (057 FR-011, AS3.3; design §3.6, §8 row 17).
// `initialize`, `dispose` and `setConfig` caught their failures, logged the
// message and resolved — so switching memory on with a broken scheduler
// answered 200, Settings showed it on, and its jobs never ran. Its mutex
// (`runLifecycle`) awaited the previous step's promise: once the catches go,
// one failed step would fail every step after it with the old error. And it
// was a module-level variable, so two module instances did not serialise each
// other at all.
test.describe("the memory plugin", () => {
  const MEMORY = "bos-memory";
  /** A file where the scheduler's job store directory should be. */
  const system = () => join(env.dir, "vfs", "Documents", "System");
  const breakScheduler = () => {
    mkdirSync(join(env.dir, "vfs", "Documents"), { recursive: true });
    writeFileSync(system(), "not a directory");
  };
  const fixScheduler = () => rmSync(system(), { force: true, recursive: true });

  test.afterEach(async () => {
    fixScheduler();
    await disposePluginIfInitialized(MEMORY);
    resetSchedulerState();
    delete (globalThis as Record<string, unknown>).__bosHookSetLastErrors;
  });

  test("a scheduler that fails makes switching it on fail with the cause, and it stays off; fixed, the next try works", async () => {
    breakScheduler();
    const res = await patch(true, MEMORY);
    expect(res.status).toBe(500);
    expect(res.error).toMatch(/bos-memory: initialize\(\) failed: .+/);
    expect(await isActive(MEMORY)).toBe(false);
    expect((await statusOf(MEMORY))?.lastError).toMatchObject({ what: "initialize() failed" });

    fixScheduler();
    expect((await patch(true, MEMORY)).status).toBe(200);
    expect(await isActive(MEMORY)).toBe(true);
  });

  test("at boot, a plugin that cannot start is its last error, and the others still start", async () => {
    let started = false;
    registerPlugin(plugin({ initialize: async () => void (started = true) }));
    await writePluginsConfig({ active: [MEMORY, ID], disabled: [], config: {} });
    breakScheduler();

    await initializeActivePlugins();

    expect(started).toBe(true);
    expect((await statusOf(MEMORY))?.lastError).toMatchObject({ what: "initialize() failed" });
  });

  // ensureDefaultPlugins (every Settings load, the first run) switched the
  // built-ins on in plugins.json without starting them. On a fresh install the
  // boot step has nothing to start yet — plugins.json is empty — so memory was
  // "on" with no scheduler jobs until the next restart; and a memory whose
  // switch-on had just failed was switched straight back on by the next load.
  test("a Settings load that switches a default on starts it: memory's jobs are seeded", async () => {
    expect(await isActive(MEMORY)).toBe(true);
    const store = JSON.parse(readFileSync(join(env.dir, "vfs", "Documents", "System", "scheduler-jobs.json"), "utf8")) as { jobs: { id: string }[] };
    expect(store.jobs.map((j) => j.id)).toEqual(expect.arrayContaining(["system:memory.fast-loop", "system:memory.slow-loop"]));
  });

  test("a default that cannot start is left off by a Settings load, with its last error", async () => {
    breakScheduler();
    const row = await statusOf(MEMORY);
    expect(row?.active).toBe(false);
    expect(row?.lastError).toMatchObject({ what: "initialize() failed" });
  });

  test("its steps queue process-wide: a step queued after another module instance's runs after it", async () => {
    const other = freshModule<{ default: PluginDefinition }>(require.resolve("../../src/plugins/memory/index"));
    const ctx: PluginContext = { dataDir: env.dir, readTranscript: async () => [], log: () => undefined };
    const order: string[] = [];
    const step = other.default.initialize!(ctx).then(() => void order.push("initialize"));
    const after = enqueuePerKey("plugins.bos-memory.lifecycle", async () => void order.push("queued after it"));
    await Promise.all([step, after]);
    expect(order).toEqual(["initialize", "queued after it"]);
  });
});
