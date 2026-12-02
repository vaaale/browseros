// The delegate route runs on the conversation's branch — never on a branch the
// request names (005 FR-012, 038 FR-014; Alex, 2026-11-29).
//
//   npm run test:unit -- tests/agent/delegate-branch-from-conversation.test.ts
//
// Reproduction. src/app/api/subagents/delegate/route.ts read the branch from
// the request body first:
//
//     featureBranch =
//       typeof body.featureBranch === "string"
//         ? validateFeatureBranch(body.featureBranch)
//         : await getConversationActiveFeatureBranch(conversationId);
//
// so any caller could start a Developer run — which edits, builds and commits —
// on any `bos/*` branch, whichever branch its conversation was on, or with no
// conversation at all. It was the last route that took a branch from the
// request after the spec routes stopped (003 FR-026, FR-049). A request that
// still names one is refused, so a caller that relied on it finds out rather
// than silently running on another branch.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";

let env: ReturnType<typeof useTestDataDir>;

test.beforeEach(() => {
  env = useTestDataDir("delegate-branch");
});

test.afterEach(async () => {
  await env.cleanup();
});

async function delegate(body: Record<string, unknown>) {
  const { POST } = await import("../../src/app/api/subagents/delegate/route");
  return POST(new NextRequest("http://local/api/subagents/delegate", { method: "POST", body: JSON.stringify(body) }));
}

const PROBE = { name: "Branch Probe", systemPrompt: "You answer.", tools: [] };

test("a request that names a feature branch is refused, naming where the branch comes from", async () => {
  const res = await delegate({ task: "hello", contentOnly: true, ephemeral: PROBE, featureBranch: "bos/testfixture-other" });
  expect(res.status).toBe(400);
  const { error } = (await res.json()) as { error: string };
  expect(error).toMatch(/featureBranch/);
  expect(error).toMatch(/conversation/);
});

test("so does a request that names a branch AND a conversation", async () => {
  const res = await delegate({
    task: "hello",
    contentOnly: true,
    ephemeral: PROBE,
    conversationId: "c-delegate-branch",
    featureBranch: "bos/testfixture-other",
  });
  expect(res.status).toBe(400);
});
