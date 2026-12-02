// 086: the pure half of the associations mechanism — framework-free, no React,
// no Node, no "server-only" — because the server registry, the Files app and
// Settings all read the same grammar. (src/os/types.ts is the same kind of file.)
// Never widen it with a Node or React dependency to save an import.

import type { AppEventHandlerDeclaration, AppFileHandlerDeclaration, AppManifest, FileHandlerCapability } from "./types";

// ── file keys ───────────────────────────────────────────────────────────────
// What a user writes in Settings → Associations and what a handler declares as
// its `type`: an extension (".md"), a MIME type ("text/markdown") or a MIME
// family ("video/*"). BOS defines no categories of its own; a family is the
// type's own first half.

export type FileKeyKind = "extension" | "type" | "family";

const MIME_PART = "[a-z0-9][a-z0-9!#$&^_.+-]*";
const EXTENSION = /^\.[a-z0-9][a-z0-9_+-]*(\.[a-z0-9][a-z0-9_+-]*)*$/;
const TYPE = new RegExp(`^${MIME_PART}/${MIME_PART}$`);
const FAMILY = new RegExp(`^${MIME_PART}/\\*$`);

/** A file key's kind and its normal (lowercased) form; null when it is none. */
export function normalizeFileKey(raw: string): { kind: FileKeyKind; key: string } | null {
  const key = raw.trim().toLowerCase();
  if (EXTENSION.test(key)) return { kind: "extension", key };
  if (FAMILY.test(key)) return { kind: "family", key };
  if (TYPE.test(key)) return { kind: "type", key };
  return null;
}

// ── event keys ──────────────────────────────────────────────────────────────
// An event type ("com.bos.self-heal.fix_ready"), a namespace pattern
// ("com.bos.self-heal.*"), and — in a handler's declaration only — "*", every
// event. (The type grammar is the kernel's: docs/dev/events/events.md §3.)

export type EventKeyKind = "type" | "namespace" | "all";

const EVENT_TYPE = /^[a-z0-9]+(\.[a-z0-9_-]+)+$/;
const EVENT_NAMESPACE = /^[a-z0-9]+(\.[a-z0-9_-]+)*\.\*$/;

export function normalizeEventKey(raw: string): { kind: EventKeyKind; key: string } | null {
  const key = raw.trim();
  if (key === "*") return { kind: "all", key };
  if (EVENT_TYPE.test(key)) return { kind: "type", key };
  if (EVENT_NAMESPACE.test(key)) return { kind: "namespace", key };
  return null;
}

/** The kind of an already-valid event key. */
export function eventPatternKind(key: string): EventKeyKind {
  return key === "*" ? "all" : key.endsWith(".*") ? "namespace" : "type";
}

// ── matching ────────────────────────────────────────────────────────────────
// A file as the matching sees it: its name, its type and every type that is a kind
// of (server: src/lib/mime). "Open with" and Open's re-check use `declMatches`;
// choosing an app for a key in Settings uses `coversKey`; they share one idea of
// when a declaration covers a type (`typeCovered`).

export interface FileFacts {
  name: string;
  mime: string;
  ancestors: string[];
}
export interface TypeFacts {
  mime: string;
  ancestors: string[];
}

/** An app that can handle a file, by the first declaration that matches it. */
export interface CapableApp {
  appId: string;
  /** The app's manifest name. */
  name: string;
  icon: string;
  /** What "Open with <…>" says: the declared label, else the app name. */
  label: string;
  capabilities: FileHandlerCapability[];
  /** The declaration that matched — what the user would see as "via". */
  via: string;
  /** The declaration itself, so a client can build the launch params. */
  decl: AppFileHandlerDeclaration;
}

export interface SkippedAssociation {
  key: string;
  appId: string;
  why: "not-installed" | "does-not-handle" | "cannot-render";
  message: string;
}

const baseOf = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

/** Every dotted suffix of a file name, longest first: `a.tar.gz` is `.tar.gz`
 *  then `.gz`. None for a dotfile's own dot (`.bashrc`), no dot, or a trailing one. */
export function extensionsOf(name: string): string[] {
  const base = baseOf(name);
  const rest = base.slice((/^\.+/.exec(base) ?? [""])[0].length);
  const out: string[] = [];
  for (let i = rest.indexOf("."); i !== -1; i = rest.indexOf(".", i + 1)) {
    const suffix = rest.slice(i).toLowerCase();
    if (normalizeFileKey(suffix)?.kind === "extension") out.push(suffix);
  }
  return out;
}

