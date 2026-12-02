// 049-chat-steering, US2 / FR-011: switching between two LIVE conversations
// must be lossless. It was not — switching to a conversation whose run is still
// going injected a fake assistant message into its transcript:
//
//     _(The previous turn was interrupted before the assistant replied. Send a
//      message to continue.)_
//
// Call path (confirmed): AssistantChatV2 → openConversation() →
// loadHistory() → GET /api/assistant/conversations/<id>/messages →
// loadConversationMessages() → sanitizeLoadedMessages().
//
// `sanitizeLoadedMessages` exists to make a STALE mid-run tail inert so the
// frontend can never auto-resume a turn with no user input (see
// e2e/no-uncommanded-run.spec.ts). But it had no idea whether a run was
// ACTIVE: the agent loop persists after every step, so a healthy running
// conversation is ALSO "unsettled" mid-run — tail = a tool result, or an
// assistant message whose tool calls are still executing. Loading one hit the
// same branch and reported a live run as interrupted, and dropped the
// in-flight assistant turn (its tool cards) out of the transcript.
//
// The distinction is run status, so these tests pin both halves against the
// same fixture: run ACTIVE → untouched, run ENDED → inert as before.
//   npm run test:unit -- tests/assistant/sanitize-run-active.test.ts
import "../services/_stub-server-only";
import { NextRequest } from "next/server";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { sanitizeLoadedMessages } from "../../src/lib/agent/conversations-sanitize";

const NOTE_RE = /interrupted before the assistant replied/;

const user = { id: "u1", role: "user", content: "research the thing" };
const asstCall = {
  id: "a1",
  role: "assistant",
  content: "Searching…",
  toolCalls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } }],
};
const toolRes = { id: "t1", role: "tool", toolCallId: "c1", content: "results" };

function contents(messages: unknown[]): string[] {
  return messages.map((m) => String((m as { content?: unknown }).content ?? ""));
}

// ---- The policy, as a pure helper (run-active vs run-ended, directly) ----
test.describe("sanitizeLoadedMessages is run-aware", () => {
  test("a LIVE run's unsettled tail is left exactly as-is (no interrupted note)", () => {
    // What the loop has persisted after a tool settled, mid-run.
    const live = [user, asstCall, toolRes];
    expect(sanitizeLoadedMessages(live, { runActive: true })).toEqual(live);
    expect(contents(sanitizeLoadedMessages(live, { runActive: true })).join("\n")).not.toMatch(NOTE_RE);
  });

  test("a LIVE run's in-flight assistant turn is NOT dropped", () => {
    // Tool calls emitted and persisted, tool not answered yet: this message is
    // what renders the running tool cards. Dropping it blanks them out until
    // the replay re-appends it — after whatever else got appended meanwhile.
    const live = [user, asstCall];
    expect(sanitizeLoadedMessages(live, { runActive: true })).toEqual(live);
  });

  test("an ENDED run still gets the inert tail (the original invariant)", () => {
    const stale = [user, asstCall, toolRes];
    for (const out of [
      sanitizeLoadedMessages(stale) as { role?: string; content?: unknown }[],
      sanitizeLoadedMessages(stale, { runActive: false }) as { role?: string; content?: unknown }[],
    ]) {
      expect(out.slice(0, stale.length)).toEqual(stale);
      expect(out.length).toBe(stale.length + 1);
      expect(out[out.length - 1].role).toBe("assistant");
      expect(String(out[out.length - 1].content)).toMatch(NOTE_RE);
    }
  });

  test("an ENDED run still drops a dangling assistant turn with unanswered calls", () => {
    expect(sanitizeLoadedMessages([user, asstCall], { runActive: false })).toEqual([user]);
  });

  // 049 FR-010 + the `injected` marker. Two things cross here, and both are
  // easy to break without noticing:
  //   - a run that ends right after flushing a steer leaves a USER message as
  //     the transcript tail. `isSettled` says a user message is settled, so the
  //     inert-tail note must NOT be appended — if it were, every steered run
  //     would reopen claiming it was interrupted.
  //   - the marker is what the "Steering" tag is drawn from on a RELOAD, and
  //     sanitize/normalize are the only things between disk and the renderer.
  test("a transcript whose tail is a flushed steering message is already settled, and keeps its marker", () => {
    const steer = { id: "s1", role: "user", content: "use X instead", injected: true };
    const flushed = [user, asstCall, toolRes, steer];
    for (const opts of [undefined, { runActive: false }, { runActive: true }]) {
      const out = sanitizeLoadedMessages(flushed, opts) as { role?: string; injected?: boolean }[];
      expect(contents(out).join("\n")).not.toMatch(NOTE_RE);
      expect(out.length).toBe(flushed.length);
      expect(out[out.length - 1].injected).toBe(true);
    }
  });

  test("run-active still repairs non-incremental streaming artifacts", () => {
    // normalizeMessages is unconditional — a live transcript is still repaired.
    const dup = [{ id: "a9", role: "assistant", content: "<think>a</think>hi<think>a</think>" }];
    const out = sanitizeLoadedMessages(dup, { runActive: true }) as { content?: string }[];
    expect(out[0].content).toBe("<think>a</think>\nhi");
  });
});

// ---- The product path: the GET the chat actually calls when you switch ----
test.describe("GET /api/assistant/conversations/[id]/messages", () => {
  const CONV = "e2e-switch-to-a-live-run";
  const midRun = {
    id: CONV,
    title: "Live run",
    createdAt: Date.now(),
    agentId: "assistant",
    messages: [user, asstCall, toolRes],
  };

  async function readBack(): Promise<{ role?: string; content?: unknown }[]> {
    const { GET } = await import("../../src/app/api/assistant/conversations/[conversationId]/messages/route");
    // A real request: the route reads its headers to learn who is calling
    // (059 FR-007). No x-bos-app header means BOS's own chat, which owns CONV.
    const req = new NextRequest(`http://bos.test/api/assistant/conversations/${CONV}/messages`);
    const res = await GET(req, { params: Promise.resolve({ conversationId: CONV }) });
    const body = (await res.json()) as { messages: { role?: string; content?: unknown }[] };
    return body.messages;
  }

  test("a conversation with an ACTIVE run loads untouched; once it ends, the tail goes inert", async () => {
    const env = useTestDataDir("sanitize-run-active");
    const vfs = await import("../../src/os/vfs");
    const { runManager } = await import("../../src/lib/assistant/run-manager");
    await vfs.mkdir("/Documents/Chats");
    await vfs.writeText(`/Documents/Chats/${CONV}.json`, JSON.stringify(midRun, null, 2));

    const manager = runManager();
    const run = manager.create(CONV, "assistant");
    try {
      expect(manager.activeInThisProcess(CONV)?.id).toBe(run.id);

      // Switching TO this conversation while its run is live.
      const live = await readBack();
      expect(live).toEqual(midRun.messages);
      expect(contents(live).join("\n")).not.toMatch(NOTE_RE);

      // Same bytes on disk, run now over: the inert tail must come back.
      manager.finish(run, "completed");
      expect(manager.activeInThisProcess(CONV)).toBeUndefined();
      const ended = await readBack();
      expect(ended.length).toBe(midRun.messages.length + 1);
      expect(String(ended[ended.length - 1].content)).toMatch(NOTE_RE);
    } finally {
      manager.finish(run, "cancelled");
      await env.cleanup();
    }
  });
});
