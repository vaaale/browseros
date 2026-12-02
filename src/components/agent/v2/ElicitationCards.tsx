"use client";

import { useEffect, useState } from "react";
import { useElicitations, type PendingElicitation } from "@/lib/assistant/client/elicitations";
import { useActiveConversation } from "@/lib/agent/conversations";
import { createAndActivateFeatureBranch, AmbiguousMarketplace } from "@/lib/agent/create-feature-branch";
import { ChoiceList } from "@/components/ui/ChoiceList";
import { branchCardModel, type MarketplaceContext } from "./branch-card-model";
import { useOSStore } from "@/store/os-provider";
import { responseError } from "@/lib/http/response-error";
import { suggestFeatureBranchName, normalizeFeatureBranch, parseFeatureBranch, BRANCH_PREFIXES } from "@/lib/agent/feature-branch";

// v2 elicitation cards — replaces CopilotKit's renderAndWaitForResponse. Cards
// render at the transcript tail for pending elicitations; a click resolves the
// awaiting frontend-tool handler, whose string goes back to the server loop.

// Claude-agent permission, remembered per page session.
let claudeSessionGranted = false;

function ClaudeConsentCard({ e }: { e: PendingElicitation }) {
  if (claudeSessionGranted) {
    return (
      <div className="my-1 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-xs">
        <div className="mb-2 text-white/70">Claude agent permission already granted for this session.</div>
        <button onClick={() => e.resolve("session")} className="rounded bg-amber-400/20 px-2.5 py-1 font-medium hover:bg-amber-400/30">
          Continue
        </button>
      </div>
    );
  }
  const pick = (c: "once" | "session" | "local") => {
    if (c === "session") claudeSessionGranted = true;
    e.resolve(c);
  };
  return (
    <div className="my-1 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3 text-xs" data-testid="claude-consent-card">
      <div className="mb-2 text-amber-100">
        The assistant wants to use a <b>Claude agent</b> for a non-development task:
        <div className="mt-1 text-white/70">{String(e.input.task ?? "")}</div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={() => pick("once")} className="rounded bg-amber-400/20 px-2.5 py-1 font-medium hover:bg-amber-400/30">Allow Claude once</button>
        <button onClick={() => pick("session")} className="rounded bg-amber-400/20 px-2.5 py-1 font-medium hover:bg-amber-400/30">Allow this session</button>
        <button onClick={() => pick("local")} className="rounded bg-white/10 px-2.5 py-1 font-medium hover:bg-white/20">Use Local</button>
      </div>
    </div>
  );
}