const familyOf = (mime: string): string => `${mime.split("/")[0]}/*`;

/** The keys Open tries for a file, in order: its extension(s), its exact type,
 *  its family. Ancestors are NOT keys — they only widen "Open with". */
export function lookupKeys(file: FileFacts): string[] {
  return [...new Set([...extensionsOf(file.name), file.mime, familyOf(file.mime)])];
}

/** Is a declaration of type `d` satisfied by a type — its own, or any it is a kind of? */
function typeCovered(d: { kind: FileKeyKind; key: string }, t: TypeFacts): boolean {
  const all = [t.mime, ...t.ancestors];
  if (d.kind === "type") return all.includes(d.key);
  if (d.kind === "family") return all.some((m) => m.startsWith(d.key.slice(0, -1)));
  return false;
}

/** Does this declaration cover this file (Open with)? */
export function declMatches(decl: AppFileHandlerDeclaration, file: FileFacts): boolean {
  const d = normalizeFileKey(decl.type);
  if (!d) return false;
  if (d.kind === "extension") return extensionsOf(file.name).includes(d.key);
  return typeCovered(d, file);
}

const canRender = (decl: AppFileHandlerDeclaration): boolean => decl.capabilities.includes("render");

/** May an app with this declaration be CHOSEN for `key` in Settings → Associations?
 *  Only if it declared the key: the same key; a broader type (`text/plain` covers
 *  `text/markdown`); a family that contains the key's type; or — for a family key —
 *  a narrower type inside it. `types` are what an extension key can be (empty for
 *  a type or family key). An app that cannot render is never offered. */
export function coversKey(decl: AppFileHandlerDeclaration, key: { kind: FileKeyKind; key: string }, types: TypeFacts[]): boolean {
  if (!canRender(decl)) return false;
  const d = normalizeFileKey(decl.type);
  if (!d) return false;
  if (key.kind === "extension") return d.kind === "extension" ? d.key === key.key : types.some((t) => typeCovered(d, t));
  if (key.kind === "family") return d.kind === "family" ? d.key === key.key : d.kind === "type" && d.key.startsWith(key.key.slice(0, -1));
  if (d.kind === "extension") return false;
  return (types.length ? types : [{ mime: key.key, ancestors: [] }]).some((t) => typeCovered(d, t));
}

function capable(app: AppManifest, decl: AppFileHandlerDeclaration): CapableApp {
  return { appId: app.id, name: app.name, icon: app.icon, label: decl.label ?? app.name, capabilities: decl.capabilities, via: decl.type, decl };
}

/** Open with: every app with a declaration covering the file — hidden apps and
 *  edit-only apps included — once each, by its first matching declaration, in
 *  `apps` order. */
export function capableApps(file: FileFacts, apps: AppManifest[]): CapableApp[] {
  const out: CapableApp[] = [];
  for (const app of apps) {
    const decl = app.fileHandlers?.find((d) => declMatches(d, file));
    if (decl) out.push(capable(app, decl));
  }
  return out;
}

/** Open: the app for a file from the user's associations — the first key (see
 *  `lookupKeys`) that has one the app can honour. An association that cannot be
 *  honoured is SKIPPED, with the reason, and the lookup goes on; none → `open` is
 *  null and the caller falls back to the Files app's own preview/editor. */
export function chooseOpen(
  file: FileFacts,
  apps: AppManifest[],
  files: Record<string, string>,
): { open: (CapableApp & { key: string }) | null; skipped: SkippedAssociation[] } {
  const skipped: SkippedAssociation[] = [];
  for (const key of lookupKeys(file)) {
    const appId = files[key];
    if (!appId) continue;
    const app = apps.find((a) => a.id === appId);
    if (!app) {
      skipped.push({ key, appId, why: "not-installed", message: `${appId} is not installed` });
      continue;
    }
    const matching = (app.fileHandlers ?? []).filter((d) => declMatches(d, file));
    if (matching.length === 0) {
      skipped.push({ key, appId, why: "does-not-handle", message: `${app.name} does not declare that it handles this file` });
      continue;
    }
    const renders = matching.find(canRender);
    if (!renders) {
      skipped.push({ key, appId, why: "cannot-render", message: `${app.name} can edit this file but not open it` });
      continue;
    }
    return { open: { ...capable(app, renders), key }, skipped };
  }
  return { open: null, skipped };
}

/** The answer of `GET /api/associations/file` — both paths for one file: what
 *  Open uses and what Open with lists. */
