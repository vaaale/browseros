import "server-only";
import * as vfs from "@/os/vfs";
import { isValidFeatureBranch } from "@/lib/agent/feature-branch";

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

const CHATS_DIR = "/Documents/Chats";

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
  try {
    const content = await vfs.readText(`${CHATS_DIR}/${id}.json`);
    const parsed = JSON.parse(content) as { activeFeatureBranch?: unknown };
    const branch = parsed?.activeFeatureBranch;
    if (typeof branch !== "string" || !branch.trim()) return undefined;
    return validateFeatureBranch(branch);
  } catch {
    return undefined;
  }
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
  try {
    const content = await vfs.readText(`${CHATS_DIR}/${id}.json`);
    const parsed = JSON.parse(content) as { conflictSessionId?: unknown };
    const sessionId = parsed?.conflictSessionId;
    if (typeof sessionId !== "string" || !sessionId.trim()) return undefined;
    return sessionId.trim();
  } catch {
    return undefined;
  }
}

/** Conversation-scoped fields a server tool reads back off the persisted file.
 *  `agentId` is what the chat actually RUNS as (`AssistantChatV2` resolves it
 *  from the conversation, not from the agent picker), and `conflictSessionId`
 *  is what binds the `conflict_*` tools to their session. */
export interface ConversationPatch {
  agentId?: string;
  conflictSessionId?: string;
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
  const file = `${CHATS_DIR}/${id}.json`;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await vfs.readText(file)) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`could not read conversation ${id}: ${(e as Error).message}`);
  }
  if (patch.agentId) parsed.agentId = patch.agentId;
  if (patch.conflictSessionId) parsed.conflictSessionId = patch.conflictSessionId;
  try {
    await vfs.writeText(file, JSON.stringify(parsed, null, 2));
  } catch (e) {
    throw new Error(`could not write conversation ${id}: ${(e as Error).message}`);
  }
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
  const ids: string[] = [];
  const entries = await vfs.list(CHATS_DIR).catch(() => []);
  for (const entry of entries) {
    if (entry.type !== "file" || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(await vfs.readText(`${CHATS_DIR}/${entry.name}`)) as {
        id?: unknown;
        activeFeatureBranch?: unknown;
      };
      if (parsed.activeFeatureBranch === want && typeof parsed.id === "string" && parsed.id) ids.push(parsed.id);
    } catch {
      // Corrupt/unreadable conversation file — skip it, same as the listing above.
    }
  }
  return ids;
}

export async function listDeclaredFeatureBranches(): Promise<string[]> {
  const branches = new Set<string>();
  const entries = await vfs.list(CHATS_DIR).catch(() => []);
  for (const entry of entries) {
    if (entry.type !== "file" || !entry.name.endsWith(".json")) continue;
    try {
      const raw = await vfs.readText(`${CHATS_DIR}/${entry.name}`);
      const parsed = JSON.parse(raw) as { activeFeatureBranch?: unknown };
      if (typeof parsed.activeFeatureBranch === "string" && isValidFeatureBranch(parsed.activeFeatureBranch.trim())) {
        branches.add(parsed.activeFeatureBranch.trim());
      }
    } catch {
      // Corrupt/unreadable conversation file — skip it, not fatal to the listing.
    }
  }
  return Array.from(branches);
}
