// The plugin context offers no dead, non-atomic file API (055 D-2, FR-003).
//
//   npm run test:unit -- tests/assistant/plugin-context.test.ts
//
// buildPluginContext gave every built-in plugin `readFile`/`writeFile` rooted at
// `data/plugins/<id>/` — a path retired with the item model — and `writeFile`
// was a plain fs.promises.writeFile, not writeFileAtomic. Nothing called either.
// A trap waiting for its first user, removed before it gets one.
//
// Driven through PATCH /api/plugins — the route Settings → Hooks uses to switch
// a plugin on — because that is where a plugin is handed its context.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { existsSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { PATCH } from "../../src/app/api/plugins/route";
import { registerPlugin, unregisterPlugin } from "../../src/lib/plugins/registry";
import { dataDir } from "../../src/os/data-dir";
import type { PluginContext, PluginDefinition } from "../../src/lib/plugins/types";

const ID = "probe-context";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("plugin-context");
});
test.afterEach(async () => {
  await unregisterPlugin(ID);
  await env.cleanup();
});

test("a plugin is handed dataDir, readTranscript and log — and no file API", async () => {
  let ctx: PluginContext | undefined;
  const probe: PluginDefinition = {
    manifest: { id: ID, name: ID, version: "0.0.0", type: "server-plugin", provides: [] },
    hooks: {},
    initialize: async (c) => {
      ctx = c;
    },
  };
  registerPlugin(probe);

  const res = await PATCH(
    new NextRequest("http://local/api/plugins", { method: "PATCH", body: JSON.stringify({ pluginId: ID, active: true }) }),
  );
  expect(res.status).toBe(200);

  expect(Object.keys(ctx ?? {}).sort()).toEqual(["dataDir", "log", "readTranscript"]);
  expect(existsSync(path.join(dataDir(), "plugins", ID))).toBe(false);
});
