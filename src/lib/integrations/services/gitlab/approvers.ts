import "server-only";
import { mutateState } from "../../state/store";
import { GITLAB_WEBHOOKS_SERVICE_ID } from "./manifest";

// The default Approver of GitLab triage (triage/approval.ts): the GitLab
// account the user connected. WRITTEN into the Approvers list — at the GitLab
// git provider's connect, when no list exists — never read out of the list's
// absence: an Approvers list names who may approve, and an absent or empty one
// approves nothing (AGENTS.md §1.3, "an allow-list names what it permits").
// A list the user has set, even to empty, is theirs and is left alone.

/** Make `username` the one Approver, unless an Approvers list already exists. */
export async function seedDefaultApprovers(username: string): Promise<void> {
  await mutateState("gitlab", (prev) => {
    const existing = prev.services[GITLAB_WEBHOOKS_SERVICE_ID] ?? { enabled: false, config: {} };
    const config = existing.config ?? {};
    if (config.approvers !== undefined) return prev;
    return {
      ...prev,
      services: { ...prev.services, [GITLAB_WEBHOOKS_SERVICE_ID]: { ...existing, config: { ...config, approvers: [username] } } },
    };
  });
}
