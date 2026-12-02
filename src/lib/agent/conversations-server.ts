import "server-only";
import * as vfs from "@/os/vfs";
import { isValidFeatureBranch } from "@/lib/agent/feature-branch";
import { readConversationFile, patchConversationMeta } from "@/lib/assistant/conversation-store";
import { logger } from "@/lib/logging";
import { CHATS_DIR } from "@/os/chats-dir";

// Server-only counterpart to the "use client" conversations store. Developer
// (claude) delegations target a feature branch; the branch is resolved either
// from an explicit caller value or from the originating Assistant
// conversation's persisted `activeFeatureBranch`. Conversation files live in
// the user's VFS at /Documents/Chats/<id>.json.
//
// BOTH PREFIXES (053 FR-002). A conversation's active branch is `bos/<name>`
// for BrowserOS work and `prj/<name>` for work on a registered project, and
// this module must carry either one through untouched — it is the record the
// whole delegation path reads to decide WHERE a write lands. Validating against
// `bos/` alone here would make a project branch unrecordable, which is to say
// unusable.


/** Validate a developer feature branch name, returning the trimmed value.
 *  Throws if it is neither `bos/<kebab-name>` nor `prj/<kebab-name>` — the
 *  delegate route surfaces the message as a 400 so the caller can correct it. */
export function validateFeatureBranch(branch: string): string {
  const trimmed = branch.trim();
  if (!isValidFeatureBranch(trimmed)) {
    throw new Error(
      `Invalid feature branch "${branch}": expected a lowercase kebab-case name like "bos/my-change" (BrowserOS) or "prj/my-change" (a registered project).`,
    );
  }
  return trimmed;
}

/** Read the active feature branch persisted on a conversation, or undefined when
 *  there is no conversation, no file, or no branch set. */
export async function getConversationActiveFeatureBranch(
  conversationId?: string,
): Promise<string | undefined> {
  const id = conversationId?.trim();
  if (!id) return undefined;
  // A missing conversation has no branch. A damaged one — or a stored branch
  // that fails validation — THROWS: callers act on "no active branch" (an app
  // build is refused, a delegation resolves its own target), so it must never
  // stand in for "could not tell".
  const file = await readConversationFile(id);
  const branch = file?.activeFeatureBranch;
  if (typeof branch !== "string" || !branch.trim()) return undefined;
  return validateFeatureBranch(branch);
}

/** Read the conflict-resolution session id persisted on a conversation
 *  (035-spec-promote-conflict-escalation), or undefined when there is none.
 *
 *  Mirrors `getConversationActiveFeatureBranch` exactly, and for the same
 *  reason: `ToolContext` exposes only `conversationId` (a string), never a
 *  conversation object, so a server tool that needs conversation-scoped
 *  context has to read it back off the persisted file. The escalation writes
 *  `conflictSessionId` as a top-level field alongside `activeFeatureBranch`;
 *  `saveConversationMessages` preserves top-level fields, so it survives the
 *  park→rewake boundary (a new run on the same conversation). */
export async function getConversationConflictSessionId(
  conversationId?: string,
): Promise<string | undefined> {
  const id = conversationId?.trim();
  if (!id) return undefined;
  const file = await readConversationFile(id);
  const sessionId = file?.conflictSessionId;
  if (typeof sessionId !== "string" || !sessionId.trim()) return undefined;
  return sessionId.trim();
}

/** The conversation metadata a caller may patch. `agentId` is what the chat
 *  actually RUNS as (`AssistantChatV2` resolves it from the conversation, not
 *  from the agent picker), `conflictSessionId` is what binds the `conflict_*`
 *  tools to their session, and `title` is the user's rename (or a generated
 *  one) — the browser's writes go through here too, never beside the queue. */
export interface ConversationPatch {
  agentId?: string;
  conflictSessionId?: string;
  /** The user's rename, or a generated title. */
  title?: string;
}

