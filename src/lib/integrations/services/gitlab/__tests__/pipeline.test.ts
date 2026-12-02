import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";

// T034 — the per-issue GHOST CONVERSATION (R8, design ADR-14, data-model §8).
//
// R8's whole mechanism rests on one fact: the agent binds its feature branch
// MID-RUN, to the conversation the run is already on, and every later
// `file_*` write and `dev_delegate` re-reads that branch off the conversation
// file. Two properties have to hold for that to survive the issue's lifetime,
// and neither is observable from a stub:
//
//   1. The id is derived from the ISSUE, so a fresh dispatch on the issue's
//      third comment lands on the SAME conversation the first approval bound a
//      branch to. Key it on the note, the event, or the run and approval-2
//      would arrive on a conversation with no branch on it and allocate a
//      second feature number for the same issue.
//
//   2. Re-seeding is idempotent AGAINST THE BRANCH. The dispatcher seeds on
//      EVERY `gitlab.issue.noted`, which after approval-1 means seeding a
//      conversation that already carries `activeFeatureBranch`. A seed that
//      recreated the file from scratch would wipe it, and the next
//      `file_write` would fail with "no active feature branch" on an issue
//      whose branch demonstrably exists.
//
// So this drives the REAL conversation store against a real (sandboxed) data
// dir rather than a fake: property 2 lives entirely in the interaction between
// `saveConversationMessages` and `setConversationActiveFeatureBranch`, which a
// stub would assert nothing about.
//
//   npm run test:unit -- src/lib/integrations/services/gitlab/__tests__/pipeline.test.ts

test.describe("the per-issue ghost conversation", () => {
  test("the id is derived from the issue, and is stable across every note on it", async () => {
    const { pipelineConversationId } = await import("../triage/pipeline");

    expect(pipelineConversationId(42, 17)).toBe("c-gitlab-issue-42-17");
    // Stable: the same issue always resolves to the same conversation, which
    // is what carries the branch across the two approval gates.
    expect(pipelineConversationId(42, 17)).toBe(pipelineConversationId(42, 17));

    // …and distinct per issue AND per project. Two projects each with an issue
    // #17 must not share a branch.
    expect(pipelineConversationId(42, 18)).not.toBe(pipelineConversationId(42, 17));
    expect(pipelineConversationId(43, 17)).not.toBe(pipelineConversationId(42, 17));
  });

  test("the ghost seed creates the conversation, carrying the task and the agent", async () => {
    const { cleanup } = useTestDataDir("gitlab-pipeline-seed");
    try {
      const { pipelineConversationId, seedPipelineConversation } = await import("../triage/pipeline");
      const vfs = await import("@/os/vfs");

      const id = pipelineConversationId(42, 17);
      await seedPipelineConversation(id, "gitlab-issue-agent", "A human commented on GitLab issue #17.");

      const file = JSON.parse(await vfs.readText(`/Documents/Chats/${id}.json`)) as {
        id: string;
        agentId?: string;
        messages: { role: string; content: string }[];
      };
      expect(file.id).toBe(id);
      expect(file.agentId).toBe("gitlab-issue-agent");
      expect(file.messages).toHaveLength(1);
      expect(file.messages[0].role).toBe("user");
      expect(file.messages[0].content).toContain("A human commented on GitLab issue #17");
    } finally {
      await cleanup();
    }
  });

  test("re-seeding the same issue does not create a second conversation", async () => {
    const { cleanup } = useTestDataDir("gitlab-pipeline-idempotent");
    try {
      const { pipelineConversationId, seedPipelineConversation } = await import("../triage/pipeline");
      const vfs = await import("@/os/vfs");

      const id = pipelineConversationId(42, 17);
      await seedPipelineConversation(id, "gitlab-issue-agent", "first note");
      await seedPipelineConversation(id, "gitlab-issue-agent", "second note");
      await seedPipelineConversation(id, "gitlab-issue-agent", "third note");

      const chats = (await vfs.list("/Documents/Chats")).filter((e) => e.name.endsWith(".json"));
      expect(chats.map((e) => e.name)).toEqual([`${id}.json`]);
    } finally {
      await cleanup();
    }
  });

  // THE one that matters. Approval-1 binds a branch to this conversation
  // mid-run; every later comment on the issue re-seeds it before the resume
  // run. If the seed clobbered the metadata, approval-2 would run on a
  // conversation with no branch — it would either refuse every spec write or
  // allocate a SECOND feature number for the same issue.
  test("re-seeding preserves a feature branch bound by an earlier approval", async () => {
    const { cleanup } = useTestDataDir("gitlab-pipeline-branch-survives");
    try {
      const { pipelineConversationId, seedPipelineConversation } = await import("../triage/pipeline");
      const { setConversationActiveFeatureBranch } = await import("@/lib/assistant/conversation-store");
      const { getConversationActiveFeatureBranch } = await import("@/lib/agent/conversations-server");

      const id = pipelineConversationId(42, 17);

      // approval-1's dispatch, then the mid-run bind `gitlab_start_feature` does.
      await seedPipelineConversation(id, "gitlab-issue-agent", "approve the spec");
      await setConversationActiveFeatureBranch(id, "bos/007-card-reader-guard");
      expect(await getConversationActiveFeatureBranch(id)).toBe("bos/007-card-reader-guard");

      // …the agent's own reply comes back as a note (a no-op resume), and then
      // approval-2 arrives. Both re-seed.
      await seedPipelineConversation(id, "gitlab-issue-agent", "(the agent's own note)");
      await seedPipelineConversation(id, "gitlab-issue-agent", "approve the design");

      expect(
        await getConversationActiveFeatureBranch(id),
        "approval-2 must run on approval-1's branch",
      ).toBe("bos/007-card-reader-guard");
    } finally {
      await cleanup();
    }
  });
});
