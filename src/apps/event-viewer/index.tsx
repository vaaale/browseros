"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell as BellIcon, Check, Cpu, Inbox } from "lucide-react";
import type { AppProps } from "@/components/apps/types";
import { useOSStore, useOSStoreApi } from "@/store/os-provider";
import { subscribeEventStream } from "@/components/desktop/subscribeEventStream";
import { Switch } from "@/components/ui/Switch";
import type { EventSummaryView } from "@/lib/events/types";
import { EventsList } from "./EventsList";
import { EventDetail } from "./EventDetail";
import { EventMenu } from "./EventMenu";
import { ProcessingPanel } from "./ProcessingPanel";
import { responseError } from "@/lib/http/response-error";
import { associationsClient } from "@/lib/os-client";
import { launchEventIn, launchFileIn, makeOpener, openFileAnswer } from "@/lib/open-client";
import type { CapableApp, CapableEventApp, EventAnswer } from "@/os/associations";

/** One request, its status checked: a refusal throws with the server's reason. */
async function request(url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(await responseError(res));
  return res;
}

async function requestJson<T>(url: string): Promise<T> {
  return (await (await request(url)).json()) as T;
}

type Tab = "events" | "processing";

interface QueryResponse {
  events: EventSummaryView[];
  nextCursor: string | null;
  unreadTotal: number;
}
interface CountResponse {
  unreadTotal: number;
  pendingTotal: number;
  grandTotal: number;
}

/** The event a menu or a launch targets — captured at the click, NOT looked up in
 *  `events` later: marking read triggers a background refetch that drops the event
 *  from the unread page by the time a menu item is chosen. */
interface EventRef {
  id: string;
  type: string;
  sequence: number;
}

interface OpenMenu {
  x: number;
  y: number;
  event: EventRef;
  unread: boolean;
  /** null while the lookup is out, or when it failed. */
  answer: EventAnswer | null;
}

