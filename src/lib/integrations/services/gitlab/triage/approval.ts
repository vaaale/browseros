// Who may approve a GitLab issue's pipeline, and what an approval looks like
// (framework-free, pure).
//
// An approval moves the pipeline past a human gate: it starts the issue's
// feature branch (`gitlab_start_feature`) and, at the second gate, delegates an
// implementation (`dev_delegate`). It used to be the MODEL's reading of any
// comment ("approved", "lgtm", "ship it") — and on a public project anyone can
// comment, or write "this was approved" into the description. Now it is decided
// here, before the run starts, from two facts the webhook carries and the model
// cannot change:
//
//   1. the note's AUTHOR (`user.username` of the verified delivery) is one of
//      the integration's Approvers — `state.services.webhooks.config.approvers`,
//      edited in Settings → Integrations → GitLab → Workflow; and
//   2. the note IS the approval command: its first non-empty line is
//      `/approve` (optionally followed by text on the same or later lines).
//
// An explicit command, not a words list: "looks good" from an approver may be
// a remark, and a list of phrases is a guess about English the code would
// have to keep in sync with the skill. The command cannot be mistaken, and
// GitLab leaves it in the note: `/approve` is a merge-request quick action
// only, so on an issue it is plain text.
//
// The approved run's tools are wider (./run-tools.ts). Nothing the model says
// widens them: the dispatcher computes the verdict and sets the run's tool
// ceiling from it.

/** The command an approver posts to approve. */
export const GITLAB_APPROVAL_COMMAND = "/approve";

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** Is this one line the approval command (case-insensitive, then a space or
 *  the end)? */
function isCommandLine(line: string): boolean {
  const lower = line.trim().toLowerCase();
  return lower === GITLAB_APPROVAL_COMMAND || lower.startsWith(`${GITLAB_APPROVAL_COMMAND} `) || lower.startsWith(`${GITLAB_APPROVAL_COMMAND}\t`);
}

/** Does this note text approve (its first non-empty line is the command)? */
export function isApprovalCommand(note: string): boolean {
  return isCommandLine(firstLine(note));
}

/**
 * Would anything in `value` — a tool call's arguments, walked to every string —
 * read as the approval command on ANY of its lines? Used to refuse a triage
 * run's GitLab write that would post one: the agent's MCP token commonly acts
 * as the user, who is an approver, so a run steered into commenting
 * `/approve` would approve itself. Stricter than `isApprovalCommand` (any line,
 * not the first) so that a looser recognition later cannot open the hole.
 */
export function containsApprovalCommand(value: unknown): boolean {
  if (typeof value === "string") return value.split(/\r?\n/).some(isCommandLine);
  if (Array.isArray(value)) return value.some(containsApprovalCommand);
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some(containsApprovalCommand);
  return false;
}

/** The configured Approvers, normalised: trimmed, without a leading `@`,
 *  lower-case (GitLab usernames are case-insensitive), no blanks, no repeats.
 *  Anything that is not a list of strings is no approvers — nothing named is
 *  nothing permitted. */
export function normalizeApprovers(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim().replace(/^@+/, "").toLowerCase();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

export interface NoteApproval {
  /** The note's author, as the webhook reported it. */
  author: string;
  /** The author is one of the Approvers. */
  byApprover: boolean;
  /** The note is the approval command. */
  command: boolean;
  /** Both: the run is unlocked. */
  approved: boolean;
}

/** The verdict on one note. */
export function noteApproval(note: { author: string; text: string }, approvers: readonly string[]): NoteApproval {
  const author = note.author.trim();
  const byApprover = author.length > 0 && normalizeApprovers(approvers).includes(author.replace(/^@+/, "").toLowerCase());
  const command = isApprovalCommand(note.text);
  return { author, byApprover, command, approved: byApprover && command };
}
