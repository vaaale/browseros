"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, RefreshCw, Save } from "lucide-react";
import { useLogContextMenu } from "@/components/logging/useLogContextMenu";
import { LogRecordCard, LogRowChevron, STREAM_COLOR } from "@/components/logging/LogRecordCard";
import { logRowId } from "@/components/logging/logRowId";
import type { LogRecord } from "@/lib/logging/models/log-models";
import { responseError } from "@/lib/http/response-error";
import { readConfigNamespace, writeConfigNamespace } from "@/lib/config/client";
import { SettingsLoadFailure } from "./SettingsLoadFailure";

// Logs viewer (specs/017-central-logging). Reads the central timeline via /api/logs
// (which, under the Supervisor, proxies to the single sink). The complete picture is
// one time-ordered stream; pick a session to narrow to its timeline, and filter by
// stream/level — all over ONE model (no file merging).

interface SessionSummary {
  id: string;
  mtime: number;
}
interface Settings {
  level: string;
  retentionDays: number;
  maxSizeMb: number;
  frontendCapture: boolean;
  logPayload: boolean;
}

const LEVELS = ["debug", "info", "warn", "error"];
const LEVEL_COLOR: Record<string, string> = {
  debug: "text-white/40",
  info: "text-sky-300/80",
  warn: "text-amber-300/90",
  error: "text-red-300/90",
};

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

// ── Autocomplete input ────────────────────────────────────────────────────
// A text input that shows a filtered dropdown of known values while typing.
// Commits the value to the parent on Enter, blur, or suggestion click.
// Clicking a suggestion uses onMouseDown + e.preventDefault() to avoid
// triggering the input's blur before the selection is registered.

interface AutocompleteInputProps {
  value: string;
  allSuggestions: string[];
  onCommit: (val: string) => void;
  placeholder?: string;
  className?: string;
  title?: string;
}

