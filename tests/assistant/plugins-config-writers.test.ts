// Every change to plugins.json survives, whoever writes it and from which
// module instance (spec 057 design §3.2 "One writer for plugins.json", S2, §8
// row 44).
//
//   npm run test:unit -- tests/assistant/plugins-config-writers.test.ts
//
// plugins.json (`data/config/plugins.json`) is read-modify-written by
// savePluginSettings (Settings → Hooks), ensureDefaultPlugins (every Settings
// load and the runs route), patchPluginConfig (the compaction settings tab and
// the memory plugin's setConfig), the legacy-config migration at boot — and,
// from 057, by the item plugin loader at install. Each read the whole file,
// changed its part and wrote the whole file back, unordered, so two writers
// that overlapped lost one change. Next compiles instrumentation.ts and the
// route handlers into separate module graphs, so the order must hold across
// module instances too.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { readPluginsConfig, patchPluginConfig } from "../../src/lib/plugins/registry";
import { savePluginSettings, ensureDefaultPlugins, enableItemHookSets } from "../../src/lib/plugins/settings";
import { migrateLegacyPluginConfigs } from "../../src/lib/plugins/legacy-config";
import "../../src/plugins/builtins";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("plugins-config-writers");
});
test.afterEach(() => env.cleanup());

test("writers that overlap — from two module instances — lose no change", async () => {
  // A pre-plugins.json settings file, as an older BOS left it: the migration's input.
  mkdirSync(join(env.dir, "config"), { recursive: true });
  writeFileSync(join(env.dir, "config", "compaction.json"), JSON.stringify({ clearThreshold: 0.4 }));
  const otherRegistry = freshModule<typeof import("../../src/lib/plugins/registry")>(require.resolve("../../src/lib/plugins/registry"));

  await Promise.all([
    savePluginSettings("probe-a", { config: { a: 1 } }),
    patchPluginConfig("probe-b", { b: 2 }),
    otherRegistry.patchPluginConfig("probe-c", { c: 3 }),
    migrateLegacyPluginConfigs(),
    ensureDefaultPlugins(),
    enableItemHookSets(["probe-item:turn"]),
  ]);

  const config = await readPluginsConfig();
  expect(config.config).toMatchObject({
    "probe-a": { a: 1 },
    "probe-b": { b: 2 },
    "probe-c": { c: 3 },
    "bos-compaction": { clearThreshold: 0.4 },
  });
  expect(config.active).toEqual(expect.arrayContaining(["bos-compaction", "bos-memory", "bos-self-heal", "probe-item:turn"]));
});
