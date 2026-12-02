"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Layers, Loader2 } from "lucide-react";
import { associationsClient } from "@/lib/os-client";
import { writeConfigNamespace } from "@/lib/config/client";
import type { EventsListing } from "@/os/associations";
import type { SettingsLinkRequest } from "@/os/settings-link";
import { groupEvents, type SelectOption } from "./events-model";

// Settings → Associations → Events (086, mockup screen 3): which app opens an event
// when you click it in the Event Viewer. The known types are a short list — what
// whatever emits declares (`emits`, and core's catalogue) plus any seen and
// undeclared — so every one gets a row, grouped by namespace; a namespace row
// (`com.bos.self-heal.*`) is the family key. A type with no association of its own
// shows what its namespace gives it; with none at all, the Event Viewer's own detail
// view opens. Classes are copied from the Event Viewer's ConfigPanel rows.

const NAMESPACE = "app-associations";
const SELECT = "w-[280px] rounded border border-white/10 bg-black/30 px-2 py-1.5 text-xs outline-none focus:border-white/30";

export function EventsSection({ link }: { link?: SettingsLinkRequest }) {
  const [listing, setListing] = useState<EventsListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const focused = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    try {
      setListing(await associationsClient.events());
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  // "Change default…" from an event arrives at its type: bring its row into view.
  const focusType = link?.item;
  useEffect(() => {
    if (!listing || !focusType) return;
    focused.current?.scrollIntoView({ block: "center" });
  }, [listing, focusType, link?.seq]);

  /** Save the whole `events` map with one key set (or removed, for ""). The server judges it. */
  const set = useCallback(
    async (key: string, value: string) => {
      if (!listing) return;
      const next = { ...listing.associations };
      if (value) next[key] = value;
      else delete next[key];
      setBusy(true);
      try {
        await writeConfigNamespace(NAMESPACE, { events: next });
        await load();
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [listing, load],
  );

  if (!listing) {
    return error ? (
      <p data-testid="associations-error" className="rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>
    ) : (
      <div className="flex items-center gap-2 text-[11px] text-white/40"><Loader2 size={12} className="animate-spin" /> Loading…</div>
    );
  }

  const select = (testid: string, value: string, options: SelectOption[], onChange: (v: string) => void, muted?: boolean) => (
    <select
      data-testid={testid}
      aria-label={testid}
      disabled={busy}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`${SELECT} ${muted ? "text-white/50" : ""}`}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value} disabled={o.unavailable}>
          {o.label}
        </option>
      ))}
    </select>
  );

  return (
    <div data-testid="associations-events">
      {error && <p data-testid="associations-error" className="mb-3 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</p>}
      {listing.configError && (
        <p data-testid="associations-config-error" className="mb-3 rounded bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
          Your event associations could not be read, so none apply: {listing.configError}
        </p>
      )}
      {groupEvents(listing).map((g) => (
        <div key={g.namespace} className="mb-5" data-testid={`event-group-${g.namespace}`}>
          <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-white/50">
            <span>namespace</span>
            <span className="font-mono normal-case tracking-normal text-white/70">{g.namespaceRow.key}</span>
            <span className="ml-auto text-[11px] font-normal normal-case text-white/25">{g.header}</span>
          </div>
          <div className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]">
            <div className="flex items-center gap-3 border-t border-white/5 bg-white/[0.03] px-3 py-2.5 first:border-t-0">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-200"><Layers size={15} /></span>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-white/90">Every event in this namespace</div>
                <div className="mt-0.5 truncate font-mono text-[11px] text-white/40">{g.namespaceRow.key}</div>
              </div>
              {select(`event-assoc-${g.namespaceRow.key}`, g.namespaceRow.value, g.namespaceRow.options, (v) => void set(g.namespaceRow.key, v))}
            </div>
            {g.rows.map((r) => (
              <div
                key={r.type}
                ref={r.type === focusType ? focused : undefined}
                data-testid={`event-row-assoc-${r.type}`}
                className={`flex items-center gap-3 border-t border-white/5 px-3 py-2.5 ${r.type === focusType ? "bg-violet-500/10 ring-1 ring-violet-400/40" : ""}`}
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/5 text-white/60"><Bell size={15} /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className={`font-semibold text-white/90 ${r.undeclared ? "font-mono" : ""}`}>{r.displayName}</span>
                    {r.hasOwn && <span className="rounded bg-white/15 px-1.5 py-0.5 text-[10px] text-white/90">own association</span>}
                    {r.undeclared && <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-100">undeclared</span>}
                    {r.hasFile && <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">refers to a file</span>}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-white/40">{r.type}</div>
                </div>
                {select(`event-assoc-${r.type}`, r.value, r.options, (v) => void set(r.type, v), !r.hasOwn)}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
