"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Bell, Bot, ExternalLink, Save, ShieldCheck } from "lucide-react";
import { useOSStore } from "@/store/os-provider";
import { DEFAULT_TRIAGE_AGENT_ID } from "@/lib/integrations/services/gitlab/manifest";
import { GITLAB_TERMINAL_STATUS_LABEL } from "@/lib/integrations/services/gitlab/labels";
import { GITLAB_APPROVAL_COMMAND, normalizeApprovers } from "@/lib/integrations/services/gitlab/triage/approval";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

// The "Workflow" card: which agent acts on a new issue.
//
// One control, deliberately. The handling logic is not configured here — it
// lives in the agent's `gitlab-issue-triage` skill, and the agent itself is an
// ordinary Settings → Agents agent. So this card selects the agent, explains
// where the behaviour actually comes from, and points at the two other places
// the user may need to go (Settings → Agents, and the Event Viewer for the
// handler toggle).
//
// Persisted as `state.services.webhooks.config.triageAgentId`, the sibling of
// the webhook's own config — the same shape Telegram uses for its router's
// agent. `triage/dispatch.ts` reads it on every dispatch, so a change takes
// effect on the next issue with no restart.
//
// And WHO MAY APPROVE: `config.approvers`, the GitLab usernames whose
// `/approve` comment moves an issue past a gate (triage/approval.ts). Integration
// state, not a Settings config namespace — those are readable and writable by
// the assistant's config tools, and an agent must not be able to add an
// approver. Saved in the same PATCH as the agent.

interface SubAgentSummary {
  id: string;
  name: string;
  description?: string;
}

interface IntegrationDetailResponse {
  state?: { services?: { webhooks?: { config?: { triageAgentId?: unknown; approvers?: unknown } } } };
}

/** "alex, @bob  carol" → ["alex", "bob", "carol"]. */
function parseApprovers(text: string): string[] {
  return normalizeApprovers(text.split(/[\s,]+/));
}

/** The Event Viewer is the authoritative handler-toggle surface — there is no
 *  Settings → Events tab, and inventing one would be a second switch for one
 *  piece of state. */
const EVENTS_APP_ID = "event-viewer";

/** The route answers a JSON `{ error }` on failure — but a proxy, a crashed
 *  route or an auth redirect answers HTML, and reporting THAT as "no message"
 *  is how a real failure becomes an unexplained one. Surface the body either
 *  way. */
async function errorFrom(res: Response): Promise<string> {
  const body = (await res.text()).trim();
  const parsed = parseJsonOrUndefined(body) as { error?: unknown } | null | undefined;
  if (parsed === undefined) return body ? `HTTP ${res.status}: ${body.slice(0, 200)}` : `HTTP ${res.status}`;
  if (parsed && typeof parsed.error === "string" && parsed.error) return parsed.error;
  return `HTTP ${res.status}`;
}

export interface GitLabWorkflowSectionProps {
  /** Bump the parent's cached summary after a save. */
  onChange?: () => void | Promise<void>;
}

