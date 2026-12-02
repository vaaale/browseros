import "server-only";
import { BUILTIN_APPS } from "@/os/apps";
import { listInstalledManifests } from "@/lib/apps/store";
import { getMimeDatabase, ancestorsOf, canonicalMime } from "@/lib/mime/database";
import { candidatesForName } from "@/lib/mime/resolve";
import { coversKey, normalizeFileKey, type KeyCandidates, type TypeFacts, type CapableApp } from "@/os/associations";
import type { AppManifest } from "@/os/types";

// 086: "which apps can handle this?" — a pure DERIVATION from the currently
// installed apps, recomputed on every request. Nothing is cached or persisted:
// there is no stale copy to invalidate when an app is uninstalled, and no
// re-registration to forget on some future install path (036's answer, now the
// answer for events too).

/** Every installed app, built-in and installed alike. A scan that fails is an
 *  error — not "no apps installed" (086 FR-003). */
export async function allApps(): Promise<AppManifest[]> {
  return [...BUILTIN_APPS, ...(await listInstalledManifests())];
}

/** What a key can be, as types: an extension's possible types, a type itself;
 *  nothing for a family. */
export async function typesOfKey(key: { kind: "extension" | "type" | "family"; key: string }): Promise<TypeFacts[]> {
  const db = await getMimeDatabase();
  if (key.kind === "family") return [];
  const mimes = key.kind === "type" ? [canonicalMime(db, key.key)] : candidatesForName(db, `x${key.key}`);
  return mimes.map((mime) => ({ mime, ancestors: ancestorsOf(db, mime) }));
}

/** A key, what it is, and the apps that may be chosen for it (only those that
 *  declared it). Throws, saying what a key is, for anything that is not one. */
export async function candidatesFor(rawKey: string, apps?: AppManifest[]): Promise<KeyCandidates> {
  const key = normalizeFileKey(rawKey);
  if (!key) {
    throw new KeyError(`"${rawKey}" is not a file type: write an extension (.md), a MIME type (text/markdown) or a MIME family (video/*)`);
  }
  const types = await typesOfKey(key);
  const out: CapableApp[] = [];
  for (const app of apps ?? (await allApps())) {
    const decl = app.fileHandlers?.find((d) => coversKey(d, key, types));
    if (decl) out.push({ appId: app.id, name: app.name, icon: app.icon, label: decl.label ?? app.name, capabilities: decl.capabilities, via: decl.type, decl });
  }
  return { key: key.key, kind: key.kind, types, apps: out };
}

/** A request that named something that is not a key — the caller's mistake (400). */
export class KeyError extends Error {
  override name = "KeyError";
}
