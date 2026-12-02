// Speech cues are separated from a reply where model text enters BOS, so nothing
// downstream ever shows or copies them (spec 054 §3, acceptance 1–4).
//
//   npm run test:unit -- tests/assistant/speech-cues.test.ts
//
// The agent writes `[[amusement]]`, `[[long_pause]]` … for the voice. Before
// 054 its text went verbatim into `text_delta` and `content`, so every consumer
// — the chat, titles, memory, integrations, copy — would have shown them. The
// contract: `text_delta` and `content` are clean, the cues travel as `cue`
// events and `ChatMessage.cues`, and only the model's own context gets them
// back inline.
//
// Driven through runAgentLoop with a scripted provider that streams the raw
// text in awkward delta splits, because that is where the boundary is.

import { test, expect } from "@playwright/test";
import { runAgentLoop, type AgentLoopDeps, type StreamTurn } from "../../src/lib/assistant/agent-loop";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { RunEventInput } from "../../src/lib/assistant/run-events";
import type { FrontendOutcome } from "../../src/lib/assistant/run-manager";

interface Run {
  events: RunEventInput[];
  saved: ChatMessage[];
  /** The messages each model turn was given — the model's own context. */
  modelInputs: ChatMessage[][];
}

/** One run; each scripted turn is a list of raw text deltas. */
async function run(turns: string[][], history: ChatMessage[] = []): Promise<Run> {
  const out: Run = { events: [], saved: [], modelInputs: [] };
  let i = 0;
  const streamTurn: StreamTurn = async ({ messages, onDelta, messageId }) => {
    out.modelInputs.push(messages.map((m) => ({ ...m })));
    const deltas = turns[i++] ?? [];
    for (const delta of deltas) onDelta({ kind: "text", messageId, delta });
    return { text: deltas.join(""), toolCalls: [] };
  };
  const deps: AgentLoopDeps = {
    runId: "run-cues",
    conversationId: "c-cues",
    agentId: "default_agent",
    signal: new AbortController().signal,
    emit: (e) => void out.events.push(e),
    streamTurn,
    composeSystem: async () => "system",
    tools: {},
    gate: { allow: new Set(), deferred: new Set(), registryIds: new Set(), descriptions: {} },
    io: {
      loadMessages: async () => [...history],
      saveMessages: async (m) => {
        out.saved = [...m];
      },
    },
    awaitFrontendResult: async () => ({ kind: "timeout" }) as FrontendOutcome,
    maxSteps: 4,
    toolTimeoutMs: 5000,
  };
  await runAgentLoop(deps, { userMessage: { content: "hi" } });
  return out;
}

const streamed = (r: Run) =>
  r.events.filter((e): e is Extract<RunEventInput, { type: "text_delta" }> => e.type === "text_delta").map((e) => e.delta).join("");
const cueEvents = (r: Run) =>
  r.events.filter((e): e is Extract<RunEventInput, { type: "cue" }> => e.type === "cue").map(({ at, name, value }) => ({ at, name, ...(value !== undefined ? { value } : {}) }));
const reply = (r: Run) => r.saved.filter((m) => m.role === "assistant").at(-1)!;

test("cues split across deltas are separated: clean text, cue events, cues persisted beside content (AC1)", async () => {
  const r = await run([["[[amu", "sement]] That's a fun one.", " It breaks [[long_", "pause]]on Tuesdays."]]);
  expect(streamed(r)).toBe(" That's a fun one. It breaks on Tuesdays.");
  expect(cueEvents(r)).toEqual([
    { at: 0, name: "amusement" },
    { at: 29, name: "long_pause" },
  ]);
  const m = reply(r);
  expect(m.content).toBe(" That's a fun one. It breaks on Tuesdays.");
  expect(m.cues).toEqual([
    { at: 0, name: "amusement" },
    { at: 29, name: "long_pause" },
  ]);
});

