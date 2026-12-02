import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";

// Feature scope for branch-coupled VFS mounts — SpecFS (/Specs) and DocsFS
// (/Docs) (027-vfs-specfs). The active feature is PER CONVERSATION, not global
// (matching 020's conversation `activeFeatureBranch`). Because a VFS write
// (`vfs.writeText('/Specs/user-specs/…')`) is a generic call with no
// conversation argument, the current conversation/branch is carried in a
// request-scoped AsyncLocalStorage — the same pattern as logging/context.ts.
//
// Resolution order for the active user-spec branch:
//   1. An explicit `branch` on the scope — bound by SERVER code only (a test, or
//      a server path that already resolved the branch itself). No request can
//      set it: see "From a request" below.
//   2. The `conversationId` on the scope → the conversation's activeFeatureBranch.
//   3. None → callers that write MUST fail (BranchRequiredError, spec-fs).

export interface FeatureScope {
  conversationId?: string;
  /** Server-bound only — never read off a request (005 FR-012). */
  branch?: string;
}

const als = new AsyncLocalStorage<FeatureScope>();

/** Run `fn` with a feature scope bound (agent tool calls, VFS API requests). */
export function withFeatureScope<T>(scope: FeatureScope, fn: () => T): T {
  return als.run(scope, fn);
}

/** The raw scope bound to the current execution, if any. */
export function currentFeatureScope(): FeatureScope | undefined {
  return als.getStore();
}

/** Resolve the active user-spec feature branch for the current scope, or
 *  undefined when no feature is in context (SpecFS treats writes as an error). */
export async function getActiveBranch(): Promise<string | undefined> {
  const scope = als.getStore();
  if (scope?.branch && scope.branch.trim()) return scope.branch.trim();
  if (scope?.conversationId) {
    return getConversationActiveFeatureBranch(scope.conversationId);
  }
  return undefined;
}

// FROM A REQUEST, the scope is the CONVERSATION and nothing else (005 FR-012,
// 038 FR-014: the server resolves the branch from the conversation). There used
// to be an `x-bos-feature-branch` header and a `branch` query parameter, taken
// as given — so any request could write, read and delete on any branch it
// named, a conversation's or not, valid or not. Nothing in the client sent
// either; they are gone, and a request that names a branch is simply a request
// with no branch.
export const FEATURE_CONVERSATION_HEADER = "x-bos-conversation";

/** Build a feature scope from request headers (empty when none is present). */
export function scopeFromHeaders(headers: Headers): FeatureScope {
  return { conversationId: headers.get(FEATURE_CONVERSATION_HEADER)?.trim() || undefined };
}

/** Build a feature scope from URL search params (`conversationId`) — for routes
 *  reached via plain browser navigation (an `<iframe src>`, an
 *  `<a href download>`) rather than a `fetch()` call, where a caller cannot set
 *  custom headers at all. Same field as scopeFromHeaders. */
export function scopeFromSearchParams(params: URLSearchParams): FeatureScope {
  return { conversationId: params.get("conversationId")?.trim() || undefined };
}

/** Prefer a header-carried scope (a fetch() caller that set one) and fall back
 *  to search params (plain navigation) — either channel can supply scope,
 *  whichever the caller actually used. */
export function scopeFromRequest(headers: Headers, params: URLSearchParams): FeatureScope {
  const fromHeaders = scopeFromHeaders(headers);
  return fromHeaders.conversationId ? fromHeaders : scopeFromSearchParams(params);
}
