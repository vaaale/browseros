import "server-only";
import { readConversationFile, patchConversationMeta } from "@/lib/assistant/conversation-store";

// Where a conversation's work happens (073 FR-004): a spec store, and
// optionally one of its Projects. Set by a run start that carries one (Build
// Studio's chat sends its selection) and by the agent's `workspace_select`;
// read by `selectRunSkills` to give a run the method that governs it.
// Delegations run in their parent's conversation, so they share it.

export interface WorkContext {
  store: string;
  project?: string;
}

export class InvalidWorkContextError extends Error {}

/** Validate a work context against the stores and Projects that exist. Throws
 *  InvalidWorkContextError naming what does exist; returns the normalised value. */
export async function validateWorkContext(raw: unknown, branch?: string): Promise<WorkContext> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidWorkContextError("workContext must be an object { store, project? }");
  }
  const { store, project } = raw as { store?: unknown; project?: unknown };
  if (typeof store !== "string" || !store.trim()) throw new InvalidWorkContextError("workContext.store must be a non-empty string");
  if (project !== undefined && (typeof project !== "string" || !project.trim())) {
    throw new InvalidWorkContextError("workContext.project, when given, must be a non-empty string");
  }
  const { listStores } = await import("@/lib/specs/stores");
  const stores = await listStores(branch);
  if (!stores.some((s) => s.id === store.trim())) {
    throw new InvalidWorkContextError(`No spec store "${store}". The stores are: ${stores.map((s) => s.id).join(", ") || "(none)"}.`);
  }
  if (project === undefined) return { store: store.trim() };
  const { listProjects } = await import("@/lib/specs/projects");
  const projects = await listProjects(store.trim());
  if (!projects.some((p) => p.id === (project as string).trim())) {
    throw new InvalidWorkContextError(
      `Store "${store}" has no Project "${project}". Its Projects are: ${projects.map((p) => p.id).join(", ") || "(none)"}.`,
    );
  }
  return { store: store.trim(), project: (project as string).trim() };
}

/** The conversation's work context, or undefined when it has none (or no
 *  conversation). A stored value of the wrong shape THROWS, naming it: read as
 *  "none" it would quietly take a run's method away. */
export async function getConversationWorkContext(conversationId?: string): Promise<WorkContext | undefined> {
  const id = conversationId?.trim();
  if (!id) return undefined;
  const file = await readConversationFile(id);
  const raw = file?.workContext;
  if (raw === undefined) return undefined;
  const { store, project } = (raw ?? {}) as { store?: unknown; project?: unknown };
  if (typeof store !== "string" || !store || (project !== undefined && typeof project !== "string")) {
    throw new Error(`Conversation ${id} has a damaged workContext: ${JSON.stringify(raw)}`);
  }
  return project ? { store, project } : { store };
}

/** Set (or clear, with undefined) the conversation's work context, through the
 *  conversation's own write queue. `ctx` must already be validated. A run start
 *  passes `createWith`: its conversation may not have a file yet. */
export async function setConversationWorkContext(
  conversationId: string,
  ctx: WorkContext | undefined,
  opts: { createWith?: { agentId: string } } = {},
): Promise<void> {
  await patchConversationMeta(conversationId, { workContext: ctx }, opts);
}
