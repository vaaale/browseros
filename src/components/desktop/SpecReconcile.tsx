"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCheck, Loader2, ScrollText } from "lucide-react";
import { ChatMarkdown } from "@/components/agent/v2/ChatMarkdown";
import type { ReconcileState } from "@/lib/specs/reconcile/types";
import { AGREED, NEEDS_YOU } from "@/lib/specs/reconcile/report";
import { specsItemView, type PillTone } from "./spec-reconcile-view";

// The version bar's Specs item (093): a branch's spec reconciliation — started
// by its preview build, on base — and its report. Promote checks the reviewed
// commits again at the point of promotion. Classes are the version
// bar's own (VersionControls.tsx): its button recipe, the Log button's count
// pill, and the Log popover's container and list.

const btn = "rounded px-1.5 py-0.5 transition-colors disabled:cursor-default disabled:opacity-40";
const PILL: Record<PillTone, string> = { sky: "bg-sky-500/80", amber: "bg-amber-500/80", red: "bg-red-500/80" };
const POLL_MS = 5000;

interface Fetched {
  state: ReconcileState | null;
  report?: string;
}

/** The selected branch's reconciliation, polled while it is shown. */
function useReconciliation(branch: string): { data?: Fetched; error?: string; refresh: () => Promise<void> } {
  const [data, setData] = useState<Fetched>();
  const [error, setError] = useState<string>();
  const refresh = useCallback(async () => {
    try {
      const r = await fetch(`/api/specs/reconcile?branch=${encodeURIComponent(branch)}`);
      const d = (await r.json()) as Fetched & { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      setData(d);
      setError(undefined);
    } catch (err) {
      // Shown, not dropped: an unreadable reconciliation is not "none".
      setError((err as Error).message);
    }
  }, [branch]);
  // A new branch is a new item (keyed by branch where it is drawn), so no state carries over.
  useEffect(() => {
    const first = setTimeout(() => void refresh(), 0);
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [refresh]);
  return { data, error, refresh };
}

/** The report, with a spec update's `[agreed]` / `[needs you]` set apart as words. */
function reportMarkdown(report: string): string {
  return report
    .split("\n")
    .map((l) => (l.startsWith(`### ${AGREED}`) ? `### **agreed** ·${l.slice(4 + AGREED.length)}` : l.startsWith(`### ${NEEDS_YOU}`) ? `### **needs you** ·${l.slice(4 + NEEDS_YOU.length)}` : l))
    .join("\n");
}

function ago(ts?: number): string {
  if (!ts) return "";
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

export function SpecsItem({ branch }: { branch: string }) {
  const { data, error, refresh } = useReconciliation(branch);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [againError, setAgainError] = useState<string>();
  const view = specsItemView(data?.state);

  const again = async () => {
    setBusy(true);
    setAgainError(undefined);
    try {
      const r = await fetch("/api/specs/reconcile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch, force: true }) });
      const d = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      await refresh();
    } catch (err) {
      setAgainError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return (
      <span className="max-w-[260px] truncate text-red-300/90" title={error}>
        specs: {error}
      </span>
    );
  }
  if (!view) return null;
  if (view.kind === "reconciling") {
    return (
      <span className="flex items-center gap-1 text-amber-300/90" title={view.title}>
        <Loader2 size={12} className="animate-spin" />
        specs: reconciling…
      </span>
    );
  }
  const tone = view.kind === "failed" ? "bg-red-500/25 hover:bg-red-500/40" : view.kind === "findings" ? "bg-amber-500/25 hover:bg-amber-500/40" : "bg-white/10 hover:bg-white/20";
  const s = data!.state!;
  const c = s.counts;
  return (
    <span className="relative">
      <button onClick={() => setOpen((v) => !v)} title={view.title} className={`${btn} flex items-center gap-1 ${tone}`}>
        {view.kind === "clean" ? <CheckCheck size={12} className="text-emerald-300/90" /> : <ScrollText size={12} />}
        {view.kind === "failed" ? "Specs: failed" : "Specs"}
        {view.pills.map((p) => (
          <span key={p.tone} className={`rounded-full ${PILL[p.tone]} px-1 text-[10px] font-semibold leading-tight text-white`}>
            {p.count > 9 ? "9+" : p.count}
          </span>
        ))}
      </button>
      {open && (
        <div className="absolute left-0 top-7 z-[100001] w-[640px] max-w-[92vw] rounded border border-white/15 bg-neutral-950 p-2 text-[11px] text-white/80 shadow-2xl">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-medium text-white">
              Spec reconciliation{" "}
              <span className="font-normal text-white/45">
                · {s.branch} · Architect Reviewer · {ago(s.finishedAt ?? s.startedAt)}
              </span>
            </span>
            <div className="flex items-center gap-2">
              <button disabled={busy} onClick={() => void again()} className="rounded bg-white/10 px-2 py-0.5 hover:bg-white/20 disabled:opacity-40">
                Reconcile again
              </button>
              <button onClick={() => setOpen(false)} className="rounded bg-white/10 px-2 py-0.5 hover:bg-white/20">
                Close
              </button>
            </div>
          </div>
          <div className="mb-2 flex items-center gap-3 text-white/60">
            {c && (
              <>
                <span><span className="text-sky-300">{c.specUpdates}</span> spec updates</span>
                <span><span className="text-amber-300">{c.questions}</span> {c.questions === 1 ? "question" : "questions"}</span>
                <span><span className="text-red-300">{c.codeFindings}</span> {c.codeFindings === 1 ? "code finding" : "code findings"}</span>
              </>
            )}
            {s.state === "failed" && <span className="text-red-300/90">Failed: {s.error}</span>}
          </div>
          {againError && <div className="mb-2 text-red-300/90">Could not start it again: {againError}</div>}
          <div className="max-h-[440px] overflow-auto rounded bg-black/35 p-2 leading-relaxed">
            {data?.report ? <ChatMarkdown content={reportMarkdown(data.report)} /> : <div className="text-white/45">No report.</div>}
          </div>
        </div>
      )}
    </span>
  );
}
