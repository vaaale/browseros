// An app's runs do not appear on the user's desktop, and every run route
// checks whose conversation the run belongs to
// (059 FR-011 – FR-013, SC-001; design §3.5, §8 rows 8, 9, 9a).
//
//   npm run test:unit -- tests/assistant/app-owned-runs-hidden.test.ts
//
// `GET /api/assistant/runs?all=1` is a pure in-memory scan of every live run,
// polled and diffed by src/lib/assistant/client/active-runs.ts for the
// conversation list's running dot and the "Background run finished" toast. With
// app-owned conversations it would have reported an item's private runs to the
// desktop: a role-play chat the user never opened, announcing itself by name.
//
// The five /api/assistant/runs/[runId]/* routes had no owner check at all —
// a run id is enough to attach to its event stream, cancel it, or answer its
// tool calls.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { createConversation } from "../../src/lib/assistant/conversation-store";
import { GET as runsGet } from "../../src/app/api/assistant/runs/route";
import { runManager } from "../../src/lib/assistant/run-manager";

const ROOT = join(__dirname, "../..");
const RUN_ROUTES = join(ROOT, "src/app/api/assistant/runs/[runId]");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === "route.ts" ? [relative(ROOT, full)] : [];
  });
}

const get = (query: string, app?: string) => {
  const req = new NextRequest(`http://bos.test/api/assistant/runs?${query}`);
  if (app) req.headers.set("x-bos-app", app);
  return runsGet(req);
};

test("every run-addressed ROUTE checks the caller's ownership", () => {
  const files = routeFiles(RUN_ROUTES);
  expect(files.length, "events, cancel, tool-results, surface-tools, surface-agents").toBe(5);
  const unguarded = files.filter((rel) => !/assertRunCallerOwns|assertCallerOwns/.test(readFileSync(join(ROOT, rel), "utf8")));
  expect(unguarded, "a run id alone is enough to reach these").toEqual([]);
});

test("an app-owned run is absent from the desktop's live-run list", async () => {
  const { cleanup } = useTestDataDir("runs-hidden");
  try {
    await installConversationOwner("roleplay");
    const privateId = await createConversation({ item: "roleplay" }, { agentId: "rp" });

    const appRun = runManager().create(privateId, "rp");
    const bosRun = runManager().create("c-ordinary", "assistant");
    try {
      const body = (await (await get("all=1")).json()) as { activeRuns: { conversationId: string }[] };
      const ids = body.activeRuns.map((r) => r.conversationId);

      expect(ids, "the user's own run is still reported").toContain("c-ordinary");
      expect(ids, "a private conversation must not announce itself to the desktop").not.toContain(privateId);
      expect(JSON.stringify(body), "not even the id").not.toContain("roleplay");
    } finally {
      runManager().finish(appRun, "done");
      runManager().finish(bosRun, "done");
    }
  } finally {
    await cleanup();
  }
});

test("the reconnect probe answers only the owner (040 ADR-3, superseded)", async () => {
  // 040 left this probe unscoped, reasoning that an app cannot guess another
  // app's conversation id. Unguessability is not authorization: it makes the
  // surface narrow, not closed, and it was the last entry point where knowing
  // an id was sufficient (059 ADR-8).
  const { cleanup } = useTestDataDir("runs-probe");
  try {
    await installConversationOwner("roleplay");
    const privateId = await createConversation({ item: "roleplay" }, { agentId: "rp" });
    const run = runManager().create(privateId, "rp");
    try {
      expect((await get(`conversationId=${encodeURIComponent(privateId)}`)).status, "BOS asking about an item's conversation").toBe(403);
      expect((await get(`conversationId=${encodeURIComponent(privateId)}`, "other-item")).status).toBe(403);

      const mine = await get(`conversationId=${encodeURIComponent(privateId)}`, "roleplay");
      expect(mine.status).toBe(200);
      expect(((await mine.json()) as { runId?: string }).runId, "its owner adopts the live run").toBe(run.id);
    } finally {
      runManager().finish(run, "done");
    }
  } finally {
    await cleanup();
  }
});

test("a BOS conversation's probe is unaffected", async () => {
  const { cleanup } = useTestDataDir("runs-probe-bos");
  try {
    const run = runManager().create("c-ordinary", "assistant");
    try {
      const res = await get("conversationId=c-ordinary");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { runId?: string }).runId).toBe(run.id);
    } finally {
      runManager().finish(run, "done");
    }
  } finally {
    await cleanup();
  }
});
