// An OLDER BOS reads and rewrites a conversation this code wrote, and nothing
// breaks (spec 064 SC-002, FR-004, FR-005; design §8, AGENTS.md §1.3).
//
//   npm run test:unit -- tests/assistant/alternatives-old-reader.test.ts
//
// The Supervisor shares ONE canonical `data/` across versions and promote is
// code-only, so the code of `claude` at 4aa25957d — the commit this feature was
// specified against — can open a conversation file that has an `alternatives`
// key it has never heard of. The design's claim (§8) is that every older
// writer reads the file and replaces only what it owns, so the key survives;
// that an older Regenerate destroys the ACTIVE version (as it always did) and
// writes a new one; and that this code then reconciles: the destroyed one is
// gone from the order, the new one joins it, the kept ones are still there.
//
// That claim is about a DIFFERENT CHECKOUT in a DIFFERENT PROCESS, so this
// test runs exactly that: a detached git worktree of 4aa25957d (the main
// checkout's node_modules symlinked in, as the Supervisor does for previews),
// and a child `node` in it running the OLD `startAssistantRun` against this
// test's data dir. A fixture that deleted the key by hand could not tell
// whether the real older writers keep it (AGENTS.md §1.1).
//
// Hermetic: the child gets no NODE_OPTIONS of ours (they would load the OLD
// checkout's deployment guard, which replaces the data dir), the network guard
// of THIS checkout, no Supervisor coordinates (already cleared in this process
// by tests/_no-live-deployment.cjs), and GIT_CEILING_DIRECTORIES widened to the
// worktree's temp parent. The worktree lives under the OS temp dir and is
// removed in teardown.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFile, execFileSync } from "child_process";
import { promises as fs, mkdtempSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/assistant/runs/route";
import { loadConversationForViewer, loadConversationMessages, readConversationFile } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import { viewOf } from "../../src/lib/assistant/alternatives";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = path.resolve(__dirname, "..", "..");
const OLD_COMMIT = "4aa25957d";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let tmpParent: string | undefined;
let oldTree: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("alternatives-old-reader");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (oldTree) execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", oldTree], { stdio: "pipe" });
  if (tmpParent) await fs.rm(tmpParent, { recursive: true, force: true });
  execFileSync("git", ["-C", ROOT, "worktree", "prune"], { stdio: "pipe" });
  oldTree = undefined;
  tmpParent = undefined;
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

const script = (turns: unknown[]) => `@@e2e ${JSON.stringify({ turns })}`;

async function run(body: Record<string, unknown>): Promise<void> {
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as { runId?: string; error?: string };
  expect(res.status, json.error).toBe(201);
  await runManager().get(json.runId!)!.done;
}

/** What the OLD code does, in the old checkout: a Regenerate of the turn with
 *  versions, then a new turn, then a Regenerate of that one. Prints each
 *  run's status. */
const OLD_SCRIPT = `
import { startAssistantRun } from "./src/lib/assistant/start-run";
import { readConversationFile } from "./src/lib/assistant/conversation-store";
const [conversationId, agentId, message] = process.argv.slice(2);
const lastUser = async () => ((await readConversationFile(conversationId)).messages as { id: string; role: string }[]).filter((m) => m.role === "user").at(-1)!.id;
const statuses: string[] = [];
const go = async (opts: Record<string, unknown>) => {
  const { run } = await startAssistantRun({ conversationId, agentId, ...opts } as never);
  await run.done;
  statuses.push(run.status);
};
await go({ editOfMessageId: await lastUser() });
await go({ message });
await go({ editOfMessageId: await lastUser() });
console.log(JSON.stringify({ statuses }));
process.exit(0);
`;

function runOldCode(args: string[]): Promise<{ statuses: string[] }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        "--import", "./tests/_ts-esm-loader.mjs",
        "--conditions=react-server",
        "--require", "./tests/_tsconfig-paths.cjs",
        "--require", path.join(ROOT, "tests/_no-external-network.cjs"),
        "old-reader.mts",
        ...args,
      ],
      {
        cwd: oldTree,
        timeout: 120_000,
        env: {
          ...process.env,
          NODE_OPTIONS: "",
          BOS_E2E_SCRIPTED: "1",
          GIT_CEILING_DIRECTORIES: [process.env.GIT_CEILING_DIRECTORIES, tmpParent].filter(Boolean).join(path.delimiter),
        },
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`the old code failed: ${err.message}\n${stdout}\n${stderr}`));
        const line = stdout.trim().split("\n").at(-1) ?? "";
        resolve(JSON.parse(line) as { statuses: string[] });
      },
    );
  });
}

test("the code of 4aa25957d loads, runs a turn and a Regenerate on a file with versions; this code then reconciles it (SC-002)", async () => {
  test.slow();

  // THIS code writes a conversation whose one turn has three versions.
  const agentId = "old-reader-agent";
  const agentDir = path.join(env.dir, "agents", agentId);
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, "AGENT.md"), `---\nname: ${agentId}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(agentDir, ".capabilities-migrated"), "1");
  const conversationId = `c-old-reader-${process.pid}`;
  await run({ conversationId, agentId, message: script([{ text: "A poem about rain", tagRun: true }]) });
  const u1 = (await loadConversationMessages(conversationId))[0];
  await run({ conversationId, agentId, editOfMessageId: u1.id });
  await run({ conversationId, agentId, editOfMessageId: u1.id });
  const written = await loadConversationForViewer(conversationId);
  const [r1, r2, r3] = written.alternatives.turns[u1.id]?.order ?? [];
  // The precondition: this code wrote alternatives. Without them, everything
  // below would pass vacuously.
  expect(written.alternatives.turns[u1.id]?.order, "this code kept no versions").toHaveLength(3);
  expect(written.messages.at(-1)?.id).toBe(r3);

  // The OLD code, in its own checkout and its own process.
  tmpParent = mkdtempSync(path.join(os.tmpdir(), "bos064-old-reader-"));
  oldTree = path.join(tmpParent, "old");
  execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", oldTree, OLD_COMMIT], { stdio: "pipe" });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(oldTree, "node_modules"));
  writeFileSync(path.join(oldTree, "old-reader.mts"), OLD_SCRIPT);
  const old = await runOldCode([conversationId, agentId, script([{ text: "And one about snow" }])]);

  expect(old.statuses, "the old code loaded the file and finished every run").toEqual(["completed", "completed", "completed"]);

  // Every older writer carried the key through.
  const file = await readConversationFile(conversationId);
  expect(file?.alternatives, "an older writer dropped the alternatives").toBeTruthy();
  const messages = file!.messages as ChatMessage[];
  const r4 = messages[1].id;
  expect([r1, r2, r3], "the old Regenerate wrote a new reply").not.toContain(r4);

  // This code reconciles (design §8): the two kept versions, plus the old
  // Regenerate's reply — not the one it destroyed.
  const after = await loadConversationForViewer(conversationId);
  const view = viewOf(after.messages, after.alternatives)[u1.id];
  expect(view.versions.map((v) => v.id)).toEqual([r1, r2, r4]);
  expect(view.activeIndex).toBe(2);
  expect(view.switchable, "an older turn now — frozen").toBe(false);
  expect(after.messages.filter((m) => m.role === "user")).toHaveLength(2);
});
