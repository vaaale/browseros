"use client";

import { useCallback, useEffect, useState } from "react";
import { responseError } from "@/lib/http/response-error";
import { readConfigNamespace, writeConfigNamespace } from "@/lib/config/client";
import { supervisorPost, promoteAndWait, promoteAlert, replacesServedBuild, type Ver, type SupState, type Branches } from "@/lib/supervisor/client";
import { notifySelfHealBranchSettled } from "@/lib/self-heal/branch-settled-client";
import { archiveConversationsForBranch } from "@/lib/agent/conversations";
import { ConflictSessionBadge } from "@/components/gitops/ConflictSessionBadge";

function VersionRow({ v }: { v: Ver | null }) {
  if (!v) return null;
  return (
    <div className="grid grid-cols-[90px_1fr] gap-x-3 text-white/60">
      <span className="capitalize">{v.role}</span>
      <span>
        {v.state}
        {v.branch ? ` · ${v.branch}` : ""}
        {v.reused ? " · (reused dev server)" : ""}
        {v.buildError ? <span className="mt-1 block whitespace-pre-wrap text-red-300/80">{v.buildError}</span> : null}
      </span>
    </div>
  );
}

export function VersionsTab() {
  const [state, setState] = useState<SupState | null>(null);
  const [branches, setBranches] = useState<Branches | null>(null);
  const [selectedBranch, setSelectedBranch] = useState("");
  const [absent, setAbsent] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** 035 (FR-018): set when an operation issued from this tab escalated a
   *  conflict — the session badge below links into the resolution pane. */
  const [conflictSessionId, setConflictSessionId] = useState<string | undefined>();

  // Git identity used for commits BOS makes on the user's behalf (pulls,
  // rebases, merges) — namespace "self-modification", so it lives alongside
  // every other Versions setting. Missing/unset identity is what caused
  // "Committer identity unknown" on a Pull with no ambient git config.
  const [gitName, setGitName] = useState("");
  const [gitEmail, setGitEmail] = useState("");
  const [identityMsg, setIdentityMsg] = useState<string | null>(null);
  const [identitySaving, setIdentitySaving] = useState(false);
  // Blank fields mean "the default identity", so a read that failed must not
  // show as blank — Save would then reset the user's identity. Not offered
  // until the stored one is known.
  const [identityLoaded, setIdentityLoaded] = useState(false);
  const [identityLoadError, setIdentityLoadError] = useState<string | null>(null);
  // The Supervisor answered, but not with versions — unlike `absent` (no
  // Supervisor at all), this is a failure, said with its cause.
  const [supervisorError, setSupervisorError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    readConfigNamespace("self-modification")
      .then(({ values }) => {
        if (!alive) return;
        setGitName((values.gitName as string) || "");
        setGitEmail((values.gitEmail as string) || "");
        setIdentityLoaded(true);
      })
      .catch((err: Error) => {
        if (alive) setIdentityLoadError(err.message);
      });
    return () => {
      alive = false;
    };
  }, []);

  const saveIdentity = async () => {
    setIdentitySaving(true);
    setIdentityMsg(null);
    try {
      await writeConfigNamespace("self-modification", { gitName, gitEmail });
      setIdentityMsg("Saved.");
    } catch (e) {
      setIdentityMsg(`Not saved: ${(e as Error).message}`);
    } finally {
      setIdentitySaving(false);
    }
  };

  const load = useCallback(async () => {
    try {
      const [stateRes, branchRes] = await Promise.all([
        fetch("/__supervisor/state"),
        fetch("/__supervisor/branches"),
      ]);
      // A BOS not served through the Supervisor has no /__supervisor routes:
      // Next answers 404 — the one expected "no". Anything else is a failure.
      if (stateRes.status === 404 || branchRes.status === 404) return setAbsent(true);
      if (!stateRes.ok) throw new Error(await responseError(stateRes));
      if (!branchRes.ok) throw new Error(await responseError(branchRes));
      const nextState = (await stateRes.json()) as SupState;
      const nextBranches = (await branchRes.json()) as Branches;
      setState(nextState);
      setBranches(nextBranches);
      setSelectedBranch((current) => {
        if (current && nextBranches.branches.includes(current)) return current;
        // Previously-selected branch no longer exists (deleted by a
        // promote/discard, possibly from another tab) — fall back rather
        // than keep pointing at a gone branch.
        return nextState.serving?.branch || nextBranches.base;
      });
      setAbsent(false);
      setSupervisorError(null);
    } catch (err) {
      setSupervisorError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  const act = async (path: string, body?: Record<string, unknown>) => {
    setBusy(true);
    // Promote can take minutes (a full base rebuild) — promoteAndWait
    // returns quickly from the server's own point of view (a job id) and
    // polls for the real result instead of blocking one HTTP request for the
    // whole duration, which is what made this hit reverse-proxy timeouts.
    // Every other action here is already fast enough not to need it, but
    // that also means it's no longer one blocked browser request the user
    // can see is pending — show our own progress message instead.
    setMsg(path === "promote" ? "Promoting… this can take a few minutes." : null);
    try {
      const j = path === "promote" ? await promoteAndWait(String(body?.branch ?? "")) : await supervisorPost(path, body);
      // 035 (FR-018/FR-019): a promote that escalated a conflict carries the
      // resolution session id — surface the live session here rather than
      // just a terse "Error:" line the user can do nothing with.
      if (j.sessionId) setConflictSessionId(j.sessionId);
      setMsg(j.ok === false ? `Error: ${j.error}` : "Done.");
      if (j.ok !== false && !j.sessionId && (path === "pin" || path === "stop" || path === "discard" || path === "promote")) {
        // FR-038: tell the self-heal spine the branch is settled, so any
        // preview-ready case linked to it closes. Best-effort — the boot
        // reconcile is the guarantee.
        if (path === "promote" || path === "discard") {
          notifySelfHealBranchSettled(String(body?.branch ?? ""), path === "promote" ? "promoted" : "discarded");
        }
        // 038: promote (not discard) tidies the feature's conversation(s) into
        // the Archived section. AWAITED before the reload (ADR-7): the helper
        // is async, so fire-and-forget would let the reload preempt it before
        // any PATCH is dispatched; it never throws, so it can't fail the promote.
        if (path === "promote") await archiveConversationsForBranch(String(body?.branch ?? ""));
        const alert = path === "promote" ? promoteAlert(String(body?.branch ?? ""), j) : null;
        if (alert) window.alert(alert);

        // Reload ONLY when THIS WINDOW's own build is being replaced — see
        // replacesServedBuild for why deleting a branch no longer does.
        if (replacesServedBuild(path, String(body?.branch ?? ""), state?.serving)) window.location.reload();
      }
      await load();
    } catch (err) {
      setMsg(`Error: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  if (absent) {
    return (
      <p className="text-xs text-white/50">
        The Supervisor is not running. Live version control is available when BrowserOS is served through it with <code>npm run supervisor</code>.
      </p>
    );
  }
  if (!state || !branches) {
    return supervisorError ? (
      <p role="alert" className="text-xs text-red-400">Could not read the versions from the Supervisor: {supervisorError}</p>
    ) : (
      <p className="text-xs text-white/40">Loading...</p>
    );
  }

  const selectedPreview = state.previews.find((v) => v.branch === selectedBranch) ?? null;
  // Any preview currently sitting in the escalated state — its session is what
  // the badge below links into, even if this tab never issued the promote.
  const escalatedPreview = state.previews.find((v) => v.state === "escalated") ?? null;
  const isBase = selectedBranch === branches.base;
  // What THIS session is actually being served (server-derived from the pin
  // cookie) — not `isBase`, which only reflects the dropdown selection. Base
  // can already be serving while a different branch sits selected above.
  const viewingBase = state.serving?.role !== "preview";
  // Promote requires actively viewing the candidate running, not just a
  // passed health check — a stale pointer resolving a branch no one is
  // looking at is exactly how a bad candidate used to reach base unreviewed.
  const previewingSelected = !viewingBase && state.serving?.branch === selectedBranch;
  const ready = selectedPreview?.state === "ready";
  const stopped = selectedPreview?.state === "stopped";
  const failed = selectedPreview?.state === "failed";
  const building = selectedPreview?.state === "idle" || selectedPreview?.state === "building";
  const btn = "rounded px-2 py-1 text-xs disabled:opacity-40";

  return (
    <div className="space-y-4 text-xs">
      <p className="text-white/50">
        Run feature branches alongside base and promote safely. Base branch <code>{state.baseBranch ?? branches.base}</code>.
      </p>
      <div className="space-y-2 rounded border border-white/10 bg-black/20 p-3">
        <div className="font-semibold text-white/70">Git identity</div>
        <p className="text-white/45">
          Name and email used for git commits BOS makes on your behalf (pulls, pushes, rebases, merges) across System Specs, User Specs, your marketplaces, and BOS Source. Leave blank to use <code>BrowserOS &lt;bos@localhost&gt;</code>.
        </p>
        {identityLoadError && <p className="text-red-400">Could not load the git identity: {identityLoadError}</p>}
        {identityLoaded && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={gitName}
            onChange={(e) => setGitName(e.target.value)}
            placeholder="BrowserOS"
            className="rounded border border-white/10 bg-black/30 px-2 py-1 text-white/85 outline-none focus:border-white/30"
          />
          <input
            value={gitEmail}
            onChange={(e) => setGitEmail(e.target.value)}
            placeholder="bos@localhost"
            className="rounded border border-white/10 bg-black/30 px-2 py-1 text-white/85 outline-none focus:border-white/30"
          />
          <button disabled={identitySaving} onClick={() => void saveIdentity()} className={`${btn} bg-white/10 hover:bg-white/20`}>
            {identitySaving ? "Saving…" : "Save"}
          </button>
          {identityMsg && <span className="text-white/60">{identityMsg}</span>}
        </div>
        )}
      </div>
      <label className="flex items-center gap-2 text-white/60">
        Branch
        <select
          value={selectedBranch || branches.base}
          disabled={busy || building}
          onChange={(e) => setSelectedBranch(e.target.value)}
          className="rounded border border-white/10 bg-black/30 px-2 py-1 text-white/85"
        >
          {branches.branches.map((branch) => (
            <option key={branch} value={branch}>{branch === branches.base ? `${branch} (base)` : branch}</option>
          ))}
        </select>
      </label>
      <div className="space-y-1 rounded border border-white/10 bg-black/20 p-3">
        <VersionRow v={state.base} />
        {state.previews?.map((p) => <VersionRow key={p.branch} v={p} />)}
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button disabled={busy || isBase} onClick={() => act("activate", { branch: selectedBranch })} className={`${btn} bg-sky-500/25 hover:bg-sky-500/40`}>Build/start</button>
        <button disabled={busy || !ready} onClick={() => act("pin", { version: "preview", branch: selectedBranch })} className={`${btn} bg-violet-500/30 hover:bg-violet-500/45`}>Preview</button>
        <button disabled={busy || viewingBase} onClick={() => act("pin", { version: "base" })} className={`${btn} bg-white/10 hover:bg-white/20`}>Back to base</button>
        <button
          disabled={busy || isBase || building || failed || !previewingSelected}
          onClick={() => act("promote", { branch: selectedBranch })}
          title={previewingSelected ? undefined : "Switch to Preview first — Promote requires actively viewing the candidate running, not just a passed health check."}
          className={`${btn} bg-emerald-500/25 hover:bg-emerald-500/40`}
        >
          Promote
        </button>
        <button disabled={busy || !ready} onClick={() => act("stop", { branch: selectedBranch })} className={`${btn} bg-white/10 hover:bg-white/20`} title="Stop the server but keep the worktree + branch">Stop</button>
        <button
          disabled={busy || isBase || building}
          onClick={() => {
            if (window.confirm(`Discard ${selectedBranch}? This destroys its worktree and deletes the branch — any uncommitted work is lost.`)) {
              void act("discard", { branch: selectedBranch });
            }
          }}
          className={`${btn} bg-red-500/20 hover:bg-red-500/35`}
          title="Destroy worktree + delete the feature branch"
        >
          Discard
        </button>
        <button disabled={busy || !failed} onClick={() => act("build", { branch: selectedBranch })} className={`${btn} bg-amber-500/25 hover:bg-amber-500/40`}>Retry</button>
        <button disabled={busy || !stopped} onClick={() => act("pin", { version: "preview", branch: selectedBranch })} className={`${btn} bg-white/10 hover:bg-white/20`}>Resume</button>
        <button disabled={busy} onClick={() => act("push")} className={`${btn} bg-white/10 hover:bg-white/20`}>Push to remote</button>
        <button disabled={busy} onClick={() => void load()} className={`${btn} bg-white/10 hover:bg-white/20`}>Refresh</button>
      </div>
      {msg && <span className="text-white/60">{msg}</span>}
      {(conflictSessionId || escalatedPreview) && (
        <ConflictSessionBadge
          variant="block"
          sessionId={conflictSessionId ?? escalatedPreview?.conflictSessionId}
          conversationId={escalatedPreview?.devopsConversationId}
        />
      )}
      {/* 050: remotes moved to Settings -> Repositories, alongside the
          repositories they configure. This tab is now only the
          Supervisor's version controls. */}
    </div>
  );
}
