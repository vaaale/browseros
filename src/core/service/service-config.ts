import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { orAbsent } from "@/os/path-exists";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { isBlankSecret, maskSecrets } from "@/lib/config/mask";
import type { RuntimeState, ServiceDefinition } from "./types";

// A service's config (003-item-services FR-023): the JSON files in its config
// directory, `system/config/<id>/` — any number, named by the item — beside
// runtime.json, which BOS writes and nobody else. `/api/services/<id>/config`
// is a thin delegate over this module.
//
// Two rules on top of the files:
//  - A file that does not exist is absent; one that cannot be read, is not
//    JSON or is not a JSON object is an ERROR naming it — never left out of an
//    answer, never "not bound", and never the `{}` a patch is merged into and
//    written over the user's settings.
//  - The manifest's `secretFields` name keys of `<id>.json` (the file its
//    `configSchema` describes) whose values are secrets: masked in every answer
//    by the one masking policy (src/lib/config/mask.ts), kept by a blank save.

const RUNTIME_FILE = "runtime.json";

export interface ServiceConfigFileView {
  name: string;
  values: Record<string, unknown>;
  /** For each declared secret of this file: is a value stored? */
  secretsSet: Record<string, boolean>;
}

/** The keys of config file `name` that the service declares secret. */
export function secretKeysOf(def: ServiceDefinition, name: string): string[] {
  return name === def.id ? (def.manifest.secretFields ?? []) : [];
}

/** One of the service's config files: `undefined` when it does not exist;
 *  throws, naming it, when it is damaged. Values UNMASKED — server use only. */
export async function readServiceConfigFile(def: ServiceDefinition, name: string): Promise<Record<string, unknown> | undefined> {
  const file = path.join(def.configDirPath, `${name}.json`);
  const label = `config file ${name}.json of service "${def.id}"`;
  const parsed = await readJsonFile(file, label);
  if (parsed === undefined) return undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label} is damaged (not a JSON object)`);
  return parsed as Record<string, unknown>;
}

/** Every config file but runtime.json, secrets masked, and the runtime state
 *  (null while nothing is bound). A config directory that does not exist has
 *  no files. */
export async function readServiceConfig(def: ServiceDefinition): Promise<{ configFiles: ServiceConfigFileView[]; runtime: RuntimeState | null }> {
  const entries = (await orAbsent(fs.readdir(def.configDirPath))) ?? [];
  const configFiles: ServiceConfigFileView[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".json") || entry === RUNTIME_FILE) continue;
    const name = entry.replace(/\.json$/, "");
    const stored = await readServiceConfigFile(def, name);
    // Removed between the listing and the read: it is not there.
    if (stored === undefined) continue;
    configFiles.push({ name, ...maskSecrets(stored, secretKeysOf(def, name)) });
  }
  const runtime = (await readServiceConfigFile(def, "runtime")) as RuntimeState | undefined;
  return { configFiles, runtime: runtime ?? null };
}

/** Merge `patch` into config file `name` — a blank secret keeps the stored
 *  value — in that file's turn, and answer the file as stored, masked. A
 *  damaged file is refused (thrown), never written over. */
export async function patchServiceConfig(
  def: ServiceDefinition,
  name: string,
  patch: Record<string, unknown>,
): Promise<{ values: Record<string, unknown>; secretsSet: Record<string, boolean> }> {
  const secrets = secretKeysOf(def, name);
  const file = path.join(def.configDirPath, `${name}.json`);
  return enqueuePerKey(`service-config:${file}`, async () => {
    const next = { ...((await readServiceConfigFile(def, name)) ?? {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (secrets.includes(k) && isBlankSecret(v)) continue;
      next[k] = v;
    }
    await writeFileAtomic(file, JSON.stringify(next, null, 2));
    return maskSecrets(next, secrets);
  });
}