test("a cue may carry a value, across lines", async () => {
  const r = await run([["Fine.[[state: tired,\nirritated]] Next."]]);
  expect(streamed(r)).toBe("Fine. Next.");
  expect(reply(r).cues).toEqual([{ at: 5, name: "state", value: "tired,\nirritated" }]);
});

test("code, Bash tests and prose wiki-links are never cues (AC2)", async () => {
  const text = [
    "Use `if [[ -f x ]]` or `[[amusement]]` in code.",
    "```bash\n[[ -d dir ]] && echo [[amusement]]\n```",
    "~~~\n[[sigh]]\n~~~",
    "See [[Page Title]], arr[[0]] and [[ spaced ]].",
  ].join("\n");
  // Delta boundaries inside the fences and the inline span.
  const r = await run([[text.slice(0, 9), text.slice(9, 60), text.slice(60, 75), text.slice(75)]]);
  expect(streamed(r)).toBe(text);
  expect(cueEvents(r)).toEqual([]);
  expect(reply(r).cues).toBeUndefined();
});

test("a cue that never closes is released as text at the end of the turn (AC3)", async () => {
  const r = await run([["Almost done [[amusement"]]);
  expect(streamed(r)).toBe("Almost done [[amusement");
  expect(reply(r).content).toBe("Almost done [[amusement");
  expect(reply(r).cues).toBeUndefined();
});

test("a reply without cues is unchanged and carries no cues field", async () => {
  const r = await run([["Plain ", "reply."]]);
  expect(streamed(r)).toBe("Plain reply.");
  expect(reply(r)).not.toHaveProperty("cues");
});

test("the model's own context gets its cues back inline; the transcript keeps them out (AC4)", async () => {
  const history: ChatMessage[] = [
    { id: "u1", role: "user", content: "joke?" },
    { id: "a1", role: "assistant", content: " Why not. Ha.", cues: [{ at: 0, name: "amusement" }, { at: 9, name: "laughter" }] },
  ];
  const r = await run([["Sure."]], history);
  const prior = r.modelInputs[0]!.find((m) => m.id === "a1")!;
  expect(prior.content).toBe("[[amusement]] Why not.[[laughter]] Ha.");
  // The conversation as saved still has it clean.
  expect(r.saved.find((m) => m.id === "a1")!.content).toBe(" Why not. Ha.");
});

// The live stream (CueFilter over deltas) and the persisted content
// (separateCues over the whole turn) are computed separately. They must agree
// however the provider happens to split the text — every split point is tried.
test("streaming and one-shot separation agree at every split point", async () => {
  const { CueFilter, separateCues } = await import("../../src/lib/cues/cues");
  const corpus = [
    "[[amusement]] That's a fun one. It breaks [[long_pause]]on Tuesdays.",
    "Fine.[[state: tired,\nirritated]] Next. [[sigh]]",
    "Use `if [[ -f x ]]` then\n```bash\n[[ -d d ]] && [[sigh]]\n```\nafter [[laughter]] ok",
    "~~~\n[[x]]\n~~~\n[[Page]] [[ a ]] arr[[0]] [[[sigh]] end [[open",
    "a ``code with ` inside`` and `unclosed\n\nnext [[sigh]]",
  ];
  for (const text of corpus) {
    const whole = separateCues(text);
    for (let a = 0; a <= text.length; a++) {
      for (const b of [a, Math.min(text.length, a + 1), Math.min(text.length, a + 7)]) {
        const f = new CueFilter();
        const parts = [f.push(text.slice(0, a)), f.push(text.slice(a, b)), f.push(text.slice(b)), f.end()];
        const streamedText = parts.map((p) => p.text).join("");
        const streamedCues = parts.flatMap((p) => p.cues);
        expect({ text: streamedText, cues: streamedCues }, `split at ${a}/${b} of ${JSON.stringify(text)}`).toEqual({ text: whole.content, cues: whole.cues });
      }
    }
  }
});
