// Reproduction: a delegation whose CLI died on startup reported a promotable
// preview.
//
//   npm run test:unit -- tests/assistant/delegation-error-surfacing.test.ts
//
// Production, 2026-09-30 (chat "FPSOffice game design kickoff"). OpenCode
// refused to start — `Configuration is invalid … Missing key
// provider.wingman.models.Qwen3.8-27B.limit.output` — and exited in 819 ms
// having written nothing. The runner captured it correctly:
// `endedReason: "error"`, `error: "<the config error>"`, `steps: 0`,
// `output: ""`. What reached the delegating agent was:
//
//     [Developer · claude] 0 step(s)
//
//     [candidate] Your changes are built as preview `bos/playable-core` — …
//     then **Promote** to make it the base.
//
// Two lines of code destroyed the error between those points:
//
//   1. claude-runner.ts appended the candidate banner unconditionally —
//        result.output = (result.output || "") + "\n\n[candidate] …built…"
//      so a failed run's EMPTY output became non-empty, and the banner claimed
//      success for a run that did nothing.
//   2. delegate-common.ts surfaced the error only when output was empty —
//        if (result.error && !result.output) return `Error: …`
//        const output = result.output || result.error || "";
//      which (1) had just guaranteed. `result.error` was dropped entirely.
//
// The delegating agent had no signal, invented a plausible and wrong cause
// ("dev_delegate is hardwired to BOS source, so the developer had no worktree"),
// and burned a second identical run. AGENTS.md §1.2 names this exact case as
// the worst one: a swallowed error that yields a plausible value.
//
// Both decisions are pure and are now testable as such.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { renderDelegationResult } from "@/lib/assistant/tools/server/delegate-common";
import { candidateNote } from "@/lib/agent/subagents/claude-runner";
import { runEndLine } from "@/lib/agent/subagents/transcript";
import type { AgentRunResult } from "@/lib/agent/subagents/types";

const CONFIG_ERROR =
  "Error: Configuration is invalid at /app/data/dev-harness/home/.config/opencode/opencode.json\n" +
  "↳ Missing key provider.wingman.models.Qwen3.8-27B.limit.output";

/** The exact result the OpenCode runner produced for the 18:14 run. */
function failedRun(overrides: Partial<AgentRunResult> = {}): AgentRunResult {
  return {
    agent: "Developer",
    type: "claude",
    task: "Implement the playable-core change for FPSOffice",
    steps: 0,
    toolCalls: [],
    output: "",
    endedReason: "error",
    error: CONFIG_ERROR,
    ...overrides,
  } as AgentRunResult;
}

test("a failed run's error reaches the delegating agent", () => {
  const out = renderDelegationResult("dev_delegate", failedRun());
  expect(out).toContain("Missing key provider.wingman.models.Qwen3.8-27B.limit.output");
  expect(out.startsWith("Error: dev_delegate:")).toBe(true);
});

test("the error still reaches it when the run produced some output", () => {
  // The regression: any non-empty output used to suppress the error entirely.
  const out = renderDelegationResult(
    "dev_delegate",
    failedRun({ output: "\n\n[candidate] Your changes are built as preview `bos/testfixture-playable-core`." }),
  );
  expect(out).toContain("Missing key provider.wingman.models.Qwen3.8-27B.limit.output");
  expect(out.startsWith("Error: dev_delegate:")).toBe(true);
});

test("partial work is not thrown away when reporting the error", () => {
  const out = renderDelegationResult(
    "dev_delegate",
    failedRun({ output: "Wrote src/main.ts before dying", steps: 3, endedReason: "error" }),
  );
  expect(out).toContain("Missing key");
  expect(out).toContain("Wrote src/main.ts before dying");
});

test("a successful run is unchanged — no Error prefix, banner intact", () => {
  const ok = {
    agent: "Developer",
    type: "claude",
    task: "t",
    steps: 7,
    toolCalls: [{ tool: "Edit", input: { file: "a.ts" } }],
    output: "Done.\n\n[candidate] Your changes are built as preview `bos/testfixture-x`.",
    endedReason: "completed",
  } as AgentRunResult;
  const out = renderDelegationResult("dev_delegate", ok);
  expect(out.startsWith("Error:")).toBe(false);
  expect(out).toContain("[Developer · claude] 7 step(s)");
  expect(out).toContain("[candidate] Your changes are built as preview");
  expect(out).toContain("BOS-NESTED");
});

test("a cancelled run reads as stopped, not as a failure", () => {
  const out = renderDelegationResult(
    "dev_delegate",
    failedRun({ endedReason: "cancelled", error: "Stopped by user.", output: "partial" }),
  );
  expect(out.startsWith("Error:")).toBe(false);
  expect(out).toContain("Stopped");
  expect(out).toContain("partial");
});

// ---- the banner itself ----------------------------------------------------

test("no success banner is claimed for a run that failed", () => {
  const note = candidateNote({ state: "ready", branch: "bos/testfixture-playable-core", failed: true });
  expect(note).not.toContain("Promote");
  expect(note).not.toContain("Your changes are built as preview");
});

test("a failed run's banner says the branch may hold nothing", () => {
  const note = candidateNote({ state: "ready", branch: "bos/testfixture-playable-core", failed: true });
  expect(note).toContain("bos/testfixture-playable-core");
  expect(note).toMatch(/did not complete|may (?:be incomplete|contain no)/i);
});

test("a successful run still gets the full promote banner", () => {
  const note = candidateNote({ state: "ready", branch: "bos/testfixture-x", failed: false });
  expect(note).toContain("Your changes are built as preview");
  expect(note).toContain("Promote");
});

test("an unhealthy candidate is still reported as such on success", () => {
  const note = candidateNote({ state: "unhealthy", branch: "bos/testfixture-x", failed: false });
  expect(note).toContain("health check");
  expect(note).not.toContain("Do NOT re-apply");
});

test("an unreachable Supervisor is still reported on success", () => {
  const note = candidateNote({ state: "", branch: "bos/testfixture-x", failed: false, built: null });
  expect(note).toContain("Could not reach the Supervisor");
});

// ---- the transcript's own end marker --------------------------------------
// `finalize()` took only `aborted` and wrote "**run ended** — completed" for
// everything else, so the forensic record of the OpenCode failure — the file
// you go read when a delegation misbehaves — claimed the run completed. It was
// two lines below an `↳ Developer → error:` entry saying otherwise.

test("a failed run's transcript does not claim it completed", () => {
  const line = runEndLine({ endedReason: "error" });
  expect(line).not.toContain("completed");
  expect(line).toContain("failed");
});

test("a stopped run still reads as stopped", () => {
  expect(runEndLine({ aborted: true })).toContain("stopped");
  expect(runEndLine({ endedReason: "cancelled" })).toContain("stopped");
});

test("a run that ran out of steps says so rather than completed", () => {
  const line = runEndLine({ endedReason: "max_steps" });
  expect(line).not.toContain("— completed");
  expect(line).toMatch(/step limit|max steps/i);
});

test("a genuinely completed run is unchanged", () => {
  expect(runEndLine({ endedReason: "completed" })).toBe("**run ended** — completed");
  expect(runEndLine({})).toBe("**run ended** — completed");
});
