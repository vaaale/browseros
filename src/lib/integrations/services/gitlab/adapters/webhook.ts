import "server-only";
import type { NextRequest } from "next/server";
import type { WebhookHandler } from "../../../webhooks/handler";
import type { WebhookConfig, WebhookReceiveResult, WebhookSecrets } from "../../../webhooks/types";
import { syncRoutingSecrets } from "../../../webhooks/routing-index";
import { verifyEchoedSecret } from "../../../webhooks/verify";
import { acceptedSecrets } from "../../../webhooks/accepted-secrets";
import type { IntegrationEvent } from "../../../types";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";

// The inbound half of the GitLab integration: verify a delivery, decide
// whether it is a NEW item, and project it down to a bounded payload.
//
// Three things here are load-bearing and easy to get subtly wrong.
//
// 1. VERIFICATION IS A PLAIN STRING MATCH, and "no token" means REJECT.
//    GitLab's scheme is not HMAC: it echoes the configured secret verbatim in
//    `X-Gitlab-Token`, compared by the one echoed-secret verify
//    (`verifyEchoedSecret`, webhooks/verify.ts) against the secrets accepted
//    now — the primary, and the replaced one for the hour after a rotation
//    (webhooks/accepted-secrets.ts). "No token" is a NORMAL state here —
//    enable does not mint a token (ADR-1b), so every user passes through
//    "enabled, no token" on their way to clicking Generate — and it rejects:
//    accept-all would open the receiver to the internet for as long as the
//    user takes to finish setup.
//
// 2. THE FILTER IS HALF THE LOOP PREVENTION (ADR-9, revised by R7). The triage
//    agent writes back to the issue — comments and labels — and GitLab sends
//    those to us as `object_kind: "note"` and `object_kind: "issue"` with
//    `action: "update"`. Requiring `action === "open"` for an issue/MR excludes
//    the agent's own RELABELS categorically.
//
//    NOTES are the deliberate exception. A human comment is how the pipeline is
//    driven from GitLab — answering a `Needs Input` question, giving feedback on
//    a `Needs Review` deliverable — so a note on an Issue emits `issue-noted`
//    and re-enters the agent (R7 / FR-022). The agent's own comment is
//    byte-for-byte the same SHAPE as a human's, so no structural filter here can
//    separate them; the second half of the loop prevention therefore lives in
//    the AGENT, which learns its own GitLab identity from the MCP token and
//    no-ops when the newest note is its own (FR-020). One cheap no-op dispatch
//    per agent comment is the price, and it self-terminates.
//
//    Notes on MERGE REQUESTS emit nothing: MRs get no built-in workflow (Q1),
//    so there is nothing for a comment on one to re-enter.
//
// 3. A DELIVERY MUST BE ROUTABLE BEFORE IT CAN BE VERIFIED. This handler
//    originally carried no lifecycle hooks at all, reasoning: GitLab webhooks
//    are registered by hand, BOS never calls GitLab, so there is nothing to
//    do on enable. That confused REGISTRATION with ROUTING. A delivery is an
//    unauthenticated inbound POST — no cookie, no Authorization header — so a
//    Bastion-fronted deployment can only route it by resolving
//    sha256(X-Gitlab-Token) in the credentials index
//    (034-secrets-authentication). With no entry, Bastion answered 401 before
//    the request reached the receiver route, and `verify()` below — correct
//    all along — never ran. That is why the hooks at the bottom exist, and
//    why `onSecretsRotated` matters most: `mintSecret:false` means the FIRST
//    token is minted by the explicit "Generate token" action, i.e. after
//    `onEnable` has already run.

/** How much of an issue/MR description rides along on the event. The kernel's
 *  own ceiling is 1 MB per payload; a GitLab description has no practical
 *  limit, and the agent re-reads the full text over MCP anyway, so the event
 *  only needs enough for a human to recognise it and for the agent to have
 *  useful entry context. */
export const GITLAB_DESCRIPTION_LIMIT = 2_000;

/** The same bound for a comment's text. The agent re-reads the whole note
 *  thread over MCP; the event only has to carry enough for the resume task to
 *  say what it is answering. */
export const GITLAB_NOTE_LIMIT = 2_000;

export const GITLAB_WEBHOOK_SERVICE = "gitlab/webhooks";

/** Credentials-index service name for Bastion webhook routing (see note 3). */
export const GITLAB_ROUTING_SERVICE = "gitlab-webhook";

