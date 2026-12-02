"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Download, RefreshCw, RotateCcw, TriangleAlert, CircleCheck } from "lucide-react";
import { Overlay } from "@/components/ui/Overlay";

// A method pack's upstream releases (074 FR-008): check, stage and review,
// activate, roll back. Generic — it renders for any pack; one with no source
// (spec-kit, OpenSpec) says so. Classes from WorkflowCanvas (header chips,
// inspector panels), ToolGroupList (the card), PluginConsentDialog (the
// trust dialog: amber for the decision about code that will run).

interface ReleaseReport {
  version: string;
  valid: boolean;
  problems: string[];
  skills: { added: string[]; removed: string[]; total: number };
  scripts: { changed: string[]; added: string[]; removed: string[] };
  /** Skill files changed against what is active (S4). */
  skillFiles: { changed: string[]; added: string[]; removed: string[] };
  digest: { skills: string; runtime: string };
  /** What was fetched, pinned how (src/lib/specs/method/upstream-fetch.ts UpstreamOrigin). */
  upstream: Origin[];
  notes: string[];
}

type Origin = (
  | { kind: "npm"; package: string; version: string; integrity: string }
  | { kind: "github-tag"; repo: string; tag: string; commit: string }
  | { kind: "github-asset"; repo: string; tag: string; name: string; sha256: string }
) & { skipped?: string[] };

/** One fetched origin, as the review names it. */
function originText(o: Origin): string {
  if (o.kind === "npm") return `npm ${o.package}@${o.version} — integrity verified (${o.integrity.slice(0, 19)}…)`;
  if (o.kind === "github-tag") return `${o.repo} ${o.tag} — commit ${o.commit.slice(0, 12)}`;
  return `${o.repo} ${o.tag} ${o.name} — sha256 ${o.sha256.slice(0, 12)}…`;
}

function changeList(d: { changed: string[]; added: string[]; removed: string[] }): string {
  return [...d.changed.map((f) => `${f} (changed)`), ...d.added.map((f) => `${f} (new)`), ...d.removed.map((f) => `${f} (removed)`)].join(" · ");
}

interface Status {
  pack: string;
  active?: string;
  previous?: string;
  staged?: ReleaseReport;
  updatable: boolean;
}

async function call(body: Record<string, unknown>): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const r = await fetch("/api/methods/releases", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await r.json()) as { error?: string };
  return r.ok ? { ok: true, data } : { ok: false, error: data.error ?? `HTTP ${r.status}` };
}

/** `conversationId`: the window's conversation — an activation refreshes the
 *  installed runtimes on ITS active branch, which the server reads (005 FR-012). */
