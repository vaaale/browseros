"use client";

import { Fragment } from "react";
import { CircleAlert, CircleCheck, PlugZap } from "lucide-react";
import { HOOK_CLASSES, type HookPoint } from "@/lib/assistant/hooks";
import type { ItemPluginLoadFailureView, PluginStatus } from "@/lib/plugins/types";
import { SchemaConfigForm } from "./SchemaConfigForm";
import { hookTitle } from "./HookList";
import { budgetText, scopeText } from "./scope-text";
import { formatWhen } from "./when";

// Settings → Hooks, the right pane (057 design §3.11): what a hook set is, where
// it applies, what last went wrong, its settings — or, for an item whose plugin
// failed to load, why nothing of it is there.

const SECTION = "mb-2 text-xs font-semibold uppercase tracking-wide text-white/50";
const CHIP = "rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[11px] text-white/80";

function ItemChip() {
  return <span className="rounded bg-sky-400/15 px-1.5 py-[1px] text-[9px] font-semibold uppercase tracking-wide text-sky-200">Item</span>;
}

/** The set's hook points, grouped by what KIND of thing each one is (060
 *  §3.2). The class table is the server's own, so this pane cannot describe a
 *  hook differently from the way the run treats it. */
function byClass(points: readonly string[]): { prepares: string[]; provides: string[]; contributes: string[]; observes: string[] } {
  const out = { prepares: [] as string[], provides: [] as string[], contributes: [] as string[], observes: [] as string[] };
  for (const p of points) {
    const kind = HOOK_CLASSES[p as HookPoint];
    if (kind === "preparer") out.prepares.push(p);
    else if (kind === "provider") out.provides.push(p);
    else if (kind === "contributor") out.contributes.push(p);
    else if (kind === "observer") out.observes.push(p);
  }
  return out;
}

