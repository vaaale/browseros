// The CONVERSATION decides which feature branch a spec operation runs on (005
// FR-012, 038 FR-014): the routes take a `conversationId` and resolve its active
// branch on the server — a request cannot name the branch itself
// (tests/specs/server-resolves-feature-branch.test.ts).
//
// A route test says "this conversation is on branch X" through this stub,
// rather than seeding a conversation file: those are written through the
// CANONICAL data root (see tests/assistant/file-tools/_contract.ts), which a
// unit test must not touch. Replacing the one accessor every route calls keeps
// the routes' own resolution — and the refusal when there is none — intact.
import * as conversations from "../../src/lib/agent/conversations-server";

export interface ConversationBranchStub {
  /** The conversation id to send. */
  readonly id: string;
  /** Put the conversation on `branch` (undefined: no active branch). */
  set(branch: string | undefined): void;
  /** `body` as the client sends it: the conversation, on `branch`. */
  on(branch: string, body: Record<string, unknown>): Record<string, unknown>;
  restore(): void;
}

export function stubConversationBranch(id = "conv-testfixture"): ConversationBranchStub {
  const mod = conversations as unknown as Record<string, unknown>;
  const real = mod.getConversationActiveFeatureBranch;
  let current: string | undefined;
  mod.getConversationActiveFeatureBranch = async (asked?: string) => (asked === id ? current : undefined);
  return {
    id,
    set: (branch) => {
      current = branch;
    },
    on(branch, body) {
      current = branch;
      return { ...body, conversationId: id };
    },
    restore: () => {
      mod.getConversationActiveFeatureBranch = real;
    },
  };
}
