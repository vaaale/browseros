// app_build reads ONLY what a developer run produced — never an arbitrary
// directory of the server's.
//
//   npm run test:unit -- tests/apps/build-staging-root.test.ts
//
// THE HOLE: POST /api/apps/build (the agent's app_build) handed the caller's
// `dir` straight to readProjectDir, which did
//
//     const root = path.resolve(dir);
//
// and read every file below it. Any directory the BOS process could read became
// an item: committed into the user's marketplace repository, served under
// /apps/<id>/, and published to whatever remote that repository pushes to. An
// agent steered by a prompt injection needed one tool call to turn ~/.ssh into
// "an app".
//
// The legitimate producer of that directory is a contentOnly developer run, and
// it already has a BOS-owned workspace — dataDir()/harness/content/<runId>
// (contentOnlyWorkDir) — whose system prompt says "never write outside it". So
// app_build reads from there and nowhere else. Driven through the route the tool
// calls.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { POST as buildPost } from "../../src/app/api/apps/build/route";
import { contentOnlyWorkDir } from "../../src/lib/agent/subagents/content-workspace";
import { saveConversationMessages, setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import { dataDir } from "../../src/os/data-dir";

const BRANCH = "bos/testfixture-staging-root";
const CONV = "c-staging-root";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("build-staging-root");
  await saveConversationMessages(CONV, "a", []);
  await setConversationActiveFeatureBranch(CONV, BRANCH);
  // 071: an item lives in one of the user's marketplaces, and a branch writes
  // into the one its scope names.
  makeMarketplace(env.dir);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "user-apps" });
});
test.afterEach(() => env.cleanup());

function writeItem(dir: string): string {
  mkdirSync(path.join(dir, "app"), { recursive: true });
  writeFileSync(path.join(dir, "app", "index.html"), "<p>probe</p>");
  return dir;
}

async function build(name: string, dir: string) {
  const res = await buildPost(
    new NextRequest("http://bos.test/api/apps/build", {
      method: "POST",
      body: JSON.stringify({ name, dir, conversationId: CONV }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

const itemDir = (id: string) => path.join(dataDir(), "user-marketplaces", "user-apps", "items", id);

test("a project in a developer run's workspace builds", async () => {
  const res = await build("Inside", writeItem(path.join(contentOnlyWorkDir("run-inside"), "inside")));
  expect(res.body.error).toBeUndefined();
  expect(res.status).toBe(200);
  expect(existsSync(path.join(itemDir("inside"), "app", "index.html"))).toBe(true);
});

test("a directory outside the workspace is refused, naming where projects must be, and nothing is installed", async () => {
  // A real, readable, well-formed item — the only thing wrong is where it is.
  const res = await build("Outside", writeItem(path.join(env.dir, "elsewhere", "outside")));
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/harness[/\\]content/);
  expect(existsSync(itemDir("outside"))).toBe(false);
});

test("'..' cannot walk out of the workspace", async () => {
  writeItem(path.join(env.dir, "elsewhere", "dotdot"));
  // A plain string: path.join would normalise the ".." away before the route saw it.
  const work = contentOnlyWorkDir("run-dotdot");
  const res = await build("Dotdot", `${work}/../../../elsewhere/dotdot`);
  expect(res.status).toBe(400);
  expect(existsSync(itemDir("dotdot"))).toBe(false);
});

test("a link inside the workspace that leads out of it is refused", async () => {
  const outside = writeItem(path.join(env.dir, "elsewhere", "linked"));
  const link = path.join(contentOnlyWorkDir("run-link"), "linked");
  symlinkSync(outside, link, "dir");
  const res = await build("Linked", link);
  expect(res.status).toBe(400);
  expect(existsSync(itemDir("linked"))).toBe(false);
});
