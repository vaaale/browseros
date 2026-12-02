"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Square, X, Paperclip, FileText, Archive, Lock, CornerDownRight } from "lucide-react";
import { useChatSelector, setEditing } from "@/lib/assistant/client/chat-store";
import { setConversationArchived, useAllConversations } from "@/lib/agent/conversations";
import { sendMessage, stopRun } from "@/lib/assistant/client/run-client";
import type { Attachment } from "@/lib/assistant/messages";
import { VoiceMicButton } from "@/components/voice/VoiceMicButton";
import { ReasoningEffortControl } from "@/components/apps/assistant/ReasoningEffortControl";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { ResizeHandle } from "@/components/apps/ResizeHandle";
import { composerHeight, floorFor } from "./composer-size";

/** The tallest the box grows to on its own — or is dragged to — as a share of
 *  the chat it sits in (its parent column). */
const MAX_SHARE = 0.5;
const capFor = (root: HTMLElement | null) => (root?.parentElement?.clientHeight ?? window.innerHeight) * MAX_SHARE;
const ACCEPT = "image/*,application/pdf";

// Read a File into a raw base64 string (no data: prefix). Chunked to avoid a
// call-stack blowout when spreading a large Uint8Array.
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

/** Save `file` under the VFS's /Attachments; its path. Throws with the
 *  server's reason when it is not saved — a non-OK answer included. */
async function uploadAttachment(file: File): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/attachments", { method: "POST", body: form });
  const body = parseJsonOrUndefined(await res.text()) as { vfsPath?: string; error?: string } | undefined;
  if (!res.ok || !body?.vfsPath) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body.vfsPath;
}

