// The gitlab-issue-triage skill became a ROUTER + per-stage references. That is
// only an improvement if the agent can actually OPEN a reference mid-run.
//
// The failure mode this guards is silent and total: a SKILL.md that says
// "read references/bug-verifying.md before acting" is, to an agent whose gate
// has no skill_read_file, an instruction to read a file it cannot name a tool
// for. It does not error — it improvises the stage from the router's one-line
// summary, and the depth we just wrote is never read by anything. The same
// shape already bit this repo once: ui-mockup-location.test.ts records a rule
// that lived only in a reference file and was never read, because "a reference
// file is only read on an explicit skill_read_file".
//
// So this drives the REAL path, not a hand-copy: BOS's own seed reconciliation
// into an isolated data dir, then the actual skill_load / skill_read_file tool
// objects from the registry, then the actual gate the headless runner computes
// for the gitlab-issue-agent.
//
//   npm run test:unit -- tests/agent/gitlab-triage-skill-references.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "fs";
import { useTestDataDir } from "../services/_test-env";

const SKILL_DIR = "seed/skills/gitlab-issue-triage";
const SKILL_ID = "gitlab-issue-triage";
const AGENT_ID = "gitlab-issue-agent";

/** Every reference the skill actually ships, from disk — so adding one to the
 *  seed extends this test rather than quietly escaping it. */
function shippedReferences(): string[] {
  return readdirSync(`${SKILL_DIR}/references`).filter((f) => f.endsWith(".md")).sort();
}

test("the seeded skill exposes every reference to skill_load / skill_read_file", async () => {
  const { cleanup } = useTestDataDir("gitlab-triage-references");
  try {
    const { skillsTools } = await import("../../src/lib/assistant/tools/server/skills");
    const tools = skillsTools();
    const ctx = {} as Parameters<NonNullable<typeof tools.skill_load.execute>>[1];

    // skill_load triggers BOS's own seed/skills reconciliation into the
    // sandboxed data dir, and appends the "Bundled files" index the router
    // depends on for discovery.
    const loaded = await tools.skill_load.execute!({ skill: SKILL_ID }, ctx);
    const loadedText = typeof loaded === "string" ? loaded : loaded.text;

    expect(loadedText, "the skill seeded and loaded").toContain("STEP 0 — ORIENT");
    expect(loadedText, "skill_load advertises the bundled files").toContain("skill_read_file");

    for (const ref of shippedReferences()) {
      expect(loadedText, `skill_load lists references/${ref}`).toContain(`references/${ref}`);

      // The load-bearing call: the agent opening the reference mid-run.
      const read = await tools.skill_read_file.execute!(
        { skill: SKILL_ID, path: `references/${ref}` },
        ctx,
      );
      const body = typeof read === "string" ? read : read.text;
      expect(body, `references/${ref} is readable through skill_read_file`).not.toMatch(/^Error: /);
      expect(body.trim().length, `references/${ref} came back non-empty`).toBeGreaterThan(200);
      // Content identity, not just "some bytes": the seeded copy is the file we wrote.
      expect(body.trim()).toBe(readFileSync(`${SKILL_DIR}/references/${ref}`, "utf8").trim());
    }
  } finally {
    await cleanup();
  }
});

test("the gitlab-issue-agent's gate exposes skill_read_file, headless included", async () => {
  const { cleanup } = useTestDataDir("gitlab-triage-gate");
  try {
    const { getAgent } = await import("../../src/lib/agent/subagents/store");
    const { gateFor } = await import("../../src/lib/assistant/gate");
    const { headlessGate } = await import("../../src/lib/agent/subagents/ephemeral-tools");
    const { skillsTools } = await import("../../src/lib/assistant/tools/server/skills");

    const agent = await getAgent(AGENT_ID);
    expect(agent, `${AGENT_ID} seeded`).toBeTruthy();

    const gate = await gateFor(AGENT_ID);
    for (const id of ["skill_load", "skill_read_file"]) {
      expect(gate.allow.has(id), `${AGENT_ID} is allow-listed for ${id}`).toBe(true);
    }

    // The triage handler dispatches this agent HEADLESS (no browser attached),
    // and headlessGate drops every tool without a server implementation. A
    // frontend-only skill reader would vanish exactly where it is needed.
    const tools = skillsTools();
    const headless = headlessGate(agent!, tools, gate);
    expect(headless.allow.has("skill_read_file"), "skill_read_file survives the headless gate").toBe(true);
    expect(tools.skill_read_file.execution, "because it is a server tool").toBe("server");
  } finally {
    await cleanup();
  }
});

