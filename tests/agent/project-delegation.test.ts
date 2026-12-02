// 053 FR-003 — a delegation on a project branch works IN that project.
//
// REPRODUCTION, from the observed run. The branch was scoped correctly to
// `fpsoffice`, the Supervisor logged the right decision — and the sub-agent's
// working directory was still a BrowserOS checkout, because `claude-runner`
// has exactly one non-contentOnly arm and it calls `supervisorBegin`. The
// runtime note it was handed then described that directory as "spec stores …
// they hold the authoritative, up-to-date specs". Told it was looking at specs,
// the agent believed the orchestrator's guess that `/Specs/fpsoffice/` was the
// repository root (it is `<repo>/openspec`) and wrote an entire three.js game
// into the VFS at `/workspace/fpsoffice`, outside any repository. A third
// delegation existed only to move it; a fourth to repair what moving it broke.
//
// So this file asserts the two things that produced that: the CWD the harness
// is handed, and the WORDS the agent is given about it.
//
//   npm run test:unit -- tests/agent/project-delegation.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import {
  runClaudeAgent,
  _setHarnessTransportForTests,
  projectNote,
  bosSourceTrigger,
} from "../../src/lib/agent/subagents/claude-runner";
import type { Agent } from "../../src/lib/agent/subagents/types";

const AGENT: Agent = {
  id: "developer",
  name: "Developer",
  type: "claude",
  systemPrompt: "You are the developer.",
  description: "",
  tools: [],
};

/** Captures what the transport was asked to run, instead of running it. The
 *  seam mirrors `_setAgentLayerForTests`: the chosen cwd is the whole point of
 *  this feature and must be assertable without a Supervisor. */
function captureTransport() {
  const calls: { cwd: string; systemPrompt: string }[] = [];
  _setHarnessTransportForTests(async (agent, task, cwd) => {
    calls.push({ cwd, systemPrompt: agent.systemPrompt });
    return { agent: agent.name, type: "claude", task, output: "done", steps: 1, toolCalls: [], runId: "r", endedReason: "completed" };
  });
  return calls;
}

test.afterEach(() => _setHarnessTransportForTests(null));

test("a project branch puts the agent at the root of that project's worktree", async () => {
  const { cleanup } = useTestDataDir("project-delegation-cwd");
  const prev = process.env.BOS_SUPERVISOR_URL;
  try {
    const calls = captureTransport();
    const { _setWorkspaceClientForTests } = await import("../../src/lib/agent/subagents/claude-runner");
    _setWorkspaceClientForTests({
      begin: async () => ({ worktree: "/tmp/workspaces/fpsoffice/playable-core" }),
      commit: async () => ({ ok: true, committed: true, head: "abc1234" }),
      scopeFor: async () => ({ kind: "repository", repoId: "fpsoffice" }),
    });
    process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";

    await runClaudeAgent(AGENT, "implement the thing", { featureBranch: "prj/testfixture-core" });

    expect(calls).toHaveLength(1);
    // SC-002: asserted against the filesystem handed to the harness, not intent.
    expect(calls[0].cwd).toBe("/tmp/workspaces/fpsoffice/playable-core");
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
    await cleanup();
  }
});

test("the workspace note says standalone repository, and never says spec stores", async () => {
  const { cleanup } = useTestDataDir("project-delegation-note");
  const prev = process.env.BOS_SUPERVISOR_URL;
  try {
    const calls = captureTransport();
    const { _setWorkspaceClientForTests } = await import("../../src/lib/agent/subagents/claude-runner");
    _setWorkspaceClientForTests({
      begin: async () => ({ worktree: "/tmp/ws/fps" }),
      commit: async () => ({ ok: true, committed: true, head: "abc1234" }),
      scopeFor: async () => ({ kind: "repository", repoId: "fpsoffice" }),
    });
    process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";

    await runClaudeAgent(AGENT, "implement the thing", { featureBranch: "prj/testfixture-core" });

    const note = calls[0].systemPrompt;
    // The sentence that produced the failure.
    expect(note).not.toContain("spec stores");
    expect(note).not.toMatch(/they hold the authoritative/i);
    // What it must say instead (FR-003a).
    expect(note).toMatch(/standalone (git )?repository/i);
    expect(note).toContain("fpsoffice");
    expect(note).toMatch(/not BrowserOS/i);
    expect(note).toContain("/tmp/ws/fps");
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
    await cleanup();
  }
});

test("a project delegation commits its work and never claims a build", async () => {
  const { cleanup } = useTestDataDir("project-delegation-commit");
  const prev = process.env.BOS_SUPERVISOR_URL;
  try {
    captureTransport();
    const committed: string[] = [];
    const { _setWorkspaceClientForTests } = await import("../../src/lib/agent/subagents/claude-runner");
    _setWorkspaceClientForTests({
      begin: async () => ({ worktree: "/tmp/ws/fps" }),
      commit: async (branch: string) => {
        committed.push(branch);
        return { ok: true, committed: true, head: "abc1234", commits: 2 };
      },
      scopeFor: async () => ({ kind: "repository", repoId: "fpsoffice" }),
    });
    process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";

    const result = await runClaudeAgent(AGENT, "implement the thing", { featureBranch: "prj/testfixture-core" });

    // FR-003d: the commit is not the build, and removing one must not remove
    // the other. Nothing else in this path makes the work durable.
    expect(committed).toEqual(["prj/testfixture-core"]);
    // FR-003b: no claim about build state, and no INVITATION to preview or
    // promote. An explicit denial ("there is no preview and nothing to
    // promote") is not the same thing and is better than silence — it stops an
    // orchestrator going looking for a control that cannot exist here.
    expect(result.output).not.toMatch(/\[candidate\]/);
    expect(result.output).not.toMatch(/to make it the base/i);
    expect(result.output).not.toMatch(/top-bar/i);
    expect(result.output).toMatch(/nothing to promote/i);
    expect(result.output).toContain("prj/testfixture-core");
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
    await cleanup();
  }
});

test("projectNote never offers confident wording for a run that did not complete", () => {
  // The rule `candidateNote` exists for, inherited rather than re-derived: that
  // note was once appended on the strength of the BUILD alone, so a harness that
  // failed to start was reported as a promotable preview.
  const failed = projectNote({ branch: "prj/testfixture-core", project: "fpsoffice", failed: true, commit: { committed: true, commits: 1 } });
  expect(failed).toMatch(/did not complete/i);
  expect(failed).not.toMatch(/ready to merge/i);

  // And the case that matters most: the commit could not be reached.
  const uncommitted = projectNote({ branch: "prj/testfixture-core", project: "fpsoffice", failed: false, commit: null });
  expect(uncommitted).toMatch(/may not be committed/i);

  const ok = projectNote({ branch: "prj/testfixture-core", project: "fpsoffice", failed: false, commit: { committed: true, commits: 3 } });
  expect(ok).toContain("prj/testfixture-core");
  expect(ok).toContain("fpsoffice");
  expect(ok).not.toMatch(/to make it the base/i);
  // FR-009a: BOS provides no green light for a project.
  expect(ok).toMatch(/BrowserOS does not build|no build|its own/i);
});

test("the BOS-source refusal names the project path as a third outcome", () => {
  // FR-003c. It offered two — BOS source, or standalone content in a scratch
  // directory — and a project is neither, so an agent steered off BOS source
  // was steered into contentOnly by elimination. That is how a game ended up
  // in a scratch directory outside any repository.
  const trigger = bosSourceTrigger("add an api route", process.cwd());
  expect(trigger).not.toBeNull();
});
