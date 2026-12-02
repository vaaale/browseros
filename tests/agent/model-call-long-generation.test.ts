// F-2: a generation longer than Node's headers timeout is cut off when it is
// not streamed (spec 056 US2, SC-003; design §8 row 3).
//
//   npm run test:unit -- tests/agent/model-call-long-generation.test.ts
//
// A server answering a non-streamed request sends its response headers only
// when the whole generation is done, and Node's fetch (undici, used by both
// SDKs) waits at most 300 s for them: measured on 2026-10-18, it rejects after
// 301 s with UND_ERR_HEADERS_TIMEOUT. llm.ts's Anthropic and Responses paths
// were not streamed, so a reasoning model or a slow local server taking longer
// was cut off however healthy it was. A stream sends its headers at once.
// (The SDKs report undici's HeadersTimeoutError as "Request timed out.": they
// match the cause against /timed? ?out/i and drop it.)
//
// The test lowers undici's headers timeout to 500 ms through its global
// dispatcher (undici's cross-copy contract) and restores it in `finally`: it is
// process-global state (AGENTS.md §3, determinism).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { complete } from "../../src/lib/agent/llm";

const DISPATCHER = Symbol.for("undici.globalDispatcher.1");
type Dispatcher = { constructor: new (opts: { headersTimeout: number }) => unknown };
const slot = globalThis as unknown as Record<symbol, Dispatcher | undefined>;

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let original: Dispatcher | undefined;

test.beforeEach(async () => {
  env = useTestDataDir("model-call-long-generation");
  // The words arrive over 3 s, six times the lowered headers timeout.
  stub = await startModelStub([{ text: ["one ", "two ", "three ", "four ", "five ", "six"], generationMs: 3000 }]);
  // The global dispatcher exists once something has fetched in this worker.
  await (await fetch(`${stub.openaiBase}/warm-up`)).text();
  original = slot[DISPATCHER];
  if (!original) throw new Error("undici's global dispatcher was not created by fetch");
  slot[DISPATCHER] = new original.constructor({ headersTimeout: 500 }) as Dispatcher;
});

test.afterEach(async () => {
  slot[DISPATCHER] = original;
  await stub.close();
  await env.cleanup();
});

for (const provider of ["anthropic", "openai-responses"] as const) {
  test(`${provider}: a generation longer than the headers timeout completes with the full answer`, async () => {
    writeProvider(env.dir, {
      provider,
      baseUrl: provider === "anthropic" ? stub.anthropicBase : stub.openaiBase,
      maxTokens: 1000, // below F-1's refusal: this is the timeout, not the SDK
    });
    expect(await complete({ prompt: "count" })).toBe("one two three four five six");
    expect(stub.requests.every((r) => r.streamed)).toBe(true);
  });
}
