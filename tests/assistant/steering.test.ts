// 049-chat-steering US1 — mid-run steering: the per-run inbox and the agent
// loop's drain seam.
//
//   npm run test:unit -- tests/assistant/steering.test.ts
//
// The bug these reproduce on the pre-049 build: there was no seam at all. A
// message sent into a conversation with an active run could only ever be a 409
// (`startAssistantRun` threw ActiveRunError for any send that was not an
// edit-resubmit), so a correction typed mid-run was either refused or, once the
// run ended, read as a brand-new task. Every assertion below therefore fails on
// the base build at the import/compile step — `RunManager.enqueueInjection`,
// `drainInbox`, `closeInbox`, `AgentLoopDeps.drainInjections` and the
// `injected_message` event did not exist.
//
// These drive the REAL RunManager rather than a stand-in queue: the contract
// under test spans enqueue (manager) → emit (event log) → drain (loop) →
// persist (transcript), and a fixture that stood in for the manager could not
// detect the half of it the manager owns.

import { test } from "@playwright/test";
import { strict as assert } from "node:assert";

import { runAgentLoop, type AgentLoopDeps, type StreamTurn, type TurnResult } from "../../src/lib/assistant/agent-loop";
import { RunManager, type Run } from "../../src/lib/assistant/run-manager";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { RunEventInput } from "../../src/lib/assistant/run-events";
import type { AssistantTool, ToolGateConfig } from "../../src/lib/assistant/tools";

type TurnScript = TurnResult | ((opts: Parameters<StreamTurn>[0]) => Promise<TurnResult>);

function openGate(): ToolGateConfig {
  return { allow: new Set(), deferred: new Set(), registryIds: new Set(), descriptions: {} };
}

function userMsg(content: string): ChatMessage {
  return { id: `inj-${content}`, role: "user", content };
}

interface Harness {
  deps: AgentLoopDeps;
  manager: RunManager;
  run: Run;
  store: { messages: ChatMessage[] };
  /** Every `messages` array the loop handed the provider, per turn. */
  seenByModel: ChatMessage[][];
  events: RunEventInput[];
  /** Enqueue a steering message exactly as the runs route does. */
  steer: (content: string) => boolean;
}

function harness(opts: {
  turns: TurnScript[];
  tools?: Record<string, AssistantTool>;
  maxSteps?: number;
}): Harness {
  const manager = new RunManager();
  const run = manager.create("c-steer", "default_agent");
  const store = { messages: [] as ChatMessage[] };
  const events: RunEventInput[] = [];
  const seenByModel: ChatMessage[][] = [];
  let i = 0;

  const deps: AgentLoopDeps = {
    runId: run.id,
    conversationId: "c-steer",
    agentId: "default_agent",
    signal: run.abort.signal,
    // The manager is the real event log here, so `injected_message` ordering
    // and payload are the product's, not the test's.
    emit: (e) => {
      events.push(e);
      manager.emit(run, e);
    },
    streamTurn: async (turnOpts) => {
      seenByModel.push([...turnOpts.messages]);
      const turn = opts.turns[i++];
      if (!turn) throw new Error(`scripted provider exhausted at turn ${i}`);
      return typeof turn === "function" ? turn(turnOpts) : turn;
    },
    composeSystem: async () => "system prompt",
    tools: opts.tools ?? {},
    gate: openGate(),
    io: {
      loadMessages: async () => [...store.messages],
      saveMessages: async (m) => {
        store.messages = [...m];
      },
    },
    awaitFrontendResult: async () => ({ kind: "timeout" }),
    drainInjections: () => manager.drainInbox(run),
    closeInjections: () => manager.closeInbox(run),
    maxSteps: opts.maxSteps ?? 8,
    toolTimeoutMs: 5000,
  };

  return {
    deps,
    manager,
    run,
    store,
    events,
    seenByModel,
    steer: (content) => manager.enqueueInjection(run, userMsg(content)),
  };
}

const roles = (messages: ChatMessage[]) => messages.map((m) => `${m.role}:${m.content}`);