export interface FileAnswer {
  path: string;
  mime: string;
  ancestors: string[];
  source: "name" | "content" | "fallback";
  /** The app Open uses, and the key of the association that chose it; null → the Files app's own preview/editor. */
  open: (CapableApp & { key: string }) | null;
  /** Associations that could not be honoured, and why. */
  skipped: SkippedAssociation[];
  /** Every app that can handle the file (Open with). */
  capable: CapableApp[];
  /** Set when the associations could not be read (a damaged file) — Open then
   *  falls back, and says why. */
  configError: string | null;
}

/** The answer of `GET /api/associations/candidates` — what a key is, and which
 *  apps may be chosen for it. */
export interface KeyCandidates {
  key: string;
  kind: FileKeyKind;
  /** The types the key is — an extension's types, a type itself; empty for a family. */
  types: TypeFacts[];
  apps: CapableApp[];
}

// ── the open-file launch contract ───────────────────────────────────────────
// What the OS hands an app when it opens a file with it (docs/dev/apps/
// associations.md). Lives here, not in a server module, because the CLIENT
// assembles the launch params (`launch` is the client OS store).

/** What the OS hands a handler when opening a file with it. */
export interface FileLaunchParams extends Record<string, unknown> {
  /** The file's VFS path — always present. */
  path: string;
  /** What the user asked for: preview it, or edit it. Always present. */
  action: "open" | "edit";
  /** The raw-bytes URL, only for a built-in handler declaring `url: "raw"`. */
  url?: string;
  /** The file's basename, only for a handler declaring `title: "basename"`. */
  title?: string;
  /** The file's resolved MIME type, only for a handler declaring `mime: true`. */
  mime?: string;
}

/** The last segment of a VFS path. */
export function basename(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1) || p;
}

/** The URL a handler LOADS A DOCUMENT FROM — the PATH-shaped raw-file URL
 *  (`/api/fs/raw/Documents/site/index.html`), not a query-shaped one.
 *
 *  The shape is the whole point: a browser resolves a document's relative
 *  references against the directory of the URL it was loaded from, and a query
 *  string has no directory. Served as `/api/fs/raw?path=…`, an HTML file's
 *  `<link href="style.css">` resolved to `/api/fs/style.css` and 404'd — so a page
 *  that keeps its CSS/JS beside it previewed unstyled. From this shape the sibling
 *  resolves to `/api/fs/raw/Documents/site/style.css`, which the same route serves.
 *  Each segment is encoded individually: a segment may contain "#", "?" or a space,
 *  none of which may reach the URL literally. */
export function rawUrlFor(path: string): string {
  const segments = path.split("/").filter(Boolean).map(encodeURIComponent);
  return `/api/fs/raw/${segments.join("/")}`;
}

/** Turn a handler's declaration plus the file the user opened into the params for
 *  `launch(appId, params)`. Generic by construction — `paramShape` is a closed
 *  vocabulary, so adding a handler never touches this function. */
export function buildLaunchParams(decl: AppFileHandlerDeclaration | undefined, path: string, action: "open" | "edit", mime?: string): FileLaunchParams {
  const params: FileLaunchParams = { path, action };
  if (decl?.paramShape?.url === "raw") params.url = rawUrlFor(path);
  if (decl?.paramShape?.title === "basename") params.title = basename(path);
  if (decl?.paramShape?.mime === true && mime) params.mime = mime;
  return params;
}

// ── events (086) ────────────────────────────────────────────────────────────
// The same two paths as files, over event types. An app declares `eventHandlers`
// (an exact type, a namespace `a.b.*`, or `*`); the user's `events` associations
// map an exact type or a namespace to ONE app (or to FILE_ASSOCIATION). Open — a
// click on an event — checks the exact type, then its namespaces, most specific
// first; none → the Event Viewer's own detail view. Open with lists every app with
// a handler for the event.

/** An `events` association value meaning "open the file this event refers to". */
export const FILE_ASSOCIATION = "@file";

/** Does a handler's type (exact, `a.b.*`, `*`) match this event type? A namespace
 *  is whole segments: `com.bos.self.*` does not match `com.bos.self-heal.x`. */
export function eventPatternMatches(pattern: string, type: string): boolean {
  if (pattern === "*" || pattern === type) return true;
  return pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1));
}

/** The keys Open tries for an event: its exact type, then each namespace it is
 *  in, longest (most specific) first — `a.b.c` is `a.b.c`, `a.b.*`, `a.*`. */
