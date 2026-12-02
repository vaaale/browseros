import "server-only";
import {
  composeHooks,
  globalRunHooks,
  scopeApplies,
  DEFAULT_HOOK_SCOPE,
  RUN_HOOK_TIMEOUT_MS,
  HOOK_CLASSES,
  HOOK_POINTS,
  type HookErrorSink,
  type HookPoint,
  type HookSet,
  type RunHooks,
  type RunKind,
  type ScopedHooks,
  RUN_KINDS,
} from "./hooks";
import { compactChatMessages } from "@/lib/agent/compaction/v2";
import { pluginHookSets, activePlugins, getPlugin } from "@/lib/plugins/registry";
import { recordHookFailure } from "@/lib/plugins/status";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { ownerOf } from "@/os/chats-dir";
import { logger } from "@/lib/logging";

// THE selection of a run's hooks (057 FR-006). Every starter that runs an agent
// loop — startAssistantRun (chat), the inner loop (named / ephemeral / surface
// delegations), the headless runner — calls selectRunHooks, so who gets which
// hooks is decided here and nowhere else (tests/assistant/one-hook-selection
// .test.ts). Before 057 only the chat composed hooks, and delegations and
// headless runs got none by omission rather than by any decision.
//
// A set reaches a run when its scope applies to the run's owner and kind
// (scopeApplies); a set with no scope has DEFAULT_HOOK_SCOPE — BOS-owned chat
// runs, exactly where hooks applied before 057 (FR-007). The reach of BOS's own
// sets is pinned behaviourally by tests/assistant/builtin-hook-reach.test.ts.

export interface RunHookRequest {
  runId: string;
  /** The conversation the run is in — a delegation runs inside its parent's.
   *  Empty for a headless run with no conversation (BOS-owned). */
  conversationId: string;
  /** The agent the hooks are told about: the run's own; in a named delegation
   *  the delegated agent (FR-008). */
  agentId: string;
  runKind: RunKind;
  /** What this run produces (059 FR-025a). */
  generation?: "continue" | "draft";
  /** Per-run sets from an in-process starter. Composed last, unfiltered. */
  perRun?: HookSet[];
  /** The run's stop (067 FR-003): every in-run hook's `ctx.signal` aborts with
   *  it. Each starter passes the one it already has — start-run the run's,
   *  the inner loop its delegation tool call's, headless its controller's;
   *  speech settlement, after the run, one that never aborts. */
  signal: AbortSignal;
}

// The conversation's active feature branch is surfaced to the model as prompt
// context — the first built-in extendSystemPrompt hook.
const featureBranchHook: RunHooks = {
  extendSystemPrompt: async (ctx) => {
    // No catch: a conversation that cannot be read, or whose stored branch is
    // invalid, is a hook failure — the hook pipeline logs it with its cause and
    // the run continues without the hint. It is never "no active branch".
    const branch = await getConversationActiveFeatureBranch(ctx.conversationId);
    if (!branch) return undefined;
    return `## Active feature branch\nThis conversation already has an active feature branch \`${branch}\` for BrowserOS source changes. Do NOT call dev_branch_request — delegate the source change directly to the "developer" sub-agent.`;
  },
};

/** BOS's own compactor, registered as the DEFAULT IMPLEMENTATION of the
 *  `compact` provider rather than called directly from the turn (060 FR-021).
 *
 *  This is what makes the uninstall fallback correct instead of a patch: when
 *  an item's compactor is gone or fails mid-run, the composition selects this
 *  one — the same contract, not a rescue path (FR-022a).
 *
 *  Scoped to EVERY owner and run kind: a long transcript is a long transcript
 *  in a delegation and in an item's own conversation. The default hook scope
 *  (BOS-owned chat only) would silently leave every other run uncompacted.
 */