export function HookDetail({
  plugin,
  conflicts,
  onSaveConfig,
  onDeactivate,
}: {
  plugin: PluginStatus;
  /** Provider hooks this set declares that ANOTHER active set also declares,
   *  with the rival's name. A conflict is refused at selection, so every run
   *  in that scope fails until one of them is switched off (060 FR-005). */
  conflicts?: { hook: string; other: { id: string; title: string } }[];
  onSaveConfig: (config: Record<string, unknown>) => Promise<void>;
  onDeactivate?: (pluginId: string) => void;
}) {
  const m = plugin.manifest;
  const scope = scopeText(plugin);
  const origin = plugin.source.kind === "item" ? (
    <>
      From the item <span className="text-white/60">{plugin.source.itemName}</span>
    </>
  ) : (
    "Built into BOS"
  );
  const hooks = plugin.hookPoints.length ? `hooks: ${plugin.hookPoints.join(", ")}` : "no run hooks";

  return (
    <div data-testid="hook-detail" className="min-h-0 flex-1 overflow-auto p-5">
      <div className="mb-4">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-white">{hookTitle(plugin)}</h4>
          {plugin.source.kind === "item" && <ItemChip />}
        </div>
        <p className="mt-0.5 text-[11px] text-white/40">
          {origin} · v{m.version} · {hooks}
        </p>
      </div>
      {m.description && <p className="mb-4 text-xs leading-relaxed text-white/60">{m.description}</p>}

      {conflicts && conflicts.length > 0 && (
        <>
          <h3 className={SECTION}>Conflict</h3>
          <div data-testid="hook-conflict" className="mb-4 rounded border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs">
            {conflicts.map((c) => (
              <div key={`${c.hook}:${c.other.id}`} className="flex items-center gap-2 text-red-300">
                <CircleAlert size={14} className="shrink-0" />
                <span className="flex-1">
                  Both this and <span className="font-medium">{c.other.title}</span> provide <code>{c.hook}</code>. There can be
                  only one, so runs in this scope fail until one is switched off.
                </span>
                {onDeactivate && (
                  <button
                    onClick={() => onDeactivate(c.other.id)}
                    className="shrink-0 rounded border border-white/10 px-2 py-0.5 text-[11px] text-white/70 hover:bg-white/5"
                  >
                    Switch off {c.other.title}
                  </button>
                )}
              </div>
            ))}
            {onDeactivate && (
              <button
                onClick={() => onDeactivate(plugin.id)}
                className="mt-2 rounded border border-white/10 px-2 py-0.5 text-[11px] text-white/70 hover:bg-white/5"
              >
                Switch off this one instead
              </button>
            )}
          </div>
        </>
      )}

      <h3 className={SECTION}>What it does</h3>
      {plugin.hookPoints.length > 0 || plugin.cueReplay?.suppress.length ? (
        <div className="mb-4 grid grid-cols-[110px_1fr] items-center gap-2 text-xs">
          {(["prepares", "provides", "contributes", "observes"] as const).map((kind) => {
            const names = byClass(plugin.hookPoints)[kind];
            if (!names.length) return null;
            return (
              <Fragment key={kind}>
                <span className="text-white/60 capitalize">{kind}</span>
                <span className="flex flex-wrap gap-1">
                  {names.map((n) => (
                    <span key={n} data-testid={`does-${kind}`} className={CHIP}>
                      {/* A declared budget is why a run may prepare for minutes (067 §4.3). */}
                      {n === "prepareTurn" && plugin.budgets?.prepareTurn ? `${n} · ${budgetText(plugin.budgets.prepareTurn)}` : n}
                    </span>
                  ))}
                </span>
              </Fragment>
            );
          })}
          {plugin.cueReplay?.suppress.length ? (
            <>
              <span className="text-white/60">Does not replay</span>
              <span className="flex flex-wrap gap-1">
                {plugin.cueReplay.suppress.map((n) => (
                  <span key={n} data-testid="does-suppress" className={CHIP}>
                    {n}
                  </span>
                ))}
              </span>
            </>
          ) : null}
        </div>
      ) : (
        <p className="mb-4 text-[11px] text-white/40">Settings and background work only — it takes no part in a run.</p>
      )}

      <h3 className={SECTION}>Applies to</h3>
      {plugin.hookPoints.length > 0 && (
        <div className="mb-1 grid grid-cols-[110px_1fr] items-center gap-2 text-xs">
          <span className="text-white/60">Conversations</span>
          <span className="flex flex-wrap gap-1">
            {scope.conversations.map((c) => (
              <span key={c} data-testid="applies-conversations" className={CHIP}>
                {c}
              </span>
            ))}
          </span>
          <span className="text-white/60">Runs</span>
          <span className="flex flex-wrap gap-1">
            {scope.runs.map((r) => (
              <span key={r} data-testid="applies-runs" className={CHIP}>
                {r}
              </span>
            ))}
          </span>
        </div>
      )}
      <p className="mb-4 text-[11px] text-white/40">{scope.note}</p>

      <h3 className={SECTION}>Last error</h3>
      {plugin.lastError ? (
        <div data-testid="hook-last-error" className="mb-4 rounded border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs">
          <div className="flex items-center gap-2 text-red-300">
            <CircleAlert size={14} className="shrink-0" />
            <span className="flex-1 font-medium">{plugin.lastError.what}</span>
            <span className="text-[11px] text-red-300/60">{formatWhen(plugin.lastError.at)}</span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-red-200/80">{plugin.lastError.cause}</p>
          <p className="mt-1 text-[11px] text-white/40">The most recent failure, kept until BOS restarts.</p>
        </div>
      ) : (
        <p className="mb-4 flex items-center gap-1.5 text-xs text-white/40">
          <CircleCheck size={14} className="text-emerald-300/70" /> No errors since BOS started.
        </p>
      )}

      <h3 className={SECTION}>Settings</h3>
      {m.configSchema ? (
        <SchemaConfigForm schema={m.configSchema} values={plugin.config} onSave={onSaveConfig} />
      ) : (
        <p className="text-xs italic text-white/30">{m.settingsRegistration?.description ?? "This hook has no configurable settings."}</p>
      )}
    </div>
  );
}

export function LoadFailureDetail({ failure }: { failure: ItemPluginLoadFailureView }) {
  return (
    <div data-testid="hook-detail" className="min-h-0 flex-1 overflow-auto p-5">
      <div className="mb-4">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-white">{failure.itemName}</h4>
          <ItemChip />
        </div>
        <p className="mt-0.5 text-[11px] text-white/40">Item plugin · its hook sets are unknown until it loads</p>
      </div>
      <div className="mb-4 rounded border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs">
        <div className="flex items-center gap-2 text-red-300">
          <PlugZap size={14} className="shrink-0" />
          <span className="flex-1 font-medium">
            {failure.during === "boot" ? "The plugin failed to load when BOS started" : "The plugin failed to load after an update"}
          </span>
          <span className="text-[11px] text-red-300/60">{formatWhen(failure.at)}</span>
        </div>
        <p className="mt-1 font-mono text-[11px] text-red-200/80">{failure.error}</p>
      </div>
      <p className="mb-3 text-xs leading-relaxed text-white/60">
        Nothing this plugin registers — routes, settings, hook sets — is available. Its app may still open, but whatever it asks of its plugin will fail.
      </p>
    </div>
  );
}