// v2 chat input: send / server-side stop / edit-resubmit. Stop is ONE HTTP
// call — the server owns the run, so there is no client latch, no kernel stop
// flag, no queued-handler suppression to manage here.
export function ChatInputV2({
  conversationId,
  agentId,
  placeholder = "Type a message…",
  ensureConversation,
}: {
  conversationId: string;
  agentId: string;
  placeholder?: string;
  /** Called before sending when there is no conversation yet; returns the id. */
  ensureConversation?: () => Promise<string>;
}) {
  // Selector-based: only re-renders on running/editingMessageId/editingMessage
  // changes, not on every streamed token (see useChatSelector's doc comment) —
  // this is the input box, so re-rendering it on every token would otherwise
  // directly compete with the user's own keystrokes for the main thread.
  const running = useChatSelector(conversationId, (s) => s.running);
  const editingMessageId = useChatSelector(conversationId, (s) => s.editingMessageId);
  const editingMessage = useChatSelector(conversationId, (s) =>
    s.editingMessageId ? s.messages.find((m) => m.id === s.editingMessageId) : undefined,
  );
  // Archived conversations are read-only (038): the composer locks and offers
  // Unarchive. This is UX sugar only — POST /api/assistant/runs is the
  // authoritative gate. The conversations store changes rarely (never per
  // streamed token), so subscribing here doesn't fight keystrokes.
  const { conversations } = useAllConversations();
  const archived = conversations.find((c) => c.id === conversationId)?.archived === true;
  const [text, setText] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const addFiles = useCallback(async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    setError(undefined);
    try {
      const next: Attachment[] = [];
      const failed: string[] = [];
      for (const file of Array.from(files)) {
        // Saved to the VFS first: the path is what the transcript keeps. A file
        // that could not be saved is NOT attached — attached without a path, its
        // bytes would sit inline in the transcript (attachments.ts) — and the
        // user is told which one, and why. The others still attach.
        try {
          const vfsPath = await uploadAttachment(file);
          const data = await fileToBase64(file);
          const type: Attachment["type"] = file.type.startsWith("image/") ? "image" : "file";
          next.push({ type, mimeType: file.type || "application/octet-stream", data, name: file.name, vfsPath });
        } catch (err) {
          console.error(`[chat-input] could not attach ${file.name}`, err);
          failed.push(`Could not attach ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      setAttachments((prev) => [...prev, ...next]);
      if (failed.length) setError(failed.join(" · "));
    } finally {
      setUploading(false);
    }
  }, []);

  // Entering edit mode prefills the textarea with the message being edited
  // (derived-state reset during render; focus is the only effectful part).
  const [lastEditId, setLastEditId] = useState<string | undefined>();
  if (editingMessageId !== lastEditId) {
    setLastEditId(editingMessageId);
    if (editingMessage) setText(editingMessage.content ?? "");
  }
  useEffect(() => {
    if (editingMessageId) textareaRef.current?.focus();
  }, [editingMessageId]);

  // Reading scrollHeight/getComputedStyle right after writing style.height is a
  // forced-synchronous-layout ("layout thrashing") pattern: the browser must
  // finish a full reflow before it can hand back those values. Called directly
  // from the textarea's onChange, that reflow ran on the MAIN THREAD on every
  // single keystroke, before the typed character could even paint — and its
  // cost scales with the size of the page's layout tree, i.e. with how many
  // messages are in the conversation. Two fixes: cache lineHeight (it depends
  // only on font/line-height CSS, never on content, so there's no reason to
  // re-read it via getComputedStyle — itself a forced layout — on every call),
  // and defer the actual resize to the next animation frame so it never blocks
  // the keystroke that triggered it.
  const lineHeightRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
  }, []);
  // The box is resizable by hand, the way Role Play's is (user request,
  // 2026-11-08): a grip on its TOP edge, dragged up — the composer is docked at
  // the bottom of the chat, and a textarea's own grip (bottom-right, dragged
  // down) runs off the window at once. The grip is BOS's one drag mechanism, a
  // ResizeHandle on the y axis; the height dragged to is the FLOOR the text
  // grows from (composer-size.ts).
  const floorRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lineHeight = (el: HTMLTextAreaElement) => {
    if (lineHeightRef.current === null) {
      lineHeightRef.current = parseFloat(getComputedStyle(el).lineHeight || "20") || 20;
    }
    return lineHeightRef.current;
  };
  // The text's height is read with the box at `height: auto` — but with the
  // composer's own height held from before that until the box has its new
  // height, so no layout ever shows the message list above it a collapsed box.
  // In one, the list was tall again, Chrome clamped its scrollTop to that
  // taller list's end, and back at the box's real height the end of the
  // conversation was under the box (e2e/assistant-composer-resize.spec.ts). The
  // cap is read first for the same reason: it is a layout read too.
  const fit = useCallback(() => {
    const el = textareaRef.current;
    const root = rootRef.current;
    if (!el || !root) return;
    const cap = capFor(root);
    root.style.height = `${root.offsetHeight}px`;
    el.style.height = "auto";
    el.style.height = `${composerHeight(el.scrollHeight, floorRef.current, cap)}px`;
    root.style.height = "";
  }, []);
  const autoResize = useCallback(() => {
    if (resizeRafRef.current !== null) return; // already scheduled for this frame
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = null;
      fit();
    });
  }, [fit]);

  /** The grip's size is the box's height. Its bounds — one line, half the
   *  chat — are read from the DOM, so they are applied here, not as the
   *  handle's static min/max. */
  const boxHeight = useCallback(() => textareaRef.current?.getBoundingClientRect().height ?? 0, []);
  const resizeBox = useCallback(
    (height: number) => {
      const el = textareaRef.current;
      if (!el) return;
      floorRef.current = floorFor(height, lineHeight(el), capFor(rootRef.current));
      fit();
    },
    [fit],
  );

  // The cap is a share of the chat, so it moves when the chat's window is
  // resized. A callback ref: the archived view renders no composer, and an
  // effect would miss the one that appears on Unarchive.
  const parentObserverRef = useRef<ResizeObserver | null>(null);
  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      parentObserverRef.current?.disconnect();
      parentObserverRef.current = null;
      const parent = node?.parentElement;
      if (!parent) return;
      parentObserverRef.current = new ResizeObserver(autoResize);
      parentObserverRef.current.observe(parent);
    },
    [autoResize],
  );

  const busy = running;
  // 049-chat-steering FR-001: the composer stays usable DURING a run — the
  // whole point of steering is to add information to a task already in flight.
  // Only an upload still in progress blocks the send.
  const canSend = !uploading && (text.trim().length > 0 || attachments.length > 0);

  const send = useCallback(async () => {
    const value = text.trim();
    if (uploading || (!value && attachments.length === 0)) return;
    const sentAttachments = attachments;
    setText("");
    setAttachments([]);
    setError(undefined);
    autoResize(); // defers itself internally now
    const convId = conversationId || (ensureConversation ? await ensureConversation() : "");
    if (!convId) return;
    const res = await sendMessage(convId, agentId, value, {
      editOfMessageId: editingMessage?.id,
      attachments: sentAttachments.length ? sentAttachments : undefined,
      // Always "steer" for a plain send from the composer, not just when this
      // component currently believes a run is live (FR-002/FR-006): the server
      // is the only thing that actually knows, and steering into an IDLE
      // conversation is defined to start a normal run. Asking the client to
      // guess would turn the gap between `running` flipping here and the run
      // really ending into a spurious 409 for the user. An edit-resubmit keeps
      // its own meaning — rewind and restart — so it sends no mode (FR-007).
      mode: editingMessage?.id ? undefined : "steer",
    });
    if (!res.ok) {
      setError(res.error);
      setText(value); // give the user their message back
      setAttachments(sentAttachments);
    }
  }, [text, uploading, attachments, conversationId, agentId, editingMessage, ensureConversation, autoResize]);

  const cancelEdit = useCallback(() => setEditing(conversationId, undefined), [conversationId]);

  if (archived) {
    return (
      <div className="shrink-0 border-t border-white/10 px-3 py-2.5">
        <div
          data-testid="archived-banner"
          className="mb-1.5 flex items-center gap-2 rounded-md border border-amber-400/25 bg-amber-400/10 px-2 py-1.5 text-[11px] text-amber-200"
        >
          <Archive size={12} className="shrink-0" />
          <span className="min-w-0 flex-1">This conversation is archived and read-only. Nothing has been deleted.</span>
          <button
            type="button"
            data-testid="archived-banner-unarchive"
            onClick={() => void setConversationArchived(conversationId, false)}
            className="shrink-0 rounded bg-amber-400/20 px-2 py-0.5 font-medium text-amber-50 hover:bg-amber-400/30"
          >
            Unarchive to continue
          </button>
        </div>
        <div
          data-testid="archived-composer-lock"
          className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-white/30"
        >
          <Lock size={13} />
          Unarchive this conversation to send a message
        </div>
      </div>
    );
  }

  return (
    <div ref={setRootRef} className="shrink-0 border-t border-white/10 px-3 pb-2.5">
      <ResizeHandle
        axis="y"
        invert
        getSize={boxHeight}
        setSize={resizeBox}
        min={0}
        max={Number.POSITIVE_INFINITY}
        label="Resize the message box"
        className="group flex h-2.5 cursor-ns-resize touch-none items-center justify-center"
      >
        <div className="h-1 w-10 rounded-full bg-white/10 group-hover:bg-white/30" />
      </ResizeHandle>
      {editingMessage && (
        <div className="mb-1.5 flex items-center gap-2 rounded-md border border-amber-400/25 bg-amber-400/10 px-2 py-1 text-[11px] text-amber-200">
          <span className="min-w-0 flex-1 truncate">Editing your last message — sending will rewind the conversation to this point.</span>
          <button type="button" aria-label="Cancel edit" onClick={cancelEdit} className="rounded p-0.5 hover:bg-white/10">
            <X size={12} />
          </button>
        </div>
      )}
      {error && (
        <div className="mb-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">
          {error}
        </div>
      )}
      {(attachments.length > 0 || uploading) && (
        <div className="mb-1.5 flex flex-wrap gap-1.5" data-testid="attachment-chips">
          {attachments.map((a, i) => (
            <span key={i} className="flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.06] py-0.5 pl-1 pr-0.5 text-[11px] text-white/70">
              {a.type === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element -- inline base64 data URI; next/image can't optimize it
                <img src={`data:${a.mimeType};base64,${a.data}`} alt={a.name ?? "image"} className="h-5 w-5 rounded object-cover" />
              ) : (
                <FileText size={12} className="text-white/50" />
              )}
              <span className="max-w-[140px] truncate">{a.name ?? a.mimeType}</span>
              <button
                type="button"
                aria-label="Remove attachment"
                onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                className="rounded p-0.5 hover:bg-white/10"
              >
                <X size={11} />
              </button>
            </span>
          ))}
          {uploading && <span className="text-[11px] text-white/40">Uploading…</span>}
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        accept={ACCEPT}
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(e.target.files);
          e.target.value = "";
        }}
      />
      {busy && !editingMessage && (
        <div
          data-testid="steering-hint"
          className="mb-1.5 flex items-center gap-1.5 rounded-md border border-sky-400/20 bg-sky-400/[0.07] px-2 py-1 text-[11px] text-sky-200/80"
        >
          <CornerDownRight size={11} className="shrink-0" />
          <span className="min-w-0 flex-1">
            Run in progress — send to steer the active task (delivered at the next step, shown with the Steering tag).
          </span>
        </div>
      )}
      {/* The text spans the composer; its controls sit in a row of their own
          beneath it. They once shared one row with the textarea (`flex-1`),
          so typed text began after the attach, mic, speaker and effort
          controls — a hand's width in (e2e/chat-composer-width.spec.ts). */}
      <div
        data-testid="chat-composer"
        className={`flex flex-col gap-1.5 rounded-xl border bg-white/[0.04] px-3 py-2 focus-within:border-white/20 ${
          busy ? "border-[#5b8cff]/45" : "border-white/10"
        }`}
      >
        <textarea
          ref={textareaRef}
          rows={1}
          placeholder={busy && !editingMessage ? "Add information to the running task…" : placeholder}
          value={text}
          data-testid="chat-textarea"
          onChange={(e) => {
            setText(e.target.value);
            autoResize();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
            if (e.key === "Escape" && editingMessage) cancelEdit();
          }}
          className="min-h-[24px] w-full resize-none bg-transparent text-sm text-white/90 outline-none placeholder:text-white/30"
          style={{ overflowY: "auto" }}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Attach file"
            data-testid="chat-attach-button"
            onClick={() => fileRef.current?.click()}
            className="rounded-lg p-1.5 text-white/40 hover:bg-white/10 hover:text-white/70"
          >
            <Paperclip size={15} />
          </button>
          <VoiceMicButton
            conversationId={conversationId}
            agentId={agentId}
            ensureConversation={ensureConversation}
            onTranscript={(t) => {
              setText((prev) => (prev ? `${prev} ${t}` : t));
              autoResize(); // defers itself internally now
            }}
          />
          {/* 065: how hard the model thinks, for THIS conversation — in the
              controls row with the mic, the speaker and the camera, because it
              is the same kind of thing: a dial on the conversation you are in,
              not a setting you go elsewhere to find. Here rather than in
              `AssistantChatV2` so it is inside the composer's own row; this
              component is that row for the Assistant, Build Studio and every
              other agentic window alike (FR-007 – FR-009). */}
          <ReasoningEffortControl agentId={agentId} />
          <div className="ml-auto flex items-center gap-2">
            {/* Stop stays next to Send while a run is live rather than replacing it:
                stopping and steering are different intentions, and FR-001 means the
                user must be able to do the second without losing the first. */}
            {busy && (
              <button
                type="button"
                aria-label="Stop"
                data-testid="chat-stop-button"
                onClick={() => void stopRun(conversationId)}
                className="rounded-lg bg-rose-500/80 p-1.5 text-white hover:bg-rose-500"
              >
                <Square size={15} fill="currentColor" />
              </button>
            )}
            <button
              type="button"
              aria-label={busy ? "Steer the running task" : "Send"}
              data-testid="chat-send-button"
              disabled={!canSend}
              onClick={() => void send()}
              className="rounded-lg bg-[#5b8cff] p-1.5 text-white transition-opacity disabled:opacity-30"
            >
              <ArrowUp size={15} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
