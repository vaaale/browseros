"use client";

import { useCallback, useEffect, useState } from "react";
import type { ItemPluginLoadFailureView, PluginStatus } from "@/lib/plugins/types";
import { HookList, failureKey } from "./hooks/HookList";
import { HookDetail, LoadFailureDetail } from "./hooks/HookDetail";
import { hookTitle } from "./hooks/HookList";
import { HOOK_CLASSES, type HookPoint } from "@/lib/assistant/hooks";

// Settings → Hooks: the assistant's run pipeline (src/lib/plugins/). This file
// is the data, the requests and their errors; hooks/HookList.tsx and
// hooks/HookDetail.tsx draw it (057 design §3.11). Every request's failure is
// shown — a toggle that the server refused (e.g. the plugin's initialize()
// threw) must not just flip back without a reason, and a list that could not be
// loaded must not read as "nothing installed".

/** fetch + JSON, failing with the server's own `error` message on a non-2xx. */
async function call(input: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(input, init);
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    // A body that is not JSON is only acceptable on an error response, whose
    // status we report below; on success it is a real failure.
    if (res.ok) throw err;
  }
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `Request failed (HTTP ${res.status})`);
  return body;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

export function HooksTab() {
  const [plugins, setPlugins] = useState<PluginStatus[]>([]);
  const [loadFailures, setLoadFailures] = useState<ItemPluginLoadFailureView[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await call("/api/plugins");
      const list = (body.plugins as PluginStatus[] | undefined) ?? [];
      const failures = (body.loadFailures as ItemPluginLoadFailureView[] | undefined) ?? [];
      setPlugins(list);
      setLoadFailures(failures);
      setSelectedKey((prev) => prev ?? list[0]?.id ?? (failures[0] ? failureKey(failures[0].itemId) : null));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  /** Run a change, reload the list (the server is the truth), then show the
   *  change's failure — after the reload, which clears earlier errors. */
  const change = useCallback(
    async (request: () => Promise<unknown>) => {
      let failure: string | null = null;
      try {
        await request();
      } catch (e) {
        failure = (e as Error).message;
      }
      await load();
      if (failure) setError(failure);
    },
    [load],
  );

  const toggle = useCallback(
    (pluginId: string, active: boolean) =>
      change(() => call("/api/plugins", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ pluginId, active }) })),
    [change],
  );

  /** A drag moves one active set to another's run position. Only the active
   *  sets are sent: the order is theirs, and nothing is switched on or off. */
  const reorder = useCallback(
    async (fromId: string, toId: string) => {
      const active = plugins.filter((p) => p.active).map((p) => p.id);
      const from = active.indexOf(fromId);
      const to = active.indexOf(toId);
      if (from === -1 || to === -1 || from === to) return;
      active.splice(to, 0, ...active.splice(from, 1));
      const byId = new Map(plugins.map((p) => [p.id, p]));
      setPlugins([...active.map((id) => byId.get(id)!), ...plugins.filter((p) => !p.active)]);
      await change(() => call("/api/plugins", { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ orderedIds: active }) }));
    },
    [plugins, change],
  );

  /** Provider hooks declared by more than one ACTIVE set (060 FR-005).
   *
   *  Derived here rather than reported by the server, because a conflict is
   *  refused at run SELECTION: there is no run to carry the error until
   *  someone starts one, and by then the user is looking at a failed chat
   *  rather than at this tab. The same data the server would decide from is
   *  already on screen.
   *
   *  BOS's defaults are not rivals (`bos-compactor` provides `compact` as the
   *  default implementation), and they are not plugins, so they are not here. */
  const conflictsFor = useCallback(
    (pluginId: string) => {
      const mine = plugins.find((p) => p.id === pluginId);
      if (!mine?.active) return [];
      const out: { hook: string; other: { id: string; title: string } }[] = [];
      for (const hook of mine.hookPoints) {
        if (HOOK_CLASSES[hook as HookPoint] !== "provider") continue;
        for (const other of plugins) {
          if (other.id === pluginId || !other.active || !other.hookPoints.includes(hook)) continue;
          out.push({ hook, other: { id: other.id, title: hookTitle(other) } });
        }
      }
      return out;
    },
    [plugins],
  );

  const saveConfig = useCallback(
    (pluginId: string, config: Record<string, unknown>) =>
      change(() => call("/api/plugins", { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ pluginId, config }) })),
    [change],
  );

  const selectedPlugin = plugins.find((p) => p.id === selectedKey) ?? null;
  const selectedFailure = loadFailures.find((f) => failureKey(f.itemId) === selectedKey) ?? null;

  if (loading) return <p className="text-xs text-white/40">Loading hooks…</p>;

  return (
    <div className="flex h-full flex-col">
      {error && (
        <p data-testid="hooks-error" className="mb-3 shrink-0 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </p>
      )}
      <div className="flex min-h-0 flex-1">
        <HookList
          plugins={plugins}
          loadFailures={loadFailures}
          selectedKey={selectedKey}
          showEmpty={!error}
          onSelect={setSelectedKey}
          onToggle={(id, active) => void toggle(id, active)}
          conflictsFor={conflictsFor}
          onReorder={(fromId, toId) => void reorder(fromId, toId)}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          {selectedPlugin ? (
            <HookDetail
              key={selectedPlugin.id}
              plugin={selectedPlugin}
              conflicts={conflictsFor(selectedPlugin.id)}
              onSaveConfig={(config) => saveConfig(selectedPlugin.id, config)}
              onDeactivate={(id) => void toggle(id, false)}
            />
          ) : selectedFailure ? (
            <LoadFailureDetail key={selectedFailure.itemId} failure={selectedFailure} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-white/40">Select a hook to view its details.</div>
          )}
        </div>
      </div>
    </div>
  );
}
