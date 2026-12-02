// The scripted e2e provider can tell two regenerates apart, and can make one
// of them fail (spec 064 T022, for e2e/064-message-alternatives.spec.ts).
//
//   npm run test:unit -- tests/assistant/e2e-provider-tag-run.test.ts
//
// The script is chosen from the message that STARTED the run, and a Regenerate
// starts from the same user message every time — so every regenerate of one
// scripted turn wrote the very same text, and an e2e test could not see which
// version the chat was showing. And nothing could make the THIRD run of a
// script fail while the first two succeed, which is what C-8's error card with
// `‹ – / n ›` needs.
//
//   - `tagRun: true` (a turn option) appends the run's id. The WHOLE id: a run
//     id is `run-<base36 time>-<random>` (run-manager.ts), so its first 8
//     characters are the same for every run started within ~28 minutes;
//   - `error: "…"` (a turn option) fails the turn with that text, after any
//     text it streams — the provider's failure, as the error card shows it;
//   - `runs: [[…], […]]` (script-level) plays `runs[n-1]` on the n-th scripted
//     run in a conversation, and `turns` when there is no entry for it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { e2eScriptedTurn } from "../../src/lib/assistant/e2e-provider";

let previous: string | undefined;
test.beforeEach(() => {
  previous = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(() => {
  if (previous === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previous;
});

let seq = 0;

/** One model turn of one run, as the agent loop calls it. */
async function turn(message: string, runId: string, conversationId: string) {
  const streamTurn = e2eScriptedTurn(message)!;
  let streamed = "";
  const result = await streamTurn({
    system: "",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
    messageId: `m-${runId}`,
    conversationId,
    runId,
    onDelta: (d) => {
      if (d.kind === "text") streamed += d.delta;
    },
  } as unknown as Parameters<NonNullable<ReturnType<typeof e2eScriptedTurn>>>[0]);
  return { text: result.text, streamed };
}

const script = (body: unknown) => `@@e2e ${JSON.stringify(body)}`;

test("tagRun: two regenerates of one script write different text, each naming its run", async () => {
  const c = `c-tag-${process.pid}-${++seq}`;
  const message = script({ turns: [{ text: "A poem about rain", tagRun: true }] });
  // Two run ids as the run manager mints them, a moment apart.
  const first = await turn(message, "run-mgx1a2b3-k9q2zz", c);
  const second = await turn(message, "run-mgx1a2b9-p0w7aa", c);
  expect(first.text).not.toBe(second.text);
  expect(first.text).toBe("A poem about rain [run-mgx1a2b3-k9q2zz]");
  expect(second.streamed, "what streamed is what was written").toBe("A poem about rain [run-mgx1a2b9-p0w7aa]");
});

test("error: the turn fails with that text, after what it streamed", async () => {
  const c = `c-err-${process.pid}-${++seq}`;
  const streamTurn = e2eScriptedTurn(script({ turns: [{ text: "Half a", error: "the provider fell over (scripted)" }] }))!;
  let streamed = "";
  await expect(
    streamTurn({
      system: "",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
      messageId: "m-err",
      conversationId: c,
      runId: "run-err",
      onDelta: (d) => {
        if (d.kind === "text") streamed += d.delta;
      },
    } as unknown as Parameters<typeof streamTurn>[0]),
  ).rejects.toThrow("the provider fell over (scripted)");
  expect(streamed).toBe("Half a");
});

test("runs: the n-th scripted run of a conversation plays runs[n-1], and turns after the list ends", async () => {
  const c = `c-runs-${process.pid}-${++seq}`;
  const message = script({ runs: [[{ text: "first" }], [{ error: "second fails" }]], turns: [{ text: "every later run" }] });
  expect((await turn(message, "run-1", c)).text).toBe("first");
  await expect(turn(message, "run-2", c)).rejects.toThrow("second fails");
  expect((await turn(message, "run-3", c)).text).toBe("every later run");
  // Another conversation counts its own runs.
  expect((await turn(message, "run-4", `${c}-other`)).text).toBe("first");
});
