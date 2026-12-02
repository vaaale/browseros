import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { logger } from "@/lib/logging";
import { updatePluginsConfig } from "./registry";

// One-time migration of the config files the built-in plugins used before
// plugins.json existed: data/config/compaction.json → bos-compaction and
// data/config/memoryLoops.json → bos-memory. The legacy files are left in place;
// a `.plugins-migrated` marker stops it from running again.

const COMPONENT = "plugins";

const LEGACY: { file: string; pluginId: string }[] = [
  { file: "compaction.json", pluginId: "bos-compaction" },
  { file: "memoryLoops.json", pluginId: "bos-memory" },
];

const configDir = () => path.join(dataDir(), "config");

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

/** A legacy file's settings, or undefined when there is no such file. Anything
 *  else — unreadable, not JSON — throws: dropping it as "absent" would lose the
 *  user's settings for good, because the marker is written afterwards. */
async function readLegacy(file: string): Promise<Record<string, unknown> | undefined> {
  return (await readJsonFile(path.join(configDir(), file), `legacy plugin config ${file}`)) as
    | Record<string, unknown>
    | undefined;
}

/**
 * Migrate the legacy files into plugins.json. Runs once: the marker is written
 * only after every legacy file was either migrated or confirmed absent, so a
 * failure leaves the migration to be retried rather than marked done.
 */
export async function migrateLegacyPluginConfigs(): Promise<void> {
  const marker = path.join(configDir(), ".plugins-migrated");
  try {
    await fs.access(marker);
    return;
  } catch (err) {
    if (!isMissing(err)) throw err;
  }

  // Through the one plugins.json writer: the migration runs at boot, beside
  // the Settings routes and the item plugin loader.
  await updatePluginsConfig(async (config) => {
    let changed = false;
    for (const { file, pluginId } of LEGACY) {
      const legacy = await readLegacy(file);
      if (!legacy || Object.keys(legacy).length === 0 || config.config[pluginId]) continue;
      config.config[pluginId] = legacy;
      changed = true;
      logger().info(COMPONENT, "config.migrated", { data: { from: file, to: pluginId } });
    }
    if (!changed) return false;
  });
  await fs.mkdir(configDir(), { recursive: true });
  await writeFileAtomic(marker, new Date().toISOString());
}
