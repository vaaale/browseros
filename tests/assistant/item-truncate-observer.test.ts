// An item hears every cut of its own conversations (059 FR-020, FR-021; the
// defect found by the role-play item before its US3).
//
//   npm run test:unit -- tests/assistant/item-truncate-observer.test.ts
//
// FR-020: the one truncation "MUST fire one hook naming the message cut from
// and the ids removed", and T023 was marked done. What existed was a
// store-internal observer list, `onConversationTruncated`, that NOTHING
// subscribed to and no item could reach — `sdk.conversations` has no way to
// listen. And the cut an item most needs to hear about, Regenerate, never went
// through `truncateAt` at all: the agent loop sliced the transcript in memory
//
//     messages = messages.slice(0, at + 1);          // content-less edit
//     messages = truncateForEdit(messages, input.editOfMessageId);
//
// after `startAssistantRun` had cancelled the live run and waited for it AT
// MOST `CANCEL_WAIT_MS` — the very race truncateAt's cancel-and-SETTLE exists
// to close (FR-021: "leaving no second path that cuts a transcript").
//
// So an item that keeps records per reply (the role-play item's state patches,
// images, after-reply work) could never clean up after a Regenerate, a
// rollback or its own `truncate`.
//
// Driven through the product paths: a real installed item whose plugin
// registers the observer while it loads, cut by its own SDK and by
// `POST /api/assistant/runs` as its app would.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { makeItemConversations } from "../../src/lib/bos-plugins/item-conversations";
import { unloadItemPlugin } from "../../src/lib/bos-plugins/loader";
import { GET as pluginsGet } from "../../src/app/api/plugins/route";
import { POST } from "../../src/app/api/assistant/runs/route";
import { loadConversationMessages, saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { runManager } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";

type Seen = { conversationId: string; fromMessageId: string; removedIds: string[]; readBack?: number };
const g = globalThis as unknown as Record<string, Seen[] | undefined>;

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("item-truncate-observer");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  await resetItemPlugins();
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  for (const key of Object.keys(g)) if (key.startsWith("__truncSeen_")) delete g[key];
  await env.cleanup();
});

/** Install an item whose plugin registers `onTruncate` while it loads. Every
 *  call is recorded on globalThis under the item's own key; with `readBack`,
 *  the observer reads its own conversation first — through its own SDK, the
 *  call a real cleanup makes. */
async function itemWithObserver(opts: { readBack?: boolean; throws?: boolean; hookSet?: boolean } = {}): Promise<{ id: string; seen: () => Seen[] }> {
  const id = `trunc-item-${process.pid}-${++seq}`;
  const key = `__truncSeen_${id.replace(/-/g, "_")}`;
  g[key] = [];
  await installOwnItem({
    id,
    plugin: `
  sdk.conversations.onTruncate(async (e) => {
    ${opts.throws ? `throw new Error("cleanup failed: the records were locked");` : ""}
    const readBack = ${opts.readBack ? "(await sdk.conversations.read(e.conversationId)).length" : "undefined"};
    globalThis[${JSON.stringify(key)}].push({ ...e, readBack });
  });
  ${opts.hookSet ? `sdk.registerHooks({ id: "turn", hooks: { afterToolCall: async () => {} } });` : ""}
  return { activate: async () => {} };`,
  });
  return { id, seen: () => g[key]! };
}

