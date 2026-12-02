// The one-time migration of legacy plugin config files tells "no file" from
// "a file it could not read".
//
//   npm run test:unit -- tests/assistant/plugin-legacy-config.test.ts
//
// The bug: `migrateLegacyPluginConfigs()` read each legacy file inside
//
//     try { … JSON.parse(await fs.readFile(…)) … } catch { // No legacy file — skip. }
//
// so a compaction.json it could not PARSE was reported as "no legacy file",
// and the `.plugins-migrated` marker was then written anyway — the settings in
// it were dropped for good, silently, and never retried. Only a missing file is
// an expected absence.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { migrateLegacyPluginConfigs } from "../../src/lib/plugins/legacy-config";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("plugin-legacy-config");
  mkdirSync(join(env.dir, "config"), { recursive: true });
});
test.afterEach(() => env.cleanup());

const marker = () => join(env.dir, "config", ".plugins-migrated");
const pluginsJson = () => JSON.parse(readFileSync(join(env.dir, "config", "plugins.json"), "utf8"));

test("no legacy files: nothing to migrate, and the migration is marked done", async () => {
  await migrateLegacyPluginConfigs();
  expect(existsSync(marker())).toBe(true);
});

test("a readable legacy file is migrated into plugins.json", async () => {
  writeFileSync(join(env.dir, "config", "compaction.json"), JSON.stringify({ threshold: 0.7 }));
  await migrateLegacyPluginConfigs();
  expect(pluginsJson().config["bos-compaction"]).toEqual({ threshold: 0.7 });
  expect(existsSync(marker())).toBe(true);
});

test("an unreadable legacy file fails the migration and leaves it to retry", async () => {
  writeFileSync(join(env.dir, "config", "memoryLoops.json"), "{ not json");
  await expect(migrateLegacyPluginConfigs()).rejects.toThrow(/memoryLoops\.json/);
  expect(existsSync(marker())).toBe(false);
});
