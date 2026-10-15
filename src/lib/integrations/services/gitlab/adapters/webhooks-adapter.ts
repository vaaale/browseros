import "server-only";
import { ServiceAdapter } from "../../../adapters/base";
import { registerAdapter, getAdapterEntry } from "../../../actions/adapter-registry";
import { GITLAB_WEBHOOKS_SERVICE, GITLAB_WEBHOOKS_SERVICE_ID } from "../manifest";

// The second of the two registrations this service needs (ADR-8).
//
// `webhooks/registry.ts` holds the RECEIVER's handler — the thing that verifies
// and parses a delivery. This one is the ACTIONS registry, which is what
// `GET /api/integrations` reads to tell the settings UI which
// (integration, service) pairs support what. Without an entry here the panel's
// `WebhookSection` renders its "Webhooks aren't available for this service yet"
// placeholder and never calls the endpoint, even though the receiver works
// perfectly.
//
// GitLab exposes no callable methods: BOS never talks TO GitLab (R1) — the
// agent does, over the user's own MCP server. So this is a zero-method adapter
// whose entire job is to carry `capabilities: { webhook: true }`.

class GitLabWebhooksAdapter extends ServiceAdapter {
  constructor() {
    super("gitlab", GITLAB_WEBHOOKS_SERVICE);
  }
}

if (!getAdapterEntry("gitlab", GITLAB_WEBHOOKS_SERVICE_ID)) {
  registerAdapter("gitlab", GITLAB_WEBHOOKS_SERVICE_ID, {
    createAdapter: () => new GitLabWebhooksAdapter(),
    methods: [],
    capabilities: { webhook: true },
  });
}

export { GitLabWebhooksAdapter };
