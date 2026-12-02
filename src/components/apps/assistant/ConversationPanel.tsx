"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus, Trash2, MessageSquare, Pencil, MoreVertical, Archive, ArchiveRestore, ChevronRight } from "lucide-react";
import {
  useConversations,
  useAllConversations,
  newConversation,
  selectConversation,
  deleteConversation,
  renameConversation,
  setConversationArchived,
  useConversationStoreError,
  dismissConversationStoreError,
  type Conversation,
} from "@/lib/agent/conversations";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { useActiveRunConversations } from "@/lib/assistant/client/active-runs";
import { readLocal, writeLocal } from "@/lib/browser-storage";

interface AgentMeta {
  id: string;
  name: string;
}

// ── Resizable shell ────────────────────────────────────────────────────────
const PANEL_MIN_W = 180;
const PANEL_MAX_W = 480;
const PANEL_DEFAULT_W = 240; // a little wider than the old fixed w-48 (192px)
const PANEL_WIDTH_KEY = "bos.convPanel.width";

/** Left panel shell with a draggable right edge. Width persists across sessions
 *  in localStorage and is clamped to [PANEL_MIN_W, PANEL_MAX_W]. */
function ResizablePanel({ children }: { children: ReactNode }) {
  const [width, setWidth] = useState(PANEL_DEFAULT_W);

  useEffect(() => {
    // Storage the browser refuses just means the default width.
    const saved = Number(readLocal(PANEL_WIDTH_KEY));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (Number.isFinite(saved) && saved >= PANEL_MIN_W && saved <= PANEL_MAX_W) setWidth(saved);
  }, []);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width; // fresh closure per render — current width at drag start
    let lastWidth = startW;
    const onMove = (ev: MouseEvent) => {
      lastWidth = Math.min(PANEL_MAX_W, Math.max(PANEL_MIN_W, startW + (ev.clientX - startX)));
      setWidth(lastWidth);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      writeLocal(PANEL_WIDTH_KEY, String(lastWidth));
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      className="relative flex h-full shrink-0 flex-col border-r border-white/10 bg-white/[0.02]"
      style={{ width }}
    >
      {children}
      <div
        onMouseDown={startDrag}
        title="Drag to resize"
        className="absolute right-0 top-0 z-10 h-full w-1.5 cursor-col-resize hover:bg-sky-400/40"
      />
    </div>
  );
}

function humanize(id: string): string {
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** 049-chat-steering FR-012 — a conversation with a run executing right now.
 *  Pulsing green per the mockup; present on background conversations too, which
 *  is the entire point: the engine has always run them concurrently, the list
 *  just never said so. */
function RunningDot() {
  return (
    <span
      data-testid="conv-running-dot"
      title="A run is in progress in this conversation"
      aria-label="running"
      className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]"
    />
  );
}

