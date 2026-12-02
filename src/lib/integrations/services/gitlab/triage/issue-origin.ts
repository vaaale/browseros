import "server-only";
import { getConversationMeta, patchConversationMeta } from "@/lib/assistant/conversation-store";

// The GitLab project an issue's triage conversation is about (071 FR-050) —
// written by the dispatcher when it seeds the conversation, read by
// `gitlab_start_feature` to decide which repository an approval's branch
// belongs to. Server-side on both ends: which repository is the agent's to
// ask about only when this cannot answer, never the agent's to assert.
//
// Its own module, importing nothing but the conversation store, because the
// tool may not import the dispatcher (the dispatcher reaches the tool registry,
// which imports the tool).

const META_KEY = "gitlabIssue";

export interface GitLabIssueOrigin {
  /** The GitLab instance, from the issue's URL — `gitlab.example.com`. */
  host: string;
  /** The project's `path_with_namespace` — `group/project`. */
  projectPath: string;
}

export async function recordIssueOrigin(conversationId: string, origin: GitLabIssueOrigin): Promise<void> {
  await patchConversationMeta(conversationId, { [META_KEY]: origin }, { requireExisting: true });
}

/** The origin recorded on the conversation, or undefined when none was — a
 *  conversation that is not a triage one, or seeded before 071. */
export async function readIssueOrigin(conversationId: string): Promise<GitLabIssueOrigin | undefined> {
  const value = (await getConversationMeta(conversationId))?.[META_KEY] as Partial<GitLabIssueOrigin> | undefined;
  if (!value || typeof value.host !== "string" || typeof value.projectPath !== "string" || !value.host || !value.projectPath) return undefined;
  return { host: value.host, projectPath: value.projectPath };
}

/** The issue's project as a repository URL, for matching against remotes. */
export function originUrl(origin: GitLabIssueOrigin): string {
  return `https://${origin.host}/${origin.projectPath}`;
}
