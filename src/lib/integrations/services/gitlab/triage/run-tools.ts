// The tools a GitLab triage run may use — the CEILING the dispatcher sets on
// every run it starts (framework-free; read by the dispatcher, the seed test
// and the docs' table).
//
// A triage run reads text anyone with access to the GitLab project wrote — on
// a public project, anyone at all — so what the run can DO is decided here, in
// code, per run, and not by the agent's prompt or its reading of a comment:
//
//   TRIAGE_RUN_TOOLS    every run: a new issue, and a comment that is not an
//                       approval. Reach GitLab through the agent's own MCP
//                       server, read the skill. Comment and label — nothing
//                       on this machine.
//   APPROVED_RUN_TOOLS  a run unlocked by an approver's `/approve`
//                       (./approval.ts): the spec pipeline of 002 FR-024 —
//                       write the spec artifacts, start the issue's branch,
//                       delegate the implementation.
//
// Neither ever holds `run_command`, `memory_*`, the web tools, the scratchpad
// or BOS-source reads: nothing in the pipeline needs them, and each turns a
// crafted issue into code execution, a persistent instruction, or a channel to
// carry what the run can read off the machine. The ceiling is intersected with
// the agent's own allow-list (`runSubAgent`'s `toolPolicy`), so an agent the
// user points triage at can be narrower than this, never wider.

/** GitLab through the agent's MCP server, and the skill it follows. */
export const TRIAGE_RUN_TOOLS: readonly string[] = [
  "mcp_server_list",
  "mcp_tool_search",
  "mcp_server_tools",
  "mcp_tool_schema",
  "mcp_tool_call",
  "skill_list",
  "skill_load",
  "skill_read_file",
];

/** The pipeline after an approver's approval (002 FR-024). */
export const APPROVED_RUN_TOOLS: readonly string[] = [
  ...TRIAGE_RUN_TOOLS,
  // The spec artifacts, written to the issue's branch.
  "file_read",
  "file_list",
  "file_write",
  "file_edit",
  "file_mkdir",
  "file_patch",
  "file_glob",
  "file_grep",
  "file_search",
  "speckit_script",
  // The issue's branch and its implementation.
  "gitlab_start_feature",
  "dev_delegate",
  // …or, for one of the user's apps.
  "agent_delegate",
  "app_list",
  "app_spec_create",
  "app_spec_edit",
  "app_spec_list",
  "app_spec_patch",
  "app_spec_read",
  "app_spec_write",
  "app_build",
];