/** IntegrationEvent kinds this handler produces. Mapped to the kernel's
 *  `gitlab.issue.opened` / `gitlab.mr.opened` / `gitlab.issue.noted` by
 *  `legacy-mapping.ts` (ADR-2). */
export const GITLAB_ISSUE_OPENED = "issue-opened";
export const GITLAB_MR_OPENED = "mr-opened";
export const GITLAB_ISSUE_NOTED = "issue-noted";

interface GitLabWebhookExtras {
  /** sha256 of every token last written to the credentials index. Plural
   *  because `verify()` accepts BOTH `primary` and, for the hour after a
   *  rotation, the `previous` token, so both must route; kept so teardown removes exactly the entries this
   *  handler created and nothing else. Not secret material — the index stores
   *  the same values in plaintext. */
  routingSecretHashes?: string[];
}

/** The bounded projection carried by both event types (data-model §3). */
export interface GitLabItemProjection extends Record<string, unknown> {
  projectId: number;
  projectPath: string;
  iid: number;
  title: string;
  labels: string[];
  author: { name: string; username: string };
  url: string;
  description: string;
  /** Merge requests only. */
  sourceBranch?: string;
  targetBranch?: string;
}

/** The bounded projection carried by `issue-noted` (data-model §3). Only the
 *  issue COORDINATES, the comment, and the issue's current labels — the agent
 *  re-reads everything else. */
export interface GitLabNoteProjection extends Record<string, unknown> {
  projectId: number;
  projectPath: string;
  /** The issue's PROJECT-SCOPED number, which is what MCP calls take. */
  iid: number;
  note: string;
  author: { name: string; username: string };
  /** R8 — the issue's CURRENT labels, the GATE SIGNAL. They tell a consumer
   *  whether the issue is sitting at a human-waiting state, which is what the
   *  dispatcher needs to know to run the resume conversation-bound.
   *
   *  It cannot tell more than that, and must not try: whether the comment is
   *  an APPROVAL or FEEDBACK is a semantic read (FR-027) only the model can
   *  make. The gate is structural; the intent is not. */
  issueLabels: string[];
  url: string;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function str(source: Record<string, unknown>, key: string): string {
  const v = source[key];
  return typeof v === "string" ? v : "";
}

function num(source: Record<string, unknown>, key: string): number {
  const v = source[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  // Self-hosted instances and older versions have been seen sending ids as
  // strings; a numeric-looking string is still a usable id.
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return 0;
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** GitLab sends labels as objects (`{id, title, …}`) on the object_attributes
 *  of a hook, but plain strings turn up in some payload variants. Both
 *  normalize to the title. */
function normalizeLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry.trim()) out.push(entry);
      continue;
    }
    const title = str(asRecord(entry), "title");
    if (title.trim()) out.push(title);
  }
  return out;
}

function project(body: Record<string, unknown>, kind: "issue" | "merge_request"): GitLabItemProjection {
  const attrs = asRecord(body.object_attributes);
  const proj = asRecord(body.project);
  const user = asRecord(body.user);
  const projection: GitLabItemProjection = {
    projectId: num(proj, "id"),
    projectPath: str(proj, "path_with_namespace"),
    iid: num(attrs, "iid"),
    title: str(attrs, "title"),
    labels: normalizeLabels(attrs.labels),
    author: { name: str(user, "name"), username: str(user, "username") },
    url: str(attrs, "url"),
    description: truncate(str(attrs, "description"), GITLAB_DESCRIPTION_LIMIT),
  };
  if (kind === "merge_request") {
    projection.sourceBranch = str(attrs, "source_branch");
    projection.targetBranch = str(attrs, "target_branch");
  }
  return projection;
}

/**
 * Project a note hook down to "which issue, what was said, by whom".
 *
 * The ONE field worth reading the comment for is `iid`. A note hook's
 * `object_attributes` describes the COMMENT, not the issue: it carries
 * `noteable_id`, which is the issue's GLOBAL (database) id — useless for an
 * MCP call, which takes the project-scoped number. There is no
 * `noteable_iid`: GitLab's own hook builder
 * (`lib/gitlab/hook_data/note_builder.rb`, `SAFE_HOOK_ATTRIBUTES`) does not
 * emit one, and the documented "Comment on an issue" payload puts the iid on
 * the TOP-LEVEL `issue` object instead. Reading `noteable_id` as the iid would
 * silently point the agent at a different issue — the two are equal only in a
 * project whose first issue is also the instance's.
 *
 * `noteable_iid` is still accepted first, for the self-hosted-payload tolerance
 * the rest of this file is written with: if an instance ever does send one it
 * means exactly this field, and if it does not the top-level `issue` answers.
 */