export function GitLabWorkflowSection({ onChange }: GitLabWorkflowSectionProps) {
  const [agents, setAgents] = useState<SubAgentSummary[]>([]);
  const [agentId, setAgentId] = useState(DEFAULT_TRIAGE_AGENT_ID);
  const [initial, setInitial] = useState(DEFAULT_TRIAGE_AGENT_ID);
  const [approversText, setApproversText] = useState("");
  const [initialApprovers, setInitialApprovers] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const launch = useOSStore((s) => s.launch);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [detailRes, agentsRes] = await Promise.all([
        fetch("/api/integrations/gitlab"),
        fetch("/api/subagents"),
      ]);
      if (!detailRes.ok) throw new Error(await errorFrom(detailRes));
      const detail = (await detailRes.json()) as IntegrationDetailResponse;
      const agentBody = (await agentsRes.json()) as { subAgents?: SubAgentSummary[] };
      const approvers = normalizeApprovers(detail.state?.services?.webhooks?.config?.approvers).join(", ");
      setApproversText(approvers);
      setInitialApprovers(approvers);
      const stored = detail.state?.services?.webhooks?.config?.triageAgentId;
      const next = typeof stored === "string" && stored.trim() ? stored.trim() : DEFAULT_TRIAGE_AGENT_ID;
      setAgentId(next);
      setInitial(next);
      setAgents(agentBody.subAgents ?? []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const save = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await fetch("/api/integrations/gitlab", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ services: { webhooks: { config: { triageAgentId: agentId, approvers: parseApprovers(approversText) } } } }),
      });
      if (!res.ok) throw new Error(await errorFrom(res));
      setInitial(agentId);
      const saved = parseApprovers(approversText).join(", ");
      setApproversText(saved);
      setInitialApprovers(saved);
      setNotice("Saved.");
      await onChange?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [agentId, approversText, onChange]);

  // The seeded agent may not be in the list yet on a very fresh deployment
  // (seeding happens at boot), and the user may have deleted or renamed
  // whatever they previously picked. Either way the select must still SHOW the
  // stored value rather than silently snapping to the first option — a picker
  // that lies about what will run is worse than one that shows a warning.
  const known = agents.some((a) => a.id === agentId);
  const approverList = parseApprovers(approversText);
  const dirty = agentId !== initial || approverList.join(", ") !== initialApprovers;

  return (
    <section data-testid="gitlab-workflow-section" className="rounded-lg border border-white/10 bg-white/[0.03] p-3">
      <div className="mb-3 flex items-center gap-2">
        <Bot size={14} className="text-white/50" />
        <h4 className="text-[13px] font-semibold text-white">Workflow</h4>
        <span className="text-[11px] text-white/40">who acts on a new issue</span>
      </div>

      <div className="space-y-3">
        <label className="block space-y-1 text-[11px]">
          <span className="text-white/60">Agent that handles new issues</span>
          <div className="flex items-center gap-2">
            <select
              data-testid="gitlab-agent-picker"
              value={agentId}
              disabled={loading || busy}
              onChange={(e) => setAgentId(e.target.value)}
              className="flex-1 rounded border border-white/10 bg-black/20 px-2 py-1 text-[11px] text-white/80 disabled:opacity-50"
            >
              {!known && <option value={agentId}>{agentId} (not found)</option>}
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={save}
              disabled={busy || loading || !dirty}
              className="inline-flex items-center gap-1.5 rounded bg-violet-500/80 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-violet-500 disabled:opacity-40"
            >
              <Save size={12} /> Save
            </button>
          </div>
        </label>

        {!known && !loading && (
          <div className="flex items-start gap-2 rounded border border-amber-400/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
            <AlertCircle size={12} className="mt-0.5 shrink-0" />
            <span>
              No agent called <code>{agentId}</code> is installed, so new issues will fail to dispatch. Pick one that
              exists, or create it in Settings → Agents.
            </span>
          </div>
        )}

        <label className="block space-y-1 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-white/60">
            <ShieldCheck size={12} className="text-white/50" /> Approvers
          </span>
          <input
            data-testid="gitlab-approvers"
            value={approversText}
            disabled={loading || busy}
            onChange={(e) => setApproversText(e.target.value)}
            placeholder="GitLab usernames, comma-separated"
            className="w-full rounded border border-white/10 bg-black/20 px-2 py-1 text-[11px] text-white/80 disabled:opacity-50"
          />
          <span className="block leading-relaxed text-white/50">
            An issue moves past a gate — its feature branch is created, its implementation delegated — only when one
            of these GitLab users comments <code>{GITLAB_APPROVAL_COMMAND}</code>. Anyone else&apos;s comment, whatever
            it says, is feedback. Save with the button above.
          </span>
        </label>

        {!loading && approverList.length === 0 && (
          <div className="flex items-start gap-2 rounded border border-amber-400/30 bg-amber-500/10 p-2 text-[11px] text-amber-200">
            <AlertCircle size={12} className="mt-0.5 shrink-0" />
            <span>
              No Approvers, so no comment can approve: the agent triages and drafts, and stops at every gate. Add your
              GitLab username. (Connecting GitLab under Git providers fills it in, if Approvers was never set.)
            </span>
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-white/60">
          A normal agent (Settings → Agents). Its <strong className="font-medium text-white/80">skill</strong> defines
          the pipeline — classify (<code>Bug</code>/<code>Feature</code>/<code>Improvement</code>) → run the matching
          workflow → apply status labels → end at <code>{GITLAB_TERMINAL_STATUS_LABEL}</code>. The agent performs all
          GitLab operations through its configured{" "}
          <strong className="font-medium text-white/80">GitLab MCP server</strong> — no credential is stored in BOS.
        </p>

        <div className="rounded border border-white/5 bg-black/10 p-2">
          <p className="text-[11px] leading-relaxed text-white/60">
            A built-in <code>gitlab-issue-triage</code> handler is{" "}
            <strong className="font-medium text-white/80">enabled by default</strong> — it forwards each new issue to
            the agent above. Turn it off in the Events handler configuration to stop auto-processing, or point another
            consumer (e.g. the Workflow app) at the <code>gitlab.issue.opened</code> event instead.
          </p>
          <button
            type="button"
            data-testid="gitlab-open-events"
            onClick={() => launch(EVENTS_APP_ID)}
            className="mt-2 inline-flex items-center gap-1.5 rounded border border-white/15 px-2.5 py-1 text-[11px] font-medium text-white/80 transition-colors hover:bg-white/10"
          >
            <Bell size={12} /> Open Events
            <ExternalLink size={10} className="text-white/40" />
          </button>
        </div>

        {notice && <p className="text-[11px] text-emerald-300">{notice}</p>}
        {error && (
          <div className="flex items-start gap-2 rounded border border-red-400/30 bg-red-500/10 p-2 text-[11px] text-red-200">
            <AlertCircle size={12} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </section>
  );
}
