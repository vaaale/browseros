// Renaming a conversation, or switching its agent, never touches its history.
//
//   npm run test:unit -- tests/assistant/conversation-meta-patch.test.ts
//
// The bug (src/lib/agent/conversations.ts, the "use client" store): both did a
// read-modify-write of the conversation file from the BROWSER —
//
//   const file = (await readConversationFile(id)) ?? { ...next, messages: [] };
//   await writeConversationFile({ ...file, title });
//
// and readConversationFile answered `null` for every failure. One failed read
// (a 500, a dropped request, a file mid-write) and the rename wrote the
// conversation back with no messages. Even with every read succeeding, the
// write sat on the browser's queue, not the server's, so it raced the agent
// loop's own saves — the race archive and feature-branch changes were already
// moved off this path for.
//
// The contract: both go through PATCH /api/assistant/conversations/<id>, which
// patches the metadata inside the server's per-conversation queue.
//
// Part 1 drives the real route against the real store. Part 2 drives the
// client store with `fetch` standing in for the server, and checks the client
// no longer writes a conversation file it read.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { existsSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";
import { PATCH } from "../../src/app/api/assistant/conversations/[conversationId]/route";

const HISTORY = [
  { id: "m1", role: "user", content: "hello" },
  { id: "m2", role: "assistant", content: "hi there" },
];

test.describe("PATCH /api/assistant/conversations/<id>", () => {
  let env: ReturnType<typeof useTestDataDir>;
  test.beforeEach(async () => {
    env = useTestDataDir("conversation-meta-patch");
    await vfs.mkdir(CHATS_DIR);
  });
  test.afterEach(() => env.cleanup());

  const patch = (id: string, body: unknown) =>
    PATCH(
      new NextRequest(`http://bos.test/api/assistant/conversations/${id}`, {
        method: "PATCH",
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      { params: Promise.resolve({ conversationId: id }) },
    );
  const read = async (id: string) => JSON.parse(await vfs.readText(conversationPath(id)));

  test("sets the title and the agent, and keeps every message", async () => {
    await vfs.writeText(conversationPath("c-1"), JSON.stringify({ id: "c-1", title: "Old", agentId: "assistant", createdAt: 1, messages: HISTORY }));

    expect((await patch("c-1", { title: "New title" })).status).toBe(200);
    expect((await patch("c-1", { agentId: "build-studio" })).status).toBe(200);

    const file = await read("c-1");
    expect(file.title).toBe("New title");
    expect(file.agentId).toBe("build-studio");
    expect(file.createdAt).toBe(1);
    expect(file.messages).toEqual(HISTORY);
  });

  test("a conversation that does not exist is a 404, and nothing is created", async () => {
    const res = await patch("c-missing", { title: "x" });
    expect(res.status).toBe(404);
    expect(existsSync(await vfs.hostPath(conversationPath("c-missing")))).toBe(false);
  });

  test("messages cannot be patched, and a patch must say something", async () => {
    await vfs.writeText(conversationPath("c-2"), JSON.stringify({ id: "c-2", title: "T", messages: HISTORY }));
    expect((await patch("c-2", { messages: [] })).status).toBe(400);
    expect((await patch("c-2", {})).status).toBe(400);
    expect((await patch("c-2", { title: 42 })).status).toBe(400);
    expect((await patch("c-2", "{not json")).status).toBe(400);
    expect((await read("c-2")).messages).toEqual(HISTORY);
  });
});

// ── Part 2: the client store ────────────────────────────────────────────────

type Req = { method: string; path: string; body?: Record<string, unknown> };

test.describe("the client conversation store", () => {
  // One worker, in order: the store is a module singleton the tests share.
  test.describe.configure({ mode: "default" });

  const files = new Map<string, string>();
  const requests: Req[] = [];
  let failReads = false;
  const GLOBALS = ["window", "localStorage", "sessionStorage"] as const;
  const savedFetch = globalThis.fetch;
  const savedGlobals = Object.fromEntries(GLOBALS.map((k) => [k, (globalThis as Record<string, unknown>)[k]]));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  test.beforeEach(() => {
    files.set(conversationPath("c-1"), JSON.stringify({ id: "c-1", title: "Old", agentId: "assistant", createdAt: 2, messages: HISTORY }));
    requests.length = 0;
    failReads = false;
  });

  test.beforeAll(() => {
    const fakeStorage = () => {
      const storage = new Map<string, string>();
      return { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) };
    };
    Object.assign(globalThis, { window: globalThis, localStorage: fakeStorage(), sessionStorage: fakeStorage() });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input), "http://bos.test");
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      requests.push({ method, path: url.pathname + url.search, body });
      if (url.pathname === "/api/fs") {
        const op = method === "GET" ? url.searchParams.get("op") : String(body?.op);
        const p = method === "GET" ? url.searchParams.get("path")! : String(body?.path);
        if (op === "mkdir") return json({ ok: true });
        if (op === "list") {
          const entries = [...files.keys()]
            .filter((f) => f.startsWith(p + "/"))
            .map((f) => ({ name: f.slice(p.length + 1), path: f, type: "file" }));
          return json({ entries });
        }
        if (op === "read") {
          if (failReads) return json({ error: "upstream read failed" }, 500);
          return files.has(p) ? json({ content: files.get(p) }) : json({ error: "ENOENT" }, 404);
        }
        if (op === "write") {
          files.set(p, String(body?.content));
          return json({ ok: true });
        }
      }
      // The server's side of the PATCH contract (Part 1 pins the real route).
      const m = url.pathname.match(/^\/api\/assistant\/conversations\/([^/]+)$/);
      if (m && method === "PATCH") {
        const p = conversationPath(decodeURIComponent(m[1]));
        if (!files.has(p)) return json({ ok: false, error: "not found" }, 404);
        files.set(p, JSON.stringify({ ...JSON.parse(files.get(p)!), ...body }));
        return json({ ok: true });
      }
      return json({ error: `unexpected ${method} ${url.pathname}` }, 404);
    }) as typeof fetch;
  });

  test.afterAll(() => {
    globalThis.fetch = savedFetch;
    for (const key of GLOBALS) {
      if (savedGlobals[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
      else (globalThis as Record<string, unknown>)[key] = savedGlobals[key];
    }
  });

  const messagesOf = (id: string) => JSON.parse(files.get(conversationPath(id))!).messages;
  const clientWritesTo = (id: string) =>
    requests.filter((r) => r.body?.op === "write" && r.body?.path === conversationPath(id));

  test("switching the agent while the file cannot be read keeps the history", async () => {
    const store = await import("../../src/lib/agent/conversations");
    await store.archiveConversationsForBranch("bos/testfixture-noconv"); // loads the list
    failReads = true;
    await store.setConversationAgent("c-1", "build-studio");
    expect(messagesOf("c-1")).toEqual(HISTORY);
    expect(JSON.parse(files.get(conversationPath("c-1"))!).agentId).toBe("build-studio");
    expect(clientWritesTo("c-1")).toEqual([]);
  });

  test("renaming while the file cannot be read keeps the history", async () => {
    const store = await import("../../src/lib/agent/conversations");
    await store.archiveConversationsForBranch("bos/testfixture-noconv"); // loads the list
    failReads = true;
    await store.renameConversation("c-1", "New title");
    expect(messagesOf("c-1")).toEqual(HISTORY);
    expect(JSON.parse(files.get(conversationPath("c-1"))!).title).toBe("New title");
    expect(clientWritesTo("c-1")).toEqual([]);
  });
});

