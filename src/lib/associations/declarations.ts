import "server-only";
import { normalizeEventKey, normalizeFileKey } from "@/os/associations";
import type { AppEventHandlerDeclaration, AppFileHandlerDeclaration, EventEmitDeclaration, FileHandlerCapability } from "@/os/types";

// 086 ADR-2: THE reader of what an app declares it handles and emits. One
// function behind every door an app.json, service.json or plugin manifest comes
// through (install, the installed-app read, the service and plugin readers), so a
// declaration is judged the same way wherever it is met — and a bad one fails
// naming its file and field, instead of being dropped and noticed as "my app
// isn't offered any more".

export interface Declarations {
  fileHandlers: AppFileHandlerDeclaration[];
  eventHandlers: AppEventHandlerDeclaration[];
  emits: EventEmitDeclaration[];
  opensInRunningWindow: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const CAPABILITIES: readonly FileHandlerCapability[] = ["render", "edit"];

export class DeclarationError extends Error {
  override name = "DeclarationError";
  constructor(where: string, field: string, problem: string) {
    super(`${where}: ${field} ${problem}`);
  }
}

function onlyFields(o: Record<string, unknown>, allowed: string[], where: string, at: string): void {
  for (const key of Object.keys(o)) {
    if (key === "default" && at.startsWith("fileHandlers")) {
      throw new DeclarationError(where, `${at}.default`, "was removed in 086: an app declares what it can handle, and the user chooses the default app in Settings → Associations");
    }
    if (!allowed.includes(key)) throw new DeclarationError(where, `${at}.${key}`, `is not a field (allowed: ${allowed.join(", ")})`);
  }
}

function text(o: Record<string, unknown>, key: string, where: string, at: string, optional = false): string | undefined {
  const v = o[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || !v.trim()) throw new DeclarationError(where, `${at}.${key}`, "must be a non-empty string");
  return v;
}

function entries(raw: unknown, field: string, where: string): Record<string, unknown>[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new DeclarationError(where, field, "must be an array");
  return raw.map((e, i) => {
    if (!isObject(e)) throw new DeclarationError(where, `${field}[${i}]`, "must be an object");
    return e;
  });
}

function readFileHandlers(raw: unknown, where: string): AppFileHandlerDeclaration[] {
  return entries(raw, "fileHandlers", where).map((e, i) => {
    const at = `fileHandlers[${i}]`;
    onlyFields(e, ["type", "capabilities", "label", "paramShape"], where, at);
    const given = text(e, "type", where, at) as string;
    const key = normalizeFileKey(given);
    if (!key) {
      throw new DeclarationError(where, `${at}.type`, `"${given}" is not a MIME type, a family ("video/*") or an extension (".mp4")`);
    }
    const caps = e.capabilities;
    if (!Array.isArray(caps) || caps.length === 0) throw new DeclarationError(where, `${at}.capabilities`, 'must list "render" and/or "edit"');
    for (const c of caps) {
      if (!CAPABILITIES.includes(c as FileHandlerCapability)) throw new DeclarationError(where, `${at}.capabilities`, `has "${String(c)}"; it must list "render" and/or "edit"`);
    }
    const out: AppFileHandlerDeclaration = { type: key.key, capabilities: [...new Set(caps as FileHandlerCapability[])] };
    const label = text(e, "label", where, at, true);
    if (label !== undefined) out.label = label;
    if (e.paramShape !== undefined) {
      const ps = e.paramShape;
      if (!isObject(ps)) throw new DeclarationError(where, `${at}.paramShape`, "must be an object");
      onlyFields(ps, ["url", "title", "mime"], where, `${at}.paramShape`);
      if (ps.url !== undefined && ps.url !== "raw") throw new DeclarationError(where, `${at}.paramShape.url`, 'must be "raw"');
      if (ps.title !== undefined && ps.title !== "basename") throw new DeclarationError(where, `${at}.paramShape.title`, 'must be "basename"');
      if (ps.mime !== undefined && ps.mime !== true) throw new DeclarationError(where, `${at}.paramShape.mime`, "must be true");
      out.paramShape = { ...(ps as NonNullable<AppFileHandlerDeclaration["paramShape"]>) };
    }
    return out;
  });
}

function readEventHandlers(raw: unknown, where: string): AppEventHandlerDeclaration[] {
  const seen = new Set<string>();
  return entries(raw, "eventHandlers", where).map((e, i) => {
    const at = `eventHandlers[${i}]`;
    onlyFields(e, ["id", "type", "displayName", "description", "icon"], where, at);
    const id = text(e, "id", where, at) as string;
    if (seen.has(id)) throw new DeclarationError(where, `${at}.id`, `"${id}" is used twice — an id is unique within one app`);
    seen.add(id);
    const type = text(e, "type", where, at) as string;
    if (!normalizeEventKey(type)) throw new DeclarationError(where, `${at}.type`, `"${type}" is not an event type ("a.b.c"), a namespace ("a.b.*") or "*"`);
    const out: AppEventHandlerDeclaration = { id, type, displayName: text(e, "displayName", where, at) as string };
    const description = text(e, "description", where, at, true);
    if (description !== undefined) out.description = description;
    const icon = text(e, "icon", where, at, true);
    if (icon !== undefined) out.icon = icon;
    return out;
  });
}

/** The `emits` of an app.json, service.json or plugin manifest. */
export function readEmits(raw: unknown, where: string): EventEmitDeclaration[] {
  return entries(raw, "emits", where).map((e, i) => {
    const at = `emits[${i}]`;
    onlyFields(e, ["type", "displayName", "description", "file"], where, at);
    const type = text(e, "type", where, at) as string;
    const key = normalizeEventKey(type);
    if (!key || key.kind !== "type") throw new DeclarationError(where, `${at}.type`, `"${type}" is not a concrete event type ("a.b.c") — no wildcard`);
    const out: EventEmitDeclaration = { type, displayName: text(e, "displayName", where, at) as string };
    const description = text(e, "description", where, at, true);
    if (description !== undefined) out.description = description;
    if (e.file !== undefined) out.file = text(e, "file", where, at) as string;
    return out;
  });
}

/** Everything an app.json declares, validated and normalised. Throws, naming
 *  `where` and the field, on anything it does not understand. */
export function readDeclarations(raw: Record<string, unknown>, where: string): Declarations {
  const opens = raw.opensInRunningWindow;
  if (opens !== undefined && typeof opens !== "boolean") throw new DeclarationError(where, "opensInRunningWindow", "must be true or false");
  return {
    fileHandlers: readFileHandlers(raw.fileHandlers, where),
    eventHandlers: readEventHandlers(raw.eventHandlers, where),
    emits: readEmits(raw.emits, where),
    opensInRunningWindow: opens === true,
  };
}
