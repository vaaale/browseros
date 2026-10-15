"use client";

import { GitMerge, Webhook } from "lucide-react";
import { adapterSupports, type AdapterSummary, type IntegrationSummary } from "./useIntegrations";
import { WebhookSection } from "./WebhookSection";
import { GitLabWorkflowSection } from "./GitLabWorkflowSection";
import { GitLabLabelsReference } from "./GitLabLabelsReference";
import { GITLAB_WEBHOOKS_SERVICE_ID } from "@/lib/integrations/services/gitlab/manifest";

// GitLab's own detail view, rather than the generic `IntegrationDetailView`.
//
// This is not cosmetic. The generic view renders an OAuth connect panel and —
// because `"gitlab"` is also the id of a git-remote OAuth *credential
// provider* (an unrelated subsystem, Settings → Integrations → Git providers)
// — it would additionally render that provider's client-id/secret fields here.
// Both would be wrong: this integration has no OAuth flow and stores no GitLab
// credential at all (R1/R4). `IntegrationsTab` routes `gitlab` here instead.
//
// There is deliberately NO MCP status anywhere on this page. The GitLab MCP
// server is the handling AGENT's dependency, not the webhook's; showing it
// here would imply the webhook needs it, which is the confusion R4 exists to
// prevent.

export interface GitLabDetailViewProps {
  item: IntegrationSummary;
  adapters: AdapterSummary[];
  onRefresh: () => Promise<void>;
}

export function GitLabDetailView({ item, adapters, onRefresh }: GitLabDetailViewProps) {
  const supported = adapterSupports(adapters, item.manifest.id, GITLAB_WEBHOOKS_SERVICE_ID, "webhook");

  return (
    <div className="space-y-4" data-testid="gitlab-detail-view">
      <section className="rounded-lg border border-white/10 bg-white/[0.05] p-4">
        <div className="flex items-center gap-3">
          <GitMerge size={18} className="text-white/60" />
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <h3 className="text-[15px] font-semibold text-white">{item.manifest.name}</h3>
              <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-200">
                <Webhook size={10} /> Webhook
              </span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-white/55">
              Receives GitLab issue &amp; merge-request events and emits them to BOS handlers. This is the webhook
              only — handling is a separate, toggleable step.
            </p>
          </div>
        </div>
      </section>

      {/* `mintSecret: false` — this webhook is registered by hand in GitLab, so
          the token is shown exactly once, when the user asks for it. Minting
          one at enable time would create a secret nobody ever sees. */}
      <WebhookSection
        item={item}
        serviceId={GITLAB_WEBHOOKS_SERVICE_ID}
        supported={supported}
        mintSecretOnEnable={false}
      />

      <GitLabWorkflowSection onChange={onRefresh} />

      <GitLabLabelsReference />
    </div>
  );
}