async function agent(): Promise<string> {
  const id = `trunc-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\ntools: [file_read]\n---\nFixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

const script = (text: string, extra: Record<string, unknown> = {}) => `@@e2e ${JSON.stringify({ turns: [{ text, ...extra }] })}`;

/** POST /api/assistant/runs as the item's app — the broker's x-bos-app. */
async function startAsApp(itemId: string, body: Record<string, unknown>) {
  const res = await POST(
    new NextRequest("http://localhost/api/assistant/runs", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bos-app": itemId },
      body: JSON.stringify(body),
    }),
  );
  const json = (await res.json()) as { runId?: string; error?: string };
  if (json.runId) await runManager().get(json.runId)?.done;
  return { status: res.status, body: json };
}

/** An item conversation holding `messages`, saved by the store. */
async function conversationOf(itemId: string, agentId: string, messages: ChatMessage[]): Promise<string> {
  const id = await makeItemConversations(itemId).create({ agentId });
  await saveConversationMessages(id, agentId, messages);
  return id;
}

const turn = (userContent: string): ChatMessage[] => [
  { id: "u1", role: "user", content: userContent, createdAt: 1 },
  { id: "a1", role: "assistant", content: "The first answer.", createdAt: 2 },
];

// ── every cut fires it ─────────────────────────────────────────────────────

test("the item's own truncate fires its observer, naming the cut", async () => {
  const item = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, turn("hello"));

  await makeItemConversations(item.id).truncate(conv, "a1");

  expect(item.seen()).toEqual([{ conversationId: conv, fromMessageId: "a1", removedIds: ["a1"] }]);
});

test("REGENERATE fires it — the old reply is a cut like any other", async () => {
  const item = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, turn(script("A different answer.")));

  const { status, body } = await startAsApp(item.id, { conversationId: conv, agentId, editOfMessageId: "u1" });
  expect(status, body.error).toBe(201);

  // The user message is kept, so the cut starts at the old reply — and since
  // 064 the old reply is KEPT as a version of the turn, which the cut says.
  expect(item.seen()).toEqual([{ conversationId: conv, fromMessageId: "a1", removedIds: ["a1"], keptAs: { turnId: "u1", alternativeId: "a1" } }]);
  const after = await loadConversationMessages(conv);
  expect(after[0].id).toBe("u1");
  expect(after.map((m) => m.id)).not.toContain("a1");
});

test("an edit-and-resubmit fires it — the edited message is cut with its reply", async () => {
  const item = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, turn("hello"));

  const { status, body } = await startAsApp(item.id, { conversationId: conv, agentId, editOfMessageId: "u1", message: script("Edited answer.") });
  expect(status, body.error).toBe(201);

  expect(item.seen()).toEqual([{ conversationId: conv, fromMessageId: "u1", removedIds: ["u1", "a1"] }]);
});

test("a regenerate with nothing after the message cuts nothing, and says nothing", async () => {
  // A user message that was never answered (the reply failed before saving):
  // Regenerate answers it, and there is no cut to report.
  const item = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, [{ id: "u1", role: "user", content: script("Answer."), createdAt: 1 }]);

  const { status, body } = await startAsApp(item.id, { conversationId: conv, agentId, editOfMessageId: "u1" });
  expect(status, body.error).toBe(201);
  expect(item.seen()).toEqual([]);
});

// ── scope and lifetime ─────────────────────────────────────────────────────

test("it hears only its OWN conversations", async () => {
  const mine = await itemWithObserver();
  const theirs = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(theirs.id, agentId, turn("hello"));

  await makeItemConversations(theirs.id).truncate(conv, "a1");

  expect(theirs.seen()).toHaveLength(1);
  expect(mine.seen(), "an item heard a cut of another item's conversation").toEqual([]);
});

test("unloading the plugin releases the observer", async () => {
  // BOS releases the ledger, not the plugin — a deactivate() that forgot it
  // must not leave an unloaded plugin's code running on every cut.
  const item = await itemWithObserver();
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, [...turn("hello"), { id: "u2", role: "user", content: "again", createdAt: 3 }]);
  await unloadItemPlugin(item.id);

  await makeItemConversations(item.id).truncate(conv, "u2");

  expect(item.seen()).toEqual([]);
});

test("registering after the plugin has loaded is refused", async () => {
  // Like hook sets: registered while the plugin loads, so a reload replaces
  // its observer rather than stacking a second one.
  const id = `trunc-late-${process.pid}-${++seq}`;
  const key = `__truncSeen_${id.replace(/-/g, "_")}`;
  await installOwnItem({
    id,
    plugin: `
  globalThis[${JSON.stringify(key)}] = [];
  return {
    activate: async () => {
      setImmediate(() => {
        try { sdk.conversations.onTruncate(async () => {}); globalThis[${JSON.stringify(key)}].push("accepted"); }
        catch (err) { globalThis[${JSON.stringify(key)}].push(err.message); }
      });
    },
  };`,
  });
  await expect.poll(() => (g[key] as unknown as string[]).length).toBe(1);
  expect((g[key] as unknown as string[])[0]).toMatch(/while the plugin loads/);
});

// ── it cannot hurt the cut ─────────────────────────────────────────────────

test("an observer that READS its conversation completes — it is not run inside the write queue", async () => {
  // The store fired its observers from inside the conversation's single-writer
  // queue. An observer that reads the transcript — a real cleanup does — would
  // wait on the queue it is running in, forever.
  const item = await itemWithObserver({ readBack: true });
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, turn("hello"));

  await makeItemConversations(item.id).truncate(conv, "a1");

  expect(item.seen()).toEqual([{ conversationId: conv, fromMessageId: "a1", removedIds: ["a1"], readBack: 1 }]);
});

test("an observer that throws does not undo the cut, and its failure is visible on the plugin — in Settings → Hooks", async () => {
  // Read where the user reads it: GET /api/plugins, on the item's hook set.
  // The failure used to be recorded under the bare item id, which Settings →
  // Hooks never read (it reads each set's own id, `<item>:<set>`); this test
  // asserted lastErrorOf(item.id) directly — a fixture standing in for the
  // missing step (062 A-9).
  const item = await itemWithObserver({ throws: true, hookSet: true });
  const agentId = await agent();
  const conv = await conversationOf(item.id, agentId, turn("hello"));

  const removed = await makeItemConversations(item.id).truncate(conv, "a1");

  expect(removed).toEqual(["a1"]);
  expect((await loadConversationMessages(conv)).map((m) => m.id)).toEqual(["u1"]);
  const { plugins } = (await (await pluginsGet()).json()) as { plugins: { id: string; lastError?: { what: string; cause: string } }[] };
  const shown = plugins.find((p) => p.id === `${item.id}:turn`)?.lastError;
  expect(shown?.what).toMatch(/onTruncate/);
  expect(shown?.cause).toMatch(/the records were locked/);
});

// ── across module graphs ───────────────────────────────────────────────────

test("an observer registered in one module graph hears a cut made in another", async () => {
  // Next compiles instrumentation.ts — where item plugins load, so where
  // onTruncate is registered — and the route handlers — where a Regenerate
  // cuts — into SEPARATE module graphs, each with its own copy of every
  // module. The store kept its observers in a module-level `new Set()`, so in
  // production the item's observer sat in one graph's Set while the cut
  // notified the other's: every test above passed, and no item would ever
  // have been told. Two fresh instances stand in for the two graphs (as
  // tests/agent/write-queue-instances.test.ts does for the write queue).
  /* eslint-disable @typescript-eslint/no-require-imports */
  const MODULE = "../../src/lib/assistant/conversation-store";
  type Store = typeof import("../../src/lib/assistant/conversation-store");
  const fresh = (): Store => {
    const resolved = require.resolve(MODULE);
    const original = require.cache[resolved];
    delete require.cache[resolved];
    try {
      return require(MODULE) as Store;
    } finally {
      if (original) require.cache[resolved] = original;
      else delete require.cache[resolved];
    }
  };
  /* eslint-enable @typescript-eslint/no-require-imports */
  const pluginGraph = fresh();
  const routeGraph = fresh();
  expect(pluginGraph).not.toBe(routeGraph);

  const heard: string[][] = [];
  const end = pluginGraph.onConversationChanged((e) => void (e.kind === "truncated" && heard.push(e.removedIds)));
  try {
    await routeGraph.saveConversationMessages("c-two-graphs", "assistant", turn("hello"));
    await routeGraph.truncateAt("c-two-graphs", "a1", { ifRunning: "refuse" });
    expect(heard, "the cut was never heard in the graph the observer registered in").toEqual([["a1"]]);
  } finally {
    end();
  }
});
