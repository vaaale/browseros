// spec-kit extensions as BOS installs them (090 FR-005): what `specify extension
// add` does, for the extensions BOS offers as modules.
//
// An extension is a folder with `extension.yml` (commands it provides, hooks it
// registers) and its command templates. Installing one:
//   - its folder goes to `.specify/extensions/<id>/`, unchanged;
//   - its hooks are registered in `.specify/extensions.yml`, which every core
//     command's skill reads to offer them;
//   - its commands become skills (`speckit-<ext>-<cmd>`), rendered as upstream
//     renders them (render.ts).
// Upstream's own output for v1.4.5 is the oracle (tests/specs/speckit-render
// and speckit-runtime tests).

import { parse, stringify } from "yaml";
import { renderCommandSkill, type RenderedSkill, type RenderOptions } from "./render";

export interface ExtensionHook {
  command: string;
  optional: boolean;
  prompt?: string;
  description?: string;
  condition?: string | null;
}

export interface ExtensionManifest {
  id: string;
  name?: string;
  version: string;
  author?: string;
  description?: string;
  commands: { name: string; file: string; description?: string }[];
  /** Event (`before_plan`) → its hook. */
  hooks: Record<string, ExtensionHook>;
}

/** Thrown for an `extension.yml` BOS cannot read as an extension. */
export class ExtensionManifestError extends Error {}

export function readExtensionManifest(text: string, where: string): ExtensionManifest {
  const doc = parse(text) as Record<string, unknown> | null;
  const ext = (doc?.extension ?? {}) as Record<string, unknown>;
  const id = typeof ext.id === "string" ? ext.id : "";
  const version = typeof ext.version === "string" ? ext.version : "";
  if (!id || !version) throw new ExtensionManifestError(`${where} names no extension id and version.`);
  const provides = (doc?.provides ?? {}) as { commands?: unknown };
  const commands = (Array.isArray(provides.commands) ? provides.commands : []).flatMap((c) => {
    const cmd = c as Record<string, unknown>;
    return typeof cmd.name === "string" && typeof cmd.file === "string"
      ? [{ name: cmd.name, file: cmd.file, ...(typeof cmd.description === "string" ? { description: cmd.description } : {}) }]
      : [];
  });
  const hooks: Record<string, ExtensionHook> = {};
  for (const [event, h] of Object.entries((doc?.hooks ?? {}) as Record<string, Record<string, unknown>>)) {
    if (typeof h?.command !== "string") continue;
    hooks[event] = {
      command: h.command,
      optional: h.optional !== false,
      ...(typeof h.prompt === "string" ? { prompt: h.prompt } : {}),
      ...(typeof h.description === "string" ? { description: h.description } : {}),
      ...(h.condition !== undefined ? { condition: (h.condition as string | null) ?? null } : {}),
    };
  }
  return {
    id,
    version,
    commands,
    hooks,
    ...(typeof ext.name === "string" ? { name: ext.name } : {}),
    ...(typeof ext.author === "string" ? { author: ext.author } : {}),
    ...(typeof ext.description === "string" ? { description: ext.description } : {}),
  };
}

/** An extension's commands as skills. `read` returns a file of the extension's folder. */
export function renderExtensionSkills(manifest: ExtensionManifest, read: (rel: string) => string, opts: RenderOptions = {}): RenderedSkill[] {
  return manifest.commands.map((c) =>
    renderCommandSkill({
      name: c.name.replace(/^speckit\./, ""),
      template: read(c.file),
      version: manifest.version,
      extension: { id: manifest.id, ...(manifest.author ? { author: manifest.author } : {}), file: c.file },
    }, opts),
  );
}

/** `.specify/extensions.yml` with `ours` registered and `owned` (BOS's modules
 *  not selected) taken out — every other extension, and every entry the user
 *  added or changed for one of ours, left as it is. One entry per extension and
 *  event, as `specify extension add` writes them. */
export function mergeExtensionsYml(existing: string | undefined, ours: ExtensionManifest[], owned: string[]): string {
  const doc = ((existing ? parse(existing) : undefined) ?? {}) as {
    installed?: string[];
    settings?: Record<string, unknown>;
    hooks?: Record<string, Array<Record<string, unknown>>>;
  };
  const selected = new Set(ours.map((m) => m.id));
  const removed = new Set(owned.filter((id) => !selected.has(id)));
  const installed = new Set((doc.installed ?? []).filter((id) => !removed.has(id)));
  const hooks: Record<string, Array<Record<string, unknown>>> = {};
  for (const [event, entries] of Object.entries(doc.hooks ?? {})) {
    const kept = (entries ?? []).filter((e) => !removed.has(String(e.extension)));
    if (kept.length) hooks[event] = kept;
  }
  for (const m of ours) {
    installed.add(m.id);
    for (const [event, h] of Object.entries(m.hooks)) {
      const list = (hooks[event] ??= []);
      if (list.some((e) => e.extension === m.id && e.command === h.command)) continue; // the user's copy stands
      list.push({
        extension: m.id,
        command: h.command,
        enabled: true,
        optional: h.optional,
        priority: 10,
        prompt: h.prompt ?? `Execute ${h.command}?`,
        description: h.description ?? "",
        condition: h.condition ?? null,
      });
    }
  }
  const out = {
    installed: [...installed].sort(),
    settings: { auto_execute_hooks: true, ...(doc.settings ?? {}) },
    hooks,
  };
  return stringify(out, { lineWidth: 0 });
}
