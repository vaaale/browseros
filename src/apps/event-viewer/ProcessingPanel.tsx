"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Info } from "lucide-react";
import { AppIcon } from "@/components/desktop/icons";
import { Switch } from "@/components/ui/Switch";
import type { HandlerGroup } from "./types";

// Processing tab (034 FR-018, renamed by 086): the headless handlers grouped by the
// event type they process, each with its enable/disable switch. Which APP opens an
// event is not here any more — it is an association (Settings → Associations →
// Events), and a link says so.
export function ProcessingPanel({ refreshKey, onOpenSettings }: { refreshKey: number; onOpenSettings: () => void }) {
  const [groups, setGroups] = useState<Record<string, HandlerGroup>>({});
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = (await fetch("/api/events/handlers").then((r) => r.json())) as Record<string, HandlerGroup>;
      setGroups(res ?? {});
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, refreshKey]);

  const toggleHeadless = async (handlerId: string, ownerId: string, enabled: boolean) => {
    await fetch("/api/events/handlers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handlerId, ownerId, enabled }),
    });
    void load();
  };

  // Only the types something processes (086): a type with no headless handler has nothing to switch.
  const types = Object.keys(groups).filter((t) => groups[t].headless.length > 0).sort();

  if (!loading && types.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-white/40" data-testid="config-empty">
        No handlers process events yet.
      </div>
    );
  }

  return (
    // Full-height scroll container (the tab's own scroll area, mirroring
    // EventsList) wrapping the centered 680px content column — without it the
    // groups overflow the `min-h-0 flex-1` tab body and get clipped.
    <div className="h-full min-h-0 overflow-y-auto" data-testid="processing-panel">
      <div className="mx-auto max-w-[680px] p-5">
        <h3 className="text-base font-semibold text-white">Event processing</h3>
        <p className="mb-3 mt-1 text-xs text-white/50">
          Headless handlers are invoked by the core event service on emission. Disable one to stop it from processing
          (and blocking) its event types.
        </p>
        <div className="mb-5 flex items-center gap-2 rounded-lg border border-sky-400/25 bg-sky-400/10 px-3 py-2 text-xs text-sky-200" data-testid="processing-settings-link">
          <Info size={14} className="shrink-0" />
          <span className="flex-1">Which app opens an event when you click it is set in Settings → Associations → Events.</span>
          <button type="button" onClick={onOpenSettings} className="shrink-0 rounded bg-white/10 px-2 py-1 text-[11px] text-white hover:bg-white/20">
            Open Settings
          </button>
        </div>
        {types.map((type) => {
          const group = groups[type];
          return (
            <div key={type} className="mb-5" data-testid={`config-group-${type}`}>
              <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-white/50">
                <span>type</span>
                <span className="font-mono normal-case tracking-normal text-white/70">{type}</span>
                <span className="ml-auto text-[11px] font-normal normal-case text-white/25">
                  {group.headless.length} headless
                </span>
              </div>
              <div className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]">
                <div className="border-b border-white/10 bg-white/[0.03] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-white/40">
                  Headless handlers · invoked automatically on emission
                </div>
                {group.headless.length === 0 ? (
                  <div className="p-3 text-[11px] text-white/35">None registered</div>
                ) : (
                  group.headless.map((h) => (
                    <div
                      key={h.handlerId}
                      className={`flex items-center gap-3 border-t border-white/5 px-3 py-2.5 first:border-t-0 ${h.enabled ? "" : "opacity-45"}`}
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-sky-400/10 text-sky-200">
                        <AppIcon name={h.icon || "Server"} size={15} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-semibold text-white/90">{h.displayName}</span>
                          <span className="rounded bg-sky-400/20 px-1.5 py-0.5 text-[10px] text-sky-200">headless</span>
                          {!h.enabled && <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/40">disabled</span>}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-white/40">
                          timeout {Math.round(h.timeoutMs / 1000)}s · {h.ownerId}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        {h.recentFailures > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-400/25 bg-amber-400/10 px-1.5 py-0.5 text-[11px] text-amber-200">
                            <AlertTriangle size={11} /> {h.recentFailures} fail{h.recentFailures === 1 ? "" : "s"}
                          </span>
                        ) : (
                          <span className="text-[11px] text-white/25">0 failures</span>
                        )}
                        <Switch
                          size="sm"
                          checked={h.enabled}
                          label={`Enable ${h.handlerId}`}
                          data-testid={`toggle-${h.handlerId}`}
                          onChange={(next) => void toggleHeadless(h.handlerId, h.ownerId, next)}
                          onClassName="bg-white/40"
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
