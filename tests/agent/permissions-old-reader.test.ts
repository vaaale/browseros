// An OLDER BOS on data this feature wrote (068 C-2; design §7, S-2, S-3; tasks
// T022; AGENTS.md §1.3).
//
//   npm run test:unit -- tests/agent/permissions-old-reader.test.ts
//
// The Supervisor shares ONE canonical `data/` across versions and promote is
// code-only, so the code of `claude` at 33700848a — the commit 068 branched
// from — can meet an item agent's `.permissions.json`. The design's claims:
//
//   - it lists every agent as before (it reads AGENT.md only; a dotfile is not
//     an agent);
//   - it runs the item agent on the item's DEFAULTS: what the user allowed is
//     missing there (fewer — C-2), and what the user removed is back (S-2);
//   - its hash counts the overlay as content (S-3), so it calls the copy
//     edited and an update there is the old keep/replace conflict;
//   - and THIS code, afterwards, still reads the overlay and updates normally.
//
// Claims about a DIFFERENT CHECKOUT in a DIFFERENT PROCESS — so this runs
// exactly that (the 064 pattern, tests/assistant/alternatives-old-reader.test.ts):
// a detached worktree of 33700848a under the OS temp dir with the main
// checkout's node_modules symlinked in, a child `node` with THIS checkout's
// network guard and none of our NODE_OPTIONS, GIT_CEILING_DIRECTORIES widened.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFile, execFileSync } from "child_process";
import { promises as fs, mkdtempSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { getAgent } from "../../src/lib/agent/subagents/store";
import { installItemLink } from "../../src/system/marketplace/install/symlinkManager";
import { listPendingBundledAssetConflicts } from "../../src/system/marketplace/install/bundledAssets";
import { PATCH as patchAgent } from "../../src/app/api/assistant/agent/route";
import { POST as addMcp } from "../../src/app/api/mcp/route";

const ROOT = path.resolve(__dirname, "..", "..");
const OLD_COMMIT = "33700848a";

let env: ReturnType<typeof useTestDataDir>;
let tmpParent: string | undefined;
let oldTree: string | undefined;

test.beforeEach(() => {
  env = useTestDataDir("permissions-old-reader");
});
test.afterEach(async () => {
  if (oldTree) execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", oldTree], { stdio: "pipe" });
  if (tmpParent) await fs.rm(tmpParent, { recursive: true, force: true });
  execFileSync("git", ["-C", ROOT, "worktree", "prune"], { stdio: "pipe" });
  oldTree = undefined;
  tmpParent = undefined;
  await resetItemPlugins();
  await env.cleanup();
});

/** What the OLD code does, in the old checkout, against this test's data dir:
 *  list the agents, resolve the designer, ask whose copy is edited, then seed
 *  the (changed) item. Prints one JSON line. */
const OLD_SCRIPT = `
import { getAgent, listAllAgents } from "./src/lib/agent/subagents/store";
import { itemAgentCopies, seedItemBundledAssets } from "./src/system/marketplace/install/bundledAssets";
const [itemPath, itemId] = process.argv.slice(2);
const listed = (await listAllAgents()).map((a) => a.id);
const designer = await getAgent("designer");
const edited = (await itemAgentCopies(itemId)).find((c) => c.id === "designer")?.edited;
const seeded = await seedItemBundledAssets(itemPath, itemId);
console.log(JSON.stringify({
  listed,
  mcp: designer?.mcp ?? [],
  tools: designer?.tools ?? [],
  prompt: designer?.systemPrompt,
  edited,
  conflicts: seeded.conflicts.map((c) => [c.id, c.reason]),
}));
process.exit(0);
`;

type OldAnswer = { listed: string[]; mcp: string[]; tools: string[]; prompt?: string; edited?: boolean; conflicts: [string, string][] };

function runOldCode(args: string[]): Promise<OldAnswer> {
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
          GIT_CEILING_DIRECTORIES: [process.env.GIT_CEILING_DIRECTORIES, tmpParent].filter(Boolean).join(path.delimiter),
        },
      },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`the old code failed: ${err.message}\n${stdout}\n${stderr}`));
        const line = stdout.trim().split("\n").at(-1) ?? "";
        resolve(JSON.parse(line) as OldAnswer);
      },
    );
  });
}