test.describe("049 FR-003/FR-008 — the per-run inbox", () => {
  test("enqueue announces the message immediately and marks it injected", () => {
    const m = new RunManager();
    const run = m.create("c1", "a1");

    assert.equal(m.enqueueInjection(run, userMsg("use X instead")), true);

    const emitted = run.events.filter((e) => e.type === "injected_message");
    assert.equal(emitted.length, 1, "one injected_message event per injection (FR-008)");
    const event = emitted[0] as Extract<(typeof emitted)[number], { type: "injected_message" }>;
    assert.equal(event.message.role, "user", "a PLAIN user message, no wrapper (FR-005)");
    assert.equal(event.message.content, "use X instead", "…and no synthetic text around it");
    assert.equal(event.message.injected, true, "carries the marker that drives the Steering tag (FR-009)");
  });

  test("drains in arrival order and leaves the inbox empty", () => {
    const m = new RunManager();
    const run = m.create("c1", "a1");
    m.enqueueInjection(run, userMsg("first"));
    m.enqueueInjection(run, userMsg("second"));

    assert.deepEqual(m.drainInbox(run).map((x) => x.content), ["first", "second"]);
    assert.deepEqual(m.drainInbox(run), [], "a second drain yields nothing — no re-delivery");
  });

  test("a finished run accepts nothing, and closeInbox refuses everything after it", () => {
    const m = new RunManager();
    const run = m.create("c1", "a1");
    m.enqueueInjection(run, userMsg("still in time"));

    // The loop's LAST drain: takes the remainder and shuts the door in one step,
    // so a message can never be accepted once nothing is left to deliver it.
    assert.deepEqual(m.closeInbox(run).map((x) => x.content), ["still in time"]);
    assert.equal(m.enqueueInjection(run, userMsg("too late")), false);
    assert.equal(run.inbox.length, 0, "a refused injection is NOT silently queued");

    const other = m.create("c2", "a1");
    m.finish(other, "completed");
    assert.equal(m.enqueueInjection(other, userMsg("nope")), false, "a terminal run refuses too");
  });
});

test.describe("049 FR-004/FR-005 — the loop drains between steps", () => {
  test("an injection lands after the last settled tool result, before the next model turn", async () => {
    const h = harness({
      turns: [
        // Turn 1 calls a tool. The steer is sent WHILE that tool is executing —
        // the acceptance scenario that must never splice into a tool call.
        { text: "looking it up", toolCalls: [{ id: "c1", name: "lookup", arguments: "{}" }] },
        { text: "re-focused on X", toolCalls: [] },
      ],
      tools: {
        lookup: {
          name: "lookup",
          description: "",
          parameters: { type: "object", properties: {} },
          execution: "server",
          execute: async () => {
            // Mid-tool-call: accepted, but must not interrupt this call.
            assert.equal(h.steer("search for X instead of Y"), true);
            return "found Y";
          },
        },
      },
    });

    const result = await runAgentLoop(h.deps, { userMessage: { content: "research Y" } });
    assert.equal(result.reason, "completed", "the run continues — steering never restarts it (FR-005)");

    assert.deepEqual(roles(h.store.messages), [
      "user:research Y",
      "assistant:looking it up",
      "tool:found Y",
      // After the settled tool result and before the next turn — FR-004.
      "user:search for X instead of Y",
      "assistant:re-focused on X",
    ]);
    const injected = h.store.messages[3];
    assert.equal(injected.injected, true, "persisted WITH the marker, so a reload still tags it");
    assert.equal(injected.id, "inj-search for X instead of Y", "the same message object the event carried");

    // FR-005: the model's SECOND turn sees the correction — this is what makes
    // the agent actually change course inside the same run (SC-003).
    const secondTurnContext = roles(h.seenByModel[1]);
    assert.ok(
      secondTurnContext.includes("user:search for X instead of Y"),
      `the next model turn must see the steer; saw ${JSON.stringify(secondTurnContext)}`,
    );
    assert.ok(!roles(h.seenByModel[0]).includes("user:search for X instead of Y"), "…and the turn already in flight did not");
  });

  test("the drain does NOT re-emit a `message` event (a live viewer would render it twice)", async () => {
    const h = harness({
      turns: [
        { text: "one", toolCalls: [{ id: "c1", name: "noop", arguments: "{}" }] },
        { text: "two", toolCalls: [] },
      ],
      tools: {
        noop: {
          name: "noop",
          description: "",
          parameters: { type: "object", properties: {} },
          execution: "server",
          execute: async () => {
            h.steer("a correction");
            return "ok";
          },
        },
      },
    });
    await runAgentLoop(h.deps, { userMessage: { content: "go" } });

    const announcements = h.run.events.filter(
      (e) =>
        (e.type === "injected_message" || e.type === "message") &&
        (e as { message: ChatMessage }).message.content === "a correction",
    );
    assert.equal(announcements.length, 1, "exactly one event announces the injected message (ADR-4)");
    assert.equal(announcements[0].type, "injected_message");
  });

  test("several injections in one step window arrive in order, deterministically", async () => {
    const h = harness({
      turns: [
        { text: "working", toolCalls: [{ id: "c1", name: "noop", arguments: "{}" }] },
        { text: "done", toolCalls: [] },
      ],
      tools: {
        noop: {
          name: "noop",
          description: "",
          parameters: { type: "object", properties: {} },
          execution: "server",
          execute: async () => {
            h.steer("one");
            h.steer("two");
            h.steer("three");
            return "ok";
          },
        },
      },
    });
    await runAgentLoop(h.deps, { userMessage: { content: "go" } });

    assert.deepEqual(
      h.store.messages.filter((m) => m.injected).map((m) => m.content),
      ["one", "two", "three"],
      "arrival order, regardless of how they were timed within the step (FR-004)",
    );
  });
});

