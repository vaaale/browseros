import "server-only";
import { randomBytes } from "crypto";
import type { ChatMessage } from "./messages";
import type { Agent } from "@/lib/agent/subagents/types";
import { readConversationDelegations, updateConversationDelegations } from "./conversation-store";

// Continuable delegations (080): a local delegation's transcript, kept in its
// conversation's file so the parent can re-engage THE SAME sub-agent with its
// context — what BMAD's Build asks for ("the same one, addressed by the name or
// id its launch returned; a fresh launch is not re-engagement"). Kept with the
// conversation: deleted, copied and access-controlled with it.

/** How many delegations a conversation keeps; the oldest go first. */
export const KEPT_DELEGATIONS = 20;

/** What a delegation ran as — rebuilt through the path that launched it, so a
 *  continuation gets the agent's CURRENT gate, prompt and model. */
export type DelegationIdentity =
  | { named: string }
  | { ephemeral: Agent }
  | { surface: string };

export interface StoredDelegation {
  id: string;
  label: string;
  identity: DelegationIdentity;
  messages: ChatMessage[];
  updatedAt: number;
}

/** Why a delegation cannot be continued. */
export class DelegationContinueError extends Error {}

export function newDelegationId(): string {
  return `d-${randomBytes(5).toString("hex")}`;
}

function isStored(v: unknown): v is StoredDelegation {
  if (!v || typeof v !== "object") return false;
  const d = v as Record<string, unknown>;
  return typeof d.id === "string" && typeof d.label === "string" && !!d.identity && typeof d.identity === "object" && Array.isArray(d.messages);
}

export async function getDelegation(conversationId: string, id: string): Promise<StoredDelegation> {
  const all = await readConversationDelegations(conversationId);
  const found = all[id];
  if (found === undefined) {
    const kept = Object.keys(all);
    throw new DelegationContinueError(
      `This conversation keeps no delegation "${id}"` +
        (kept.length ? ` — it keeps ${kept.join(", ")} (the ${KEPT_DELEGATIONS} most recent).` : " — it keeps none.") +
        " Launch a fresh one instead.",
    );
  }
  if (!isStored(found)) throw new Error(`The stored delegation "${id}" is damaged in this conversation's file.`);
  return found;
}

/** Store (or replace) a delegation, keeping the most recent KEPT_DELEGATIONS. */
export async function saveDelegation(conversationId: string, d: StoredDelegation): Promise<void> {
  await updateConversationDelegations(conversationId, (current) => {
    const all = { ...current, [d.id]: d };
    const ordered = Object.entries(all).sort(([, a], [, b]) => ((b as StoredDelegation).updatedAt ?? 0) - ((a as StoredDelegation).updatedAt ?? 0));
    return Object.fromEntries(ordered.slice(0, KEPT_DELEGATIONS));
  });
}

const RUNNING_KEY = "__bos_running_delegations__" as const;

/** Ids being run right now — one transcript has one writer. On globalThis:
 *  route and tool module graphs differ under the dev server. */
function running(): Set<string> {
  const g = globalThis as Record<string, unknown>;
  if (!g[RUNNING_KEY]) g[RUNNING_KEY] = new Set<string>();
  return g[RUNNING_KEY] as Set<string>;
}

/** Claim a delegation for one run; refuses one already running. */
export function claimDelegation(conversationId: string, id: string): () => void {
  const key = `${conversationId}:${id}`;
  if (running().has(key)) throw new DelegationContinueError(`The delegation "${id}" is running; continue it when it has answered.`);
  running().add(key);
  return () => running().delete(key);
}
