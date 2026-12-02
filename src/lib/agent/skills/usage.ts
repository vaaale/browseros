import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";

// Per-skill usage telemetry, kept in a sidecar so it never pollutes SKILL.md.
// Drives the Curator's staleness decisions.
// Resolved per call — never at module load (see bos-lint/no-module-scope-data-path).
const file = () => path.join(dataDir(), "skills", ".usage.json");

export interface UsageRecord {
  useCount: number;
  patchCount: number;
  lastActivityAt: number;
}
type UsageMap = Record<string, UsageRecord>;

/** No file yet: no usage. A damaged file is an error — read as "no usage", the
 *  next write would reset every count, and the Curator retires skills it
 *  believes are unused. */
async function read(): Promise<UsageMap> {
  return ((await readJsonFile(file(), "skill usage file skills/.usage.json")) as UsageMap | undefined) ?? {};
}

async function write(map: UsageMap): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  await writeFileAtomic(file(), JSON.stringify(map, null, 2));
}

export async function touchSkill(id: string, kind: "use" | "patch" = "use"): Promise<void> {
  const map = await read();
  const r = map[id] ?? { useCount: 0, patchCount: 0, lastActivityAt: 0 };
  if (kind === "use") r.useCount += 1;
  else r.patchCount += 1;
  r.lastActivityAt = Date.now();
  map[id] = r;
  await write(map);
}

export async function allUsage(): Promise<UsageMap> {
  return read();
}
