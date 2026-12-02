// The provider test's embeddings probe reports the PROVIDER'S reason (065
// design §4, T011).
//
//   npm run test:unit -- tests/agent/provider-test-embeddings.test.ts
//
// Settings → AI Provider → Test used to answer, for every embeddings failure:
//
//   "The endpoint did not return an embedding (unsupported, unauthenticated, or unreachable)."
//
// — a guess, because `embed()` had swallowed the reason into a null. A user
// with a wrong embeddings key could not tell it from a server that has no
// embeddings endpoint. The route now calls the one embeddings function and
// shows each typed error's message.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { POST as providerTest } from "../../src/app/api/agent/provider/test/route";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("provider-test-embeddings");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

type Result = { ok: boolean; embeddings: { available: boolean; error?: string } };

test("a 401 from the embeddings endpoint is reported with the endpoint's own message", async () => {
  stub = await startModelStub([{ text: ["OK"] }], {
    embeddings: () => ({ raw: { status: 401, body: JSON.stringify({ error: { message: "stub: invalid embeddings key" } }) } }),
  });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", embeddings: { model: "embed-model" } });

  const result = (await (await providerTest()).json()) as Result;

  expect(result.ok).toBe(true);
  expect(result.embeddings.available).toBe(false);
  expect(result.embeddings.error).toContain("stub: invalid embeddings key");
  expect(stub.requests.filter((r) => r.api === "embeddings")[0].headers["x-correlation-id"]).toBe("provider-test");
});

test("a working endpoint is available; no model configured is reported as not configured, naming the setting", async () => {
  stub = await startModelStub([{ text: ["OK"] }], { embeddings: () => ({ vectors: [[0.1, 0.2]] }) });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", embeddings: { model: "embed-model" } });
  expect(((await (await providerTest()).json()) as Result).embeddings).toEqual({ available: true });

  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });
  const off = ((await (await providerTest()).json()) as Result).embeddings;
  expect(off.available).toBe(false);
  expect(off.error).toContain("Settings → AI Provider");
});
