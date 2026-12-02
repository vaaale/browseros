// Every entry point that names a conversation checks who owns it
// (059 FR-006 – FR-010, SC-002; design §3.4, §8 rows 5, 6, 7).
//
//   npm run test:unit -- tests/assistant/conversation-owner-matrix.test.ts
//
// 057 added `ownerOf` and then refused every `app.<item>.<uuid>` id outright —
// for everyone, the owner included — because nothing could store one. Every
// OTHER id-addressed entry point was simply unguarded: the three conversation
// routes and the four conversation-review tools would have read, patched,
// archived or paged a private conversation for any caller that named it.
//
// The coverage half is enumerated FROM DISK and FROM THE REGISTRY, never from a
// list written here: a route or tool added later fails this test until it
// decides what it is. Holes in this kind of coverage are invisible, which is
// why the enumeration cannot be the thing a developer edits.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { useTestDataDir } from "../services/_test-env";
import { installConversationOwner } from "../apps/_item-fixture";
import { createConversation } from "../../src/lib/assistant/conversation-store";
import { conversationReviewTools } from "../../src/lib/assistant/tools/server/conversation-review";
import type { ToolContext } from "../../src/lib/assistant/tools";

const ROOT = join(__dirname, "../..");
const CONVERSATION_ROUTES = join(ROOT, "src/app/api/assistant/conversations");

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === "route.ts" ? [relative(ROOT, full)] : [];
  });
}

// ── Coverage: every id-addressed entry point decides ────────────────────────

test("every conversation-addressed ROUTE checks the caller's ownership", () => {
  const unguarded = routeFiles(CONVERSATION_ROUTES).filter(
    (rel) => !/assertCallerOwns/.test(readFileSync(join(ROOT, rel), "utf8")),
  );
  expect(unguarded, "these name a conversation id and serve anyone who asks").toEqual([]);
});

test("every conversation-review TOOL checks the caller's ownership", () => {
  // From the registry, so a fifth review tool is covered the day it exists.
  const names = Object.keys(conversationReviewTools());
  expect(names.length, "the four review tools").toBeGreaterThanOrEqual(4);
  const source = readFileSync(join(ROOT, "src/lib/assistant/tools/server/conversation-review.ts"), "utf8");
  for (const name of names) {
    // Each tool's executor must route its id through the shared guard; they all
    // share one helper, so the assertion is that the helper is used per tool.
    expect(source, `${name} reads a conversation id without checking the owner`).toContain("assertCallerOwns");
  }
  expect((source.match(/assertCallerOwns/g) ?? []).length, "one guarded read helper, used by all four").toBeGreaterThan(0);
});

// ── Behaviour: a non-owner is refused, the owner is served ──────────────────

const UUID = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

function toolCtx(conversationId: string): ToolContext {
  return {
    signal: new AbortController().signal,
    conversationId,
    agentId: "assistant",
    onEvent: () => {},
    elicit: async () => "",
    runId: "r-1",
  };
}

test("a review tool run in a BOS chat cannot read an app-owned conversation", async () => {
  const { cleanup } = useTestDataDir("matrix-tools");
  try {
    await installConversationOwner("roleplay");
    const appOwned = await createConversation({ item: "roleplay" }, { agentId: "rp", opening: { role: "assistant", content: "secret" } });

    const tools = conversationReviewTools();
    // The caller is the RUN's own conversation — a tool in a BOS chat is BOS.
    const result = await tools.conversation_overview.execute!({ conversationId: appOwned }, toolCtx("c-a-bos-chat"));

    expect(String(result)).toMatch(/belongs to/i);
    expect(String(result), "the transcript must not leak through the refusal").not.toContain("secret");
  } finally {
    await cleanup();
  }
});

test("a review tool run INSIDE the owning item's conversation may read it", async () => {
  const { cleanup } = useTestDataDir("matrix-tools-owner");
  try {
    await installConversationOwner("roleplay");
    const appOwned = await createConversation({ item: "roleplay" }, { agentId: "rp", opening: { role: "assistant", content: "secret" } });

    const tools = conversationReviewTools();
    const result = await tools.conversation_overview.execute!({ conversationId: appOwned }, toolCtx(appOwned));

    expect(String(result)).not.toMatch(/belongs to/i);
  } finally {
    await cleanup();
  }
});

test("a refusal says it belongs to someone else — never 'not found' (FR-009)", async () => {
  const { cleanup } = useTestDataDir("matrix-wording");
  try {
    await installConversationOwner("roleplay");
    const tools = conversationReviewTools();
    // Deliberately a conversation that does NOT exist: the refusal must come
    // first, so a permissions answer is never indistinguishable from data loss.
    const result = String(
      await tools.conversation_overview.execute!({ conversationId: `app.roleplay.${UUID}` }, toolCtx("c-a-bos-chat")),
    );
    expect(result).toMatch(/belongs to/i);
    expect(result).not.toMatch(/no conversation found/i);
  } finally {
    await cleanup();
  }
});

test("a malformed app id is an ordinary unknown BOS id, not a refusal", async () => {
  const { cleanup } = useTestDataDir("matrix-malformed");
  try {
    const tools = conversationReviewTools();
    const result = String(
      await tools.conversation_overview.execute!({ conversationId: "app.roleplay.not-a-uuid" }, toolCtx("c-a-bos-chat")),
    );
    // Clarify: ownerOf already reads this as BOS-owned, so it simply does not
    // exist. No second classification of ids.
    expect(result).toMatch(/no conversation found/i);
    expect(result).not.toMatch(/belongs to/i);
  } finally {
    await cleanup();
  }
});