function ConvRow({ c, active, running, onPick }: { c: Conversation; active: boolean; running?: boolean; onPick?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.title);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);

  const startEditing = () => {
    setMenuOpen(false);
    setDraft(c.title);
    setEditing(true);
    requestAnimationFrame(() => inputRef.current?.select());
  };
  const commit = () => {
    setEditing(false);
    const title = draft.trim();
    if (title && title !== c.title) void renameConversation(c.id, title);
  };

  // Close the row menu on any press outside this row.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!rowRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  const archived = c.archived === true;
  const menuItem =
    "flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs text-white/70 hover:bg-white/10 hover:text-white";

  return (
    <div
      ref={rowRef}
      data-testid="conv-row"
      data-conv-id={c.id}
      className={`group relative flex items-center gap-1.5 rounded px-2 py-1.5 text-xs ${
        active ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"
      }`}
    >
      {running ? <RunningDot /> : <MessageSquare size={12} className="shrink-0 text-white/40" />}
      {editing ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            else if (e.key === "Escape") setEditing(false);
          }}
          aria-label="Conversation title"
          className="min-w-0 flex-1 rounded border border-white/20 bg-black/40 px-1 py-0.5 text-xs text-white outline-none focus:border-white/40"
        />
      ) : (
        <button
          onClick={() => {
            selectConversation(c.id);
            onPick?.();
          }}
          onDoubleClick={startEditing}
          title={`${c.title} (double-click to rename)`}
          className="flex-1 truncate text-left"
        >
          {c.title}
        </button>
      )}
      {!editing && (
        <button
          onClick={() => setMenuOpen((v) => !v)}
          title="More"
          data-testid="conv-row-menu"
          className={`rounded p-0.5 text-white/40 hover:bg-white/10 hover:text-white ${
            menuOpen ? "" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          <MoreVertical size={13} />
        </button>
      )}
      {menuOpen && (
        <div className="absolute right-1.5 top-full z-50 mt-1 w-36 rounded-lg border border-white/10 bg-[#15171e] p-1 shadow-2xl">
          <button onClick={startEditing} data-testid="conv-menu-rename" className={menuItem}>
            <Pencil size={13} className="opacity-70" />
            Rename
          </button>
          <button
            onClick={() => {
              setMenuOpen(false);
              void setConversationArchived(c.id, !archived);
            }}
            data-testid={archived ? "conv-menu-unarchive" : "conv-menu-archive"}
            className={menuItem}
          >
            {archived ? <ArchiveRestore size={13} className="opacity-70" /> : <Archive size={13} className="opacity-70" />}
            {archived ? "Unarchive" : "Archive"}
          </button>
          <button
            onClick={() => {
              setMenuOpen(false);
              void deleteConversation(c.id);
            }}
            data-testid="conv-menu-delete"
            className={menuItem}
          >
            <Trash2 size={13} className="opacity-70" />
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

/** Collapsible "Archived" sub-section (FR-008) rendered beneath a bucket's
 *  default rows — per agent bucket in the all-agents view, once in the
 *  single-agent view. Collapsed by default: the tidy-up intent is the resting
 *  state, so archived rows only render once the user expands the section. The
 *  collapse state is local UI state per section — never persisted, and
 *  independent of the `archived` flag itself. */
function ArchivedSection({
  conversations,
  isActive,
  isRunning,
  onPick,
}: {
  conversations: Conversation[];
  isActive: (c: Conversation) => boolean;
  isRunning?: (c: Conversation) => boolean;
  onPick?: (c: Conversation) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1.5 border-t border-white/10 pt-1.5" data-testid="archived-section">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? "Collapse archived conversations" : "Expand archived conversations"}
        data-testid="archived-section-toggle"
        className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white/35 hover:bg-white/5 hover:text-white/60"
      >
        <ChevronRight size={10} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <Archive size={10} />
        Archived
        <span className="rounded bg-white/10 px-1 text-[9px] font-medium text-white/50">{conversations.length}</span>
      </button>
      {open &&
        (conversations.length === 0 ? (
          <div className="px-2 py-1.5 text-[11px] text-white/30">Nothing archived yet.</div>
        ) : (
          <div className="space-y-0.5">
            {conversations.map((c) => (
              <ConvRow
                key={c.id}
                c={c}
                active={isActive(c)}
                running={isRunning?.(c)}
                onPick={onPick ? () => onPick(c) : undefined}
              />
            ))}
          </div>
        ))}
    </div>
  );
}

// `agentId` set → only that agent's conversations (embedded chats).
// `agentId` unset → all conversations grouped by agent (the Assistant app).
// `currentAgentId` is the agent currently selected in the host (all-agents view
// only): conversations outside this agent are not highlighted even if they are
// each active within their own agent's list.
/** A conversation load or save that failed. Every change in the panel is
 *  shown before it is saved, so this is the only sign one did not stick. */
function StoreErrorBanner() {
  const error = useConversationStoreError();
  if (!error) return null;
  return (
    <div data-testid="conversation-store-error" className="mx-1.5 mb-2 flex items-start gap-1 rounded bg-red-500/10 px-2 py-1.5 text-[11px] text-red-300">
      <span className="min-w-0 flex-1 break-words">{error}</span>
      <button onClick={dismissConversationStoreError} title="Dismiss" className="shrink-0 rounded px-1 text-red-300/70 hover:bg-white/10 hover:text-red-200">
        ×
      </button>
    </div>
  );
}

export function ConversationPanel({
  agentId,
  currentAgentId,
  onPickAgent,
}: {
  agentId?: string;
  currentAgentId?: string;
  onPickAgent?: (agentId: string) => void;
}) {
  const single = useConversations(agentId ?? DEFAULT_AGENT_ID);
  const all = useAllConversations();
  // Live, and live for conversations this page never attached to — see
  // active-runs.ts for why the event stream cannot answer this.
  const runningConvs = useActiveRunConversations();
  const [agents, setAgents] = useState<AgentMeta[]>([]);

  useEffect(() => {
    if (agentId) return;
    let alive = true;
    fetch("/api/assistant/agent")
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        setAgents(d.agents ?? []);
      })
      // Sections then fall back to humanised agent ids — still usable.
      .catch((err) => console.error("[BOS] could not list agents for the chat panel", err));
    return () => {
      alive = false;
    };
  }, [agentId, all.conversations.length]);

  if (agentId) {
    return (
      <ResizablePanel>
        <div className="flex items-center justify-between px-2 py-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-white/40">Chats</span>
          <button
            onClick={() => void newConversation(agentId)}
            title="New conversation"
            className="rounded p-1 text-white/60 hover:bg-white/10 hover:text-white"
          >
            <Plus size={14} />
          </button>
        </div>
        <StoreErrorBanner />
        <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
          <div className="space-y-0.5">
            {single.conversations
              .filter((c) => !c.archived)
              .map((c) => (
                <ConvRow key={c.id} c={c} active={single.activeId === c.id} running={runningConvs.has(c.id)} />
              ))}
          </div>
          <ArchivedSection
            conversations={single.conversations.filter((c) => c.archived)}
            isActive={(c) => single.activeId === c.id}
            isRunning={(c) => runningConvs.has(c.id)}
          />
        </div>
      </ResizablePanel>
    );
  }

  const nameFor = (id: string): string => agents.find((a) => a.id === id)?.name ?? humanize(id || "Unassigned");

  // Bucket conversations by agentId. Section order: known agents in the order
  // the API returned them, then any unknown ids alphabetically.
  const buckets = new Map<string, Conversation[]>();
  for (const c of all.conversations) {
    const key = c.agentId || DEFAULT_AGENT_ID;
    const list = buckets.get(key) ?? [];
    list.push(c);
    buckets.set(key, list);
  }
  const ordered: string[] = [];
  for (const a of agents) if (buckets.has(a.id)) ordered.push(a.id);
  for (const k of Array.from(buckets.keys()).sort()) if (!ordered.includes(k)) ordered.push(k);

  return (
    <ResizablePanel>
      <div className="px-2 py-2 text-xs font-semibold uppercase tracking-wide text-white/40">Chats</div>
      <StoreErrorBanner />
      <div className="min-h-0 flex-1 space-y-2 overflow-auto px-1.5 pb-2">
        {ordered.map((aid) => (
          <div key={aid}>
            <div className="flex items-center justify-between px-1 py-0.5">
              <span className="text-[10px] font-semibold uppercase tracking-wide text-white/35">{nameFor(aid)}</span>
              <button
                onClick={() => {
                  void newConversation(aid).then(() => onPickAgent?.(aid));
                }}
                title={`New ${nameFor(aid)} conversation`}
                className="rounded p-0.5 text-white/40 hover:bg-white/10 hover:text-white"
              >
                <Plus size={12} />
              </button>
            </div>
            <div className="space-y-0.5">
              {(buckets.get(aid) ?? [])
                .filter((c) => !c.archived)
                .map((c) => (
                  <ConvRow
                    key={c.id}
                    c={c}
                    active={c.agentId === (currentAgentId ?? DEFAULT_AGENT_ID) && all.activeByAgent[c.agentId] === c.id}
                    running={runningConvs.has(c.id)}
                    onPick={() => onPickAgent?.(c.agentId)}
                  />
                ))}
            </div>
            <ArchivedSection
              conversations={(buckets.get(aid) ?? []).filter((c) => c.archived)}
              isActive={(c) => c.agentId === (currentAgentId ?? DEFAULT_AGENT_ID) && all.activeByAgent[c.agentId] === c.id}
              isRunning={(c) => runningConvs.has(c.id)}
              onPick={(c) => onPickAgent?.(c.agentId)}
            />
          </div>
        ))}
      </div>
    </ResizablePanel>
  );
}