function projectNote(body: Record<string, unknown>): GitLabNoteProjection {
  const attrs = asRecord(body.object_attributes);
  const proj = asRecord(body.project);
  const user = asRecord(body.user);
  const issue = asRecord(body.issue);
  return {
    projectId: num(proj, "id"),
    projectPath: str(proj, "path_with_namespace"),
    iid: num(attrs, "noteable_iid") || num(issue, "iid"),
    note: truncate(str(attrs, "note"), GITLAB_NOTE_LIMIT),
    author: { name: str(user, "name"), username: str(user, "username") },
    // R8 — from the TOP-LEVEL `issue`, for the same reason as the iid above:
    // `object_attributes` describes the COMMENT and carries no labels at all.
    // GitLab's note builder puts the issue's own `labels[]` on the `issue`
    // object (`lib/gitlab/hook_data/note_builder.rb`).
    issueLabels: normalizeLabels(issue.labels),
    url: str(attrs, "url"),
  };
}

export class GitLabWebhookHandler implements WebhookHandler {
  async verify(input: {
    req: NextRequest;
    body: string;
    secrets: WebhookSecrets | null;
    config: WebhookConfig;
  }): Promise<boolean> {
    // The one acceptance rule: the primary, and the replaced token for the
    // hour after a rotation (a delivery already in flight, or the user still
    // pasting the new token into GitLab). No token generated yet ⇒ reject —
    // see note 1 at the top.
    return verifyEchoedSecret({ provided: input.req.headers.get("x-gitlab-token"), secrets: input.secrets });
  }

  async receive(input: { req: NextRequest; body: string; config: WebhookConfig }): Promise<WebhookReceiveResult> {
    const parsed = parseJsonOrUndefined(input.body);
    if (parsed === undefined) {
      // Not JSON at all. Acknowledged with nothing emitted rather than 500 —
      // a provider that gets a 500 retries, and retrying a malformed body
      // cannot succeed. Logged, so it is not silent.
      logger().warn("integrations.gitlab", "webhook body is not JSON — acknowledged, nothing emitted", { bytes: input.body.length });
      return { events: [] };
    }
    const body = asRecord(parsed);
    const kind = str(body, "object_kind");

    // A comment — the R7 re-entry trigger. Issues only: `noteable_type` is what
    // separates a comment on an issue from one on a merge request, a snippet or
    // a commit, and only the first has a pipeline to re-enter.
    if (kind === "note") {
      if (str(asRecord(body.object_attributes), "noteable_type") !== "Issue") return { events: [] };
      const noted: IntegrationEvent = {
        type: GITLAB_ISSUE_NOTED,
        service: GITLAB_WEBHOOK_SERVICE,
        timestamp: Date.now(),
        data: projectNote(body),
      };
      return { events: [noted] };
    }

    if (kind !== "issue" && kind !== "merge_request") return { events: [] };
    if (str(asRecord(body.object_attributes), "action") !== "open") return { events: [] };

    const event: IntegrationEvent = {
      type: kind === "issue" ? GITLAB_ISSUE_OPENED : GITLAB_MR_OPENED,
      service: GITLAB_WEBHOOK_SERVICE,
      timestamp: Date.now(),
      data: project(body, kind),
    };
    return { events: [event] };
  }

  // ── Bastion routing lifecycle (see note 3) ──────────────────────────────
  //
  // Still nothing to CALL: GitLab webhooks are registered by hand, in the
  // project's own settings (quickstart Part 1.4). These hooks keep two local
  // things in step with the webhook instead: the inbound routing index (the
  // tokens `verify()` accepts) and the service-level `enabled` flag the
  // Integrations list reads — see `setServiceEnabled` for why the latter is
  // GitLab's business and not the generic webhook layer's.

  /** Enable, and re-enable. A token may already exist (the user disabled and
   *  came back), in which case routing has to be restored; on a first enable
   *  there is no token yet and this correctly registers nothing. */
  async onEnable(input: { integrationId: string; serviceId: string; config: WebhookConfig }): Promise<void> {
    const { readWebhookSecrets } = await import("../../../webhooks/store");
    const secrets = await readWebhookSecrets(input.integrationId, input.serviceId);
    await this.applyRouting(input.integrationId, input.serviceId, input.config, secrets);
    await this.setServiceEnabled(input.integrationId, input.serviceId, true);
  }

