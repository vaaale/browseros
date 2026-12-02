import "server-only";
import { saveConversationMessages } from "@/lib/assistant/conversation-store";
import { recordIssueOrigin, type GitLabIssueOrigin } from "./issue-origin";

// The per-issue GHOST CONVERSATION (R8 — design §3.10, ADR-14, data-model §8).
//
// R8 lets the agent create a feature branch and run the spec-kit pipeline
// during a triage run. Everything about that rests on one fact:
//
//   The active feature branch is read FRESH from the conversation file on
//   every tool call. `getConversationActiveFeatureBranch` is an uncached
//   `vfs.readText(/Documents/Chats/<id>.json)`, and `runLocalHeadless`
//   resolves the branch from `opts.conversationId` per call rather than
//   snapshotting it at run start.
//
// So a branch bound WHILE the agent is already running on a conversation is
// picked up by that agent's NEXT spec write and its `dev_delegate` — which is
// what makes `gitlab_start_feature` (a tool the agent calls mid-run, only once
// it has judged a note to be an approval) possible at all.
//
// What this file supplies is the other half: a conversation for the run to be
// ON. A genuinely headless run has `conversationId: ""`, and a branch bound
// there has nowhere to bind to.
//
// ── Why the conversation is keyed on the ISSUE ──────────────────────────────
//
// The issue is the unit of work, and it outlives every individual dispatch.
// Approval-1 binds a branch; the agent's own reply comes back as a note (a
// no-op resume); then, possibly days later, approval-2 arrives and must write
// `plan.md` to THE SAME branch. Keying on the note, the event, or the run
// would put approval-2 on a fresh conversation with no branch on it, and the
// tool would allocate a second feature number for one issue.
//
// ── Why this is a "ghost" ───────────────────────────────────────────────────
//
// The transcript is inert. `runLocalHeadless`'s `io.loadMessages` returns
// `[]`, so nothing here is ever read back as history, and the run's own
// trajectory is not attached to it. The conversation exists to (i) carry the
// branch and (ii) be the FR-030 visibility home — the conversation ON that
// branch, the same way a user's Build Studio conversation is.
//
// ── Reuse, not modification ─────────────────────────────────────────────────
//
// This is self-heal's intake pattern (`self-heal/intake.ts` — seed the
// conversation, then set `activeFeatureBranch`, git ref lazy on the first
// `dev_delegate`), keyed on a GitLab issue instead of a case id. It reuses the
// same conversation store by CONVENTION, with no import of self-heal and no
// change to it: two features sharing one mechanism, not one feature reaching
// into the other.

/** Prefix for every per-issue conversation id, so they are recognisable in
 *  `/Documents/Chats` and greppable in a bug report. */
const CONVERSATION_PREFIX = "c-gitlab-issue-";

/**
 * The conversation one GitLab issue's whole pipeline runs on.
 *
 * Pure and derived — not looked up, not stored anywhere. That is the point:
 * any dispatch for this issue, at any time, in any process, computes the same
 * id and therefore finds the same branch.
 */
export function pipelineConversationId(projectId: number, iid: number): string {
  return `${CONVERSATION_PREFIX}${projectId}-${iid}`;
}

/**
 * Create the ghost conversation if it is missing, and refresh its one message
 * to the task this dispatch is about to run.
 *
 * Idempotent in the way that matters: `saveConversationMessages` replaces the
 * TRANSCRIPT but preserves the file's metadata, so an `activeFeatureBranch`
 * bound by an earlier approval survives every later re-seed. Recreating the
 * file instead would silently unbind the branch of an issue that demonstrably
 * has one, and the next spec write would be refused for want of a branch.
 *
 * The message is written at all only because
 * `setConversationActiveFeatureBranch` patches an EXISTING file and no-ops on
 * a missing one — the conversation has to exist before a branch can be bound
 * to it. Same ordering, and same reason, as `intake.ts`.
 */
export async function seedPipelineConversation(
  conversationId: string,
  agentId: string,
  task: string,
  /** The issue's project (071 FR-050), recorded for `gitlab_start_feature`. */
  origin?: GitLabIssueOrigin,
): Promise<void> {
  await saveConversationMessages(conversationId, agentId, [
    { id: `m-${conversationId}-task`, role: "user", content: task },
  ]);
  if (origin) await recordIssueOrigin(conversationId, origin);
}