/** Patch those fields on a conversation, preserving everything else in the
 *  file (messages included).
 *
 *  Loud on failure, deliberately: a conversation that didn't get its
 *  `conflictSessionId` is one whose `conflict_*` tools cannot find their
 *  session at all, and a conversation left on the previous `agentId` keeps
 *  running the agent the caller is trying to replace. Neither is a cosmetic
 *  miss, so neither may be swallowed. */
export async function patchConversation(conversationId: string, patch: ConversationPatch): Promise<void> {
  const id = conversationId?.trim();
  if (!id) throw new Error("patchConversation: conversationId is required");
  const fields: Record<string, unknown> = {};
  if (patch.agentId) fields.agentId = patch.agentId;
  if (patch.conflictSessionId) fields.conflictSessionId = patch.conflictSessionId;
  if (patch.title !== undefined) fields.title = patch.title;
  // Through the conversation store's per-conversation write queue — the agent
  // loop saves the same file, and a read-patch-write beside the queue could
  // interleave with its save and lose one of the two writes.
  await patchConversationMeta(id, fields, { requireExisting: true });
}

/** Every distinct `activeFeatureBranch` currently DECLARED across all
 *  conversations, regardless of whether a real git branch exists for it yet.
 *  Under the Supervisor, `dev_branch_request` only records the name on the
 *  originating conversation — the actual branch + worktree aren't created
 *  until `dev_delegate` first runs under it (provisioned lazily, at delegate
 *  time). Until then, `system/git.ts`'s `listFeatureBranches()` (real git
 *  refs only) can't see it, so a DIFFERENT conversation has no way to select
 *  the same branch someone just set up elsewhere. Merged into the feature
 *  branch dropdown's options alongside the real ones so it's selectable
 *  immediately; selecting it here is harmless (just another conversation's
 *  JSON field) regardless of whether the branch has materialized yet.
 *
 *  That pending window is a `bos/` phenomenon only (053 FR-007b): a `prj/*`
 *  branch is created in its project's repository at the moment it is requested
 *  (FR-006d), so it has a real ref immediately. A project name appearing here
 *  anyway is still reported rather than filtered out — silently dropping a
 *  branch a conversation claims is how the list and the conversation come to
 *  disagree, which is the defect FR-007 exists to end. */
/** Every conversation whose active branch is `branch`.
 *
 *  The read half of what the Supervisor's `clearActiveFeatureBranch` does by
 *  scanning the same files itself — but asked from BOS, because the caller
 *  needs it joined against RUNS, which only live here. */
export async function listConversationsOnBranch(branch: string): Promise<string[]> {
  const want = branch.trim();
  if (!want) return [];
  // No skipping here: the runs route asks this to tell the Supervisor which
  // runs are live on a branch before a merge, and a conversation that could
  // not be read is a live run the merge would not know about. Fail instead.
  const ids: string[] = [];
  for (const id of await listConversationIds()) {
    const file = await readConversationFile(id);
    if (file?.activeFeatureBranch === want && typeof file.id === "string" && file.id) ids.push(file.id);
  }
  return ids;
}

export async function listDeclaredFeatureBranches(): Promise<string[]> {
  const branches = new Set<string>();
  for (const id of await listConversationIds()) {
    let file;
    try {
      file = await readConversationFile(id);
    } catch (err) {
      // Deliberate containment: this fills the branch dropdown, and one damaged
      // conversation must not empty it. The skip is logged, not silent.
      logger().warn("conversations", `branch list: skipped conversation ${id} that could not be read`, {
        error: (err as Error).message,
      });
      continue;
    }
    const branch = file?.activeFeatureBranch;
    if (typeof branch === "string" && isValidFeatureBranch(branch.trim())) branches.add(branch.trim());
  }
  return Array.from(branches);
}

/** Every BOS conversation id on disk. No chats directory yet means none; any
 *  other failure to list it throws. */
export async function listConversationIds(): Promise<string[]> {
  let entries: Awaited<ReturnType<typeof vfs.list>>;
  try {
    entries = await vfs.list(CHATS_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((e) => e.type === "file" && e.name.endsWith(".json")).map((e) => e.name.slice(0, -".json".length));
}
