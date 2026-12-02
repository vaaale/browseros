import "server-only";
import { SELF_HEAL_EVENTS } from "@/lib/self-heal/types";
import { CONFLICT_ESCALATED_EVENT } from "@/lib/gitops/sessions/types";

// 086: the event types BOS core emits, with names a person can read — what lets
// Settings → Associations list `com.bos.self-heal.fix_ready` as "A fix is ready"
// before one has ever been emitted. An item declares its own in `emits`; this is the
// one place core does. The self-heal types come from SELF_HEAL_EVENTS (so a new
// lifecycle event cannot be emitted without a name here: the catalogue test walks
// that object), the rest from the constants their emitters use.

export interface EventTypeInfo {
  type: string;
  displayName: string;
  description?: string;
  /** The payload field that holds a VFS path, when the event refers to a file. */
  file?: string;
}

const SELF_HEAL_NAMES: Record<string, string> = {
  [SELF_HEAL_EVENTS.trigger]: "A self-heal trigger arrived",
  [SELF_HEAL_EVENTS.caseCreated]: "A healing case was opened",
  [SELF_HEAL_EVENTS.caseEscalated]: "A case was escalated",
  [SELF_HEAL_EVENTS.dedupeSuppressed]: "A duplicate was suppressed",
  [SELF_HEAL_EVENTS.costCapEvicted]: "A case was dropped by the daily cost cap",
  [SELF_HEAL_EVENTS.decisionNeeded]: "A decision is needed",
  [SELF_HEAL_EVENTS.decisionResolved]: "A decision was made",
  [SELF_HEAL_EVENTS.fixReady]: "A fix is ready",
  [SELF_HEAL_EVENTS.fixPromoted]: "A fix was promoted",
  [SELF_HEAL_EVENTS.fixDiscarded]: "A fix was discarded",
  [SELF_HEAL_EVENTS.abandoned]: "A case was abandoned",
  [SELF_HEAL_EVENTS.appNotify]: "An app reported a bug",
  [SELF_HEAL_EVENTS.caseClosed]: "A case was closed",
  [SELF_HEAL_EVENTS.runStuck]: "A run is stuck",
  [SELF_HEAL_EVENTS.runAborted]: "A run was aborted",
  [SELF_HEAL_EVENTS.runRestarted]: "A run was restarted",
  [SELF_HEAL_EVENTS.caseDiscarded]: "A case was discarded",
};

/** `case_created` → "Case created", for a self-heal type nobody named yet — shown, never dropped. */
function humanize(type: string): string {
  const last = type.slice(type.lastIndexOf(".") + 1).replace(/[_-]+/g, " ").trim();
  return last.charAt(0).toUpperCase() + last.slice(1);
}

export const CORE_EVENTS: EventTypeInfo[] = [
  ...Object.values(SELF_HEAL_EVENTS).map((type) => ({ type, displayName: SELF_HEAL_NAMES[type] ?? humanize(type) })),
  { type: CONFLICT_ESCALATED_EVENT, displayName: "A merge conflict was escalated" },
  { type: "com.bos.gsuite.email.received", displayName: "An email arrived" },
  { type: "com.bos.associations.open.undelivered", displayName: "An app did not take an open it said it could" },
  { type: "gitlab.issue.opened", displayName: "A GitLab issue was opened" },
  { type: "gitlab.issue.noted", displayName: "A GitLab issue was commented on" },
  { type: "gitlab.mr.opened", displayName: "A GitLab merge request was opened" },
];
