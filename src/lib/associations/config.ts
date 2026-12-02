import "server-only";
import { readNamespace, updateNamespace } from "@/lib/config/store";
import { coversEventKey, coversKey, FILE_ASSOCIATION, normalizeEventKey, normalizeFileKey } from "@/os/associations";
import type { ConfigRegistration } from "@/lib/config/registry";
import { allApps, typesOfKey } from "./registry";
import { knownEventTypes } from "./events";

// 086 ADR-4: the user's associations — one app per key — kept as the config
// namespace `app-associations` (data/config/app-associations.json). They are the
// ONLY thing that decides what Open uses; an app declares what it can handle,
// never what it should be the default for.

export const NAMESPACE = "app-associations";

export interface Associations {
  /** `.md` | `text/markdown` | `video/*` → an app id. */
  files: Record<string, string>;
  /** An exact event type or a namespace (`com.bos.self-heal.*`) → an app id, or `@file`. */
  events: Record<string, string>;
}

function mapOf(raw: unknown, field: string): Record<string, string> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.values(raw).some((v) => typeof v !== "string")) {
    throw new Error(`settings file ${NAMESPACE}.json is damaged: ${field} must be an object whose values are app ids`);
  }
  return raw as Record<string, string>;
}

/** The saved associations. A damaged file THROWS, naming it — read as "none",
 *  the next save would write over whatever was in it. */
export async function readAssociations(): Promise<Associations> {
  const stored = await readNamespace(NAMESPACE);
  return { files: mapOf(stored.files, "files"), events: mapOf(stored.events, "events") };
}

/** The `files` map to save, judged: every key must be a file key (stored
 *  normalised) and every NEW or CHANGED entry must name an installed app that
 *  declared the key. An entry already saved and not changed is kept as it is —
 *  an app uninstalled since must not block editing the others. */
async function judgeFiles(next: Record<string, string>, current: Record<string, string>): Promise<Record<string, string>> {
  const apps = await allApps();
  const out: Record<string, string> = {};
  for (const [rawKey, appId] of Object.entries(next)) {
    const key = normalizeFileKey(rawKey);
    if (!key) {
      throw new Error(`"${rawKey}" is not a file type: write an extension (.md), a MIME type (text/markdown) or a MIME family (video/*)`);
    }
    if (key.key in out) throw new Error(`"${rawKey}" is the same file type as another entry (${key.key})`);
    if (current[key.key] !== appId) {
      const app = apps.find((a) => a.id === appId);
      if (!app) throw new Error(`"${appId}" is not installed`);
      const types = await typesOfKey(key);
      if (!(app.fileHandlers ?? []).some((d) => coversKey(d, key, types))) {
        throw new Error(`${app.name} does not declare ${key.key} (or a type that covers it) — only an app that declared it can be chosen`);
      }
    }
    out[key.key] = appId;
  }
  return out;
}

/** The `events` map to save, judged like `files`: every key an event type or a
 *  namespace (not `*`), every NEW or CHANGED entry an installed app with a handler
 *  covering the key — or `@file`, only where an event of that key refers to a file. */
async function judgeEvents(next: Record<string, string>, current: Record<string, string>): Promise<Record<string, string>> {
  const apps = await allApps();
  const out: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(next)) {
    const key = normalizeEventKey(rawKey);
    if (!key || key.kind === "all") {
      throw new Error(`"${rawKey}" is not an event type: write a type (com.bos.self-heal.fix_ready) or a namespace (com.bos.self-heal.*)`);
    }
    if (current[key.key] !== value) {
      if (value === FILE_ASSOCIATION) {
        const prefix = key.kind === "namespace" ? key.key.slice(0, -1) : null;
        const types = await knownEventTypes(apps);
        const hasFile = types.some((t) => (prefix === null ? t.type === key.key : t.type.startsWith(prefix)) && t.file);
        if (!hasFile) throw new Error(`${FILE_ASSOCIATION} cannot be set for ${key.key}: no event of that type declares that it refers to a file`);
      } else {
        const app = apps.find((a) => a.id === value);
        if (!app) throw new Error(`"${value}" is not installed`);
        if (!(app.eventHandlers ?? []).some((d) => coversEventKey(d, key.key))) {
          throw new Error(`${app.name} has no handler for ${key.key} — only an app that declared one can be chosen`);
        }
      }
    }
    out[key.key] = value;
  }
  return out;
}

export function associationsRegistration(): ConfigRegistration {
  return {
    schema: {
      namespace: NAMESPACE,
      title: "Associations",
      description: "Which app opens a file — or an event — by default. Right-click → Open with always lists every app that can handle it.",
      order: 8.5,
      customComponent: "app-associations",
      // Opened at a file (the Files app's "Change default…") or at an event type (the
      // Event Viewer's): the section says which, and the item is its path or type (086).
      link: { sections: ["files", "events"], item: "file" },
      fields: [
        { key: "files", label: "File associations", type: "map", description: 'One app per file type: an extension (".md"), a MIME type ("text/markdown") or a family ("video/*").' },
        { key: "events", label: "Event associations", type: "map", description: 'One app per event type or namespace ("com.bos.self-heal.*"); "@file" opens the file an event refers to.' },
      ],
    },
    load: async () => {
      const { files, events } = await readAssociations();
      return { files, events };
    },
    save: async (patch) => {
      if (patch.files === undefined && patch.events === undefined) return;
      const current = await readAssociations();
      const files = patch.files === undefined ? undefined : await judgeFiles(patch.files as Record<string, string>, current.files);
      const events = patch.events === undefined ? undefined : await judgeEvents(patch.events as Record<string, string>, current.events);
      await updateNamespace(NAMESPACE, (stored) => ({ ...stored, ...(files ? { files } : {}), ...(events ? { events } : {}) }));
    },
  };
}
