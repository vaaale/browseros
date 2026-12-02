// 065-reasoning-effort-control (FR-010, FR-011, T036): Settings → AI Provider
// → Test connection ATTRIBUTES a refusal to the reasoning parameter.
//
//   npm run test:unit -- tests/agent/provider-test-reasoning.test.ts
//
// This is the whole of BOS's per-MODEL support detection, and the clarified
// answer to "how do we know this model takes it": we do not predict from model
// names — we ask, and we only convict the parameter when a second ask without
// it succeeds. The route was shipped with no test of its own; the behaviour it
// has to get right is precisely the one a mistake is invisible in, because
// both the right and the wrong answer are a plausible-looking verdict next to
// a failed test.
//
// Driven through the ROUTE HANDLER, not `attributeToReasoning` — that function
// is not exported and the product reaches it only this way (AGENTS.md §1.1:
// drive the path the product uses). The stub decides per request whether to
// refuse, keyed on the parameter actually being on the body, so "a server that
// refuses this parameter" is simulated by refusing this parameter rather than
// by counting calls.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubRequest } from "./_model-stub";
import { POST as providerTest } from "../../src/app/api/agent/provider/test/route";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;

test.beforeEach(() => {
  env = useTestDataDir("provider-test-reasoning");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

interface Result {
  ok: boolean;
  error?: string;
  reasoning?: { effort: string; accepted: boolean; error?: string };
}

const refusal = (message: string) => ({
  raw: { status: 400, contentType: "application/json", body: JSON.stringify({ error: { message } }) },
});

/** The chat requests the endpoint saw, in order, with the flat
 *  `reasoning_effort` this provider type sends.
 *
 *  Asserted with `toStrictEqual`, never `toEqual`: the latter treats
 *  `["high"]` and `["high", undefined]` as equal, so a route that skipped the
 *  second, reasoning-free ask entirely would slip straight through the one
 *  assertion written to catch it. Verified by mutation — convicting the
 *  parameter without the second ask must fail here. */
const chatCalls = () =>
  stub.requests.filter((r) => r.api !== "embeddings").map((r) => r.body.reasoning_effort);

test("an endpoint that refuses the parameter but answers without it is convicted, by name", async () => {
  // The server under test: it takes the question, but not with reasoning on.
  stub = await startModelStub((req: StubRequest) =>
    req.body.reasoning_effort !== undefined
      ? refusal("stub: unrecognized parameter 'reasoning_effort'")
      : { text: ["OK"] },
  );
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", reasoningEffort: "high" });

  const result = (await (await providerTest()).json()) as Result;

  expect(result.reasoning?.effort).toBe("high");
  expect(result.reasoning?.accepted, "it answered without the parameter, so the parameter is the problem").toBe(false);
  // The user is told WHICH setting to change, and still shown the endpoint's
  // own wording — a verdict without the evidence is just a different guess.
  expect(result.reasoning?.error).toContain("does not accept the reasoning parameter");
  expect(result.reasoning?.error).toContain("unrecognized parameter 'reasoning_effort'");

  // Two asks, and the SECOND carried no reasoning parameter. Without this the
  // test would pass against a route that simply reported every failure as the
  // parameter's fault.
  expect(chatCalls()).toStrictEqual(["high", undefined]);
});

test("an endpoint that refuses BOTH ways is not convicted — the cause is something else", async () => {
  // A wrong key refuses either way. Reporting "this endpoint does not accept
  // the reasoning parameter" here would send the user to change a setting
  // that was never the problem.
  stub = await startModelStub(() => refusal("stub: invalid api key"));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "bad", reasoningEffort: "medium" });

  const result = (await (await providerTest()).json()) as Result;

  expect(result.ok).toBe(false);
  expect(result.error).toContain("invalid api key");
  expect(result.reasoning?.accepted, "nothing here disproved the parameter").toBe(true);
  expect(result.reasoning?.error, "no verdict to report").toBeUndefined();
  expect(chatCalls()).toStrictEqual(["medium", undefined]);
});

test("an endpoint that answers WITH the parameter is evidence enough — no second ask", async () => {
  stub = await startModelStub([{ text: ["OK"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", reasoningEffort: "low" });

  const result = (await (await providerTest()).json()) as Result;

  expect(result.ok).toBe(true);
  expect(result.reasoning).toEqual({ effort: "low", accepted: true });
  // The successful call already carried it; probing again would be a second
  // billable request to prove what just happened.
  expect(chatCalls()).toStrictEqual(["low"]);
});

test('"none" and unset have no verdict at all, because no parameter was sent', async () => {
  stub = await startModelStub([{ text: ["OK"] }, { text: ["OK"] }]);

  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", reasoningEffort: "none" });
  expect(((await (await providerTest()).json()) as Result).reasoning, '"none" sends nothing').toBeUndefined();

  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });
  expect(((await (await providerTest()).json()) as Result).reasoning, "unset sends nothing").toBeUndefined();

  expect(chatCalls()).toStrictEqual([undefined, undefined]);
});

test("a failure with no reasoning asked for reports the failure and no verdict", async () => {
  // Guards the pairing: the verdict must be tied to having SENT a parameter,
  // not to the call having failed.
  stub = await startModelStub(() => refusal("stub: server on fire"));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });

  const result = (await (await providerTest()).json()) as Result;

  expect(result.ok).toBe(false);
  expect(result.error).toContain("server on fire");
  expect(result.reasoning).toBeUndefined();
  expect(chatCalls(), "no attribution probe when there was nothing to attribute").toStrictEqual([undefined]);
});