  /** "Generate token" / "Rotate secret". The token the user is about to paste
   *  into GitLab is minted HERE, so this is the hook that actually makes the
   *  documented setup work. */
  async onSecretsRotated(input: {
    integrationId: string;
    serviceId: string;
    config: WebhookConfig | undefined;
    secrets: WebhookSecrets;
    reason: "rotated" | "previous-expired";
  }): Promise<void> {
    // Both reasons are the same act here: route exactly what verify() now
    // accepts — the new primary and the replaced one on a rotation, the
    // primary alone once the replaced one's hour is over.
    // No config, or a disabled one, means the receiver 404s every delivery —
    // routing a token to a webhook that rejects it would only widen the index.
    if (!input.config) return;
    await this.applyRouting(input.integrationId, input.serviceId, input.config, input.secrets);
  }

  /** Disable and delete. Revokes every entry this handler registered. */
  async onDisable(input: { integrationId: string; serviceId: string }): Promise<void> {
    const { readWebhookConfig } = await import("../../../webhooks/store");
    const config = await readWebhookConfig(input.integrationId, input.serviceId);
    if (!config) return;
    await this.applyRouting(input.integrationId, input.serviceId, config, null);
    await this.setServiceEnabled(input.integrationId, input.serviceId, false);
  }

  /** Keep the SERVICE-level `enabled` flag in step with the webhook.
   *
   *  There are two flags for this service and they are read by different
   *  places: the receiver route gates on `config.webhook.enabled`, while
   *  Settings → Integrations reads `services[id].enabled` — `serviceSummary()`
   *  counts `enabled !== false` and `integrationStatus()` paints the dot amber
   *  when any service is `enabled === false`. `writeWebhookConfig` seeds a new
   *  service entry `{enabled: false}` and only ever writes `config.webhook`,
   *  so enabling the webhook used to leave a live receiver listed as
   *  "0/1 services enabled" with an amber dot, permanently.
   *
   *  This belongs HERE and not in `writeWebhookConfig`. Receiving webhooks is
   *  this service's whole purpose — there is nothing else it can be enabled
   *  FOR — whereas Telegram's `bot` service also runs a poller, so its
   *  service-level flag is deliberately independent of its webhook and syncing
   *  the two generically would switch the bot off whenever the user moved it
   *  back to polling (tests/integrations/telegram-webhook-service-enabled.test.ts).
   *
   *  Ordering: this runs AFTER `applyRouting`, which ends in its own
   *  `writeWebhookConfig`. Either order would in fact hold — that write spreads
   *  the existing service entry and only replaces `config.webhook` — but
   *  writing the flag last means no intermediate state claims the service is
   *  enabled before its tokens route. Only `enabled` is touched here, so the
   *  webhook config `applyRouting` just persisted is carried through. */
  private async setServiceEnabled(integrationId: string, serviceId: string, enabled: boolean): Promise<void> {
    const { mutateState } = await import("../../../state/store");
    await mutateState(integrationId, (prev) => {
      // Same seed as writeWebhookConfig's, for a service entry that somehow
      // does not exist yet; both callers have already created one.
      const existing = prev.services[serviceId] ?? { enabled: false, config: {} };
      return {
        ...prev,
        services: { ...prev.services, [serviceId]: { ...existing, enabled } },
      };
    });
  }

  /** Make exactly the tokens `verify()` would accept routable, revoke the
   *  rest, and persist what was registered so the next call can revoke it.
   *
   *  `config.enabled === false` collapses the accepted set to empty: the
   *  receiver 404s a delivery in that state, so nothing should reach it. */
  private async applyRouting(
    integrationId: string,
    serviceId: string,
    config: WebhookConfig,
    secrets: WebhookSecrets | null,
  ): Promise<void> {
    const extras = (config.extras ?? {}) as GitLabWebhookExtras;
    const recordedHashes = Array.isArray(extras.routingSecretHashes) ? extras.routingSecretHashes : [];
    // Exactly what `verify()` accepts — the same rule, not a second reading of it.
    const active = config.enabled ? acceptedSecrets(secrets) : [];
    const routingSecretHashes = await syncRoutingSecrets({
      service: GITLAB_ROUTING_SERVICE,
      secrets: active,
      recordedHashes,
    });
    const { writeWebhookConfig } = await import("../../../webhooks/store");
    await writeWebhookConfig(integrationId, serviceId, {
      ...config,
      extras: { ...extras, routingSecretHashes } as Record<string, unknown>,
    });
  }
}
