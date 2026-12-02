// A scope's system prompt can be PROVIDED, not merely extended
// (060 FR-003, FR-003a, FR-004, FR-006, SC-001; design §3.4, §8 rows 3, 4).
//
//   npm run test:unit -- tests/assistant/system-prompt-provider.test.ts
//
// Before 060 the only way into the system prompt was `extendSystemPrompt`,
// which APPENDS. A role-play item cannot be a character that way: BOS's own
// instructions ("You are BrowserOS's assistant…", the skills index, the tool
// groups block) are still in front of it, and the model answers as BrowserOS
// wearing a costume. The character's prompt has to BE the prompt.
//
// So BOS's composition becomes the DEFAULT IMPLEMENTATION of a contract rather
// than the only path: `composeInstructionBlocks` produces the named blocks,
// a provider may compose them its own way, and `joinBlocks` is what runs when
// nobody does. The loop asserts here, through the real loop and real
// `composeHooks` — not by calling the hook directly, which would prove only
// that a function can be called.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { runAgentLoop, type AgentLoopDeps } from "../../src/lib/assistant/agent-loop";
import { composeHooks, RUN_HOOK_TIMEOUT_MS, type HookSet, type RunHooks, type ScopedHooks } from "../../src/lib/assistant/hooks";
import { joinBlocks, literalBlocks, type InstructionBlocks } from "../../src/lib/agent/instructions";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { gateGranting } from "./_gate";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { testHookContext } from "./_scoped-hooks";

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

/** BOS's blocks for these runs, standing in for composeInstructionBlocks —
 *  which reads agents, memory and skills off disk and is proved byte-identical
 *  by tests/agent/instruction-blocks-identical.test.ts. What matters here is
 *  that the loop offers them and honours the answer. */
const BOS_BLOCKS: InstructionBlocks = {
  dateTime: "Today is Monday.",
  defaultPrompt: "You are BrowserOS's assistant.",
  agentPrompt: "Be concise.",
  memory: "## Memory\nThe user prefers tea.",
  skills: "\n\n## Skills\n- none",
  mcp: "",
  knowledgeBases: "",
  toolGroups: "\n\n## Tools\n- none",
};

interface Run {
  /** Every system prompt the model was actually sent, in order. */
  systems: string[];
  result: Awaited<ReturnType<typeof runAgentLoop>>;
}

/** One real run of the real loop, with `sets` composed the way the product
 *  composes them. `source` is what BOS itself would supply. */
async function run(sets: HookSet[], source: string | InstructionBlocks = BOS_BLOCKS): Promise<Run> {
  const systems: string[] = [];
  const store: ChatMessage[] = [];
  const scoped: ScopedHooks = {
    hooks: composeHooks(sets),
    context: testHookContext({ runId: "r1", conversationId: "c1", agentId: "a1" }),
    sets,
  };
  const deps: AgentLoopDeps = {
    runId: "r1",
    conversationId: "c1",
    agentId: "a1",
    signal: new AbortController().signal,
    emit: () => undefined,
    streamTurn: async (o) => {
      systems.push(o.system);
      return { text: "done", toolCalls: [] };
    },
    composeSystem: async () => source,
    tools: {},
    gate: gateGranting([]),
    io: {
      loadMessages: async () => [...store],
      saveMessages: async (m) => void store.splice(0, store.length, ...m),
    },
    awaitFrontendResult: async () => ({ kind: "timeout" }),
    maxSteps: 2,
    toolTimeoutMs: 1000,
    hooks: scoped,
  };
  const result = await runAgentLoop(deps, { userMessage: { content: "hello" } });
  return { systems, result };
}

const set = (id: string, hooks: RunHooks): HookSet => ({ id, hooks, limitMs: RUN_HOOK_TIMEOUT_MS });

// ── Row 3: a provider's prompt is the prompt ────────────────────────────────

test("a provider's string IS the system prompt — BOS's composition is gone", async () => {
  const { systems } = await run([
    set("role-play:turn", { composeSystemPrompt: async () => "You are Marisol, keeper of the lighthouse." }),
  ]);

  expect(systems[0]).toBe("You are Marisol, keeper of the lighthouse.");
  // The point of the spec: not appended to, REPLACED. If BOS's own text is
  // still in there, the model is still BrowserOS wearing a costume.
  expect(systems[0]).not.toContain("You are BrowserOS's assistant.");
  expect(systems[0]).not.toContain("## Skills");
});

test("the provider receives BOS's blocks by name, and may place them itself", async () => {
  // A provider is not forced to discard everything: a character that still
  // wants the user's memory can place that block and no other.
  const { systems } = await run([
    set("role-play:turn", {
      composeSystemPrompt: async (_ctx, b) => `You are Marisol.\n\n${b.memory}`,
    }),
  ]);

  expect(systems[0]).toBe("You are Marisol.\n\n## Memory\nThe user prefers tea.");
});

test("SC-001: with no provider, the prompt is BOS's composition, unchanged", async () => {
  // The control. Every BOS chat in the product runs this path, and 060 must not
  // move it by one byte.
  const { systems } = await run([]);
  expect(systems[0]).toBe(joinBlocks(BOS_BLOCKS));

  // …and a set that registers OTHER hooks does not quietly become a provider.
  const withOthers = await run([set("voice", { extendSystemPrompt: async () => "Speak warmly." })]);
  expect(withOthers.systems[0]).toBe(`${joinBlocks(BOS_BLOCKS)}\n\nSpeak warmly.`);
});

