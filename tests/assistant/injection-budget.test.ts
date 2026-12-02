// An injection's size is reserved OUT of compaction's budget, before
// compaction runs (060 FR-015, ADR-4; design §3.0, §3.5).
//
//   npm run test:unit -- tests/assistant/injection-budget.test.ts
//
// This is the whole reason the turn has two injection steps rather than one.
// Injections are COMPUTED at step 3 and INSERTED at step 5, with compaction
// between them, and either merge breaks something:
//
//   - compute AND insert before compaction → compaction sees the injection and
//     may summarise it away, so a hook's context silently vanishes on exactly
//     the long conversations that needed it;
//   - compute AND insert after compaction → compaction spent the whole budget
//     on the transcript, and the injection pushes the request past the window.
//
// So the size is reserved first and the content added last. A test that only
// checked "the injection arrives" would pass under both broken orders.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { compactChatMessages } from "../../src/lib/agent/compaction/v2";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import { estimateChatTokens } from "../../src/lib/agent/compaction/estimate";
import { renderInjections, insertInjections } from "../../src/lib/assistant/turn/injections";
import type { ChatMessage } from "../../src/lib/assistant/messages";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("injection-budget");
  _resetCompactionConfigCache();
  await writeNamespace("plugins", {
    active: ["bos-compaction"],
    config: { "bos-compaction": { assumedContextTokens: 4096, keepToolResults: 1 } },
  });
  _resetCompactionConfigCache();
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await env.cleanup();
});

/** A tool-heavy conversation well over a small budget. */
function heavy(): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 6; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i}` });
    messages.push({
      id: `a${i}`,
      role: "assistant",
      content: "",
      toolCalls: [{ id: `t${i}`, type: "function", function: { name: "file_read", arguments: "{}" } }],
    });
    messages.push({ id: `r${i}`, role: "tool", toolCallId: `t${i}`, content: `result ${i} `.repeat(800) });
    messages.push({ id: `f${i}`, role: "assistant", content: `answer ${i}` });
  }
  return messages;
}

test("a reservation makes compaction compact MORE", async () => {
  const input = heavy();
  const without = await compactChatMessages("c-reserve-a", "system", input, 512, 4096);
  // A reservation the size of a large injection: the same transcript must come
  // back smaller, because the budget it was fitted to is smaller.
  const with_ = await compactChatMessages("c-reserve-b", "system", input, 512, 4096, 2000);

  expect(estimateChatTokens("system", with_)).toBeLessThan(estimateChatTokens("system", without));
});

test("a reservation bigger than the budget does not silently send everything", async () => {
  // The budget goes to zero or below. Compaction's existing answer is to log
  // `budget.exhausted` and pass through — the one case where it cannot help.
  // Asserted so that a future change which started THROWING here, or silently
  // truncating, is a deliberate decision rather than a surprise.
  const input = heavy();
  const out = await compactChatMessages("c-reserve-c", "system", input, 512, 4096, 1_000_000);
  expect(out).toEqual(input);
});

test("zero reservation is exactly today's behaviour", async () => {
  // The default path — every run with no injections — must not move.
  const input = heavy();
  const implicit = await compactChatMessages("c-reserve-d", "system", input, 512, 4096);
  const explicit = await compactChatMessages("c-reserve-d", "system", input, 512, 4096, 0);
  expect(JSON.stringify(explicit)).toBe(JSON.stringify(implicit));
});

test("model-turn.ts reserves, THEN compacts, THEN inserts", () => {
  // Structural, and narrower than it should be. `TURN_STEPS`
  // (turn/pipeline.ts) names all nine steps, but nothing yet RUNS through
  // `runTurnPipeline` — the steps live in three layers, and the record,
  // sampling and compaction-as-a-provider phases each rewrite one. Until that
  // is wired (060 T022a), this guards the two steps `model-turn.ts` owns, and
  // guards them where the order is easiest to break: by an innocent edit that
  // moves one line.
  //
  // What must not happen is compaction seeing the injections — it would
  // summarise a hook's context away on exactly the long conversations that
  // needed it.
  const src = readFileSync(join(__dirname, "../../src/lib/assistant/model-turn.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

  // Compaction is a PROVIDER call since 060 T019 — `opts.compact` — not a
  // direct `compactChatMessages`. The order it has to keep is the same.
  const reserveAt = src.indexOf("estimateChatTokens(");
  const compactAt = src.indexOf("opts.compact?.(");
  const insertAt = src.indexOf("insertInjections(");
  expect(reserveAt, "nothing reserves").toBeGreaterThan(-1);
  expect(compactAt, "model-turn.ts no longer asks for a compactor").toBeGreaterThan(-1);
  expect(reserveAt, "the reservation must be computed before compaction spends the budget").toBeLessThan(compactAt);
  expect(compactAt, "injections must be inserted AFTER compaction, or it can drop them").toBeLessThan(insertAt);

  // And the compactor is handed the ORIGINAL messages, never the injected
  // array: an injection it could see is an injection it could summarise away.
  expect(src).toMatch(/messages:\s*opts\.messages\b/);
  // No direct call survives beside the provider one — that would be the second
  // mechanism FR-021 exists to remove.
  expect(src).not.toContain("compactChatMessages(");
});

test("the reservation never UNDER-counts what insertion adds", async () => {
  // The two halves are computed by different code at different steps, so the
  // direction of any disagreement is what matters: reserving too little lets
  // the request past the window, which is the exact failure FR-015 exists to
  // prevent; reserving a token too much costs a token.
  //
  // It cannot under-count, and not by luck: `estimateChatTokens` ceils once
  // over a total, and ceil is subadditive — ceil(a/4) + ceil(b/4) is never
  // less than ceil((a+b)/4). Measuring the injections alone therefore rounds
  // UP relative to measuring them in place, by at most one token. (Written
  // first as `toBe`, which failed at 1013 vs 1012 and is how the rounding
  // boundary was found.)
  const cases: { label: string; base: ChatMessage[]; injections: Parameters<typeof renderInjections>[0] }[] = [
    {
      label: "a long one and a system block",
      base: [{ id: "u1", role: "user", content: "hello" }],
      injections: [{ content: "You smell smoke.", role: "system", label: "Scene" }, { content: "x".repeat(4000) }],
    },
    { label: "one short one", base: [{ id: "u1", role: "user", content: "hi" }], injections: [{ content: "a" }] },
    { label: "an empty transcript", base: [], injections: [{ content: "alone" }] },
  ];
  // Every content length mod 4, where the rounding boundary lives.
  for (let n = 1; n <= 8; n++) {
    cases.push({ label: `${n} chars`, base: [{ id: "u1", role: "user", content: "abc" }], injections: [{ content: "y".repeat(n) }] });
  }

  for (const c of cases) {
    const reserved = estimateChatTokens("", renderInjections(c.injections));
    const added = estimateChatTokens("", insertInjections(c.base, c.injections)) - estimateChatTokens("", c.base);
    expect(reserved, `${c.label}: reserved too little`).toBeGreaterThanOrEqual(added);
    expect(reserved - added, `${c.label}: reserved far too much`).toBeLessThanOrEqual(1);
  }
});
