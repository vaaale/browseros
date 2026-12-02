// `sdk.llm.complete` — one model call for an item (060 FR-024; design §3.10,
// §8 row 20).
//
//   npm run test:unit -- tests/apps/sdk-llm.test.ts
//
// An item had no way to ask a model anything. A role-play engine needs one for
// work that is not a turn of the conversation — naming a scene, judging
// whether a beat landed — and today's alternatives are both wrong: start a
// real run (which writes to a transcript) or ship its own provider client
// (which leaves BOS's streaming rule, sampling filter and credential handling
// behind entirely).
//
// A BINDING, so it is the same `callModel` BOS uses. The two things it
// deliberately does NOT offer are as much the point as what it does:
//
//   - no model selection. BOS's LLM server keeps one model resident; asking
//     for another evicts the chat model mid-stream, so a user watching a reply
//     appear sees it stop. The parameter does not exist, rather than being
//     documented as discouraged (ADR-7).
//   - no silent failure with no provider: the clients send the api key
//     "MISSING" and the request leaves the machine, so "no provider" must be a
//     named rejection and not a request to whatever host the defaults name.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { makeItemLlm, NoProviderConfiguredError, type ItemLlm } from "../../src/lib/bos-plugins/item-llm";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
let llm: ItemLlm;

test.beforeEach(() => {
  env = useTestDataDir("sdk-llm");
  llm = makeItemLlm("role-play");
});
test.afterEach(async () => {
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

async function withProvider(opts: { provider?: string } = {}) {
  stub = await startModelStub([{ text: ["a ", "scene"] }]);
  writeProvider(env.dir, { provider: opts.provider ?? "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
  return stub;
}

test("it reaches the real provider and returns the text", async () => {
  const s = await withProvider();

  const out = await llm.complete({ prompt: "Name this scene.", system: "You name scenes." });

  expect(out.text).toBe("a scene");
  // The REAL call: the stub saw it, with the system prompt and the prompt.
  expect(JSON.stringify(s.requests[0].body)).toContain("Name this scene.");
  expect(JSON.stringify(s.requests[0].body)).toContain("You name scenes.");
});

test("it carries the request and the dropped parameters back", async () => {
  // An item that asked for `top_k` against a server with no such thing should
  // be able to see WHY nothing changed, rather than concluding the value was
  // wrong (FR-019).
  await withProvider();

  const out = await llm.complete({ prompt: "hi", sampling: { temperature: 0.4, topK: 40 } });

  expect(out.request?.body.temperature, "an accepted parameter reaches the body").toBe(0.4);
  expect(out.dropped, "and the rest are named").toEqual(["topK"]);
});

test("dropped is empty, never absent", async () => {
  await withProvider();
  const out = await llm.complete({ prompt: "hi" });
  expect(out.dropped).toEqual([]);
});

test("it is BOUND to its item — the correlation id says whose call it is", async () => {
  const s = await withProvider();
  await makeItemLlm("narrator").complete({ prompt: "hi" });

  expect(JSON.stringify(s.requests[0].headers)).toContain("item:narrator");
});

test("it cannot select a model — there is no parameter for it", async () => {
  const s = await withProvider();
  // Passed anyway, the way a plugin author would try it. It must not reach
  // the wire: one resident model, and evicting it mid-stream is a visible
  // failure for whoever is watching a reply appear.
  await llm.complete({ prompt: "hi", ...({ model: "some-other-model" } as object) });

  expect(s.requests[0].body.model).toBe("stub-model");
});

test("an abort reaches the call", async () => {
  stub = await startModelStub([{ stall: true }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });

  const controller = new AbortController();
  const pending = llm.complete({ prompt: "hi", signal: controller.signal });
  setTimeout(() => controller.abort(), 50);

  await expect(pending).rejects.toThrow();
});

test("with no provider it REJECTS, naming what is missing", async () => {
  // Not a request to whatever host the defaults point at. Nothing in src/
  // short-circuits a model call when no provider is configured — the clients
  // send the api key "MISSING" — so this check is what keeps an item's call
  // from leaving the machine (AGENTS.md §3).
  const err = await llm.complete({ prompt: "hi" }).catch((e: Error) => e);

  expect(err).toBeInstanceOf(NoProviderConfiguredError);
  expect((err as Error).message).toContain("role-play");
  expect((err as Error).message).toContain("AI Provider");
});

test("an empty prompt is refused before anything is sent", async () => {
  const s = await withProvider();
  await expect(llm.complete({ prompt: "   " })).rejects.toThrow(/prompt/);
  expect(s.requests, "nothing was sent").toHaveLength(0);
});
