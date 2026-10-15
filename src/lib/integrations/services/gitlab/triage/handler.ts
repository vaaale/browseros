import "server-only";
import { logger } from "@/lib/logging";
import * as eventsApi from "@/lib/events/api";
import { registerCoreExecutor } from "@/lib/events/dispatch";
import { dispatchToAgent, isTriageEventType, GITLAB_ISSUE_OPENED_EVENT, GITLAB_ISSUE_NOTED_EVENT } from "./dispatch";

// The default consumer of the `gitlab.issue.*` events: a core headless handler
// that is a THIN DISPATCHER (FR-009, ADR-3/ADR-12). It resolves nothing and
// decides nothing about the issue — it hands the event to `dispatchToAgent`
// and returns.
//
// Four details that are not interchangeable with their obvious alternatives:
//
//  * PROMPT-ACK, FIRE-AND-FORGET. The kernel races a core executor against
//    `timeoutMs` (30 s default) and RETRIES a timed-out handler up to three
//    times. A triage run is minutes of model work and side-effectful MCP
//    writes, so awaiting it here would not merely be slow — it would comment
//    on and relabel the same issue three times. The executor returns
//    immediately and the run is detached.
//
//  * REGISTERED FOR `gitlab.issue.*`, THE PREFIX — but only that prefix.
//    R7 made a human comment a second trigger (`gitlab.issue.noted`) alongside
//    a new issue (`gitlab.issue.opened`), and one handler covering both is what
//    keeps the Event Viewer's single toggle meaningful: a user disabling
//    "GitLab issue triage" means all of it, not just the half that starts it.
//    The prefix deliberately stops at `issue`: `gitlab.*` would sweep in
//    `gitlab.mr.opened`, which gets no built-in workflow (Q1).
//
//    A prefix also means types NOBODY has written yet will arrive here. The
//    executor asks the dispatcher whether it has a task shape and does nothing
//    when it does not — running the fresh pipeline on an unrecognised
//    `gitlab.issue.<something>` would restart finished work.
//
//  * THE BRANCH ON `record.type` LIVES IN THE DISPATCHER, not here. The two
//    triggers differ only in the task text, and task text is the dispatcher's
//    subject; this file would otherwise carry a second copy of the list of
//    types and could drift from it.
//
//  * `enabled` IS OMITTED FROM THE REGISTRATION. `api.register` treats a
//    re-registration as an idempotent upsert and preserves a previously-set
//    `enabled` only when the caller does NOT pass one. Passing `enabled: true`
//    would look like a harmless default and would in fact re-enable the
//    handler on every server restart, quietly undoing the user's decision to
//    turn it off (§9 F1) — the same decision US3/FR-018 is built around.

export const GITLAB_TRIAGE_HANDLER_ID = "gitlab-issue-triage";

/** The registration's `eventType`: a "prefix.*" namespace pattern, which
 *  `isValidRegistrationType` accepts and `typeMatches` resolves per event. */
export const GITLAB_ISSUE_EVENT_PATTERN = "gitlab.issue.*";

export { GITLAB_ISSUE_OPENED_EVENT, GITLAB_ISSUE_NOTED_EVENT };

const LOG_COMPONENT = "integrations.gitlab.triage";

let registered = false;

/**
 * Register the triage dispatcher with the event kernel. Idempotent — safe to
 * call from boot and from any route that imports this module first.
 */
export async function registerGitLabTriageHandler(): Promise<void> {
  registerCoreExecutor(GITLAB_TRIAGE_HANDLER_ID, async (record) => {
    // A `gitlab.issue.*` type the dispatcher has no task shape for. Acked as
    // handled-but-not-dispatched so the event's history says so plainly,
    // rather than claiming a run that never happened.
    if (!isTriageEventType(record.type)) {
      return { result: { dispatched: false, handler: GITLAB_TRIAGE_HANDLER_ID, unhandledType: record.type } };
    }

    // Detached on purpose (see above). `dispatchToAgent` already converts
    // every failure into a `com.bos.gitlab.triage.failed` event; this catch
    // exists for the case where the failure path ITSELF failed (the kernel
    // refusing the emit, say). A fire-and-forget promise has no caller to
    // return to, so logging with the cause is the only place left to put it —
    // and an unhandled rejection here would take the process down.
    void dispatchToAgent(record).catch((err) => {
      logger().error(LOG_COMPONENT, "triage dispatch failed to report its own failure", err, {
        eventId: record.id,
      });
    });
    return { result: { dispatched: true, handler: GITLAB_TRIAGE_HANDLER_ID } };
  });

  if (registered) return;
  registered = true;
  await eventsApi.register({
    handlerId: GITLAB_TRIAGE_HANDLER_ID,
    eventType: GITLAB_ISSUE_EVENT_PATTERN,
    mode: "headless",
    ownerId: "core",
    declaredBy: "core",
    displayName: "GitLab issue triage",
    description:
      "Hands each newly opened GitLab issue, and each new comment on one, to the agent selected in Settings → Integrations → GitLab (the Gitlab Issue Agent by default). It classifies a new issue and works it to Needs Review over its own GitLab MCP server; on a comment it resumes from the issue's current status. Disable this to route the gitlab.issue.* events somewhere else instead.",
    icon: "GitMerge",
    // No `enabled` — see the note at the top of this file.
  });
  logger().info(LOG_COMPONENT, "triage handler registered", {
    eventType: GITLAB_ISSUE_EVENT_PATTERN,
    triggers: [GITLAB_ISSUE_OPENED_EVENT, GITLAB_ISSUE_NOTED_EVENT],
  });
}

/** Test seam: allow re-registration after a kernel reset. */
export function _resetGitLabTriageRegistrationForTests(): void {
  registered = false;
}