function AutocompleteInput({ value, allSuggestions, onCommit, placeholder, className, title }: AutocompleteInputProps) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);

  // draftRef mirrors draft state synchronously so onBlur always reads the
  // current value even when React hasn't flushed the re-render yet.
  const draftRef = useRef(draft);

  // Set when the user mouses down on a suggestion so onBlur knows not to
  // override the commit that onMouseDown already performed.
  const pickingRef = useRef(false);

  // Keep draft in sync when the committed value changes from outside.
  useEffect(() => {
    draftRef.current = value;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync the local draft to the externally-committed value
    setDraft(value);
  }, [value]);

  const filtered = useMemo(() => {
    if (!draft.trim()) return allSuggestions;
    const lower = draft.toLowerCase();
    return allSuggestions.filter((s) => s.toLowerCase().includes(lower));
  }, [draft, allSuggestions]);

  const commit = useCallback(
    (val: string) => {
      const trimmed = val.trim();
      draftRef.current = trimmed;
      setDraft(trimmed);
      setOpen(false);
      onCommit(trimmed);
    },
    [onCommit],
  );

  return (
    <div className="relative">
      <input
        value={draft}
        onChange={(e) => {
          draftRef.current = e.target.value;
          setDraft(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(draftRef.current);
          }
          if (e.key === "Escape") {
            draftRef.current = value;
            setDraft(value);
            setOpen(false);
          }
        }}
        onFocus={() => {
          if (allSuggestions.length > 0) setOpen(true);
        }}
        onBlur={() => {
          // If the user clicked a suggestion, onMouseDown already committed.
          // Skip here to avoid overwriting with a stale draft value.
          if (pickingRef.current) {
            pickingRef.current = false;
            setOpen(false);
            return;
          }
          setOpen(false);
          onCommit(draftRef.current.trim());
        }}
        placeholder={placeholder}
        className={className}
        title={title}
        autoComplete="off"
        spellCheck={false}
      />
      {open && filtered.length > 0 && (
        <div className="absolute left-0 top-full z-50 mt-0.5 max-h-52 min-w-full overflow-auto rounded border border-white/15 bg-[#0e0e1c] shadow-xl">
          {filtered.map((s) => (
            <div
              key={s}
              onMouseDown={(e) => {
                e.preventDefault(); // keep input focused
                pickingRef.current = true;
                commit(s);
              }}
              className={`cursor-pointer truncate px-2 py-1 text-xs hover:bg-white/10 ${
                s === value ? "text-sky-300" : "text-white/75"
              }`}
            >
              {s}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Main tab ──────────────────────────────────────────────────────────────

export function LogsTab() {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [session, setSession] = useState<string>(""); // "" = whole-system timeline
  const [stream, setStream] = useState<string>("");
  const [level, setLevel] = useState<string>("");
  const [component, setComponent] = useState<string>("");
  const [conversation, setConversation] = useState<string>("");
  const [allRecords, setAllRecords] = useState<LogRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(true);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [savedAt, setSavedAt] = useState(false);
  // Why the settings, the log, or a save failed — each said in its own place
  // (a vanished form, "No records." and "Saved" were what they said before).
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const { openMenu, menuNode } = useLogContextMenu();

  // Accumulated sets of known values — grow as records load, never shrink.
  // Stored as sorted arrays for stable rendering.
  const [knownComponents, setKnownComponents] = useState<string[]>([]);
  const [knownConversations, setKnownConversations] = useState<string[]>([]);

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch("/api/logs?sessions=1");
      if (!res.ok) throw new Error(await responseError(res));
      const r = (await res.json()) as { sessions?: SessionSummary[] };
      setSessions(Array.isArray(r.sessions) ? r.sessions : []);
      setSessionsError(null);
    } catch (err) {
      // The session picker keeps what it had; the log itself still loads.
      setSessionsError((err as Error).message);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (session) qs.set("session", session);
      if (stream) qs.set("stream", stream);
      if (level) qs.set("level", level);
      // component + conversation are filtered client-side for instant response
      qs.set("limit", "500");
      const res = await fetch(`/api/logs?${qs.toString()}`);
      if (!res.ok) throw new Error(await responseError(res));
      const r = (await res.json()) as { records?: LogRecord[] };
      setAllRecords(Array.isArray(r.records) ? r.records : []);
      setLogError(null);
    } catch (err) {
      setAllRecords([]);
      setLogError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [session, stream, level]);

  // Client-side component/conversation filter — instant, no round-trip.
  // Newest first, regardless of the order the API returns them in.
  const records = useMemo(() => {
    let out = allRecords;
    if (component.trim()) {
      const lc = component.trim().toLowerCase();
      out = out.filter((r) => r.component?.toLowerCase().includes(lc));
    }
    if (conversation.trim()) {
      const lc = conversation.trim().toLowerCase();
      out = out.filter((r) => r.conversation?.toLowerCase().includes(lc));
    }
    return out.slice().sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  }, [allRecords, component, conversation]);

  // Accumulate unique component/conversation values from each load result.
  useEffect(() => {
    if (allRecords.length === 0) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- accumulate filter options as records load
    setKnownComponents((prev) => {
      const s = new Set(prev);
      for (const r of allRecords) if (r.component) s.add(r.component);
      return Array.from(s).sort();
    });
    setKnownConversations((prev) => {
      const s = new Set(prev);
      for (const r of allRecords) if (r.conversation) s.add(r.conversation);
      return Array.from(s).sort();
    });
  }, [allRecords]);

  useEffect(() => {
    readConfigNamespace("logging")
      .then(({ values }) => {
        const v = values as Partial<Settings>;
        setSettings({
          level: v.level || "info",
          retentionDays: typeof v.retentionDays === "number" ? v.retentionDays : 7,
          maxSizeMb: typeof v.maxSizeMb === "number" ? v.maxSizeMb : 512,
          frontendCapture: v.frontendCapture !== false,
          logPayload: v.logPayload === true,
        });
      })
      .catch((err: Error) => setSettingsError(err.message));
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadSessions();
  }, [loadSessions]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  useEffect(() => {
    if (!auto) return;
    const id = setInterval(() => {
      void load();
      void loadSessions();
    }, 4000);
    return () => clearInterval(id);
  }, [auto, load, loadSessions]);

  const saveSettings = async () => {
    if (!settings) return;
    setSaveError(null);
    try {
      await writeConfigNamespace("logging", { ...settings });
    } catch (err) {
      setSaveError((err as Error).message);
      return;
    }
    setSavedAt(true);
    setTimeout(() => setSavedAt(false), 1500);
  };

  const selectClass = "rounded border border-white/10 bg-black/30 px-2 py-1 text-xs outline-none focus:border-white/30";

  return (
    <div className="flex h-full flex-col gap-3 text-xs">
      <p className="text-white/50">
        One time-ordered <b>timeline</b> of everything BrowserOS did, collected by the Supervisor. View the whole system or a single
        browser session; <code>frontend</code>/<code>backend</code>/<code>supervisor</code> are filters, not separate logs.
      </p>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <select value={session} onChange={(e) => setSession(e.target.value)} className={`${selectClass} max-w-[260px]`} title="Session">
          <option value="">Whole system (timeline)</option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.id} · {new Date(s.mtime).toLocaleTimeString()}
            </option>
          ))}
        </select>
        <select value={stream} onChange={(e) => setStream(e.target.value)} className={selectClass} title="Stream">
          <option value="">all streams</option>
          <option value="frontend">frontend</option>
          <option value="backend">backend</option>
          <option value="supervisor">supervisor</option>
        </select>
        <select value={level} onChange={(e) => setLevel(e.target.value)} className={selectClass} title="Minimum level">
          <option value="">all levels</option>
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              {l}+
            </option>
          ))}
        </select>
        <AutocompleteInput
          value={component}
          allSuggestions={knownComponents}
          onCommit={setComponent}
          placeholder="component…"
          className={`${selectClass} w-36`}
          title="Filter by component (type to search, Enter or click to apply)"
        />
        <AutocompleteInput
          value={conversation}
          allSuggestions={knownConversations}
          onCommit={setConversation}
          placeholder="conversation…"
          className={`${selectClass} w-40`}
          title="Filter by conversation ID (type to search, Enter or click to apply)"
        />
        <button onClick={() => void load()} className="flex items-center gap-1 rounded bg-white/10 px-2 py-1 hover:bg-white/20">
          {loading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Refresh
        </button>
        <label className="flex items-center gap-1 text-white/60">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> auto
        </label>
        <span className="text-white/30">
          {records.length !== allRecords.length
            ? `${records.length} / ${allRecords.length} record(s)`
            : `${records.length} record(s)`}
        </span>
      </div>
      {sessionsError && <p className="text-amber-300/80">Could not list the sessions: {sessionsError}</p>}

      {/* Timeline */}
      <div className="min-h-0 flex-1 overflow-auto rounded border border-white/10 bg-black/30 font-mono">
        {logError ? (
          <p role="alert" className="p-3 text-red-400">Could not read the log: {logError}</p>
        ) : records.length === 0 ? (
          <p className="p-3 text-white/40">No records.</p>
        ) : (
          records.map((r) => (
            // Keyed by the record's content, not its index: the timeline
            // re-sorts on every 4 s auto-refresh, and an index key would hand a
            // row's DOM (and its open state) to a different record.
            <details
              key={logRowId(r)}
              data-testid="settings-log-row"
              onContextMenu={(e) => openMenu(e, r)}
              className="group select-text border-b border-white/5 px-2 py-1 open:bg-white/[0.03]"
            >
              {/* Summary line unchanged (it keeps its `truncate` msg) — only the
                  body below is shared with the toolbar. */}
              <summary className="flex cursor-pointer list-none items-center gap-2 whitespace-nowrap [&::-webkit-details-marker]:hidden">
                <span className="text-white/35">{fmtTime(r.ts)}</span>
                <span className={`w-10 shrink-0 uppercase ${LEVEL_COLOR[r.level] ?? "text-white/60"}`}>{r.level}</span>
                <span className={`shrink-0 rounded px-1 ${STREAM_COLOR[r.stream] ?? "bg-white/10 text-white/70"}`}>{r.stream}</span>
                {r.versionLabel && <span className="shrink-0 text-white/35">{r.versionLabel}</span>}
                <span className="shrink-0 text-white/45">{r.component}</span>
                {r.conversation && <span className="shrink-0 text-white/35">{r.conversation}</span>}
                <span className="truncate text-white/85">{r.msg}</span>
                <LogRowChevron />
              </summary>
              <LogRecordCard record={r} />
            </details>
          ))
        )}
      </div>

      {/* Settings */}
      {settingsError && <SettingsLoadFailure title="Logs" error={settingsError} />}
      {settings && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-white/10 bg-white/[0.02] p-2">
          <span className="text-white/40">Settings:</span>
          <label className="flex items-center gap-1 text-white/60">
            level
            <select value={settings.level} onChange={(e) => setSettings({ ...settings, level: e.target.value })} className={selectClass}>
              {LEVELS.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1 text-white/60">
            retention (days)
            <input type="number" value={settings.retentionDays} onChange={(e) => setSettings({ ...settings, retentionDays: Number(e.target.value) })} className={`${selectClass} w-16`} />
          </label>
          <label className="flex items-center gap-1 text-white/60">
            max MB
            <input type="number" value={settings.maxSizeMb} onChange={(e) => setSettings({ ...settings, maxSizeMb: Number(e.target.value) })} className={`${selectClass} w-20`} />
          </label>
          <label className="flex items-center gap-1 text-white/60">
            <input type="checkbox" checked={settings.frontendCapture} onChange={(e) => setSettings({ ...settings, frontendCapture: e.target.checked })} /> capture frontend
          </label>
          <label className="flex items-center gap-1 text-white/60" title="Include full chat/tool payloads in conversation logs.">
            <input type="checkbox" checked={settings.logPayload} onChange={(e) => setSettings({ ...settings, logPayload: e.target.checked })} /> log payload
          </label>
          <button onClick={saveSettings} className="flex items-center gap-1 rounded bg-white/10 px-2 py-1 hover:bg-white/20">
            <Save size={12} /> {savedAt ? "Saved" : "Save"}
          </button>
          {saveError && <span className="text-amber-300/80">Not saved: {saveError}</span>}
        </div>
      )}
      {menuNode}
    </div>
  );
}