function FeatureBranchCard({ e, existingBranch }: { e: PendingElicitation; existingBranch?: string }) {
  const task = String(e.input.task ?? "");
  const suggested = typeof e.input.suggestedBranch === "string" ? e.input.suggestedBranch : undefined;
  // What the branch is FOR — which decides WHICH REPOSITORIES get it. Shown,
  // because this is the last point before BOS creates branches in the user's own
  // repositories, and a change to one marketplace app was silently branching
  // five of them.
  const scope = typeof e.input.scope === "string" ? e.input.scope : "";
  const scopeId = typeof e.input.scopeId === "string" ? e.input.scopeId : "";
  const named = typeof e.input.marketplaceId === "string" ? e.input.marketplaceId : "";
  const isItem = scope === "marketplace-item";
  // The PREFIX follows from the scope, here as on the server (053 D1). Showing
  // `bos/` in front of a name that is about to become `prj/<name>` would be a
  // lie at the one moment the user is deciding — and this card is the last
  // point before BOS creates a branch in a repository of their own.
  const isProject = scope === "repository";
  const prefix = isProject ? BRANCH_PREFIXES.project : BRANCH_PREFIXES.bos;
  const [name, setName] = useState(() => {
    const strip = (b: string) => parseFeatureBranch(b)?.slug ?? b;
    if (suggested) {
      const normalized = normalizeFeatureBranch(suggested, prefix);
      if (normalized) return strip(normalized);
    }
    return strip(suggestFeatureBranchName(task, prefix));
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const launch = useOSStore((st) => st.launch);

  // WHICH of the user's marketplaces (071). An existing item's is stated, never
  // asked; a new one's is asked only when there is more than one — and a
  // marketplace the user named in the conversation is pre-selected, still
  // visible, so a wrong guess can be corrected before anything is created.
  const [ctx, setCtx] = useState<MarketplaceContext | null>(null);
  const [ctxError, setCtxError] = useState("");
  const [picked, setPicked] = useState("");
  useEffect(() => {
    if (!isItem && !existingBranch) return;
    let alive = true;
    const q = new URLSearchParams();
    if (isItem && scopeId) q.set("item", scopeId);
    if (existingBranch) q.set("branch", existingBranch);
    fetch(`/api/marketplace/writable?${q.toString()}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(await responseError(r));
        return (await r.json()) as MarketplaceContext;
      })
      .then((c) => {
        if (!alive) return;
        setCtx(c);
        if (named && c.marketplaces.some((m) => m.id === named)) setPicked(named);
      })
      .catch((error: Error) => {
        if (alive) setCtxError(`Could not read your marketplaces: ${error.message}`);
      });
    return () => {
      alive = false;
    };
  }, [isItem, scopeId, existingBranch, named]);

  if (existingBranch) {
    return (
      <div className="my-1 rounded-lg border border-sky-400/30 bg-sky-400/10 p-3 text-xs">
        <div className="mb-2 text-sky-100">
          This conversation already targets feature branch <b>{existingBranch}</b> — no new branch needed.
          {isItem && ctx?.branchMarketplace && (
            <>
              {" "}New apps on it are created in <b>{ctx.branchMarketplace.label}</b>; for another marketplace, start a new branch.
            </>
          )}
        </div>
        <button
          onClick={() =>
            e.resolve(
              `Active feature branch is already "${existingBranch}". Do NOT create a new one — delegate the source change to the "developer" sub-agent now.`,
            )
          }
          className="rounded bg-sky-400/20 px-2.5 py-1 font-medium hover:bg-sky-400/30"
        >
          Continue with {existingBranch}
        </button>
      </div>
    );
  }

  // The decisions are the pure model's (branch-card-model.ts, unit-tested).
  const model = branchCardModel({ scope, scopeId, picked, named, ctx });
  const choices = ctx?.marketplaces ?? [];
  const target = ctx?.home ?? (choices.length === 1 ? choices[0] : choices.find((m) => m.id === model.marketplaceId));

  if (model.state === "no-marketplace") {
    return (
      <div className="my-1 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3 text-xs" data-testid="branch-card-no-marketplace">
        <div className="mb-2 text-amber-100">
          You have no marketplace to create an app in. Add one in <b>Settings → Repositories</b> (Add repository → Marketplace), then ask again.
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => launch("settings", { link: { tab: "self-modification", seq: Date.now() } })}
            className="rounded bg-amber-400/20 px-2.5 py-1 font-medium hover:bg-amber-400/30"
          >
            Open Settings
          </button>
          <button
            onClick={() => e.resolve("The user has no marketplace to create an app in. Do not create the app; tell them to add one in Settings → Repositories.")}
            className="rounded bg-white/10 px-2.5 py-1 font-medium hover:bg-white/20"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const create = async () => {
    setBusy(true);
    setErr("");
    try {
      // The agent's declared scope rides along: it decided what KIND of change
      // this is before asking for a branch, and that decides which repositories
      // the branch is created in. A picked marketplace rides with it.
      const res = await createAndActivateFeatureBranch(name, e.conversationId, {
        scope: scope as "bos-core" | "marketplace-item" | "repository",
        ...(scopeId ? { scopeId } : {}),
        ...(model.marketplaceId ? { marketplaceId: model.marketplaceId } : {}),
      });
      // The branch may have been recorded without being created — for a project
      // that is a real, reportable state (the Supervisor could not provision its
      // worktree), and work on it will fail until it is fixed.
      if (res.warning) {
        setErr(res.warning);
        setBusy(false);
        return;
      }
      e.resolve(
        isProject
          ? `Active feature branch set to "${res.branch}" in the "${scopeId}" repository. Delegate the change now — the developer works inside that repository, not BrowserOS's source.`
          : isItem && target
            ? `Active feature branch set to "${res.branch}", tied to the ${target.label} marketplace (${target.id}). Now delegate the source change to the developer sub-agent.`
            : `Active feature branch set to "${res.branch}". Now delegate the source change to the developer sub-agent.`,
      );
    } catch (error) {
      // A marketplace added since the card loaded makes the choice ambiguous
      // after all: ask, with the server's current list.
      if (error instanceof AmbiguousMarketplace) {
        setCtx((c) => ({ ...(c ?? { marketplaces: [] }), marketplaces: error.marketplaces.map((m) => ({ ...m, itemCount: 0 })) }));
      } else {
        setErr((error as Error).message);
      }
      setBusy(false);
    }
  };

  return (
    <div className="my-1 rounded-lg border border-sky-400/30 bg-sky-400/10 p-3 text-xs" data-testid="branch-card">
      <div className="mb-2 text-sky-100">
        {isProject ? (
          <>
            This change is work on the <b>{scopeId}</b> repository, which needs a <b>feature branch</b> in that
            repository. Name it (or accept the suggestion):
          </>
        ) : (
          <>This change edits BrowserOS itself, which needs a <b>feature branch</b>. Name it (or accept the suggestion):</>
        )}
      </div>
      <div className="mb-2 flex items-center gap-1.5">
        <span className="text-white/50">{prefix}</span>
        <input
          value={name}
          onChange={(ev) => setName(ev.target.value)}
          disabled={busy}
          className="min-w-0 flex-1 rounded border border-white/10 bg-black/30 px-2 py-1 text-white/90 outline-none focus:border-white/30"
          placeholder="my-change"
        />
      </div>
      {model.asking && (
        <div className="mb-2" data-testid="branch-card-marketplaces">
          <ChoiceList
            label="Create it in"
            choices={choices.map((m) => ({ id: m.id, label: m.label, hint: `${m.id} · ${m.itemCount} item${m.itemCount === 1 ? "" : "s"}` }))}
            value={picked}
            onChange={setPicked}
            disabled={busy}
          />
        </div>
      )}
      <div className="mb-2 text-[11px] text-white/45">
        Will branch: <span className="text-white/70">{model.willBranch}</span>
      </div>
      {ctxError && <div className="mb-2 text-red-300">{ctxError}</div>}
      {err && <div className="mb-2 text-red-300">{err}</div>}
      <div className="flex flex-wrap gap-2">
        <button
          onClick={create}
          disabled={busy || !name.trim() || !model.canCreate}
          className="rounded bg-sky-400/20 px-2.5 py-1 font-medium hover:bg-sky-400/30 disabled:opacity-50"
        >
          {busy ? "Creating…" : "Create & continue"}
        </button>
        <button
          onClick={() => e.resolve("User cancelled feature-branch creation. Do not delegate the source change.")}
          disabled={busy}
          className="rounded bg-white/10 px-2.5 py-1 font-medium hover:bg-white/20 disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/** What a finished move tells the agent: every step, and where the item is. */
function moveOutcome(r: { ok?: boolean; from?: string; to?: string; failedAt?: string; steps?: Array<{ step: string; ok: boolean; detail?: string }>; state?: { inSource: boolean; inTarget: boolean; installed: boolean } }, itemId: string): string {
  const steps = (r.steps ?? []).map((s) => `${s.ok ? "✓" : "✗"} ${s.step}${s.detail ? ` — ${s.detail}` : ""}`).join("\n");
  if (r.ok) return `Moved "${itemId}" from ${r.from} to ${r.to}.\n${steps}`;
  const where = r.state
    ? ` Now: ${r.state.inSource ? "still in" : "gone from"} ${r.from}, ${r.state.inTarget ? "in" : "not in"} ${r.to}, ${r.state.installed ? "installed" : "NOT installed"}. Nothing was rolled back.`
    : "";
  return `Moving "${itemId}" stopped at ${r.failedAt}.${where}\n${steps}`;
}

/** app_move's confirmation (071, FR-106; mockup screen 2). Amber, like the
 *  Claude consent card — the other card that asks to be ALLOWED something: a
 *  move commits straight to two live checkouts with no branch to discard, so this is
 *  the one check that it is what the user meant. A move that would be refused
 *  shows no card at all: the refusal goes straight back to the agent. */
function MoveItemCard({ e }: { e: PendingElicitation }) {
  const itemId = String(e.input.id ?? "");
  const to = String(e.input.to ?? "");
  const [about, setAbout] = useState<{ from: { label: string; branch: string }; to: { label: string; branch: string }; pushes: { source: boolean; target: boolean } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    fetch(`/api/items/move?itemId=${encodeURIComponent(itemId)}&to=${encodeURIComponent(to)}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(await responseError(r));
        return (await r.json()) as { refused?: string; from: { label: string; branch: string }; to: { label: string; branch: string }; pushes: { source: boolean; target: boolean } };
      })
      .then((d) => {
        if (!alive) return;
        if (d.refused) e.resolve(`Refused: ${d.refused} Nothing was changed.`);
        else setAbout(d);
      })
      .catch((error: Error) => {
        if (alive) setErr(`Could not check the move: ${error.message}`);
      });
    return () => {
      alive = false;
    };
  }, [e, itemId, to]);

  const go = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/items/move", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ itemId, to }) });
      e.resolve(moveOutcome(await r.json(), itemId));
    } catch (error) {
      setErr((error as Error).message);
      setBusy(false);
    }
  };

  const pushLine = about
    ? [
        about.pushes.target ? `${about.to.label} pushes automatically.` : `${about.to.label} does not push automatically.`,
        about.pushes.source ? `${about.from.label} pushes automatically.` : `${about.from.label} does not — push it in Settings → Repositories.`,
      ].join(" ")
    : "";
  return (
    <div className="my-1 rounded-lg border border-amber-400/30 bg-amber-400/10 p-3 text-xs" data-testid="move-card">
      {about ? (
        <div className="mb-2 text-amber-100">
          Move <b>{itemId}</b> from <b>{about.from.label}</b> to <b>{about.to.label}</b>?
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-white/70">
            <li>It is uninstalled, moved, and installed again from {about.to.label}. Its data stays.</li>
            <li>
              This commits <b>directly</b> to <code className="font-mono">{about.to.branch}</code> of {about.to.label} and{" "}
              <code className="font-mono">{about.from.branch}</code> of {about.from.label} — no feature branch, nothing to discard afterwards.
            </li>
            <li>{pushLine}</li>
          </ul>
        </div>
      ) : (
        !err && <div className="mb-2 text-white/60">Checking the move…</div>
      )}
      {err && <div className="mb-2 text-red-300">{err}</div>}
      <div className="flex flex-wrap gap-2">
        <button onClick={() => void go()} disabled={busy || !about} className="rounded bg-amber-400/20 px-2.5 py-1 font-medium hover:bg-amber-400/30 disabled:opacity-50">
          {busy ? "Moving…" : "Move"}
        </button>
        <button
          onClick={() => e.resolve("The user cancelled the move. Nothing was changed.")}
          disabled={busy}
          className="rounded bg-white/10 px-2.5 py-1 font-medium hover:bg-white/20 disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ElicitationCards({ conversationId, agentId }: { conversationId: string; agentId: string }) {
  const pending = useElicitations(conversationId);
  const activeConversation = useActiveConversation(agentId);
  if (pending.length === 0) return null;
  return (
    <>
      {pending.map((e) =>
        e.tool === "agent_request_claude" ? (
          <ClaudeConsentCard key={e.id} e={e} />
        ) : e.tool === "dev_branch_request" ? (
          <FeatureBranchCard key={e.id} e={e} existingBranch={activeConversation?.activeFeatureBranch} />
        ) : e.tool === "app_move" ? (
          <MoveItemCard key={e.id} e={e} />
        ) : null,
      )}
    </>
  );
}
