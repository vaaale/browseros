import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { AGENT_PERMISSIONS_FILE } from "@/os/asset-bookkeeping";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { PERMISSION_FIELDS, type PermissionField, type PermissionOverlay } from "@/lib/agent/agent-permissions";

// The one reader and writer of an item agent's permission overlay,
// `data/agents/<id>/.permissions.json` (068 FR-001, C-1; design ADR-2).
//
// - Read: `undefined` only for no file. A file that cannot be read, is not
//   JSON, is not an object, or holds a field that is not `{ add: string[],
//   remove: string[] }` is DAMAGED — an error naming the file and what is
//   wrong, never "no overlay": read as none, the agent would run on its item's
//   defaults and the next save would write over what the user allowed.
// - Write: atomic (a DataFS clone shares the file by hardlink; a new inode
//   leaves the canonical one untouched). Unknown top-level keys — a newer
//   BOS's — are kept. An overlay with nothing left is no file: "no overlay"
//   and "the user changed nothing" are one state.
// - Every read-modify-write of one file runs on `enqueuePerKey(<file>)`, so two
//   Settings windows cannot lose each other's change within a process.

/** The overlay file exists and is not an overlay. */
export class AgentPermissionsDamagedError extends Error {
  readonly file: string;
  constructor(message: string, file: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AgentPermissionsDamagedError";
    this.file = file;
  }
}

const fileOf = (agentDir: string) => path.join(agentDir, AGENT_PERMISSIONS_FILE);

const damaged = (file: string, what: string, cause?: unknown) =>
  new AgentPermissionsDamagedError(
    `${file} is damaged: ${what} — delete it to return to the item's defaults for this agent`,
    file,
    cause === undefined ? undefined : { cause },
  );

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The file's whole content, validated; undefined for no file. */
async function readStored(file: string): Promise<Record<string, unknown> | undefined> {
  let parsed: unknown;
  try {
    parsed = await readJsonFile(file);
  } catch (err) {
    // readJsonFile answers only "absent" (undefined) itself; anything it throws
    // — unreadable, not JSON — is this file being damaged, said as such.
    throw damaged(file, (err as Error).message, err);
  }
  if (parsed === undefined) return undefined;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw damaged(file, "it is not an object");
  const stored = parsed as Record<string, unknown>;
  for (const field of PERMISSION_FIELDS) {
    if (!(field in stored)) continue;
    const value = stored[field] as { add?: unknown; remove?: unknown } | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw damaged(file, `${field} is not { add, remove }`);
    if (!isStringList(value.add)) throw damaged(file, `${field}.add is not a list of strings`);
    if (!isStringList(value.remove)) throw damaged(file, `${field}.remove is not a list of strings`);
  }
  return stored;
}

function overlayOf(stored: Record<string, unknown>): PermissionOverlay {
  const overlay: PermissionOverlay = {};
  for (const field of PERMISSION_FIELDS) {
    const value = stored[field] as { add: string[]; remove: string[] } | undefined;
    if (value) overlay[field] = { add: [...value.add], remove: [...value.remove] };
  }
  return overlay;
}

/** Write under the file's queue slot (the caller holds it). */
async function writeHeld(file: string, overlay: PermissionOverlay): Promise<void> {
  const stored = (await readStored(file)) ?? {};
  const known = new Set<string>(PERMISSION_FIELDS);
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(stored).filter(([key]) => !known.has(key)));
  for (const field of PERMISSION_FIELDS) {
    const value = overlay[field as PermissionField];
    if (value && (value.add.length || value.remove.length)) out[field] = { add: value.add, remove: value.remove };
  }
  if (Object.keys(out).length === 0) {
    await fs.rm(file, { force: true });
    return;
  }
  await writeFileAtomic(file, JSON.stringify(out, null, 2) + "\n");
}

/** The overlay, or undefined when the agent has none. */
export async function readAgentPermissions(agentDir: string): Promise<PermissionOverlay | undefined> {
  const stored = await readStored(fileOf(agentDir));
  return stored === undefined ? undefined : overlayOf(stored);
}

/** Write the overlay; an empty one removes the file. */
export async function writeAgentPermissions(agentDir: string, overlay: PermissionOverlay): Promise<void> {
  const file = fileOf(agentDir);
  await enqueuePerKey(file, () => writeHeld(file, overlay));
}

/** Read-modify-write the overlay, one at a time per file. `change` gets the
 *  current overlay (undefined: none) and returns the next one. */
export async function updateAgentPermissions(
  agentDir: string,
  change: (current: PermissionOverlay | undefined) => PermissionOverlay,
): Promise<void> {
  const file = fileOf(agentDir);
  await enqueuePerKey(file, async () => {
    const stored = await readStored(file);
    await writeHeld(file, change(stored === undefined ? undefined : overlayOf(stored)));
  });
}

/** Remove the overlay, if there is one. Any failure but its absence propagates:
 *  the callers are an uninstall and an update, irreversible steps. */
export async function removeAgentPermissions(agentDir: string): Promise<void> {
  const file = fileOf(agentDir);
  await enqueuePerKey(file, () => fs.rm(file, { force: true }));
}
