// The Gitlab Issue Agent holds the pipeline's tools and nothing else.
//
// Reproduction: `seed/agents/gitlab-issue-agent/AGENT.md` granted, on every
// run over GitLab issue text anyone can write,
//
//     run_command, memory_*, web_search, web_fetch, scratchpad_*,
//     bos_source_*, dev_git_status, agent_list    and mcp: [playwright, …]
//
// none of which the pipeline uses (spec 002 FR-024: the MCP gateway tools, the
// skill tools, the file_* tools, gitlab_start_feature, dev_delegate, and for an
// app agent_delegate, the app_spec_* tools and app_build — mcp: gitlab-mcp).
// Each one turns a crafted issue into code execution, a persistent
// instruction, a browser, or a channel off the machine.
//
// The dispatcher's per-run ceiling (triage/run-tools.ts) is what bounds a run
// whatever the agent holds; this pins the agent's own definition to the same
// set, for a fresh install AND an installed copy: `applySeedAgent` never
// refreshes a copy that reads as edited, so a one-shot, marker-guarded
// revocation takes the grants back there (the mechanism the Diagnostician's
// revocation uses).
//
//   npm run test:unit -- tests/agent/gitlab-issue-agent-tools.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { readFileSync, rmSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { APPROVED_RUN_TOOLS } from "../../src/lib/integrations/services/gitlab/triage/run-tools";
import { GITLAB_TRIAGE_TOOLS_REVOKED_MARKER } from "../../src/os/asset-bookkeeping";

const AGENT_ID = "gitlab-issue-agent";
const REVOKED = [
  "run_command",
  "memory_search",
  "memory_save",
  "memory_recall",
  "memory_replace",
  "memory_remove",
  "web_search",
  "web_fetch",
  "scratchpad_write",
  "scratchpad_read",
  "scratchpad_edit",
  "scratchpad_delete",
  "bos_source_search",
  "bos_source_read",
  "bos_source_list",
  "dev_git_status",
  "agent_list",
];

function agentStore(): typeof import("../../src/lib/agent/subagents/store") {
  return freshModule(require.resolve("../../src/lib/agent/subagents/store"));
}

test("the seeded agent holds exactly the pipeline's tools and only the GitLab MCP server", async () => {
  const { cleanup } = useTestDataDir("gitlab-agent-tools-fresh");
  try {
    const agent = await agentStore().getAgent(AGENT_ID);
    expect([...(agent?.tools ?? [])].sort()).toEqual([...APPROVED_RUN_TOOLS].sort());
    expect(agent?.mcp).toEqual(["gitlab-mcp"]);
    expect(agent?.deferredTools ?? []).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("an installed copy carrying the old grants loses them — once, and what the user added stays", async () => {
  const { dir, cleanup } = useTestDataDir("gitlab-agent-tools-installed");
  try {
    await agentStore().listSubAgents();
    // A long-lived install edited by its user (so the seed will not refresh
    // it), still carrying the old grants and the playwright server.
    const file = join(dir, "agents", AGENT_ID, "AGENT.md");
    const old = readFileSync(file, "utf8")
      .replace(/^tools: \[(.*)\]$/m, (_m, ids: string) => `tools: [${ids}, ${REVOKED.join(", ")}, fixture_user_tool]`)
      .replace(/^mcp: \[(.*)\]$/m, "mcp: [playwright, gitlab-mcp, fixture-user-server]");
    writeFileSync(file, old);
    rmSync(join(dir, "agents", AGENT_ID, GITLAB_TRIAGE_TOOLS_REVOKED_MARKER), { force: true });

    const agent = await agentStore().getAgent(AGENT_ID);
    for (const id of REVOKED) expect(agent?.tools, `still granted ${id}`).not.toContain(id);
    for (const id of APPROVED_RUN_TOOLS) expect(agent?.tools, `lost ${id}`).toContain(id);
    expect(agent?.tools, "a tool the user added is not BOS's to take").toContain("fixture_user_tool");
    expect(agent?.mcp).toEqual(["gitlab-mcp", "fixture-user-server"]);

    // Once: a user who grants one back afterwards keeps it.
    writeFileSync(file, readFileSync(file, "utf8").replace(/^tools: \[(.*)\]$/m, (_m, ids: string) => `tools: [${ids}, web_search]`));
    expect((await agentStore().getAgent(AGENT_ID))?.tools).toContain("web_search");
  } finally {
    await cleanup();
  }
});