test("the router points at every reference, and every reference is pointed at", () => {
  const router = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8");

  for (const ref of shippedReferences()) {
    expect(router, `SKILL.md routes to references/${ref}`).toContain(`references/${ref}`);
  }
  // A router that names a file the seed does not ship sends the agent to a
  // skill_read_file that errors, mid-stage.
  const named = [...router.matchAll(/references\/([a-z0-9-]+\.md)/g)].map((m) => m[1]);
  expect([...new Set(named)].sort(), "no dangling reference links").toEqual(shippedReferences());
});

// R7 — comment-driven re-entry. The router's resume branch was dead code until
// something could re-dispatch an already-open issue; `gitlab.issue.noted` now
// can, and `references/notes.md` is the file that decides what to do about it.
//
// The assertion that matters most is the SELF-TERMINATING one. The agent is
// re-dispatched for its OWN comments as well as a human's — the receiver cannot
// tell them apart — so "newest note is mine ⇒ post nothing" is the only thing
// standing between this feature and a comment loop that runs the model forever.
// If a future edit softens that sentence into "acknowledge briefly", nothing
// else in BOS will catch it.
test("the re-entry reference ships, is routed to, and carries the self-terminating branch", () => {
  const router = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8");

  expect(shippedReferences(), "notes.md is a shipped reference").toContain("notes.md");
  expect(router, "the router sends a note dispatch to it").toContain("references/notes.md");
  expect(router, "…and says what makes a dispatch a note dispatch").toMatch(/task says a human commented/i);

  const notes = readFileSync(`${SKILL_DIR}/references/notes.md`, "utf8");

  // Identity is the agent's to establish — it is the only party holding the
  // MCP token, and R4 keeps it out of the handler.
  expect(notes, "establish your own GitLab identity").toMatch(/own identity/i);
  expect(notes, "via the MCP server's token").toMatch(/MCP server who that token acts as|token acts as/i);
  expect(notes, "with a fallback when no whoami tool exists").toMatch(/get_current_user|whoami/i);

  // The branch that stops the loop.
  expect(notes, "own note ⇒ no comment, no label, stop").toMatch(/Post nothing\. Change no label\. Stop\./);
  expect(notes, "and explicitly not an acknowledgement").toMatch(/Do \*\*not\*\* "acknowledge" your own note/);
  expect(notes, "one reply per dispatch").toMatch(/One reply per dispatch/i);

  // Resume targets: both of the states a human comes back to.
  expect(notes, "Needs Input resumes").toContain("`Needs Input`");
  expect(notes, "Needs Review is revisable, not a hard stop").toContain("`Needs Review`");

  // Re-entry must not have widened the write authority.
  expect(notes, "the boundary still applies").toMatch(/never\*\* close the issue/i);
  expect(notes, "a human asking for it does not widen it").toMatch(/does not widen the boundary/i);
});

test("`Needs Review` is resumable on a new human comment, not a dead end", () => {
  const finalize = readFileSync(`${SKILL_DIR}/references/finalize.md`, "utf8");

  expect(finalize, "still terminal for the pipeline").toMatch(/terminal for the pipeline/i);
  expect(finalize, "but re-dispatchable on a reply").toContain("references/notes.md");
  // The one thing R7 must NOT have loosened.
  expect(finalize, "the agent still never closes the issue").toMatch(/never close the issue yourself/i);
});

