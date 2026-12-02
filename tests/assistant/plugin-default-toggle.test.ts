// A default plugin switched off in Settings → Plugins stays off.
//
//   npm run test:unit -- tests/assistant/plugin-default-toggle.test.ts
//
// The bug: `ensureDefaultPlugins()` (src/lib/plugins/settings.ts) re-adds every
// default plugin missing from `plugins.json`'s `active` list —
//
//     if (!config.active.includes(d.id)) { config.active.unshift(d.id); … }
//
// — and it runs on EVERY `GET /api/plugins` (each time Settings → Plugins
// loads) and once per process in the runs route. "Missing from active" is
// exactly what switching a plugin off writes, so Memory or Compaction switched
// off was switched straight back on the next time the tab refreshed or the
// server restarted. Defaults must be activated once, not forever.
//
// Driven through the route handlers the Settings tab calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { GET, PATCH } from "../../src/app/api/plugins/route";

interface Status { id: string; active: boolean }

async function statuses(): Promise<Status[]> {
  const res = await GET();
  expect(res.status).toBe(200);
  return ((await res.json()) as { plugins: Status[] }).plugins;
}

async function setActive(pluginId: string, active: boolean): Promise<void> {
  const res = await PATCH(
    new NextRequest("http://local/api/plugins", {
      method: "PATCH",
      body: JSON.stringify({ pluginId, active }),
    }),
  );
  expect(res.status).toBe(200);
}

const isActive = (all: Status[], id: string) => all.find((p) => p.id === id)?.active;

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => { env = useTestDataDir("plugin-default-toggle"); });
test.afterEach(() => env.cleanup());

test("a fresh install has the default plugins switched on", async () => {
  const all = await statuses();
  expect(isActive(all, "bos-memory")).toBe(true);
  expect(isActive(all, "bos-compaction")).toBe(true);
});

test("a default plugin switched off is still off when Settings reloads", async () => {
  await statuses();
  await setActive("bos-memory", false);

  const reloaded = await statuses();
  expect(isActive(reloaded, "bos-memory")).toBe(false);
  // The other default is untouched.
  expect(isActive(reloaded, "bos-compaction")).toBe(true);
});

test("switching it back on works, and it then stays on", async () => {
  await statuses();
  await setActive("bos-memory", false);
  await statuses();
  await setActive("bos-memory", true);

  expect(isActive(await statuses(), "bos-memory")).toBe(true);
  expect(isActive(await statuses(), "bos-memory")).toBe(true);
});