const bosCompactorSet = (): HookSet => ({
  id: "bos-compactor",
  limitMs: RUN_HOOK_TIMEOUT_MS,
  defaults: ["compact"],
  scope: { owners: "any", runKinds: [...RUN_KINDS], reason: "BOS's own compactor, used wherever no item provides one" },
  hooks: {
    compact: async (request) =>
      compactChatMessages(request.conversationId, request.system, request.messages, request.maxOutputTokens, request.maxInputTokens, request.reservedTokens, {
        draft: request.draft,
        tokenRatio: request.tokenRatio,
      }),
  },
});

/** Where every hook failure goes: the log, naming the set, the hook and the
 *  limit, with the cause — and, for a registered plugin, its last error in
 *  Settings → Hooks (057 FR-010). A set that is no plugin, or no longer one (a
 *  late failure after an uninstall), has no row to show it on. */
export const reportHookFailure: HookErrorSink = (msg, failure) => {
  logger().error("assistant.hooks", msg, "cause" in failure ? failure.cause : undefined, {
    set: failure.set,
    hook: failure.hook,
    kind: failure.kind,
    limitMs: failure.limitMs,
  });
  if (getPlugin(failure.set)) recordHookFailure(failure);
};

/** Two sets provide the same hook for one scope (060 FR-005, FR-022).
 *
 *  Raised at SELECTION so it can name BOTH sets: at call time only the winner
 *  is in hand, and "something else also wanted this" is then unanswerable. */
export class HookProviderConflictError extends Error {
  constructor(
    readonly hook: HookPoint,
    readonly setIds: string[],
  ) {
    super(
      `two hook sets provide ${hook} for this conversation: ${setIds.join(" and ")}. Only one may — switch one off in Settings → Hooks.`,
    );
    this.name = "HookProviderConflictError";
  }
}

/** Refuse a run whose scope has two sets providing the same hook (060 FR-005).
 *
 *  Over the sets `selectRunHooks` has already kept — so "for this scope" is
 *  exactly the set of hooks this run would actually use, not a global check
 *  that would refuse two providers which never meet. */
function assertOneProviderEach(sets: HookSet[]): void {
  for (const hook of HOOK_POINTS) {
    if (HOOK_CLASSES[hook] !== "provider") continue;
    // A set that declares itself the DEFAULT implementation is not a rival
    // provider: it is what runs when nobody else does (060 FR-022a).
    const providers = sets.filter((s) => s.hooks[hook] && !s.defaults?.includes(hook)).map((s) => s.id);
    if (providers.length > 1) throw new HookProviderConflictError(hook, providers);
  }
}

/** The hook sets for one run, composed, with their context. Candidates in
 *  their fixed order — the feature-branch hook, the global run-hook sets (voice
 *  mode, …), the plugins switched on in Settings → Hooks in the order set there
 *  — each kept when its scope applies; then the per-run sets. */
export async function selectRunHooks(req: RunHookRequest): Promise<ScopedHooks> {
  const owner = ownerOf(req.conversationId);
  const candidates: HookSet[] = [
    { id: "feature-branch", hooks: featureBranchHook, limitMs: RUN_HOOK_TIMEOUT_MS },
    bosCompactorSet(),
    ...globalRunHooks(),
    ...pluginHookSets(await activePlugins()),
  ];
  const kept = candidates.filter((set) => scopeApplies(set.scope ?? DEFAULT_HOOK_SCOPE, owner, req.runKind));
  const sets = [...kept, ...(req.perRun ?? [])];
  assertOneProviderEach(sets);
  return {
    hooks: composeHooks(sets, reportHookFailure),
    context: {
      runId: req.runId,
      conversationId: req.conversationId,
      agentId: req.agentId,
      owner,
      runKind: req.runKind,
      ...(req.generation ? { generation: req.generation } : {}),
      // The ids of the very sets that compose below (067 ADR-1): one array,
      // so the context cannot describe a different selection than the one
      // that runs. Frozen: a hook must not edit what its neighbours read.
      sets: Object.freeze(sets.map((s) => s.id)),
      signal: req.signal,
    },
    sets,
  };
}