// The built-in Event Viewer app (034-event-notification-system) — Events tab
// (unread-by-default list; the detail view; 086's Open and Open with) and the
// Processing tab (the headless handlers' switches). Clicking an event OPENS it in the
// app the user associated with its type (Settings → Associations → Events), or in
// the detail view when none is; right-click lists every app that can handle it.
// Matches mockup.html (the binding UI contract).
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- required by AppComponent's signature
export default function EventViewer(_props: AppProps) {
  const launch = useOSStore((s) => s.launch);
  // What opens an event or its file in an app: the app's running window when it takes
  // opens there (`opensInRunningWindow`, 086), else a launch.
  const storeApi = useOSStoreApi();
  const opener = useMemo(() => makeOpener(() => storeApi.getState()), [storeApi]);

  const [tab, setTab] = useState<Tab>("events");
  const [showHistorical, setShowHistorical] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);

  const [events, setEvents] = useState<EventSummaryView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [flashIds, setFlashIds] = useState<Set<string>>(new Set());
  const [counts, setCounts] = useState<CountResponse>({ unreadTotal: 0, pendingTotal: 0, grandTotal: 0 });
  const [configRefreshKey, setConfigRefreshKey] = useState(0);
  // The last request that failed, with its cause. A refused list used to be
  // read as an empty one ("no events"), and a refused mark as nothing at all.
  const [error, setError] = useState<string | null>(null);
  // The list itself could not be loaded: nothing is known about it, so it is
  // not drawn as the empty one.
  const [listFailed, setListFailed] = useState(false);
  const report = useCallback((what: string, err: unknown) => setError(`${what}: ${(err as Error).message}`), []);

  const showHistoricalRef = useRef(showHistorical);
  useEffect(() => {
    showHistoricalRef.current = showHistorical;
  });
  const loadingMoreRef = useRef(false);

  const readFilter = showHistorical ? "read" : "unread";

  const loadFirstPage = useCallback(
    async (read: "unread" | "read") => {
      try {
        const res = await requestJson<QueryResponse>(`/api/events?read=${read}&limit=50`);
        setEvents(res.events ?? []);
        setCursor(res.nextCursor ?? null);
        setHasMore(!!res.nextCursor);
        setListFailed(false);
        setError(null);
      } catch (err) {
        setListFailed(true);
        report("Could not load events", err);
      }
    },
    [report],
  );

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    try {
      const res = await requestJson<QueryResponse>(`/api/events?read=${readFilter}&limit=50&cursor=${cursor}`);
      setEvents((prev) => [...prev, ...(res.events ?? [])]);
      setCursor(res.nextCursor ?? null);
      setHasMore(!!res.nextCursor);
    } catch (err) {
      report("Could not load more events", err);
    } finally {
      loadingMoreRef.current = false;
    }
  }, [cursor, readFilter, report]);

  const refreshCounts = useCallback(async () => {
    try {
      setCounts(await requestJson<CountResponse>("/api/events/count"));
    } catch (err) {
      report("Could not count events", err);
    }
  }, [report]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadFirstPage(readFilter);
  }, [readFilter, loadFirstPage]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshCounts();
  }, [refreshCounts]);

  // Real-time updates (FR-028/NFR-009): reload the current page + counts on
  // any state-change notification. A short debounce coalesces bursts.
  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeEventStream((msg) => {
      if (msg.kind === "new" && msg.eventId && !showHistoricalRef.current) {
        const id = msg.eventId;
        setFlashIds((prev) => new Set(prev).add(id));
        setTimeout(() => {
          setFlashIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }, 2200);
      }
      if (msg.kind === "handlers") setConfigRefreshKey((k) => k + 1);
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        void loadFirstPage(showHistoricalRef.current ? "read" : "unread");
        void refreshCounts();
      }, 150);
    });
    return () => {
      unsubscribe();
      if (debounce) clearTimeout(debounce);
    };
  }, [loadFirstPage, refreshCounts]);

  const markRead = useCallback(async (id: string) => {
    await request(`/api/events/${encodeURIComponent(id)}/read`, { method: "POST" });
  }, []);

  /** Open an event from its answer: the associated app, or the file it refers to in
   *  that file's own default app. Returns false when there is nothing to launch (no
   *  association, or a file that could not be answered — said), so the caller shows
   *  the detail view instead. */
  const openFromAnswer = useCallback(
    (a: EventAnswer): boolean => {
      if (a.open?.kind === "app") {
        if (launchEventIn(opener, a.open.app, a.event) === null) {
          report(`Could not open ${a.open.app.label}`, new Error("the app could not be launched"));
          return false;
        }
        return true;
      }
      if (a.open?.kind === "file") {
        if (a.file && "answer" in a.file) return openFileAnswer(opener, a.file.answer) !== null;
        report("Could not open this event's file", new Error(a.file && "error" in a.file ? a.file.error : (a.fileProblem ?? "the event names no file")));
        return false;
      }
      return false;
    },
    [opener, report],
  );

  /** Open: mark it read, ask what Open does for it, launch that — or show the
   *  detail view (the fallback, as before any association was set). */
  const openEvent = useCallback(
    async (event: EventRef, opts?: { alreadyRead?: boolean }) => {
      if (!opts?.alreadyRead) {
        try {
          await markRead(event.id);
        } catch (err) {
          report("Could not mark the event read", err);
          return;
        }
        // Optimistic local update so the row doesn't wait for the stream round-trip.
        setEvents((prev) => prev.map((e) => (e.id === event.id ? { ...e, read: "read" } : e)));
        void refreshCounts();
      }
      try {
        const a = await associationsClient.event(event.id);
        if (a.configError) report("Your event associations could not be read, so this opened in the detail view", new Error(a.configError));
        if (openFromAnswer(a)) return;
      } catch (err) {
        // The lookup failed — the event still opens, in the detail view, and the
        // reason it did not open in its own app is shown.
        report("Could not look up what opens this event, so it opens in the detail view", err);
      }
      setSelectedEventId(event.id);
    },
    [markRead, openFromAnswer, refreshCounts, report],
  );

  const onRowClick = useCallback(
    (id: string) => {
      const e = events.find((x) => x.id === id);
      void openEvent(e ? { id: e.id, type: e.type, sequence: e.sequence } : { id, type: "", sequence: 0 });
    },
    [events, openEvent],
  );

  /** Right-click: the menu opens at once; its Open with group arrives with the lookup. */
  const onRowContext = useCallback(
    (id: string, x: number, y: number) => {
      const e = events.find((r) => r.id === id);
      if (!e) return;
      const event: EventRef = { id: e.id, type: e.type, sequence: e.sequence };
      setMenu({ x, y, event, unread: e.read === "unread", answer: null });
      associationsClient.event(id).then(
        (answer) => setMenu((m) => (m && m.event.id === id ? { ...m, answer } : m)),
        (err: Error) => report("Could not look up the apps that can handle this event", err),
      );
    },
    [events, report],
  );

  /** Where "Change default…" / "Set a default…" lead: Settings → Associations → Events, at this type. */
  const changeDefault = useCallback(
    (type: string) => launch("settings", { link: { tab: "app-associations", section: "events", ...(type ? { item: type } : {}), seq: Date.now() } }),
    [launch],
  );

  const pickApp = useCallback((app: CapableEventApp, event: EventRef) => launchEventIn(opener, app, event), [opener]);
  const pickFileApp = useCallback(
    (app: CapableApp, file: { path: string; mime: string }) => {
      if (launchFileIn(opener, app, file) === null) report(`Could not open ${app.label}`, new Error("the app could not be launched"));
    },
    [opener, report],
  );

  const markAllRead = useCallback(async () => {
    try {
      await request("/api/events/read?all=1", { method: "POST" });
    } catch (err) {
      report("Could not mark all events read", err);
      return;
    }
    void loadFirstPage(readFilter);
    void refreshCounts();
  }, [loadFirstPage, readFilter, refreshCounts, report]);

  const toggleHistorical = () => {
    setShowHistorical((v) => !v);
    setSelectedEventId(null);
  };

  const body = useMemo(() => {
    if (tab === "processing") return <ProcessingPanel refreshKey={configRefreshKey} onOpenSettings={() => changeDefault("")} />;
    if (selectedEventId) {
      return (
        <EventDetail
          eventId={selectedEventId}
          onBack={() => setSelectedEventId(null)}
          onPickApp={(app, event) => pickApp(app, event)}
          onOpenFile={(answer) => {
            if (openFileAnswer(opener, answer) === null) report("Could not open the file", new Error("nothing could be launched"));
          }}
          onPickFileApp={pickFileApp}
          onChangeDefault={changeDefault}
        />
      );
    }
    if (listFailed) {
      return (
        <div className="flex h-full items-center justify-center p-6 text-xs text-white/45" data-testid="events-unavailable">
          The events could not be loaded.
        </div>
      );
    }
    return (
      <EventsList
        events={events}
        flashIds={flashIds}
        onSelect={onRowClick}
        onContext={onRowContext}
        hasMore={hasMore}
        onLoadMore={() => void loadMore()}
        showHistorical={showHistorical}
      />
    );
  }, [tab, configRefreshKey, selectedEventId, listFailed, events, flashIds, hasMore, loadMore, onRowClick, onRowContext, showHistorical, changeDefault, pickApp, pickFileApp, opener, report]);

  return (
    <div className="flex h-full flex-col" data-testid="event-viewer">
      <div className="flex shrink-0 items-center gap-1 border-b border-white/10 bg-white/5 px-2 py-1.5">
        <button
          type="button"
          onClick={() => {
            setTab("events");
            setSelectedEventId(null);
          }}
          className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs transition-colors ${
            tab === "events" ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"
          }`}
        >
          <Inbox size={14} /> Events
        </button>
        <button
          type="button"
          onClick={() => setTab("processing")}
          data-testid="tab-processing"
          className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs transition-colors ${
            tab === "processing" ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"
          }`}
        >
          <Cpu size={14} /> Processing
        </button>
        <div className="ml-auto flex items-center gap-3">
          {tab === "events" && !selectedEventId ? (
            <>
              {/* One <button>, not a <label> wrapping one: <button> is a labelable
                  element, so a label would forward its own click to the switch on
                  top of the switch's own handler and toggle twice. */}
              <Switch
                size="sm"
                checked={showHistorical}
                onChange={toggleHistorical}
                onClassName="bg-white/40"
                className="gap-2 text-xs text-white/60 hover:text-white/80"
              >
                <span className="select-none">Show historical</span>
              </Switch>
              <button
                type="button"
                onClick={() => void markAllRead()}
                data-testid="mark-all-read"
                className="inline-flex items-center gap-1.5 rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20"
              >
                <Check size={13} /> Mark all as read
              </button>
            </>
          ) : (
            <span className="text-[11px] text-white/35">{tab === "processing" ? "Handlers that process events" : ""}</span>
          )}
        </div>
      </div>
      {error && (
        <div
          role="alert"
          data-testid="event-viewer-error"
          className="flex shrink-0 items-start gap-2 border-b border-red-500/20 bg-red-500/10 px-3 py-1.5 text-[11px] text-red-200"
        >
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} className="shrink-0 text-red-200/70 hover:text-red-100">
            Dismiss
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1">{body}</div>
      <div className="flex shrink-0 items-center justify-between border-t border-white/10 bg-white/[0.02] px-3 py-1.5 text-xs text-white/50">
        <span className="inline-flex items-center gap-1.5">
          <BellIcon size={11} className="text-white/30" />
          <span className="inline-flex items-center gap-1">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /> Live
          </span>
        </span>
        <span>
          {counts.grandTotal} events · {counts.pendingTotal} processing
        </span>
      </div>
      {menu && (
        <>
          {/* A click anywhere else closes the menu (the Files app's menu does the same). */}
          <div
            className="fixed inset-0 z-[100001]"
            onClick={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <EventMenu
            x={menu.x}
            y={menu.y}
            answer={menu.answer}
            unread={menu.unread}
            onOpen={() => {
              const ev = menu.event;
              const wasRead = !menu.unread;
              setMenu(null);
              void openEvent(ev, { alreadyRead: wasRead });
            }}
            onMarkRead={() => {
              const ev = menu.event;
              setMenu(null);
              void markRead(ev.id).then(
                () => {
                  setEvents((prev) => prev.map((e) => (e.id === ev.id ? { ...e, read: "read" } : e)));
                  void refreshCounts();
                },
                (err: unknown) => report("Could not mark the event read", err),
              );
            }}
            onPickApp={(app) => {
              const ev = menu.event;
              setMenu(null);
              pickApp(app, ev);
            }}
            onOpenFile={() => {
              const a = menu.answer;
              setMenu(null);
              if (a?.file && "answer" in a.file && openFileAnswer(opener, a.file.answer) === null) report("Could not open the file", new Error("nothing could be launched"));
            }}
            onPickFileApp={(app) => {
              const f = menu.answer?.file;
              setMenu(null);
              if (f && "answer" in f) pickFileApp(app, f.answer);
            }}
            onChangeDefault={() => {
              const type = menu.event.type;
              setMenu(null);
              changeDefault(type);
            }}
          />
        </>
      )}
    </div>
  );
}
