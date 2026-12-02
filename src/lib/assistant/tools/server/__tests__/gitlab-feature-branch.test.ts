import "../../../../../../tests/services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../../../../../../tests/services/_test-env";
import * as vfs from "@/os/vfs";
import { SpecFS } from "@/os/fs/spec-fs";
import { specsRoot } from "@/os/specs-dir";
import type { ToolContext } from "../../../tools";

// T033 — `gitlab_start_feature`, the server tool R8 turns on.
//
// ════════════════════════════════════════════════════════════════════════════
// THE LINCHPIN (ADR-14), and why it is tested through a REAL file_write
// ════════════════════════════════════════════════════════════════════════════
//
// R8's entire mechanism is one claim: a feature branch bound to a conversation
// WHILE the agent is already running on that conversation is picked up by the
// agent's NEXT spec write. That is true only because
// `getConversationActiveFeatureBranch` is an UNCACHED `vfs.readText` of the
// conversation file and `file_*` resolves it per call through
// `withFeatureScope({ conversationId })` — there is no run-scoped snapshot.
//
// The day someone memoises that read "for performance", every R8 approval run
// breaks in the same way: `gitlab_start_feature` reports a branch, and the
// `file_write` that follows it in the same run fails with "No active feature
// context", on an issue whose branch demonstrably exists. Nothing else in the
// suite would catch it — the tool's own return value would still be right.
//
// So the linchpin test drives the REAL pair: a real conversation file, a real
// `SpecFS` mounted at `/Specs/user-specs`, the real `file_write` tool, and the
// same `ctx` object for both calls. It asserts the write is REFUSED before the
// tool runs and SUCCEEDS after it — which can only happen if the branch was
// re-read between the two.
//
//   npm run test:unit -- src/lib/assistant/tools/server/__tests__/gitlab-feature-branch.test.ts

const AGENT_ID = "gitlab-issue-agent";
const PROJECT = "integrations";

/** A sandboxed data dir with spec-store SEEDING TURNED OFF.
 *
 *  `ensureStores()` copies `<cwd>/specs/<store>` into any fresh spec root
 *  (`migrateLegacyStore`, a non-destructive legacy relocation), so a plain
 *  `useTestDataDir` would import THIS REPO's real `user-specs` — including its
 *  own `integrations` project — into the fixture, and the feature numbers
 *  asserted below would be whatever the checkout happens to hold that week.
 *  `BOS_SPECS_SEED=0` is the switch preview servers already use for the same
 *  reason (their spec root is a set of branch worktrees that a seed would
 *  pollute), so the store under test is exactly the one laid out here. */