test.describe("049 FR-010 — a run that ends before the next drain loses nothing", () => {
  test("an injection during the FINAL text-only turn is persisted as a queued user message", async () => {
    const h = harness({
      turns: [
        async () => {
          // The last turn: no tool calls, so the loop returns straight after it
          // and there is no next step boundary to drain at.
          h.steer("one more thing");
          return { text: "all done", toolCalls: [] };
        },
      ],
    });

    const result = await runAgentLoop(h.deps, { userMessage: { content: "go" } });
    assert.equal(result.reason, "completed");
    assert.deepEqual(roles(h.store.messages), ["user:go", "assistant:all done", "user:one more thing"]);
    assert.equal(h.store.messages.at(-1)?.injected, true);
    assert.equal(h.run.inboxClosed, true, "the loop closed the inbox on its way out");
  });

  test("a CANCELLED run still flushes what was already accepted", async () => {
    const h = harness({
      turns: [
        async () => {
          h.steer("late correction");
          h.run.abort.abort();
          return { text: "partial", toolCalls: [] };
        },
      ],
    });

    const result = await runAgentLoop(h.deps, { userMessage: { content: "go" } });
    assert.equal(result.reason, "cancelled");
    assert.deepEqual(
      h.store.messages.filter((m) => m.injected).map((m) => m.content),
      ["late correction"],
      "SC-002: a steer the server accepted is never silently dropped, on ANY exit path",
    );
  });

  test("a run that dies before reading the transcript does not overwrite the file", async () => {
    // The flush writes the WHOLE transcript. If it ran before io.loadMessages
    // had populated it, the conversation on disk would be replaced by just the
    // injections — the one way this feature could destroy history.
    const manager = new RunManager();
    const run = manager.create("c-doomed", "a1");
    manager.enqueueInjection(run, userMsg("hello"));
    let saved = false;

    const result = await runAgentLoop(
      {
        runId: run.id,
        conversationId: "c-doomed",
        agentId: "a1",
        signal: run.abort.signal,
        emit: () => undefined,
        streamTurn: async () => ({ text: "", toolCalls: [] }),
        composeSystem: async () => "s",
        tools: {},
        gate: openGate(),
        io: {
          loadMessages: async () => {
            throw new Error("disk is on fire");
          },
          saveMessages: async () => {
            saved = true;
          },
        },
        awaitFrontendResult: async () => ({ kind: "timeout" }),
        drainInjections: () => manager.drainInbox(run),
        closeInjections: () => manager.closeInbox(run),
        maxSteps: 4,
        toolTimeoutMs: 1000,
      },
      { userMessage: { content: "go" } },
    );

    assert.equal(result.reason, "error");
    assert.equal(saved, false, "nothing was written over the unread transcript");
  });
});
