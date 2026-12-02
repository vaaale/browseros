// Sampling saved from Settings → AI Provider must be stored, and must survive
// a save of anything else.
//
// Reproduction (found 2026-11-15 while adding 022-A's token-counting setting):
// updateProviderConfig (src/lib/agent/provider.ts) builds the object it writes
// field by field — provider, apiKey, baseUrl, model, maxTokens, maxInputTokens,
// maxContinuations, reasoningEffort, embeddings — and `sampling` is not among
// them. The route forwards `body.sampling` whole (060), and it was dropped: a
// temperature saved in Settings never reached provider.json, and saving any
// other field erased one written by hand.
//
//   npm run test:unit -- tests/agent/provider-sampling-saved.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeProvider } from "./_model-stub";
import { GET, PATCH } from "../../src/app/api/agent/provider/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("provider-sampling-saved");
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1" });
});
test.afterEach(async () => {
  await env.cleanup();
});

const patch = (body: Record<string, unknown>) =>
  PATCH(new NextRequest("http://localhost/api/agent/provider", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
const view = async () => ((await (await GET()).json()) as { config: { sampling?: Record<string, unknown> } }).config;

test("sampling saved from Settings is stored", async () => {
  const res = await patch({ sampling: { temperature: 0.3, topP: 0.9, extended: { repeat_penalty: "1.1" } } });
  expect(res.status).toBe(200);
  expect((await view()).sampling).toEqual({ temperature: 0.3, topP: 0.9, extended: { repeat_penalty: "1.1" } });
});

test("saving another field keeps the stored sampling", async () => {
  await patch({ sampling: { temperature: 0.3 } });
  await patch({ model: "another-model" });
  expect((await view()).sampling).toEqual({ temperature: 0.3 });
});