// Deliberately NOT named `use…`: it mutates `process.env`, and a `use`-prefixed
// function is read by the React Compiler lint as a hook, where that is an error.
// `cleanup` returns useTestDataDir's removal, which is ASYNC: dropping it left
// every sandbox behind for the run's teardown check to find.
function specStoreSandbox(label: string): { cleanup: () => Promise<void> } {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- a test fixture, not a hook
  const { cleanup } = useTestDataDir(label);
  const previousSeed = process.env.BOS_SPECS_SEED;
  process.env.BOS_SPECS_SEED = "0";
  return {
    cleanup: () => {
      if (previousSeed === undefined) delete process.env.BOS_SPECS_SEED;
      else process.env.BOS_SPECS_SEED = previousSeed;
      return cleanup();
    },
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A `user-specs` store with one Project and the feature dirs given, laid out
 *  the way a real store is: a git repo, a `spec-store.json`, a `project.json`,
 *  and one `spec.md` per feature (what makes a directory a feature leaf). */
function layOutStore(features: string[]): string {
  const root = specsRoot();
  const store = join(root, "user-specs");
  mkdirSync(join(store, PROJECT), { recursive: true });
  writeFileSync(
    join(store, "spec-store.json"),
    JSON.stringify({ label: "User specs", owner: "user", writable: true, requiresPromote: false }, null, 2),
  );
  writeFileSync(
    join(store, PROJECT, "project.json"),
    JSON.stringify({ label: "Integrations" }, null, 2),
  );
  for (const id of features) {
    mkdirSync(join(store, PROJECT, id), { recursive: true });
    writeFileSync(join(store, PROJECT, id, "spec.md"), `# ${id}\n`);
  }
  git(store, ["init", "-q"]);
  git(store, ["add", "-A"]);
  git(store, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "store"]);
  return store;
}

/** Mount a real SpecFS over the sandboxed store.
 *
 *  Order matters: the first VFS call in a worker latches the PRODUCTION mount
 *  registration, so it has to fire before ours or it would overwrite it and
 *  the test would silently run against the real spec root (the same rule
 *  `tests/assistant/file-tools/_contract.ts` documents). */
async function mountStore(storeRoot: string): Promise<void> {
  await vfs.list("/");
  vfs.registerMount(
    "/Specs/user-specs",
    new SpecFS(storeRoot, "user-specs", join(specsRoot(), ".worktrees"), true),
  );
}

function ctxFor(conversationId: string): ToolContext {
  return {
    signal: new AbortController().signal,
    conversationId,
    agentId: AGENT_ID,
    onEvent: () => {},
    elicit: async () => "",
    runId: "run-gitlab-r8",
  };
}

/** Call the tool the way the loop does, and parse its JSON result. A tool
 *  failure comes back as an in-band `Error: …` string (serverTool's contract),
 *  never as a throw — so both outcomes are inspected here rather than caught. */
async function startFeature(
  ctx: ToolContext,
  args: { project: string; slug: string },
): Promise<{ ok: true; value: Record<string, string> } | { ok: false; error: string }> {
  const { gitlabFeatureBranchTools } = await import("../gitlab-feature-branch");
  const tool = gitlabFeatureBranchTools().gitlab_start_feature;
  // 071: the tool cuts its branch through startFeatureBranch, like the chat
  // card — which, with no Supervisor, checks the branch out in THIS checkout.
  // An unreachable Supervisor for the call makes cutting it the Supervisor's
  // job (refused, by design), so a test never switches the repository it runs
  // in. Only for the call: the file_writes around it run standalone.
  const previousSupervisor = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";
  let out: Awaited<ReturnType<NonNullable<typeof tool.execute>>>;
  try {
    out = await tool.execute!(args, ctx);
  } finally {
    if (previousSupervisor === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = previousSupervisor;
  }
  const text = typeof out === "string" ? out : out.text;
  if (text.startsWith("Error: ")) return { ok: false, error: text };
  return { ok: true, value: JSON.parse(text) as Record<string, string> };
}

/** Create the ghost conversation the dispatcher would have seeded, with NO
 *  branch on it — the mid-run starting state. */
async function seedConversation(conversationId: string): Promise<void> {
  const { saveConversationMessages } = await import("@/lib/assistant/conversation-store");
  await saveConversationMessages(conversationId, AGENT_ID, [
    { id: "m-1", role: "user", content: "A human commented: approved, go ahead." },
  ]);
}

async function boundBranch(conversationId: string): Promise<string | undefined> {
  const { getConversationActiveFeatureBranch } = await import("@/lib/agent/conversations-server");
  return getConversationActiveFeatureBranch(conversationId);
}

test.describe("gitlab_start_feature", () => {
  test("is a SERVER tool, so it survives the headless gate the dispatcher runs under", async () => {
    // The agent runs headless; `headlessGate` filters `allow` to server tools.
    // A frontend tool here would vanish exactly where R8 needs it — which is
    // the whole reason this exists instead of `dev_branch_request`.
    const { gitlabFeatureBranchTools } = await import("../gitlab-feature-branch");
    expect(gitlabFeatureBranchTools().gitlab_start_feature.execution).toBe("server");
  });

  test("is registered in the tool registry under its own name", async () => {
    const { assistantTools } = await import("../../../registry");
    expect(assistantTools().gitlab_start_feature, "gitlab_start_feature is in the registry").toBeTruthy();
  });

  test("computes the ORDINARY bos/<NNN>-<slug> — next number in the project, never self-heal naming", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-naming");
    try {
      layOutStore(["001-webhook-intake", "002-gitlab-integration"]);
      const conversationId = "c-gitlab-issue-42-17";
      await seedConversation(conversationId);

      const res = await startFeature(ctxFor(conversationId), { project: PROJECT, slug: "log-viewer-filter" });
      expect(res.ok, `expected success, got: ${res.ok ? "" : res.error}`).toBe(true);
      if (!res.ok) return;

      expect(res.value.branch).toBe("bos/003-log-viewer-filter");
      expect(res.value.featureId).toBe("003-log-viewer-filter");
      expect(res.value.featurePath).toBe("/Specs/user-specs/integrations/003-log-viewer-filter");
      expect(res.value.store).toBe("user-specs");

      // SC-009's explicit prohibition: this must never look like a self-heal
      // branch (`bos/self-heal-<caseId>`), whose naming is a separate, later
      // alignment (FR-023).
      expect(res.value.branch).not.toContain("self-heal");
      expect(res.value.branch).toMatch(/^bos\/\d{3}-[a-z0-9-]+$/);

      // Bound to the run's OWN conversation — not elicited, not recorded
      // somewhere the run cannot see.
      expect(await boundBranch(conversationId)).toBe("bos/003-log-viewer-filter");
    } finally {
      vfs.unregisterMount("/Specs/user-specs");
      await cleanup();
    }
  });

  test("an empty project starts at 001", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-empty");
    try {
      layOutStore([]);
      const conversationId = "c-gitlab-issue-42-18";
      await seedConversation(conversationId);

      const res = await startFeature(ctxFor(conversationId), { project: PROJECT, slug: "first-feature" });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.branch).toBe("bos/001-first-feature");
    } finally {
      await cleanup();
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // THE LINCHPIN
  // ════════════════════════════════════════════════════════════════════════
  test("a MID-RUN bind is visible to the very next file_write on the same conversation (ADR-14)", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-midrun");
    try {
      const storeRoot = layOutStore(["001-webhook-intake"]);
      await mountStore(storeRoot);

      const conversationId = "c-gitlab-issue-42-19";
      await seedConversation(conversationId);
      // The starting state R8 actually faces: the conversation EXISTS (the
      // dispatcher ghost-seeded it) and carries NO branch, because the
      // dispatcher cannot tell an approval from feedback.
      expect(await boundBranch(conversationId)).toBeUndefined();

      const { fileTools } = await import("../files");
      const file_write = fileTools().file_write;
      const ctx = ctxFor(conversationId);
      const specPath = "/Specs/user-specs/integrations/002-log-viewer-filter/spec.md";

      // BEFORE: the same write, from the same ctx, is refused — there is no
      // branch to route it to. (If this ever passes, the test below proves
      // nothing, so it is asserted rather than assumed.)
      const before = await file_write.execute!({ path: specPath, content: "# nope\n" }, ctx);
      expect(typeof before === "string" ? before : before.text).toMatch(/^Error: /);

      // The agent judges the note an approval and calls the tool — MID-RUN,
      // on the conversation it is already running on.
      const res = await startFeature(ctx, { project: PROJECT, slug: "log-viewer-filter" });
      expect(res.ok, `expected success, got: ${res.ok ? "" : res.error}`).toBe(true);
      if (!res.ok) return;
      expect(res.value.branch).toBe("bos/002-log-viewer-filter");

      // AFTER: the identical call, the identical ctx, no re-rooting and no new
      // run — and it lands. Only an uncached per-call branch read can do this.
      const after = await file_write.execute!({ path: specPath, content: "# Log viewer filter\n" }, ctx);
      expect(
        typeof after === "string" ? after : after.text,
        "the write after the mid-run bind must succeed",
      ).not.toMatch(/^Error: /);

      // …and it landed on the BRANCH's worktree, not on the store's base.
      const { encodeBranchDir } = await import("@/lib/specs/feature-id");
      const branchRoot = join(specsRoot(), ".worktrees", encodeBranchDir(res.value.branch));
      const onBranch = join(branchRoot, PROJECT, "002-log-viewer-filter", "spec.md");
      expect(existsSync(onBranch), `expected ${onBranch} to exist`).toBe(true);
      expect(readFileSync(onBranch, "utf8")).toContain("Log viewer filter");
      expect(
        existsSync(join(storeRoot, PROJECT, "002-log-viewer-filter", "spec.md")),
        "the approved artifacts belong to the branch, never to base",
      ).toBe(false);
    } finally {
      vfs.unregisterMount("/Specs/user-specs");
      await cleanup();
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // Idempotency — the SAME issue must never burn a second feature number
  // ════════════════════════════════════════════════════════════════════════
  test("re-approval of the same issue reuses the already-bound branch (no second NNN)", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-idempotent");
    try {
      layOutStore(["001-webhook-intake"]);
      const conversationId = "c-gitlab-issue-42-20";
      await seedConversation(conversationId);
      const ctx = ctxFor(conversationId);

      const first = await startFeature(ctx, { project: PROJECT, slug: "log-viewer-filter" });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.value.branch).toBe("bos/002-log-viewer-filter");

      // The user gives feedback, the agent revises, the user approves again —
      // a second `gitlab_start_feature` on the SAME issue's conversation. One
      // issue is one feature; a second number here would strand the first
      // branch's artifacts and confuse the board.
      const second = await startFeature(ctx, { project: PROJECT, slug: "log-viewer-filter" });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.value.branch).toBe("bos/002-log-viewer-filter");
      expect(second.value.featurePath).toBe(first.value.featurePath);

      // Even when the agent re-derives a DIFFERENT slug from a revised title,
      // the bound branch is what it gets back — the branch already carries
      // artifacts, and renaming it mid-flight would orphan them.
      const renamed = await startFeature(ctx, { project: PROJECT, slug: "log-viewer-search" });
      expect(renamed.ok).toBe(true);
      if (renamed.ok) expect(renamed.value.branch).toBe("bos/002-log-viewer-filter");

      expect(await boundBranch(conversationId)).toBe("bos/002-log-viewer-filter");
    } finally {
      await cleanup();
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // Write-time re-check-and-bump (Risk 11)
  // ════════════════════════════════════════════════════════════════════════
  test("a feature dir that appeared since the last allocation bumps the next NNN", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-collision");
    try {
      const storeRoot = layOutStore(["001-webhook-intake"]);

      await seedConversation("c-gitlab-issue-42-21");
      const first = await startFeature(ctxFor("c-gitlab-issue-42-21"), { project: PROJECT, slug: "alpha" });
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.value.branch).toBe("bos/002-alpha");

      // The other approval's first spec write lands, materialising its feature
      // dir. The number is read from the PROJECT at invocation — not cached,
      // and not pre-guessed by the agent — so the next issue must move past it.
      mkdirSync(join(storeRoot, PROJECT, "002-alpha"), { recursive: true });
      writeFileSync(join(storeRoot, PROJECT, "002-alpha", "spec.md"), "# alpha\n");

      await seedConversation("c-gitlab-issue-42-22");
      const second = await startFeature(ctxFor("c-gitlab-issue-42-22"), { project: PROJECT, slug: "beta" });
      expect(second.ok).toBe(true);
      if (second.ok) expect(second.value.branch).toBe("bos/003-beta");
    } finally {
      await cleanup();
    }
  });

  test("a numbered directory with no spec.md still claims its number", async () => {
    // A concurrently approved issue that has begun writing but has not yet
    // produced the leaf marker is exactly the collision this must not walk
    // into: counting only finished feature LEAVES would hand out its number
    // a second time.
    const { cleanup } = specStoreSandbox("gitlab-start-feature-halfwritten");
    try {
      const storeRoot = layOutStore(["001-webhook-intake"]);
      mkdirSync(join(storeRoot, PROJECT, "002-half-written"), { recursive: true });

      await seedConversation("c-gitlab-issue-42-23");
      const res = await startFeature(ctxFor("c-gitlab-issue-42-23"), { project: PROJECT, slug: "gamma" });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.value.branch).toBe("bos/003-gamma");
    } finally {
      await cleanup();
    }
  });

  // ════════════════════════════════════════════════════════════════════════
  // Refusals — an invalid name must never be bound
  // ════════════════════════════════════════════════════════════════════════
  test("an invalid slug is an ERROR and binds nothing", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-badslug");
    try {
      layOutStore([]);
      const conversationId = "c-gitlab-issue-42-24";
      await seedConversation(conversationId);

      // Five segments once the NNN is prepended — `isValidFeatureBranch` caps a
      // branch at four, so this composes to a name no worktree could be made
      // for. The agent is told, and re-derives a shorter slug.
      const tooLong = await startFeature(ctxFor(conversationId), {
        project: PROJECT,
        slug: "a-far-too-long-slug-name",
      });
      expect(tooLong.ok).toBe(false);
      if (!tooLong.ok) expect(tooLong.error).toMatch(/slug|branch/i);

      for (const slug of ["", "   ", "Not Kebab", "with/slash", "../escape"]) {
        const res = await startFeature(ctxFor(conversationId), { project: PROJECT, slug });
        expect(res.ok, `slug ${JSON.stringify(slug)} must be refused`).toBe(false);
      }

      // The whole point of refusing: no ref, no number, nothing to clean up.
      expect(await boundBranch(conversationId)).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("an unknown project is an ERROR and binds nothing", async () => {
    const { cleanup } = specStoreSandbox("gitlab-start-feature-badproject");
    try {
      layOutStore([]);
      const conversationId = "c-gitlab-issue-42-25";
      await seedConversation(conversationId);

      const res = await startFeature(ctxFor(conversationId), { project: "no-such-project", slug: "whatever" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("no-such-project");
      expect(await boundBranch(conversationId)).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("without a conversation there is nothing to bind to, and the tool says so", async () => {
    // A branch bound to "" would be invisible to every later `file_*` call —
    // the tool would report success and the run would then fail to write.
    const { cleanup } = specStoreSandbox("gitlab-start-feature-noconv");
    try {
      layOutStore([]);
      const res = await startFeature(ctxFor(""), { project: PROJECT, slug: "orphan" });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/conversation/i);
    } finally {
      await cleanup();
    }
  });
});
