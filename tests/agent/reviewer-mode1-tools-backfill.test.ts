// The Mode-1 tools must actually REACH the reviewer that needs them.
//
// Same shape as conflict_* (035), self_heal_* (031) and browser_* (004 v2):
// `applySeedAgent` never overwrites an existing AGENT.md, so every deployment
// seeded before `conversation_query`/`conversation_event` existed would have a
// conversation-reviewer that silently cannot call them — and would go on
// fetching 277k-token pages, which is the failure these tools exist to end.
// Production is exactly such a deployment (its conversation-reviewer AGENT.md
// was last written before this change), so without a backfill the fix ships
// dead.
//   npm run test:unit -- tests/agent/reviewer-mode1-tools-backfill.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { readFileSync, writeFileSync, rmSync } from "fs";
import { useTestDataDir } from "../services/_test-env";

/* eslint-disable @typescript-eslint/no-require-imports */
const AGENT_STORE = "../../src/lib/agent/subagents/store";
function agentStore(): typeof import("../../src/lib/agent/subagents/store") {
  delete require.cache[require.resolve(AGENT_STORE)];
  return require(AGENT_STORE) as typeof import("../../src/lib/agent/subagents/store");
}

const MARKER = ".reviewer-mode1-tools-backfilled";
function toolsLine(src: string): string {
  return /^tools: \[.*\]$/m.exec(src)?.[0] ?? "";
}

const NEW_IDS = ["conversation_query", "conversation_event", "self_heal_request"];

test("a fresh seed ships the reviewer with the query tools", async () => {
  const { dir, cleanup } = useTestDataDir("reviewer-query-fresh");
  try {
    await agentStore().listSubAgents();
    const src = readFileSync(join(dir, "agents", "conversation-reviewer", "AGENT.md"), "utf8");
    for (const id of NEW_IDS) expect(toolsLine(src), `seeded reviewer should allow ${id}`).toContain(id);
  } finally {
    cleanup();
  }
});

test("a pre-existing reviewer is backfilled, and the marker makes it once-only", async () => {
  const { dir, cleanup } = useTestDataDir("reviewer-query-backfill");
  try {
    // Seed, then rewrite the agent WITHOUT the new ids, as an older install has
    // it, and drop the marker so the backfill is eligible to run.
    await agentStore().listSubAgents();
    const file = join(dir, "agents", "conversation-reviewer", "AGENT.md");
    const original = readFileSync(file, "utf8");
    const stripped = original.replace(/^tools: \[(.*)\]$/m, (_m, ids: string) =>
      "tools: [" + ids.split(",").map((s) => s.trim()).filter((id) => !NEW_IDS.includes(id)).join(", ") + "]",
    );
    writeFileSync(file, stripped);
    // A present marker means "already done", so removing it is what makes the
    // next read eligible — this is the upgrade an existing install sees.
    rmSync(join(dir, "agents", "conversation-reviewer", MARKER), { force: true });

    await agentStore().listSubAgents();
    const after = readFileSync(file, "utf8");
    for (const id of NEW_IDS) expect(toolsLine(after), `backfill should add ${id}`).toContain(id);

    // Idempotent AND sticky: a user who removes one keeps it removed, because
    // the marker is now present. Asserted against the `tools:` line alone — the
    // prompt BODY names these tools too (it has to, or granting them achieves
    // nothing), so a whole-file match would never go false.
    writeFileSync(file, after.replace(/, ?conversation_query/, ""));
    await agentStore().listSubAgents();
    expect(toolsLine(readFileSync(file, "utf8")), "a removed tool must stay removed").not.toContain("conversation_query");
  } finally {
    cleanup();
  }
});
