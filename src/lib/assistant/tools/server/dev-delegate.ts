import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { getAgent } from "@/lib/agent/subagents/store";
import { delegateToAgent } from "./delegate-common";

// Fixed-target Developer delegation (025-agent-delegation-v2), replacing the
// old per-run `makeDelegateTool` factory (subagents/runner.ts, closed over
// onEvent/depth/featureBranch). Shares delegate-common.ts's branching with
// agent_delegate — the seeded "developer" agent is `type: "claude"`
// (development is always done by Claude), so this still routes through
// runSubAgent/runClaudeAgent, just with the target and depth guard fixed.
//
// Naming note (not a rename): code comments/docstrings elsewhere refer to
// this as "the delegate_to_developer tool," but the ACTUAL registered id —
// already referenced by every seeded skill/AGENT.md — is `dev_delegate`
// (subagents/tools.ts's `DELEGATE_TO_DEVELOPER = "dev_delegate"` constant,
// e.g. seed/agents/build-studio/AGENT.md, data/skills/build-studio/SKILL.md).
export function devDelegateTools(): Record<string, AssistantTool> {
  return {
    dev_delegate: serverTool(
      "dev_delegate",
      // WHERE the work lands follows from the active branch's SCOPE, which was
      // settled when the branch was created — there is no argument here with
      // which to say it, and that is deliberate (053 D1). The description must
      // say so: it is the model's actual decision surface, and one that asserts
      // "edits BOS source" is what an orchestrator acts on when classifying work
      // on a registered project, long before it reads any reference page.
      "Delegate an implementation/coding task to the Developer (Claude) sub-agent. Use this for `implement` — never write source yourself. WHERE it works is decided by the active feature branch: a `bos/*` branch edits BrowserOS's own source in an isolated worktree, and a `prj/*` branch edits that registered PROJECT's own repository (BrowserOS's source is not reachable from there, and BOS does not build, run or serve a project). Provide a complete task including the relevant spec/plan/tasks context and acceptance criteria.",
      schema({ task: p.str("Full implementation task with context and acceptance criteria.") }, ["task"]),
      async (input, ctx) => {
        const task = String(input.task ?? "");
        if (!task) return "Error: dev_delegate: task is required.";

        const dev = await getAgent("developer");
        if (!dev) return "Error: dev_delegate: no 'developer' sub-agent is available to implement this.";

        return delegateToAgent(dev, false, task, ctx, false, "dev_delegate");
      },
    ),
  };
}