export function MethodReleasesPanel({ methodId, label, conversationId }: { methodId: string; label: string; conversationId?: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [latest, setLatest] = useState<string>("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [review, setReview] = useState<ReleaseReport | null>(null);
  /** Homes whose runtime an activation could not refresh (079: no feature
   *  branch, or the store's gate refused) — their scripts are still the old ones. */
  const [notRefreshed, setNotRefreshed] = useState<{ store: string; project?: string; why: string }[]>([]);
  const titleId = useId();

  const load = useCallback(async () => {
    const r = await fetch(`/api/methods/releases?pack=${encodeURIComponent(methodId)}`);
    const data = (await r.json()) as Status & { error?: string };
    if (!r.ok) setError(data.error ?? `HTTP ${r.status}`);
    else setStatus(data);
  }, [methodId]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const run = async (op: string, extra: Record<string, unknown> = {}) => {
    setBusy(op);
    setError("");
    const out = await call({ pack: methodId, op, ...(conversationId ? { conversationId } : {}), ...extra });
    setBusy("");
    if (!out.ok) {
      setError(out.error);
      return undefined;
    }
    return out.data;
  };

  const check = async () => {
    const out = (await run("check")) as { latest?: string } | undefined;
    if (out?.latest) setLatest(out.latest);
  };
  const stage = async () => {
    const out = (await run("stage", latest ? { version: latest } : {})) as ReleaseReport | undefined;
    if (out) setReview(out);
    await load();
  };
  const activate = async (version: string) => {
    const out = (await run("activate", { version })) as { notRefreshed?: { store: string; project?: string; why: string }[] } | undefined;
    if (out) {
      setReview(null);
      setNotRefreshed(out.notRefreshed ?? []);
    }
    await load();
  };

  if (!status) return <div className="p-4 text-[11px] text-white/40">{error || "Loading…"}</div>;

  if (!status.updatable) {
    return (
      <div className="p-4">
        <p className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-[11px] text-white/45">
          {label} does not update from upstream: its pack registers no source. It changes when its pack does.
        </p>
      </div>
    );
  }

  const available = latest && latest !== status.active;
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
      {error && (
        <div className="flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-100">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notRefreshed.length > 0 && (
        <div className="rounded border border-amber-400/20 bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-100" data-testid="release-not-refreshed">
          <div>Activated. These projects still run the previous release&apos;s scripts — refresh them on a feature branch (Setup):</div>
          {notRefreshed.map((h) => <div key={`${h.store}/${h.project ?? ""}`}>· {h.project ? `${h.store}/${h.project}` : h.store}: {h.why}</div>)}
        </div>
      )}
      <div className="rounded-md border border-white/10 bg-white/[0.03]">
        <div className="flex flex-wrap items-center gap-2 px-2.5 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-violet-300">{label} release</span>
          <span data-testid="release-active" className="text-[10px] text-white/40">
            active {status.active ?? "the pack's own"}
            {status.previous ? ` · previous ${status.previous}` : ""}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            {available && <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-200">{latest} available</span>}
            {latest && !available && <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-white/50">up to date</span>}
            <button
              onClick={() => void check()}
              disabled={!!busy}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-white/60 hover:bg-white/10 disabled:opacity-40"
            >
              <RefreshCw size={11} className={busy === "check" ? "animate-spin" : ""} /> Check
            </button>
            {available && (
              <button
                onClick={() => void stage()}
                disabled={!!busy}
                className="inline-flex items-center gap-1 rounded bg-violet-500/80 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-violet-500 disabled:opacity-40"
              >
                <Download size={11} /> {busy === "stage" ? "Fetching…" : "Review update…"}
              </button>
            )}
            {status.previous && (
              <button
                onClick={() => void run("rollback").then(load)}
                disabled={!!busy}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-white/60 hover:bg-white/10 disabled:opacity-40"
              >
                <RotateCcw size={11} /> Roll back to {status.previous}
              </button>
            )}
          </div>
        </div>
        <div className="border-t border-white/10 px-2.5 py-2 text-[11px] leading-relaxed text-white/50">
          Updates are fetched from {label}&apos;s own upstream releases into BOS&apos;s data. The pack itself is never changed, and
          your customisations live in your projects, outside both.
        </div>
      </div>

      {status.staged && !review && (
        <div className="flex items-center gap-2 rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60">
          <span>Release {status.staged.version} is staged.</span>
          {/* A report without `upstream` was staged before BOS verified what it
              fetched; the server refuses to activate it (releases.ts). */}
          {Array.isArray(status.staged.upstream) ? (
            <button onClick={() => setReview(status.staged ?? null)} className="text-white/70 underline hover:text-white">Review it</button>
          ) : (
            <span className="text-amber-200/80">It was staged before BOS verified releases — discard it and stage it again.</span>
          )}
          <button onClick={() => void run("discard").then(load)} className="ml-auto text-white/40 hover:text-white/70">Discard</button>
        </div>
      )}

      {review && (
        <Overlay
          onDismiss={busy ? () => undefined : () => setReview(null)}
          labelledBy={titleId}
          panelClassName="flex max-h-[85vh] w-[640px] max-w-[92vw] flex-col rounded-2xl border border-white/10 bg-[#15171e] p-6 text-sm shadow-2xl"
        >
          <div className="mb-2 flex items-center gap-2">
            <Download className="h-4 w-4 text-white/60" aria-hidden />
            <h3 id={titleId} className="text-sm font-semibold">
              Update {label} {status.active ? `${status.active} → ` : ""}
              {review.version}
            </h3>
          </div>
          <div className="mb-3 text-xs leading-relaxed text-white/60">
            Staged and checked. Nothing is active yet — <b className="text-white/80">Cancel</b> keeps what you have.
          </div>
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
            {review.valid ? (
              <div className="flex items-start gap-2 rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60">
                <CircleCheck size={12} className="mt-0.5 shrink-0 text-emerald-300" />
                <span>Validates: {review.skills.total} skills, and every phase&apos;s skill resolves.</span>
              </div>
            ) : (
              <div className="rounded border border-amber-400/20 bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-100">
                {review.problems.map((p) => <div key={p}>{p}</div>)}
              </div>
            )}
            <div className="rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60">
              <div className="mb-1 text-[10px] uppercase tracking-wide text-white/40">Skills</div>
              {review.skills.added.length || review.skills.removed.length ? (
                <>
                  {!!review.skills.added.length && <div>Added: {review.skills.added.join(", ")}</div>}
                  {!!review.skills.removed.length && <div>Removed: {review.skills.removed.join(", ")}</div>}
                </>
              ) : (
                <div>None added or removed.</div>
              )}
            </div>
            <div className="rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60" data-testid="release-skill-files">
              <div className="mb-1 text-[10px] uppercase tracking-wide text-white/40">Skill files</div>
              {review.skillFiles.changed.length || review.skillFiles.added.length || review.skillFiles.removed.length ? (
                <div className="font-mono text-[10px] text-white/70">{changeList(review.skillFiles)}</div>
              ) : (
                <div>No skill file changed.</div>
              )}
              <div className="mt-1 font-mono text-[10px] text-white/40">skills sha256 {review.digest.skills.slice(0, 16)}… · runtime sha256 {review.digest.runtime.slice(0, 16)}…</div>
            </div>
            {!!review.upstream.length && (
              <div className="rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60" data-testid="release-upstream">
                <div className="mb-1 text-[10px] uppercase tracking-wide text-white/40">Fetched</div>
                {review.upstream.map((o) => (
                  <div key={originText(o)}>
                    {originText(o)}
                    {!!o.skipped?.length && <div className="pl-3 text-white/40">Links not unpacked: {o.skipped.join(" · ")}</div>}
                  </div>
                ))}
              </div>
            )}
            {!!review.notes.length && (
              <div className="rounded border border-white/10 bg-black/20 px-2.5 py-2 text-[11px] text-white/60">
                {review.notes.map((n) => <div key={n}>{n}</div>)}
              </div>
            )}
            {(review.scripts.changed.length > 0 || review.scripts.added.length > 0 || review.scripts.removed.length > 0) && (
              <div className="flex items-start gap-2 rounded border border-amber-400/20 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                <div>
                  <b>Scripts changed.</b> {label}&apos;s agents run these in your projects.
                  <div className="mt-1 font-mono text-[10px] text-amber-100/80">
                    {changeList(review.scripts)}
                  </div>
                </div>
              </div>
            )}
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button disabled={!!busy} onClick={() => setReview(null)} className="rounded bg-white/10 px-3 py-1.5 text-xs hover:bg-white/20 disabled:opacity-40">
              Cancel
            </button>
            <button
              disabled={!!busy || !review.valid}
              onClick={() => void activate(review.version)}
              className="rounded bg-amber-400/20 px-3 py-1.5 text-xs font-medium hover:bg-amber-400/30 disabled:opacity-40"
            >
              {busy === "activate" ? "Activating…" : `Trust and activate ${review.version}`}
            </button>
          </div>
        </Overlay>
      )}
    </div>
  );
}
