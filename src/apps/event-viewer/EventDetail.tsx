"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, AlertTriangle, Check, ChevronDown, RotateCw, Inbox } from "lucide-react";
import { AppIcon } from "@/components/desktop/icons";
import { subscribeEventStream } from "@/components/desktop/subscribeEventStream";
import type { EventFullView } from "@/lib/events/types";
import { relTime, formatValue, MetaChip } from "./format";
import { associationsClient } from "@/lib/os-client";
import type { CapableApp, CapableEventApp, EventAnswer, FileAnswer } from "@/os/associations";

// The event's own detail view (FR-017) — the fallback of Open: an event whose type
// has an associated app opens THAT app (launch(), design.md §3.5), so this renders
// when nothing is set for the type (086). It is also where Open with lives: every
// app that can handle the event, and — for an event that refers to a file — that
// file's Open and Open with.
export function EventDetail({
  eventId,
  onBack,
  onPickApp,
  onOpenFile,
  onPickFileApp,
  onChangeDefault,
}: {
  eventId: string;
  onBack: () => void;
  onPickApp: (app: CapableEventApp, event: { id: string; type: string; sequence: number }) => void;
  onOpenFile: (answer: FileAnswer) => void;
  onPickFileApp: (app: CapableApp, file: { path: string; mime: string }) => void;
  onChangeDefault: (type: string) => void;
}) {
  const [event, setEvent] = useState<EventFullView | null>(null);
  const [answer, setAnswer] = useState<EventAnswer | null>(null);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [fileWithOpen, setFileWithOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/events/${encodeURIComponent(eventId)}`);
      if (res.ok) {
        setEvent((await res.json()) as EventFullView);
      } else {
        setNotFound(true);
      }
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // What Open does for this event and what Open with lists — asked once per event.
  useEffect(() => {
    let current = true;
    associationsClient.event(eventId).then(
      (a) => current && (setAnswer(a), setAnswerError(null)),
      (err: Error) => current && setAnswerError(err.message),
    );
    return () => {
      current = false;
    };
  }, [eventId]);

  useEffect(() => {
    const unsubscribe = subscribeEventStream((msg) => {
      if (msg.eventId === eventId) void load();
    });
    return unsubscribe;
  }, [eventId, load]);

  const header = (
    <div className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-white/[0.03] px-3 py-2">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-xs text-white/60 transition-colors hover:bg-white/10 hover:text-white"
      >
        <ArrowLeft size={14} /> Back to events
      </button>
      <span className="ml-auto text-xs text-white/40">Event detail</span>
    </div>
  );

  if (notFound) {
    return (
      <div className="flex h-full flex-col">
        {header}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
          <Inbox size={32} className="text-white/15" />
          <p className="text-xs text-white/40">This event no longer exists.</p>
        </div>
      </div>
    );
  }

  if (loading && !event) {
    return (
      <div className="flex h-full flex-col">
        {header}
        <div className="p-4 text-xs text-white/40">Loading…</div>
      </div>
    );
  }
  if (!event) return null;

  const entries = Object.entries(event.payload ?? {});

  return (
    <div className="flex h-full flex-col" data-testid="event-detail">
      {header}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div className="mb-4 flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/5 text-white/70">
            <AppIcon name={event.source.icon || "Bell"} size={22} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-semibold text-white">{event.summary}</h2>
            <div className="mt-1 flex items-center gap-2 text-xs text-white/50">
              <span>{event.source.name}</span>
              <span className="text-white/25">·</span>
              {event.processing === "pending" ? (
                <span className="inline-flex items-center gap-1.5 text-white/50">
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/20 border-t-white/70" /> processing…
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-emerald-300">
                  <Check size={12} /> processed
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="mb-4 flex flex-wrap gap-1.5">
          <MetaChip k="type" v={event.type} />
          <MetaChip k="seq" v={String(event.sequence)} />
          <MetaChip k="id" v={event.id} />
          <MetaChip k="time" v={relTime(event.ts)} />
        </div>

        {event.processing === "pending" && event.handlersTotal > 0 && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-violet-400/30 bg-violet-500/15 px-3 py-2 text-xs text-violet-200">
            {event.handlersDone} of {event.handlersTotal} handlers acknowledged
          </div>
        )}

        {answerError && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2 text-xs text-amber-100" data-testid="event-answer-error">
            <AlertTriangle size={14} className="shrink-0" />
            <span className="flex-1">Could not look up the apps that can handle this event: {answerError}</span>
          </div>
        )}
        {answer && !answer.open && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-sky-400/25 bg-sky-400/10 px-3 py-2 text-xs text-sky-200" data-testid="event-opened-here">
            <Inbox size={14} className="shrink-0" />
            <span className="flex-1">
              Opened here because nothing is set for <span className="font-mono">{event.type}</span>.
            </span>
            <button type="button" onClick={() => onChangeDefault(event.type)} className="shrink-0 rounded bg-white/10 px-2 py-1 text-[11px] text-white hover:bg-white/20">
              Set a default…
            </button>
          </div>
        )}

        {answer && (
          <>
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Open with</div>
            <div className="mb-4 overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]" data-testid="event-open-with-list">
              {answer.file && "answer" in answer.file && (
                <div className="border-t border-white/5 px-3 py-2.5 first:border-t-0" data-testid="event-file-row">
                  <div className="flex items-center gap-3">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/5 text-white/70">
                      <AppIcon name={answer.file.answer.open?.icon ?? "Folder"} size={15} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-white/90">Open the file</div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-white/40">
                        {answer.file.path} → {answer.file.answer.open?.label ?? "Files"}
                      </div>
                    </div>
                    <button type="button" data-testid="event-open-file" onClick={() => onOpenFile((answer.file as { answer: FileAnswer }).answer)} className="rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20">
                      Open
                    </button>
                    <button
                      type="button"
                      data-testid="event-open-file-with"
                      onClick={() => setFileWithOpen((v) => !v)}
                      className="inline-flex items-center gap-1 whitespace-nowrap rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20"
                    >
                      Open the file with… <ChevronDown size={10} />
                    </button>
                  </div>
                  {fileWithOpen && (
                    <div className="mt-2 flex flex-wrap gap-1.5 pl-10" data-testid="event-file-with-list">
                      {answer.file.answer.capable.length === 0 && <span className="text-[11px] text-white/35">No app declared this file</span>}
                      {answer.file.answer.capable.map((app) => (
                        <button
                          key={app.appId}
                          type="button"
                          data-testid="event-file-with-app"
                          data-app={app.appId}
                          onClick={() => onPickFileApp(app, (answer.file as { answer: FileAnswer }).answer)}
                          className="inline-flex items-center gap-1.5 rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20"
                        >
                          <AppIcon name={app.icon} size={12} /> {app.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {answer.file && "error" in answer.file && (
                <div className="flex items-center gap-2 border-t border-white/5 px-3 py-2.5 text-[11px] text-amber-200 first:border-t-0" data-testid="event-file-error">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span className="flex-1">
                    The file this event refers to, <span className="font-mono">{answer.file.path}</span>, could not be opened: {answer.file.error}
                  </span>
                </div>
              )}
              {answer.fileProblem && (
                <div className="flex items-center gap-2 border-t border-white/5 px-3 py-2.5 text-[11px] text-amber-200 first:border-t-0" data-testid="event-file-problem">
                  <AlertTriangle size={12} className="shrink-0" />
                  <span className="flex-1">{answer.fileProblem}</span>
                </div>
              )}
              {answer.capable.map((app) => (
                <div key={app.appId} className="flex items-center gap-3 border-t border-white/5 px-3 py-2.5 first:border-t-0" data-testid="event-open-with-row" data-app={app.appId}>
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-200">
                    <AppIcon name={app.icon} size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-white/90">{app.name}</div>
                    <div className="mt-0.5 truncate text-[11px] text-white/40">{app.description ?? app.label}</div>
                  </div>
                  <button type="button" data-testid="event-open-with-open" onClick={() => onPickApp(app, answer.event)} className="rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20">
                    Open
                  </button>
                </div>
              ))}
              {answer.capable.length === 0 && !answer.file && <div className="p-3 text-[11px] text-white/35">No installed app handles this event.</div>}
            </div>
          </>
        )}

        <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">Payload</div>
        <div className="mb-4 overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]">
          {entries.length === 0 ? (
            <div className="p-3 text-xs text-white/35">No payload</div>
          ) : (
            entries.map(([k, v]) => (
              <div key={k} className="grid grid-cols-[160px_1fr] gap-3 border-t border-white/5 px-3 py-1.5 first:border-t-0">
                <div className="truncate font-mono text-[11px] text-white/50">{k}</div>
                <div className="break-words font-mono text-[11px] text-white/80">{formatValue(v)}</div>
              </div>
            ))
          )}
        </div>

        <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/50">
          Processing history{" "}
          <span className="ml-1 font-normal normal-case text-white/35">
            {event.history.length} handler{event.history.length === 1 ? "" : "s"}
          </span>
        </div>
        <div className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.02]">
          {event.history.length === 0 ? (
            <div className="p-3 text-xs text-white/35">
              No active headless handlers for this event type — processed immediately on emission.
            </div>
          ) : (
            event.history.map((h, i) => (
              <div
                key={`${h.handlerId}-${h.attempt}-${i}`}
                className="flex items-start gap-2.5 border-t border-white/5 px-3 py-2.5 first:border-t-0"
              >
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                    h.status === "acked"
                      ? "bg-emerald-500/15 text-emerald-300"
                      : h.status === "failed"
                        ? "bg-amber-400/15 text-amber-200"
                        : "bg-red-500/15 text-red-300"
                  }`}
                >
                  {h.status === "acked" ? <Check size={12} /> : h.status === "failed" ? <RotateCw size={12} /> : <AlertTriangle size={12} />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-semibold text-white/90">{h.handlerId}</span>
                    <span className="rounded bg-sky-400/20 px-1.5 py-0.5 text-[10px] text-sky-200">headless</span>
                    <span className="ml-auto shrink-0 text-[11px] text-white/40">{relTime(h.ts)}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-white/50">
                    {h.status === "acked" && `Acknowledged · attempt ${h.attempt}`}
                    {h.status === "failed" && `Failed attempt ${h.attempt} of 3 · retrying with backoff`}
                    {h.status === "permanently_failed" && "Permanently failed after 3 attempts · does not block completion"}
                  </div>
                  {h.result !== undefined && (
                    <div className="mt-0.5 truncate font-mono text-[11px] text-white/45">→ {formatValue(h.result)}</div>
                  )}
                  {h.error && (
                    <div className="mt-0.5 flex items-center gap-1 text-[11px] text-red-300">
                      <AlertTriangle size={11} /> {h.error}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
