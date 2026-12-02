// A conversation route names a busy lock as one — not as a bare 500 (spec 064
// design §11, FR-013; 063).
//
//   npm run test:unit -- tests/assistant/conversation-route-errors.test.ts
//
// REPRODUCTION. Since 063 every write to a conversation takes its
// cross-process lock, and a lock that cannot be had within LOCK_WAIT_MS throws
// ConversationBusyError naming who holds it. `…/messages` kept an error mapping
// of its own that predates it, and sent everything it did not list to
//
//   return NextResponse.json({ error: (e as Error).message }, { status: 500 });
//
// — so "another process is writing this conversation; try again" reached the
// page as BOS having failed. The new `…/alternatives` route answers through
// the one mapping, `conversationErrorResponse`; this moves `…/messages` onto
// it, so the two cannot drift.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { DELETE, PATCH } from "../../src/app/api/assistant/conversations/[conversationId]/messages/route";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { withConversationLock } from "../../src/lib/locks/conversation-lock";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const ROOT = join(__dirname, "../..");

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("conversation-route-errors");
});
test.afterEach(() => env.cleanup());

const TURN: ChatMessage[] = [
  { id: "u1", role: "user", content: "hello" },
  { id: "a1", role: "assistant", content: "hi" },
];
const params = (conversationId: string) => ({ params: Promise.resolve({ conversationId }) });

/** Hold the conversation's write lock while `fn` runs — as another process
 *  writing it would. */
async function whileLocked<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let taken!: () => void;
  const isTaken = new Promise<void>((r) => (taken = r));
  const holder = withConversationLock(conversationId, async () => {
    taken();
    await held;
  });
  await isTaken;
  try {
    return await fn();
  } finally {
    release();
    await holder;
  }
}

test("DELETE …/messages under a held lock answers 503 naming the holder", async () => {
  test.setTimeout(20_000);
  await saveConversationMessages("c-route-busy-del", "assistant", TURN);
  const res = await whileLocked("c-route-busy-del", () =>
    DELETE(new NextRequest("http://localhost/api/assistant/conversations/c-route-busy-del/messages", { method: "DELETE" }), params("c-route-busy-del")),
  );
  expect(res.status).toBe(503);
  expect(((await res.json()) as { error: string }).error).toContain(`pid ${process.pid}`);
});

test("PATCH …/messages (a rating) under a held lock answers 503 naming the holder", async () => {
  test.setTimeout(20_000);
  await saveConversationMessages("c-route-busy-patch", "assistant", TURN);
  const res = await whileLocked("c-route-busy-patch", () =>
    PATCH(
      new NextRequest("http://localhost/api/assistant/conversations/c-route-busy-patch/messages", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId: "a1", feedback: { rating: "up" } }),
      }),
      params("c-route-busy-patch"),
    ),
  );
  expect(res.status).toBe(503);
});

test("the route keeps no error mapping of its own", () => {
  const route = readFileSync(join(ROOT, "src/app/api/assistant/conversations/[conversationId]/messages/route.ts"), "utf8");
  expect(route).toContain("conversationErrorResponse(");
  expect(route).not.toMatch(/instanceof (ActiveRunError|NoTurnToDeleteError|ConversationNotFoundError|MessageNotFoundError|ConversationNotYoursError)/);
});
