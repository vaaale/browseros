"use client";

// The service list on Settings → Services (002-service-daemons, Phase 4).
// Lists installed services and keeps them live via the /api/services/events
// NDJSON stream — same replay-then-tail pattern as run-client.ts's
// attachToRun, but for ServiceRegistryEvent instead of RunEvent.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ServiceRegistryEvent, ServiceStatusView } from "@/core/service/types";
import { ServiceCard, type ServiceAction } from "./ServiceCard";

export interface ServicesTabSelection {
  id: string;
  view: "config" | "logs";
}

export interface ServicesTabProps {
  selected: ServicesTabSelection | null;
  onOpenConfig: (serviceId: string) => void;
  onOpenLogs: (serviceId: string) => void;
}

/** The installed services — or a throw carrying the server's own reason. A
 *  failed load must never read as "No services installed". */
async function loadServices(): Promise<ServiceStatusView[]> {
  const res = await fetch("/api/services");
  const data = (await res.json()) as { services?: ServiceStatusView[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? `Services could not be loaded (HTTP ${res.status})`);
  return (data.services ?? []).filter((s) => s.installed);
}

export function ServicesTab({ selected, onOpenConfig, onOpenLogs }: ServicesTabProps) {
  const [services, setServices] = useState<ServiceStatusView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  /** A failed load or action, with the server's reason. */
  const [error, setError] = useState<string | null>(null);
  /** Why the live-update stream is down, while it reconnects. */
  const [liveError, setLiveError] = useState<string | null>(null);
  const lastSeq = useRef(0);

  const refresh = useCallback(async () => {
    try {
      setServices(await loadServices());
      setError(null);
    } catch (e) {
      // The last known list stays on screen, but it is no longer passed off as
      // current: the reason is shown above it.
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(id);
  }, [refresh]);

  // Live updates: replay events since the last seen seq, then tail forever.
  // Reconnects on transient drops; the effect's AbortController stops the
  // loop on unmount.
  useEffect(() => {
    const controller = new AbortController();

    async function attach() {
      for (;;) {
        if (controller.signal.aborted) return;
        try {
          const res = await fetch(`/api/services/events?since=${lastSeq.current}`, {
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new Error(`events stream: HTTP ${res.status}`);
          setLiveError(null);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let parsed: (ServiceRegistryEvent & { seq: number; ts: number }) | { type: "ping" };
              try {
                parsed = JSON.parse(line);
              } catch (err) {
                // One malformed line must not stop the stream, but it is a
                // server bug and must be visible as one.
                console.error("[services] unparseable event line from /api/services/events:", line, err);
                continue;
              }
              if (parsed.type === "ping") continue;
              lastSeq.current = Math.max(lastSeq.current, parsed.seq);
              applyEvent(parsed);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          // Reconnecting a dropped long-lived stream is fault tolerance at a
          // boundary; doing it silently is not. Say why updates stopped.
          setLiveError((err as Error).message);
        }
        if (controller.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    function applyEvent(event: ServiceRegistryEvent) {
      switch (event.type) {
        case "service:status:changed":
          setServices((prev) =>
            prev.map((s) => (s.id === event.id ? { ...s, state: event.state, lastError: event.error } : s)),
          );
          break;
        case "service:bound":
          setServices((prev) =>
            prev.map((s) => (s.id === event.id ? { ...s, boundPort: event.port, boundHost: event.host } : s)),
          );
          break;
        case "service:unbound":
          setServices((prev) => prev.map((s) => (s.id === event.id ? { ...s, boundPort: null, boundHost: null } : s)));
          break;
        case "service:crash":
          setServices((prev) =>
            prev.map((s) => (s.id === event.id ? { ...s, restartCount: event.restartCount, lastError: event.error } : s)),
          );
          break;
        case "service:installed":
        case "service:uninstalled":
          void refresh();
          break;
      }
    }

    void attach();
    return () => controller.abort();
  }, [refresh]);

  const runAction = useCallback(async (id: string, action: ServiceAction) => {
    setBusy((prev) => ({ ...prev, [id]: true }));
    try {
      const res = await fetch(`/api/services/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reason: action === "restart" ? "Manual restart from Settings" : undefined }),
      });
      if (!res.ok) {
        let reason = `HTTP ${res.status}`;
        try {
          reason = ((await res.json()) as { error?: string }).error ?? reason;
        } catch (err) {
          // A non-JSON error body: the status is all there is to report.
          console.error(`[services] ${action} ${id}: error response was not JSON`, err);
        }
        setError(`Could not ${action} ${id}: ${reason}`);
      } else {
        setError(null);
      }
    } catch (e) {
      setError(`Could not ${action} ${id}: ${(e as Error).message}`);
    } finally {
      setBusy((prev) => ({ ...prev, [id]: false }));
    }
  }, []);

  if (loading) return <p className="text-xs text-white/40">Loading services…</p>;

  return (
    <div>
      <h2 className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-white/40">Services</h2>
      {error && (
        <p data-testid="services-error" className="mx-2 mb-2 rounded bg-red-500/10 px-2 py-1.5 text-[11px] text-red-400">
          {error}
        </p>
      )}
      {liveError && (
        <p data-testid="services-live-error" className="mx-2 mb-2 rounded bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-300">
          Live updates interrupted — reconnecting ({liveError})
        </p>
      )}
      {services.length === 0 ? (
        !error && (
        <div className="px-2 py-4 text-center">
          <p className="text-xs text-white/40">No services installed.</p>
        </div>
        )
      ) : (
        <div className="p-2 pt-0">
          {services.map((service) => (
            <ServiceCard
              key={service.id}
              service={service}
              busy={busy[service.id]}
              isSelected={selected?.id === service.id}
              onAction={(action) => void runAction(service.id, action)}
              onOpenConfig={() => onOpenConfig(service.id)}
              onOpenLogs={() => onOpenLogs(service.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