const designerMd = (prompt: string) =>
  `---\nname: Designer\ndescription: refines a character's look\nvisibility: item\ntools: [file_read, web_search]\n---\n${prompt}\n`;

async function patch(body: Record<string, unknown>): Promise<void> {
  const res = await patchAgent(new NextRequest("http://bos.test/api/assistant/agent", { method: "PATCH", body: JSON.stringify(body) }));
  expect(res.status, await res.clone().text()).toBe(200);
}

test("the code of 33700848a lists the agents, runs the designer on the item's defaults, sees an edit and a conflict; this code then updates normally (C-2, S-2, S-3)", async () => {
  test.slow();

  // THIS code: install the item, allow a server and remove a default tool.
  const res = await addMcp(new NextRequest("http://bos.test/api/mcp", { method: "POST", body: JSON.stringify({ name: "srv", transport: "http", endpoint: "http://127.0.0.1:9/srv" }) }));
  expect(res.status).toBe(200);
  const itemId = `studio-${process.pid}`;
  await installOwnItem({ id: itemId, name: "Studio", files: { "app/index.html": "<!doctype html>", "agents/designer/AGENT.md": designerMd("v1") } });
  await patch({ agentId: "designer", mcp: ["srv"] });
  await patch({ agentId: "designer", tools: ["file_read"] });
  const mine = await getAgent("designer");
  // The precondition: this code wrote an overlay. Without it, all below is vacuous.
  expect(mine?.mcp).toEqual(["srv"]);
  expect(mine?.tools).toEqual(["file_read"]);

  // The item ships a new prompt; then the OLD code, in its own checkout and process.
  const itemPath = path.join(env.dir, "user-marketplaces", "own", "items", itemId);
  await fs.writeFile(path.join(itemPath, "agents", "designer", "AGENT.md"), designerMd("v2"));
  tmpParent = mkdtempSync(path.join(os.tmpdir(), "bos068-old-reader-"));
  oldTree = path.join(tmpParent, "old");
  execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", oldTree, OLD_COMMIT], { stdio: "pipe" });
  symlinkSync(path.join(ROOT, "node_modules"), path.join(oldTree, "node_modules"));
  writeFileSync(path.join(oldTree, "old-reader.mts"), OLD_SCRIPT);
  const old = await runOldCode([itemPath, itemId]);

  expect(old.listed, "the old code listed the agents").toContain("designer");
  expect(old.listed).not.toContain(".permissions.json");
  expect(old.mcp, "C-2: what the user allowed is missing there — fewer").toEqual([]);
  expect(old.tools, "S-2: what the user removed is back there").toEqual(["file_read", "web_search"]);
  expect(old.edited, "S-3: the old hash counts the overlay as content").toBe(true);
  expect(old.conflicts, "S-3: so its update is the old keep/replace conflict").toEqual([["designer", "diverged"]]);
  expect(old.prompt, "and it wrote nothing over the copy").toBe("v1");

  // THIS code, afterwards: the overlay is still read, and the update applies.
  expect((await getAgent("designer"))?.mcp).toEqual(["srv"]);
  const seeded = await installItemLink(itemPath, itemId);
  expect(seeded.conflicts).toEqual([]);
  const updated = await getAgent("designer");
  expect(updated?.systemPrompt).toBe("v2");
  expect(updated?.mcp).toEqual(["srv"]);
  expect(updated?.tools).toEqual(["file_read"]);
  // The old code's queued conflict was settled by this update — not asked again.
  expect(await listPendingBundledAssetConflicts()).toEqual([]);
});
