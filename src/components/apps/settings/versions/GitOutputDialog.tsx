"use client";

import { useEffect, useId } from "react";
import { AlertCircle, CheckCircle2, Loader2, X } from "lucide-react";
import type { GitInvocation } from "@/lib/gitops/transcript-types";

// What a Pull or Push actually did: every git command BrowserOS ran for it and
// git's own output, so the user can see — not take on trust — what happened.
// Opens the moment the button is pressed and fills in when git has answered.

export interface GitOutputState {
  /** "Pull from origin", "Push to origin", "Force-push to origin". */
  title: string;
  repoLabel: string;
  running: boolean;
  /** The outcome line once git has answered — "Error: …" when it failed. While
   *  still running, what is happening after git (a Pull of BrowserOS's own
   *  source rebuilding base); absent, "Running git…". */
  message?: string;
  transcript: GitInvocation[];
  retry?: () => void;
}

export function GitOutputDialog({ state, onClose }: { state: GitOutputState | null; onClose: () => void }) {
  const titleId = useId();
  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [state, onClose]);
  if (!state) return null;

  const failed = state.message?.startsWith("Error:") ?? false;
  return (
    // Above the follow-up dialogs (Adopt / diverged, z-50) a Pull or Push can
    // open: the user reads what git said first, then decides.
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-lg border border-white/10 bg-neutral-900 shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="min-w-0">
            <h4 id={titleId} className="text-sm font-semibold">{state.title} — {state.repoLabel}</h4>
            <p className="text-[11px] text-white/40">The git commands BrowserOS ran, and git&apos;s own output.</p>
          </div>
          <button onClick={onClose} aria-label="Close dialog" className="rounded p-1 text-white/50 hover:bg-white/10 hover:text-white">
            <X size={14} />
          </button>
        </div>

        <div className={`flex items-start gap-2 px-4 py-2.5 text-[12px] ${failed ? "bg-red-500/10 text-red-200" : "text-white/80"}`}>
          {state.running ? (
            <><Loader2 size={13} className="mt-0.5 shrink-0 animate-spin" /> <span className="whitespace-pre-wrap break-words">{state.message ?? "Running git…"}</span></>
          ) : failed ? (
            <><AlertCircle size={13} className="mt-0.5 shrink-0" /> <span className="whitespace-pre-wrap break-words">{state.message}</span></>
          ) : (
            <><CheckCircle2 size={13} className="mt-0.5 shrink-0 text-emerald-400" /> <span className="whitespace-pre-wrap break-words">{state.message}</span></>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 py-3">
          {!state.running && state.transcript.length === 0 && (
            <p className="text-[11px] text-white/40">No git command ran — the request ended before BrowserOS reached git.</p>
          )}
          {state.transcript.map((inv, i) => (
            <div key={i} className="rounded border border-white/10 bg-black/30">
              <div className="flex items-center justify-between gap-3 border-b border-white/10 px-2.5 py-1.5 font-mono text-[11px]">
                <span className="break-all text-white/90">$ {inv.command}</span>
                <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${inv.exitCode === 0 ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"}`}>
                  exit {inv.exitCode}
                </span>
              </div>
              {inv.stdout || inv.stderr ? (
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11px] leading-relaxed">
                  {inv.stdout && <span className="text-white/80">{inv.stdout}{inv.stderr ? "\n" : ""}</span>}
                  {inv.stderr && <span className="text-white/60">{inv.stderr}</span>}
                </pre>
              ) : (
                <p className="px-2.5 py-2 font-mono text-[11px] text-white/30">(no output)</p>
              )}
              <p className="px-2.5 pb-1.5 text-[10px] text-white/30">{inv.cwd ? `in ${inv.cwd} · ` : ""}{inv.durationMs} ms</p>
            </div>
          ))}
        </div>

        <div className="flex justify-end gap-2 border-t border-white/10 px-4 py-3">
          {failed && state.retry && (
            <button onClick={state.retry} className="rounded bg-white/10 px-3 py-1.5 text-[12px] font-medium hover:bg-white/20">Retry</button>
          )}
          <button onClick={onClose} className="rounded bg-white/10 px-3 py-1.5 text-[12px] font-medium hover:bg-white/20">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