export function eventLookupKeys(type: string): string[] {
  const parts = type.split(".");
  const keys = [type];
  for (let n = parts.length - 1; n >= 1; n -= 1) keys.push(`${parts.slice(0, n).join(".")}.*`);
  return keys;
}

/** An app that can handle an event, by its first matching handler. */
export interface CapableEventApp {
  appId: string;
  name: string;
  icon: string;
  handlerId: string;
  /** What "Open with <…>" says: the handler's own display name. */
  label: string;
  description?: string;
  /** The handler's type that matched. */
  via: string;
}

function capableEvent(app: AppManifest, d: AppEventHandlerDeclaration): CapableEventApp {
  return { appId: app.id, name: app.name, icon: d.icon ?? app.icon, handlerId: d.id, label: d.displayName, ...(d.description ? { description: d.description } : {}), via: d.type };
}

/** Open with, for an event: every app with a handler matching it — once each, by its
 *  first matching handler, in `apps` order. */
export function capableEventApps(type: string, apps: AppManifest[]): CapableEventApp[] {
  const out: CapableEventApp[] = [];
  for (const app of apps) {
    const d = app.eventHandlers?.find((h) => eventPatternMatches(h.type, type));
    if (d) out.push(capableEvent(app, d));
  }
  return out;
}

/** May an app with this handler be CHOSEN for `key` in Settings → Associations? An
 *  exact-type key: a handler for that type, a namespace containing it, or `*`. A
 *  namespace key: the same namespace, a wider one, `*` — or a narrower handler
 *  inside it. */
export function coversEventKey(d: AppEventHandlerDeclaration, key: string): boolean {
  if (key.endsWith(".*")) {
    if (d.type === "*" || eventPatternMatches(d.type, key.slice(0, -1) + "x")) return true;
    return d.type.startsWith(key.slice(0, -1));
  }
  return eventPatternMatches(d.type, key);
}

export type EventOpen = { kind: "app"; app: CapableEventApp; key: string } | { kind: "file"; key: string };

/** Open for an event: the first key (see `eventLookupKeys`) with an association that
 *  can be honoured. An association that cannot be is SKIPPED, with the reason, and
 *  the lookup goes on; none → `open` is null. */
export function chooseEventOpen(
  type: string,
  apps: AppManifest[],
  events: Record<string, string>,
): { open: EventOpen | null; skipped: SkippedAssociation[] } {
  const skipped: SkippedAssociation[] = [];
  for (const key of eventLookupKeys(type)) {
    const appId = events[key];
    if (!appId) continue;
    if (appId === FILE_ASSOCIATION) return { open: { kind: "file", key }, skipped };
    const app = apps.find((a) => a.id === appId);
    if (!app) {
      skipped.push({ key, appId, why: "not-installed", message: `${appId} is not installed` });
      continue;
    }
    const d = app.eventHandlers?.find((h) => eventPatternMatches(h.type, type));
    if (!d) {
      skipped.push({ key, appId, why: "does-not-handle", message: `${app.name} does not declare that it handles this event` });
      continue;
    }
    return { open: { kind: "app", app: capableEvent(app, d), key }, skipped };
  }
  return { open: null, skipped };
}

/** What `GET /api/associations/event` answers for one event. */
export interface EventAnswer {
  event: { id: string; type: string; sequence: number };
  /** What Open uses; null → the Event Viewer's own detail view. */
  open: EventOpen | null;
  skipped: SkippedAssociation[];
  /** Every app with a handler for it (Open with). */
  capable: CapableEventApp[];
  /** The file the event refers to (its type declares a payload `file` field): that
   *  file's own Open and Open with — or why it could not be answered. */
  file: { path: string; answer: FileAnswer } | { path: string; error: string } | null;
  /** The type declares a file field the payload did not fill (or filled with a non-path). */
  fileProblem: string | null;
  configError: string | null;
}

/** One event type in Settings → Associations → Events. */
export interface EventTypeRow {
  type: string;
  displayName: string;
  description?: string;
  file?: string;
  declaredBy: "core" | "app" | "service" | "plugin" | "handler" | "seen";
  declaredById?: string;
  undeclared: boolean;
  capable: CapableEventApp[];
  /** The association set for exactly this type (an app id, or FILE_ASSOCIATION). */
  own: string | null;
  /** The association its namespace gives it, when it has none of its own. */
  inherited: { key: string; appId: string } | null;
}

/** What `GET /api/associations/events` answers. */
export interface EventsListing {
  types: EventTypeRow[];
  /** The user's `events` associations, as stored. */
  associations: Record<string, string>;
  configError: string | null;
}