test("FR-003a: extendSystemPrompt still appends AFTER a provider's prompt", async () => {
  // Voice cues are about how a reply is spoken, not who is speaking, so they
  // survive a character taking over the prompt. This is the one relationship
  // between the two hooks, and it is easy to get backwards.
  const { systems } = await run([
    set("role-play:turn", { composeSystemPrompt: async () => "You are Marisol." }),
    set("voice", { extendSystemPrompt: async () => "Speak warmly." }),
  ]);

  expect(systems[0]).toBe("You are Marisol.\n\nSpeak warmly.");
});

test("an ephemeral delegation's literal prompt keeps its exact bytes", async () => {
  // A delegated ephemeral agent carries a prompt that was never composed from
  // blocks. With no provider it must be sent verbatim — joining it through
  // joinBlocks would prepend a date-time separator it never had.
  const literal = "Summarise the following and stop.";
  const { systems } = await run([], literal);
  expect(systems[0]).toBe(literal);
});

test("…and a provider sees that literal prompt as the agent's own block", async () => {
  let seen: InstructionBlocks | undefined;
  const { systems } = await run(
    [set("x", { composeSystemPrompt: async (_c, b) => void (seen = b) || "replaced" })],
    "Summarise the following and stop.",
  );

  expect(systems[0]).toBe("replaced");
  expect(seen).toEqual(literalBlocks("Summarise the following and stop."));
  // Truthful, not padded: the other blocks are empty because they genuinely
  // do not exist for an ephemeral agent.
  expect(seen!.agentPrompt).toBe("Summarise the following and stop.");
  expect(seen!.defaultPrompt).toBe("");
});

// ── Row 4: declining, emptiness, and failure ────────────────────────────────

test("FR-004: ABSENT means \"not mine\" — BOS composes, and the turn proceeds", async () => {
  // Declining is not failing. A set scoped to many run kinds may want to
  // provide for some and not others.
  const { systems, result } = await run([set("picky", { composeSystemPrompt: async () => undefined })]);

  expect(systems[0]).toBe(joinBlocks(BOS_BLOCKS));
  expect(result.reason).toBe("completed");
});

test("FR-004: an EMPTY STRING is a deliberately empty prompt, not a decline", async () => {
  // The distinction the Clarify pass settled. Collapse the two — with `||`, or
  // by treating falsy as absent — and "no system prompt at all" becomes
  // inexpressible, which is a legitimate thing for a provider to want.
  const { systems } = await run([set("blank", { composeSystemPrompt: async () => "" })]);

  expect(systems[0]).toBe("");
  expect(systems[0]).not.toContain("BrowserOS");
});

test("FR-006: a provider that THROWS fails the turn, naming the set", async () => {
  const { systems, result } = await run([
    set("role-play:turn", {
      composeSystemPrompt: async () => {
        throw new Error("the character sheet could not be read");
      },
    }),
  ]);

  expect(result.reason).toBe("error");
  expect(result.error).toContain("role-play:turn");
  expect(result.error).toContain("composeSystemPrompt");
  // AND nothing was sent. A contained failure here would have quietly shipped
  // BOS's default prompt in the character's place — a plausible wrong value,
  // which is the worst case AGENTS.md §1.2 names.
  expect(systems, "no prompt may be sent when the provider failed").toEqual([]);
});

test("FR-006: a provider that TIMES OUT fails the turn the same way", async () => {
  const slow: HookSet = {
    id: "role-play:turn",
    limitMs: 20,
    hooks: { composeSystemPrompt: () => new Promise<string>(() => {}) },
  };
  const { systems, result } = await run([slow]);

  expect(result.reason).toBe("error");
  expect(result.error).toContain("role-play:turn");
  expect(systems).toEqual([]);
});

// ── the path the PRODUCT takes ──────────────────────────────────────────────

test("every starter supplies BLOCKS, so a real provider gets them by name", () => {
  // The tests above hand the loop blocks directly. If the product's starters
  // still hand it `composeInstructions`' joined string, every one of them
  // passes while a real provider receives one undifferentiated blob as
  // `agentPrompt` — FR-003's "by name" would be true only in the test.
  //
  // Structural because the alternative is booting a run: the rule is
  // "the LOOP joins, starters never do" (one mechanism, AGENTS.md §1.3).
  const offenders: string[] = [];
  for (const file of ["lib/assistant/start-run.ts", "lib/agent/subagents/runner.ts"]) {
    const text = readFileSync(join(SRC, file), "utf8");
    const line = text.split("\n").find((l) => /\bcomposeSystem:/.test(l));
    expect(line, `${file} has no composeSystem`).toBeTruthy();
    if (/composeInstructions\b/.test(line!)) offenders.push(`${file}: ${line!.trim()}`);
  }
  expect(offenders, "a starter that joins the blocks itself leaves nothing for a provider to place").toEqual([]);
});

test("joinBlocks is called in the agent loop and nowhere else in a run", () => {
  // Its other caller is composeInstructions itself, which is BOS's default
  // composition — the thing a provider replaces. A third caller would be a
  // second place the prompt gets assembled, which is how the costume bug
  // comes back.
  const callers = sourceFiles(SRC)
    .filter((f) => /\bjoinBlocks\(/.test(readFileSync(f, "utf8")))
    .map((f) => relative(SRC, f).split("\\").join("/"))
    .sort();
  expect(callers).toEqual(["lib/agent/instructions.ts", "lib/assistant/agent-loop.ts"]);
});

test("a contributor failing beside a provider does NOT fail the turn", async () => {
  // The asymmetry, stated as behaviour rather than as a table: the same throw
  // is fatal from a provider and contained from a contributor.
  const { systems, result } = await run([
    set("role-play:turn", { composeSystemPrompt: async () => "You are Marisol." }),
    set("voice", {
      extendSystemPrompt: async () => {
        throw new Error("voice config unreadable");
      },
    }),
  ]);

  expect(result.reason).toBe("completed");
  expect(systems[0]).toBe("You are Marisol.");
});
