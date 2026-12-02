// A spec tool never reads "could not tell the branch" as "no branch".
//
//   npm run test:unit -- tests/assistant/spec-tools-branch-read.test.ts
//
// `specCtx` (tools/server/specs.ts) read the conversation's active feature
// branch with `.catch(() => undefined)`. A damaged conversation, or a stored
// branch that fails validation, therefore looked like "no branch": a read
// answered about the base checkout and a write was refused for want of a
// branch the user HAD chosen — a plausible answer standing in for a failure
// (AGENTS.md §1.2's worst case). `getConversationActiveFeatureBranch` already
// throws for exactly those cases on purpose; the tool must let it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { setConversationWorkContext } from "../../src/lib/agent/work-context";
import { setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import { ensureStores } from "../../src/lib/specs/seed";
import type { ToolContext } from "../../src/lib/assistant/tools";

test("a stored branch that fails validation is an error, not 'no branch'", async () => {
  const { cleanup } = useTestDataDir("spec-tools-branch-read");
  try {
    await ensureStores();
    await setConversationWorkContext("bad-branch", { store: "user-specs" }, { createWith: { agentId: "t" } });
    await setConversationActiveFeatureBranch("bad-branch", "not a branch!");
    const { projectLifecycleTools } = await import("../../src/lib/assistant/tools/server/specs");
    const ctx = { signal: new AbortController().signal, conversationId: "bad-branch", agentId: "t", runId: "r", onEvent: () => undefined } as ToolContext;
    const out = await projectLifecycleTools().methods_project_runtime.execute!({ store: "user-specs" }, ctx);
    expect(typeof out === "string" ? out : out.text).toMatch(/^Error: methods_project_runtime: .*branch/i);
  } finally {
    await cleanup();
  }
});
