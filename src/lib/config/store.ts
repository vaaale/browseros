import "server-only";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { secretValuesChanged } from "@/lib/config/secret-values";

/** Resolved per call, NOT captured at module scope. `dataDir()` is env-driven
 *  (`BOS_DATA_DIR`) and BOS changes it at runtime — a feature-branch data clone
 *  and a per-user container both point it somewhere else — so a module-scope
 *  constant serves whatever path happened to be current the first time this
 *  module was imported. */
function dir(): string {
  return path.join(dataDir(), "config");
}

/** Generic per-namespace JSON config storage (data/config/<ns>.json).
 *
 *  A namespace with no file yet is empty. A file that exists but cannot be read
 *  or parsed THROWS: returned as `{}`, `patchNamespace` would merge one changed
 *  field into nothing and write that back, wiping every other setting in it. */
export async function readNamespace(ns: string): Promise<Record<string, unknown>> {
  const parsed = await readJsonFile(path.join(dir(), `${ns}.json`), `settings file ${ns}.json`);
  if (parsed === undefined) return {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`settings file ${ns}.json is damaged (not a JSON object)`);
  }
  return parsed as Record<string, unknown>;
}

/** Every write to one namespace file runs in its turn, in the order asked —
 *  a patch's read and write inside the same turn — so two overlapping changes
 *  both land (role-play N-11: two Settings changes at once lost one). Keyed by
 *  the resolved file, so two data dirs never queue behind each other. A write
 *  may have changed a secret setting's value: the log redacts the new one
 *  from the next record on (004 FR-005a). */
function inTurn<T>(ns: string, task: (file: string) => Promise<T>): Promise<T> {
  const file = path.join(dir(), `${ns}.json`);
  return enqueuePerKey(`config-namespace:${file}`, async () => {
    try {
      return await task(file);
    } finally {
      secretValuesChanged();
    }
  });
}

export async function writeNamespace(ns: string, values: Record<string, unknown>): Promise<void> {
  await inTurn(ns, (file) => writeFileAtomic(file, JSON.stringify(values, null, 2)));
}

export async function patchNamespace(ns: string, patch: Record<string, unknown>): Promise<Record<string, unknown>> {
  return updateNamespace(ns, (stored) => ({ ...stored, ...patch }));
}

/** Read, change and write one namespace in ONE turn of its queue: what `next`
 *  decides from the stored values cannot be split by another save (070
 *  design D-14). Answers what was written. */
export async function updateNamespace(ns: string, next: (stored: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>> {
  return inTurn(ns, async (file) => {
    const values = next(await readNamespace(ns));
    await writeFileAtomic(file, JSON.stringify(values, null, 2));
    return values;
  });
}

/**
 * The git committer identity BOS uses for commits it makes on the user's
 * behalf — tags, rebases, merges, and every repo BOS itself `git init`s (spec
 * stores, the user's marketplaces) — sourced from Settings → Versions (namespace
 * "self-modification"). Falls back to "BrowserOS" <bos@localhost> when unset,
 * so a fresh instance with no configured identity never hard-fails on
 * "Committer identity unknown". A leaf helper (this file only touches the
 * filesystem) so every git-writing module can depend on it without pulling in
 * the full config registry.
 */
export async function getGitIdentity(): Promise<{ name: string; email: string }> {
  const s = await readNamespace("self-modification");
  const name = typeof s.gitName === "string" && s.gitName.trim() ? s.gitName.trim() : "BrowserOS";
  const email = typeof s.gitEmail === "string" && s.gitEmail.trim() ? s.gitEmail.trim() : "bos@localhost";
  return { name, email };
}
