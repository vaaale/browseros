"use client";

import { CheckCircle2, X } from "lucide-react";
import { dismissFinish, useBackgroundFinishes, type BackgroundFinish } from "@/lib/assistant/client/active-runs";
import { useAllConversations, selectConversation } from "@/lib/agent/conversations";

// 049-chat-steering FR-013 — "a background run finished".
//
// Mounted ONCE, by the desktop shell, not by the chat component. A background
// run is by definition one whose conversation the user has left, and leaving it
// includes closing or minimizing the chat window entirely (Window.tsx unmounts
// a minimized window) — exactly the case where a chat-hosted toast could never
// fire. Mounting it at the shell also makes "exactly one notification" (SC-005)
// structural rather than something two embedders have to agree about.
//
// The suppression rule lives in active-runs.ts (`markViewing`), so a finish the
// user is already watching never reaches this list at all.

const MAX_VISIBLE = 3;

/**
 * Mounted at the shell, so it must stay as close to inert as possible: this
 * subscribes ONLY to the active-run store, which changes a handful of times per
 * run. The conversation store deliberately stays out of here — subscribing to it
 * from the desktop re-renders the whole window tree on every conversation
 * change, and (because `useStoreState` kicks off `ensureLoading` when the first
 * subscriber appears) also starts loading conversations at desktop mount rather
 * than at chat mount. That shifted enough timing to make the chat's
 * "no active conversation → create one" effect double-fire. Titles are looked up
 * inside `ToastList`, which only mounts when a toast is actually on screen.
 */
export function BackgroundRunToasts() {
  const finishes = useBackgroundFinishes();
  if (finishes.length === 0) return null;
  return <ToastList finishes={finishes} />;
}

function ToastList({ finishes }: { finishes: readonly BackgroundFinish[] }) {
  const { conversations } = useAllConversations();

  // Newest first, bounded: a burst of completions should not paper over the
  // desktop.
  const shown = [...finishes].slice(-MAX_VISIBLE).reverse();

  return (
    <div className="pointer-events-none absolute bottom-16 right-4 z-[60] flex flex-col gap-2" data-testid="background-run-toasts">
      {shown.map((f) => {
        const conv = conversations.find((c) => c.id === f.conversationId);
        return (
          <div
            key={f.id}
            data-testid="background-run-toast"
            data-conv-id={f.conversationId}
            className="pointer-events-auto w-[300px] overflow-hidden rounded-xl border border-white/10 bg-[#15171e] shadow-2xl"
          >
            <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5 text-[13px] font-semibold text-white/90">
              <span className="flex h-5 w-5 items-center justify-center rounded-md bg-emerald-400/15 text-emerald-300">
                <CheckCircle2 size={13} />
              </span>
              Background run finished
              <button
                type="button"
                aria-label="Dismiss"
                data-testid="background-run-toast-dismiss"
                onClick={() => dismissFinish(f.id)}
                className="ml-auto rounded p-0.5 text-white/35 hover:bg-white/10 hover:text-white"
              >
                <X size={13} />
              </button>
            </div>
            <div className="px-3 py-2.5 text-xs text-white/55">
              <b className="text-white/90">{conv?.title ?? "A conversation"}</b> finished and is ready to review.
            </div>
            <div className="flex gap-2 px-3 pb-3">
              <button
                type="button"
                data-testid="background-run-toast-open"
                onClick={() => {
                  selectConversation(f.conversationId);
                  dismissFinish(f.id);
                }}
                className="rounded-lg bg-[#5b8cff]/20 px-3 py-1 text-xs font-semibold text-[#9ab6ff] hover:bg-[#5b8cff]/30"
              >
                Open
              </button>
              <button
                type="button"
                onClick={() => dismissFinish(f.id)}
                className="rounded-lg px-2 py-1 text-xs text-white/40 hover:text-white/70"
              >
                Dismiss
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