// ── Part 3: `alternatives` is not metadata (spec 064 design §3.4) ──────────
//
// The kept versions of a reply live in the conversation file beside
// `messages`, under `alternatives`. `patchConversationMeta` skipped only
// `messages` and `id`, and `createConversation` spread an item's `meta` over
// the file — so an item's `patchMeta({ alternatives })` replaced every kept
// version, and `getConversationMeta` (which `sdk.conversations.list` reads for
// every chat) handed every one of them back as "metadata".

test.describe("alternatives are reserved", () => {
  let env: ReturnType<typeof useTestDataDir>;
  test.beforeEach(() => {
    env = useTestDataDir("conversation-meta-alternatives");
  });
  test.afterEach(() => env.cleanup());

  /** An item conversation whose one reply was kept as a version, through the
   *  cut a Regenerate makes. */
  async function withKeptVersion(itemId: string): Promise<string> {
    const { installConversationOwner } = await import("../apps/_item-fixture");
    const { makeItemConversations } = await import("../../src/lib/bos-plugins/item-conversations");
    const store = await import("../../src/lib/assistant/conversation-store");
    await installConversationOwner(itemId);
    const id = await makeItemConversations(itemId).create({ agentId: "assistant" });
    await store.saveConversationMessages(id, "assistant", HISTORY as never);
    await store.truncateAt(id, "m2", { ifRunning: "refuse", keep: "alternative" });
    expect((await store.loadConversationAlternatives(id)).turns.m1?.order, "the fixture kept m2").toEqual(["m2"]);
    return id;
  }

  test("an item's patchMeta({ alternatives }) does not touch the kept versions", async () => {
    const { makeItemConversations } = await import("../../src/lib/bos-plugins/item-conversations");
    const store = await import("../../src/lib/assistant/conversation-store");
    const id = await withKeptVersion("meta-alt-item");

    await makeItemConversations("meta-alt-item").patchMeta(id, { alternatives: {}, title: "Act Two" });

    expect((await store.loadConversationAlternatives(id)).turns.m1?.order).toEqual(["m2"]);
    expect((await store.getConversationMeta(id))?.title).toBe("Act Two");
  });

  test("create({ meta: { alternatives } }) does not write them, nor an id of its own", async () => {
    const { installConversationOwner } = await import("../apps/_item-fixture");
    const { makeItemConversations } = await import("../../src/lib/bos-plugins/item-conversations");
    const store = await import("../../src/lib/assistant/conversation-store");
    await installConversationOwner("meta-alt-create");
    const forged = { v: 1, turns: { m1: { order: ["x"], inactive: { x: [{ id: "x", role: "assistant", content: "forged" }] } } } };

    const id = await makeItemConversations("meta-alt-create").create({ meta: { alternatives: forged, id: "not-mine", title: "T" } });

    const file = await store.readConversationFile(id);
    expect(file?.alternatives).toBeUndefined();
    expect(file?.id).toBe(id);
    expect(file?.title).toBe("T");
  });

  test("getConversationMeta leaves them out", async () => {
    const store = await import("../../src/lib/assistant/conversation-store");
    const id = await withKeptVersion("meta-alt-read");
    expect(await store.getConversationMeta(id)).not.toHaveProperty("alternatives");
  });
});
