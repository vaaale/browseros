import "server-only";
import path from "path";
import { logger } from "@/lib/logging";
import { serviceRegistry } from "@/core/service/ServiceRegistry";
import { listInstalledItems } from "@/system/items/installed";
import { readPluginManifestAt } from "@/lib/bos-plugins/manifest";
import * as eventsApi from "@/lib/events/api";
import * as eventStore from "@/lib/events/store";
import { CORE_EVENTS, type EventTypeInfo } from "@/lib/events/catalogue";
import {
  capableEventApps,
  chooseEventOpen,
  eventLookupKeys,
  normalizeEventKey,
  type EventAnswer,
  type EventsListing,
} from "@/os/associations";
import type { AppManifest, EventEmitDeclaration } from "@/os/types";
import { readAssociations } from "./config";
import { answerForFile } from "./open";
import { allApps } from "./registry";

// 086: which event types BOS knows. Whatever emits declares what it emits
// (`emits`); a type seen but declared by no one is listed too, marked undeclared —
// emitting an undeclared type stays allowed (037).

export interface KnownEventType {
  type: string;
  displayName: string;
  description?: string;
  /** The payload field that holds a VFS path, when the event refers to a file. */
  file?: string;
  /** Who said so: core's catalogue, an app, a service, a plugin, or only an app's handler that names it. */
  declaredBy: "core" | "app" | "service" | "plugin" | "handler" | "seen";
  declaredById?: string;
  /** Seen in the event store, declared by no one. */
  undeclared: boolean;
}

export interface EventSources {
  core: EventTypeInfo[];
  apps: AppManifest[];
  services: { id: string; name: string; emits?: EventEmitDeclaration[] }[];
  plugins: { id: string; name: string; emits?: EventEmitDeclaration[] }[];
  /** Types present in the event store. */
  seen: string[];
}

/** The union of what is declared, in the order of who declared it (core, apps,
 *  services, plugins): the first declaration of a type names it, and a payload `file`
 *  field from any of them is kept. Sorted by namespace, then name. */
export function mergeKnownTypes(src: EventSources): KnownEventType[] {
  const byType = new Map<string, KnownEventType>();
  const add = (info: EventTypeInfo, declaredBy: KnownEventType["declaredBy"], declaredById?: string) => {
    const existing = byType.get(info.type);
    if (existing) {
      if (info.file && !existing.file) existing.file = info.file;
      return;
    }
    byType.set(info.type, {
      type: info.type,
      displayName: info.displayName,
      ...(info.description ? { description: info.description } : {}),
      ...(info.file ? { file: info.file } : {}),
      declaredBy,
      ...(declaredById ? { declaredById } : {}),
      undeclared: false,
    });
  };
  for (const e of src.core) add(e, "core");
  for (const app of src.apps) for (const e of app.emits ?? []) add(e, "app", app.id);
  for (const s of src.services) for (const e of s.emits ?? []) add(e, "service", s.id);
  for (const p of src.plugins) for (const e of p.emits ?? []) add(e, "plugin", p.id);
  // A concrete type an app handles but nobody declared: known by the handler that names it.
  for (const app of src.apps) {
    for (const h of app.eventHandlers ?? []) {
      if (normalizeEventKey(h.type)?.kind === "type") add({ type: h.type, displayName: h.displayName, ...(h.description ? { description: h.description } : {}) }, "handler", app.id);
    }
  }
  for (const type of src.seen) {
    if (!byType.has(type)) byType.set(type, { type, displayName: type, declaredBy: "seen", undeclared: true });
  }
  return [...byType.values()].sort((a, b) => a.type.localeCompare(b.type));
}

/** Everything that declares or has seen an event type, read now. A plugin whose
 *  manifest cannot be read is left out of the catalogue and LOGGED with its cause —
 *  one damaged item must not take the whole list down (the same containment as the
 *  installed-app scan); its own install and load already fail loudly. */
export async function gatherEventSources(apps?: AppManifest[]): Promise<EventSources> {
  await eventStore.initStore();
  const plugins: EventSources["plugins"] = [];
  for (const item of await listInstalledItems()) {
    if (!item.facets.plugin || item.broken) continue;
    try {
      const { manifest } = await readPluginManifestAt(path.join(item.itemPath, "plugin"), item.id);
      plugins.push({ id: item.id, name: manifest.name ?? item.id, emits: manifest.emits });
    } catch (err) {
      logger().error("associations", `could not read the plugin manifest of ${item.id}; its emits are left out of the event types`, undefined, { error: (err as Error).message });
    }
  }
  return {
    core: CORE_EVENTS,
    apps: apps ?? (await allApps()),
    services: serviceRegistry().getAllServices().map((d) => ({ id: d.manifest.id, name: d.manifest.name, emits: d.manifest.emits })),
    plugins,
    seen: [...new Set(eventStore.listAll().map((e) => e.type))],
  };
}

async function eventAssociations(): Promise<{ events: Record<string, string>; configError: string | null }> {
  try {
    return { events: (await readAssociations()).events, configError: null };
  } catch (err) {
    // Deliberate containment, said out loud: Open falls back to the detail view and
    // the answer carries the reason. Logged with its cause.
    const configError = (err as Error).message;
    logger().error("associations", "could not read the associations; Open falls back to the event's detail view", undefined, { error: configError });
    return { events: {}, configError };
  }
}

/** Every event type BOS knows, for validation and the Settings tab. */
export async function knownEventTypes(apps?: AppManifest[]): Promise<KnownEventType[]> {
  return mergeKnownTypes(await gatherEventSources(apps));
}

/** `GET /api/associations/events`: each known type with the apps that can handle it,
 *  its own association, and the one its namespace gives it. */
export async function answerForEventTypes(): Promise<EventsListing> {
  const apps = await allApps();
  const types = await knownEventTypes(apps);
  const { events, configError } = await eventAssociations();
  return {
    types: types.map((t) => {
      const ns = eventLookupKeys(t.type).slice(1).find((k) => events[k]);
      return { ...t, capable: capableEventApps(t.type, apps), own: events[t.type] ?? null, inherited: ns ? { key: ns, appId: events[ns] } : null };
    }),
    associations: events,
    configError,
  };
}

/** `GET /api/associations/event`: the one answer about an event — what Open uses,
 *  what Open with lists, and the file it refers to (its own Open and Open with). */
export async function answerForEvent(id: string): Promise<EventAnswer> {
  const [apps, record] = await Promise.all([allApps(), eventsApi.getEvent(id)]);
  const { events, configError } = await eventAssociations();
  const { open, skipped } = chooseEventOpen(record.type, apps, events);

  let file: EventAnswer["file"] = null;
  let fileProblem: string | null = null;
  const fileField = (await knownEventTypes(apps)).find((t) => t.type === record.type)?.file;
  if (fileField) {
    const value = record.payload?.[fileField];
    if (typeof value !== "string" || !value.startsWith("/")) {
      fileProblem = `this event's type says the payload field "${fileField}" holds a file path, and it holds ${value === undefined ? "nothing" : JSON.stringify(value)}`;
    } else {
      try {
        file = { path: value, answer: await answerForFile(value) };
      } catch (err) {
        // The event still answers: the file it names is gone or unreadable, and the
        // answer says why instead of failing the whole event.
        file = { path: value, error: (err as Error).message };
      }
    }
  }
  return { event: { id: record.id, type: record.type, sequence: record.sequence }, open, skipped, capable: capableEventApps(record.type, apps), file, fileProblem, configError };
}
