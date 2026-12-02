import path from "path";
import type { RunToolPolicy } from "@/lib/assistant/tool-policy";

// What a spec reconciliation's reviewer may do — the CEILING start.ts sets on
// the run (`runSubAgent`'s `toolPolicy`), whatever the agent's own file grants.
//
// The run's task carries the branch's diff: text an agent wrote, or anyone who
// got a change onto the branch. Its prompt saying "write no file" is not a
// boundary (design-heuristics: "A run on text a stranger wrote gets the tools
// its CALLER chose"), and the Architect Reviewer's own list holds `file_write`,
// `app_spec_write`, `dev_branch_request` and memory — on the branch it reviews.
//
// So: reads of the specs (on the branch: the conversation is on it) and of
// BOS's source, and the skills that say how to review. Nothing that writes,
// delegates, remembers or reaches the web. The ceiling is intersected with the
// agent's allow-list and inherited by any delegation, so an agent the user
// widens stays inside it.

export const RECONCILE_RUN_TOOLS: readonly string[] = [
  "file_list",
  "file_read",
  "app_spec_list",
  "app_spec_read",
  "bos_source_list",
  "bos_source_read",
  "bos_source_search",
  "dev_git_status",
  "skill_list",
  "skill_load",
  "skill_read_file",
];

/** The VFS tools above read the specs, not the whole VFS. */
const SPECS_MOUNT = "/Specs";
const VFS_READS = new Set(["file_list", "file_read"]);

function underSpecs(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return false;
  const norm = path.posix.normalize(raw.trim().startsWith("/") ? raw.trim() : `/${raw.trim()}`);
  return norm === SPECS_MOUNT || norm.startsWith(`${SPECS_MOUNT}/`);
}

export const RECONCILE_TOOL_POLICY: RunToolPolicy = {
  allow: new Set(RECONCILE_RUN_TOOLS),
  refuse: (tool, args) =>
    VFS_READS.has(tool) && !underSpecs(args.path)
      ? `a spec reconciliation reads specs only — a path under ${SPECS_MOUNT}/`
      : undefined,
};