test("the restructure kept the boundary and the single-active invariant", () => {
  const router = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8");
  const labels = readFileSync(`${SKILL_DIR}/references/status-labels.md`, "utf8");

  // The boundary is the one thing that must not be lost to a reorganisation —
  // it is the whole of this agent's write authority (spec Q2).
  expect(router, "never close").toMatch(/Never close the issue/);
  // R8 MOVED this boundary rather than weakening it. After an approval the
  // agent does write to a branch and does delegate an implementation, so
  // "never push, never commit" is no longer true and must not be asserted as
  // if it were. What replaced it is the line that actually bounds the agent
  // now: the branch it builds is promoted by the USER, and there is no tool in
  // the agent's gate that could promote it.
  expect(router, "never open an MR").toMatch(/Never open a merge request/i);
  expect(router, "and never promote or merge — the R8 boundary").toMatch(/Never promote and never merge/i);
  expect(router, "never edit title or description").toMatch(/Never edit the issue's title or description/);
  expect(router, "Needs Review is terminal for the agent").toContain("`Needs Review` is where you stop");
  expect(router, "widening is a change to the skill, not a mid-run call").toMatch(
    /not a judgement call you get to make mid-run/,
  );

  // The resume branch — what stops a redelivery producing two pipelines.
  expect(router, "resume branch").toContain("Resume from that stage");

  // The invariant, and the fact that it is the agent's to maintain.
  expect(labels, "single-active invariant").toMatch(/Exactly one status label is active at any moment/);
  expect(labels, "nothing enforces it").toMatch(/Nothing in BOS enforces this/);
  expect(labels, "the agent is also the repair").toMatch(/remove \*\*both\*\*/);

  // Loop awareness used to say comments never re-trigger anything. R7 made
  // that false, and a skill that still believed it would keep chatting at the
  // issue with no idea it was paying a dispatch per comment.
  expect(labels, "comments DO re-dispatch now").toMatch(/does\*\* re-dispatch you for them/);
  expect(labels, "label changes still do not").toMatch(/BOS ignores them/);
  expect(labels, "and it points at the file that terminates the chain").toContain("references/notes.md");
});

// ═══════════════════════════════════════════════════════════════════════════
// R8 (T036) — the two approval references, and the ONE tool choice that a
// headless run gets wrong by default
// ═══════════════════════════════════════════════════════════════════════════
//
// The `ui_preview_*` assertion below is the sharpest thing in this file, and
// it is easy to mistake for pedantry. FR-025 originally described the mockup
// as produced "via the UI preview tooling". Those tools are FRONTEND-execution
// — they drive a live A2UI surface in an open UI Preview window — and
// `headlessGate` strips every non-server tool from a headless run. The GitLab
// agent is dispatched headless, with no browser and no window, and
// `awaitFrontendResult` is hard-wired to `{kind:"timeout"}` there.
//
// So a reference that told the agent to call `ui_preview_generate` would send
// it to a tool it cannot see, mid-pipeline, at the `Mockup` stage. It would
// improvise — and the artifact Build Studio actually renders (`mockup.html` in
// the spec directory) would never be written. The mockup MUST be a `file_write`
// (design ADR-16), and nothing but this test enforces that.

test("R8: the router's human-waiting states route to the two approval references", () => {
  const router = readFileSync(`${SKILL_DIR}/SKILL.md`, "utf8");

  expect(shippedReferences(), "approve-spec.md ships").toContain("approve-spec.md");
  expect(shippedReferences(), "approve-design.md ships").toContain("approve-design.md");
  expect(router, "approval-1 is routed").toContain("references/approve-spec.md");
  expect(router, "approval-2 is routed").toContain("references/approve-design.md");
  // The gate that did not exist before R8, and the one whose meaning changed.
  expect(router, "Design Complete is a state the router knows").toContain("Design Complete");
});

test("R8: approve-spec.md is approval-1 — branch, real spec, mockup as a FILE, no dev_delegate", () => {
  const ref = readFileSync(`${SKILL_DIR}/references/approve-spec.md`, "utf8");

  // The judgement comes first: this file is only entered on an APPROVAL.
  expect(ref, "approval-vs-feedback (FR-027)").toMatch(/approval/i);
  expect(ref, "…and feedback routes back, without a branch").toMatch(/feedback/i);
  expect(ref, "no branch on feedback").toMatch(/do not create a branch|no branch/i);

  // The branch comes from the tool, never from a guessed name.
  expect(ref, "the branch-creation tool is named").toContain("gitlab_start_feature");
  // `dev_branch_request` may appear, but ONLY as a prohibition. It is a
  // frontend elicitation: a headless run has no browser to answer the card, so
  // an agent sent to it blocks until the tool times out. Saying "do not look
  // for it" is worth more than silence — the pre-R8 task pointed the agent at
  // it, so the habit is already in the model's reach.
  for (const line of ref.split("\n").filter((l) => l.includes("dev_branch_request"))) {
    expect(line, `dev_branch_request is only ruled out, never prescribed: ${line}`).toMatch(
      /does \*\*not\*\* call|does not call|do not (look for|call|use) it/i,
    );
  }

  // The method, run headless — the same one Build Studio runs.
  expect(ref, "loads spec-kit · BOS's driver").toContain("speckit-bos-flavor");
  expect(ref, "writes the real spec").toContain("spec.md");

  // ADR-16 — the mockup is a file, not a live surface.
  expect(ref, "mockup.html is written").toContain("mockup.html");
  expect(ref, "…with file_write").toContain("file_write");
  expect(ref, "NEVER the frontend UI-Preview tools — they do not survive headlessGate").not.toMatch(
    /ui_preview_/,
  );

  expect(ref, "design.md too").toContain("design.md");
  expect(ref, "the work-stage labels").toContain("Mockup");
  expect(ref, "the work-stage labels").toContain("Design");
  expect(ref, "FR-031 — the artifacts go back onto the issue").toMatch(/attach/i);
  expect(ref, "…naming the branch and the spec path").toMatch(/spec path/i);
  expect(ref, "and it ends at the second gate").toContain("Design Complete");

  // Approval-1 is DESIGN only. Implementing here would walk straight through
  // the user's second approval — the gate exists precisely so they can stop it
  // — so the reference must RULE OUT the delegation rather than merely omit it
  // (an omission leaves a capable agent free to "finish the job").
  expect(ref, "dev_delegate is explicitly ruled out at approval-1").toMatch(
    /Do not call `dev_delegate` here/,
  );
  expect(ref, "…and it says where implementation actually happens").toContain("references/approve-design.md");
  expect(ref, "the boundary").toMatch(/never promote or merge/i);
});

test("R8: approve-design.md is approval-2 — plan, tasks, dev_delegate, Needs Review", () => {
  const ref = readFileSync(`${SKILL_DIR}/references/approve-design.md`, "utf8");

  expect(ref, "approval-vs-feedback (FR-027)").toMatch(/approval/i);
  expect(ref, "reuses the branch approval-1 bound").toMatch(/already bound|reuse/i);
  expect(ref).toContain("plan.md");
  expect(ref).toContain("tasks.md");
  expect(ref, "the implementation is delegated").toContain("dev_delegate");
  expect(ref, "TDD is the scope contract").toMatch(/TDD/);
  expect(ref, "the plan's file list is the scope constraint").toMatch(/file list|scope/i);
  expect(ref).toContain("Plan");
  expect(ref).toContain("Tasks");
  expect(ref).toContain("Implementing");
  expect(ref, "FR-031 — the artifacts go back onto the issue").toMatch(/attach/i);
  expect(ref, "and it ends at the promotion gate").toContain("Needs Review");
  expect(ref, "which the agent never walks through itself").toMatch(/never promote or merge/i);
  expect(ref, "no live UI surface in a headless run").not.toMatch(/ui_preview_/);
});

test("R8: notes.md routes approval and feedback — on BrowserOS's verdict, not the agent's reading — and still self-terminates", () => {
  const notes = readFileSync(`${SKILL_DIR}/references/notes.md`, "utf8");

  // Who approves is decided in code (triage/approval.ts): the `/approve`
  // command from an Approver. The skill must not tell the agent to judge a
  // comment's wording as approval — that is how a stranger's "lgtm" started a
  // branch (tests/integrations/gitlab-triage-approval.test.ts).
  expect(notes, "approval advances").toMatch(/approval/i);
  expect(notes, "feedback revises and stays").toMatch(/feedback/i);
  expect(notes, "the verdict is BrowserOS's").toMatch(/You do not decide this/);
  expect(notes, "the command").toContain("`/approve`");
  expect(notes, "from an Approver").toMatch(/Approvers/);
  expect(notes, "no words list the agent would act on").not.toMatch(/"lgtm", "go ahead", "yes, proceed", "ship it"/);
  expect(notes, "and the agent states the verdict").toMatch(/State the verdict/);
  expect(notes, "never posts the command itself").toMatch(/Never write `\/approve` on a line of its own/);
  expect(notes, "approval-1 routes on").toContain("references/approve-spec.md");
  expect(notes, "approval-2 routes on").toContain("references/approve-design.md");
  expect(notes, "the new gate is a state it knows").toContain("Design Complete");
  expect(notes, "feedback must not burn a feature number").toMatch(/do not create a branch|no branch|do not try to create a branch/i);

  // R7's containment, unchanged. R8 widened what a resume MAY do; it must not
  // have widened when a resume happens at all.
  expect(notes, "own note ⇒ no comment, no label, stop").toMatch(/Post nothing\. Change no label\. Stop\./);
  expect(notes, "and explicitly not an acknowledgement").toMatch(/Do \*\*not\*\* "acknowledge" your own note/);
});

test("R8: status-labels.md carries the work stages and the reclassified gates", () => {
  const labels = readFileSync(`${SKILL_DIR}/references/status-labels.md`, "utf8");

  for (const stage of ["Mockup", "Design", "Plan", "Tasks", "Implementing"]) {
    expect(labels, `${stage} is documented`).toContain(stage);
  }
  expect(labels, "the second gate").toContain("Design Complete");
  // The reclassification. A skill that still read `Needs Review` as "I posted
  // my draft" would stop the pipeline at approval-1 and never build anything.
  expect(labels, "Needs Review now means implementation-complete").toMatch(/implementation/i);
  expect(labels, "…awaiting the user's promotion").toMatch(/promot/i);
  expect(labels, "the invariant is unchanged and still the agent's").toMatch(
    /Exactly one status label is active at any moment/,
  );
});

test("R8: finalize.md is the promotion gate, and the agent does not walk through it", () => {
  const finalize = readFileSync(`${SKILL_DIR}/references/finalize.md`, "utf8");

  expect(finalize, "Needs Review = implementation complete").toMatch(/implementation/i);
  expect(finalize, "FR-031 — the artifacts are attached to the issue").toMatch(/attach/i);
  expect(finalize, "promotion is the user's").toMatch(/never promote or merge/i);
  expect(finalize, "still re-dispatchable on a reply").toContain("references/notes.md");
});

test("R8: the agent's gate carries every tool the pipeline references, headless included", async () => {
  const { cleanup } = useTestDataDir("gitlab-triage-r8-gate");
  try {
    const { getAgent } = await import("../../src/lib/agent/subagents/store");
    const { gateFor } = await import("../../src/lib/assistant/gate");
    const { headlessGate } = await import("../../src/lib/agent/subagents/ephemeral-tools");
    const { assistantTools } = await import("../../src/lib/assistant/registry");

    const agent = await getAgent(AGENT_ID);
    expect(agent, `${AGENT_ID} seeded`).toBeTruthy();
    const gate = await gateFor(AGENT_ID);

    // Every tool the R8 references tell the agent to call. A reference naming a
    // tool the gate does not carry is the silent failure this whole file exists
    // to prevent — the agent improvises instead of erroring.
    const required = [
      "gitlab_start_feature",
      "dev_delegate",
      "file_write",
      "file_read",
      "file_list",
      "skill_load",
      "skill_read_file",
      "mcp_tool_call",
      "speckit_script",
    ];
    for (const id of required) {
      expect(gate.allow.has(id), `${AGENT_ID} is allow-listed for ${id}`).toBe(true);
    }

    // …and every one of them SURVIVES the headless gate, because the dispatcher
    // runs this agent with no browser attached. `headlessGate` keeps server
    // tools only, so this is also the assertion that none of them is a frontend
    // tool that would vanish exactly where R8 needs it.
    const tools = assistantTools();
    const headless = headlessGate(agent!, tools, gate);
    for (const id of required) {
      expect(tools[id]?.execution, `${id} is a server tool`).toBe("server");
      expect(headless.allow.has(id), `${id} survives the headless gate`).toBe(true);
    }

    // The mirror image (ADR-16): the UI-Preview tools are frontend, so they do
    // NOT survive — which is why the mockup is a file_write.
    for (const id of ["ui_preview_generate", "ui_preview_patch"]) {
      expect(headless.allow.has(id), `${id} must NOT be reachable headless`).toBe(false);
    }

    // What the agent runs headless (§3.12): the spec-kit METHOD — which brings
    // its driver skill (073: a method's skills are not listed one by one) —
    // and two library skills.
    const skills = (agent as { skills?: string[] }).skills ?? [];
    // BOS's flavor, named as such (091): an agent has no home, so a bare
    // "spec-kit" is taken as written — vanilla, whose skills run upstream's bash
    // scripts in a repository and know nothing of BOS's stores.
    const { resolveRunSkill } = await import("../../src/lib/agent/skills/run-skills");
    const driver = await resolveRunSkill("speckit-bos-flavor", { agentId: AGENT_ID });
    expect(driver && "skill" in driver ? driver.method : driver, "the run reaches spec-kit · BOS's driver").toBe("spec-kit-bos");
    expect(skills, "the mockup craft").toContain("ui-designer-craft");
    expect(skills, "and the triage skill itself").toContain(SKILL_ID);
  } finally {
    await cleanup();
  }
});
