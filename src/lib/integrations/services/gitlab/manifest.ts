import type { IntegrationManifest, ServiceDefinition } from "../../types";

// GitLab integration manifest — WEBHOOK ONLY (R1/R4).
//
// BOS stores no GitLab credential of any kind. The single service receives
// GitLab's project webhooks, verifies them against a shared token, and emits
// `gitlab.issue.opened` / `gitlab.mr.opened` into the event kernel. Everything
// that WRITES to GitLab (comments, labels) is done later, by a user-configured
// agent, through a GitLab MCP server the user owns — so there is no OAuth flow
// and no MCP surface in this integration's panel.
//
// Not to be confused with the `gitlab` *git-remote OAuth provider* id
// (`git_remote_oauth`, Settings → Integrations → Git providers). That is a
// separate subsystem for push/pull credentials, with its own store; nothing
// here reads or writes it.

/** The one service. Its id is also the webhook URL's last path segment:
 *  `/api/integrations/webhooks/gitlab/webhooks`. */
export const GITLAB_WEBHOOKS_SERVICE_ID = "webhooks";

/** The agent the panel's picker defaults to, seeded from `seed/agents/`.
 *  Declared here rather than beside the dispatcher because the settings panel
 *  needs it too, and the dispatcher is `server-only`. */
export const DEFAULT_TRIAGE_AGENT_ID = "gitlab-issue-agent";

export const GITLAB_WEBHOOKS_SERVICE: ServiceDefinition = {
  id: GITLAB_WEBHOOKS_SERVICE_ID,
  name: "Webhooks",
  description:
    "Receives GitLab issue & merge-request events and emits them to BOS handlers. Verified with a shared token; no GitLab credential is stored.",
  icon: "Webhook",
  // No OAuth, so no scopes to gate on. Every adapter call would go through
  // `withScope`, and this service has no adapter methods at all (ADR-8).
  scopes: [],
  configSchema: {
    type: "object",
    properties: {
      webhook: {
        type: "object",
        description:
          "Inbound webhook configuration. Enable it, then generate a token and paste both the URL and the token into GitLab → Project → Settings → Webhooks.",
        properties: {
          enabled: { type: "boolean", default: false },
          eventTypes: {
            type: "array",
            items: { type: "string" },
            default: [],
            description:
              "Optional filter over the emitted kinds (`issue-opened`, `mr-opened`). Empty means both.",
          },
        },
      },
      triageAgentId: {
        type: "string",
        default: "gitlab-issue-agent",
        description:
          "Which agent the built-in gitlab-issue-triage handler hands each new issue to. Any agent from Settings → Agents; the seeded Gitlab Issue Agent is the default.",
      },
      approvers: {
        type: "array",
        items: { type: "string" },
        description:
          "GitLab usernames whose `/approve` comment approves an issue's pipeline at a gate (starts its feature branch, delegates its implementation). Nobody else's comment approves, whatever it says. Set to the GitLab account you connect under Git providers when you have set none; empty means no comment approves.",
      },
    },
  },
};

export const GITLAB_MANIFEST: IntegrationManifest = {
  id: "gitlab",
  name: "GitLab",
  version: "1.0.0",
  description:
    "Receive GitLab issue and merge-request events over a webhook and emit them into the BOS event system. Webhook only — no account connection, and no credential is stored in BOS.",
  icon: "GitMerge",
  // Connected the moment it is registered: there is no connect step that could
  // ever set the flag, and both the receiver route and the panel's Enable
  // button gate on it. See `readState` in state/store.ts.
  authless: true,
  // The framework's manifest type requires an `oauthConfig`. GitLab has no
  // OAuth flow HERE, so this is an inert placeholder pointing at the docs page
  // a confused operator would want: nothing reads it, and the detail view is a
  // dedicated one (ADR-6) that never renders an OAuth panel.
  oauthConfig: {
    authorizationUrl: "https://docs.gitlab.com/ee/user/project/integrations/webhooks.html",
    tokenUrl: "https://docs.gitlab.com/ee/user/project/integrations/webhooks.html",
    supportedScopes: [],
  },
  services: [GITLAB_WEBHOOKS_SERVICE],
};
