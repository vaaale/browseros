// `__bos.settings.open(link)` in the parent frame (068 FR-004, C-4, ADR-9):
// ask the server whether Settings can be opened there, and only then open it.
// Framework-free, deps injected (like broker-dispatch), so it is tested
// without a browser. It validates nothing itself — the server's
// `checkSettingsLink` is the one judge; a refusal keeps the server's message
// and name (the broker reply carries the name, 067 ADR-10) and opens nothing.

import type { SettingsLink, SettingsLinkRequest } from "@/os/settings-link";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

export interface SettingsLinkDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** The OS store's `launch`: Settings is a singleton, so an open one comes
   *  forward with the new params. */
  launch: (appId: string, params: { link: SettingsLinkRequest }) => unknown;
}

/** Grows with every open, so the same link opened twice is honoured twice
 *  (Settings acts on a new `seq`). Per page, like the store it opens into. */
let seq = 0;

export async function openSettingsLink(params: Record<string, unknown> | undefined, deps: SettingsLinkDeps): Promise<{ ok: true }> {
  const res = await deps.fetch("/api/config/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params ?? {}),
  });
  const text = await res.text();
  const body = parseJsonOrUndefined(text) as { link?: SettingsLink; error?: unknown; name?: unknown } | undefined;
  if (!res.ok || !body?.link) {
    const err = new Error(typeof body?.error === "string" ? body.error : `settings.open failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    if (typeof body?.name === "string") err.name = body.name;
    throw err;
  }
  deps.launch("settings", { link: { ...body.link, seq: ++seq } });
  return { ok: true };
}

export type { SettingsLink };
