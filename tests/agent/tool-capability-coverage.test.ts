// THE GUARD THAT WAS MISSING TWICE.
//
// A server tool that has no entry in the capabilities registry is INVISIBLE:
// `find_tools` searches `listCapabilities()`, so a tool absent from it cannot be
// discovered by an agent that does not already know its name, and cannot be put
// in a tool group. Nothing errors — the tool exists, is callable, and is never
// found.
//
// It has now happened twice. First the six method tools (`methods_*`), which
// shipped ungrouped and undiscoverable. Then `methods_project_runtime`, which
// installs BMAD's `_bmad/` scripts into the user's repository: absent from the
// registry AND from every seeded agent's allowlist, so no agent could call it,
// and BMAD's skills — 75 of which shell out to those scripts — had no way to
// get them. The live symptom was an agent explaining that it would "honour the
// intent" of a step it could not perform.
//
// Both were invisible in exactly the same way, so the rule is asserted rather
// than remembered.
//
//   npm run test:unit -- tests/agent/tool-capability-coverage.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { CAPABILITIES } from "../../src/lib/agent/capabilities-registry";
import { listToolGroups } from "../../src/lib/agent/tool-groups";

/** Tool names as the registry declares them — `serverTool("name", …)`. Read
 *  from source rather than by
 *  building the live registry, which needs a request context and would drag in
 *  every service tool the deployment happens to have installed. */
function declaredServerTools(): string[] {
  const files = execFileSync("git", ["ls-files", "src/lib/assistant/tools/server"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith(".ts"));
  const names = new Set<string>();
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/serverTool\(\s*\n?\s*"([a-z0-9_]+)"/g)) names.add(m[1]);
  }
  return [...names].sort();
}

/** Server tools with no capability entry TODAY. Under the deny-by-default gate
 *  (`isToolOffered`, src/lib/assistant/tools.ts) they are offered to NO agent —
 *  they used to be offered to EVERY agent, granted by no allowlist, which is how
 *  the okf-ingest agent came to call skill_patch and Build Studio git_push. So
 *  this list is a defect inventory, not a permitted set, and it only ever
 *  SHRINKS: registering one (with a group and a real description) is how a tool
 *  becomes grantable; a new tool may not join it. git_* and skill_patch stay
 *  here on purpose — no agent is to hold them.
 *
 *  Not fixed here because each entry needs a group and a description written by
 *  someone who knows what the tool is for, and a wrong description is worse than
 *  none — it is what made `find_tools` answer "order me a pizza" with three
 *  method tools. */
  // get_event / query_events were here until the Diagnostician was found holding
  // both — granted by backfillSelfHealTools and named in its Mode-2 prompt —
  // while filterAllowed silently dropped them for want of a registry entry.
const KNOWN_UNDISCOVERABLE = [
  "a2ui_render",
  "ack_event",
  "emit_event",
  "find_agent",
  "find_tools",
  "git_add_remote",
  "git_fetch",
  "git_list_branches",
  "git_list_mounts",
  "git_list_remotes",
  "git_merge",
  "git_mount",
  "git_push",
  "git_push_all_remotes",
  "git_remove_remote",
  "git_sync",
  "git_unmount",
  "list_event_handlers",
  "mark_events_read",
  "set_event_preference",
  "skill_patch",
].sort();

test("no NEW server tool ships without a capability entry", () => {
  const known = new Set(CAPABILITIES.map((c) => c.id));
  const missing = declaredServerTools().filter((t) => !known.has(t));
  expect(
    missing,
    "a tool with no capability entry cannot be discovered by any agent — add one to capabilities-registry.ts " +
      "(and if you FIXED one of the known gaps, delete it from KNOWN_UNDISCOVERABLE)",
  ).toEqual(KNOWN_UNDISCOVERABLE);
});

test("every capability names a group that exists", () => {
  // FR-041: there is no fallback group. A capability pointing at a group that
  // does not exist is the same invisibility by another route.
  const groups = new Set(listToolGroups().map((g) => g.id));
  const orphans = CAPABILITIES.filter((c) => c.context !== "action" && !groups.has(c.group)).map(
    (c) => `${c.id} -> ${c.group}`,
  );
  expect(orphans, "unknown group id").toEqual([]);
});

// NOT ASSERTED HERE: that a seeded agent's allowlist names only real tools.
// An allowlist legitimately names SERVICE tools (`bot_*`, an item's own), which
// exist only when that item is installed — so a static check flags 470 names
// that are fine. Validating it needs a live registry with a known set of
// installed items, which is an e2e concern, not this file's.
//
// What IS static is the narrower case below, and it is the one that bit: a
// seeded agent granting a tool BOS itself DECLARES as a server tool. Build
// Studio's allowlist named create_project / rename_project / delete_project
// from the day they shipped, its gate dropped all three for want of a registry
// entry (`filterAllowed`, src/lib/agent/capabilities.ts), and production logged
//
//   agent references unresolved tool ids  { agentId: "build-studio",
//     unresolvedIds: ["create_project", "rename_project", "delete_project"] }
//
// on every run — while the three sat in KNOWN_UNDISCOVERABLE above, recorded as
// a gap and connected to nothing that was actually granted them.

/** `tools:` and `deferredTools:` of one AGENT.md — inline `[a, b]` or a YAML list. */
function grantedIds(agentMd: string): string[] {
  const fm = agentMd.split(/^---$/m)[1] ?? "";
  const ids: string[] = [];
  for (const key of ["tools", "deferredTools"]) {
    const inline = fm.match(new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, "m"));
    if (inline) {
      ids.push(...inline[1].split(",").map((s) => s.trim()).filter(Boolean));
      continue;
    }
    const block = fm.match(new RegExp(`^${key}:\\s*\\n((?:\\s+-\\s+.+\\n?)+)`, "m"));
    if (block) ids.push(...[...block[1].matchAll(/-\s+(\S+)/g)].map((m) => m[1]));
  }
  return ids;
}

test("every server tool a seeded agent is granted has a capability entry", () => {
  const known = new Set(CAPABILITIES.map((c) => c.id));
  const declared = new Set(declaredServerTools());
  const agentFiles = execFileSync("git", ["ls-files", "seed/agents", "seed/method-packs"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.endsWith("/AGENT.md"));
  expect(agentFiles.length, "found no seeded agents — the scan is broken").toBeGreaterThan(0);

  const dropped: string[] = [];
  for (const file of agentFiles) {
    for (const id of grantedIds(readFileSync(file, "utf8"))) {
      if (declared.has(id) && !known.has(id)) dropped.push(`${file} → ${id}`);
    }
  }
  expect(dropped, "granted, declared, but unregistered ⇒ filterAllowed drops it and the agent never has it").toEqual([]);
});
