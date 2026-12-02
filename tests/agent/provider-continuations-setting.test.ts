// The per-provider continuation setting: "Continue a cut-off reply up to N
// times", 0 = never; when unset, 0 for OpenAI's own API and 3 otherwise
// (spec 056 FR-012, design decisions Q-2; design §3.8, §8 row 12).
//
//   npm run test:unit -- tests/agent/provider-continuations-setting.test.ts
//
// Counted through the product path: complete() against a stub that ALWAYS stops
// at the budget in its text, so the number of streamed requests is 1 + N. The
// provider type alone cannot decide N — the user's llama.cpp server is
// configured as `openai` — so hosts are part of the rule. (Hosts the unit suite
// cannot reach, such as api.openai.com, are covered through the resolution
// function in the second half of this file.)

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { complete } from "../../src/lib/agent/llm";
import { GET, PATCH } from "../../src/app/api/agent/provider/route";
import { getRegistration } from "../../src/lib/config/registry";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("provider-continuations-setting");
  stub = await startModelStub([{ text: ["more"], stop: "length" }]);
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

async function requestsFor(cfg: { provider: string; maxContinuations?: number }): Promise<number> {
  writeProvider(env.dir, { ...cfg, baseUrl: cfg.provider === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 8 });
  await expect(complete({ prompt: "go" })).rejects.toThrow(/cut off at the output budget|still unfinished/);
  return stub.requests.length;
}

test.describe("how many times a reply is continued", () => {
  for (const [provider, expected] of [
    ["anthropic", 4],
    ["openai", 4], // `openai` pointed at a server that is not OpenAI's — the user's own setup
    ["openai-compatible", 4],
    ["openai-responses", 1], // the Responses API has no prefill
    ["openai-codex", 1],
  ] as const) {
    test(`${provider} at a local endpoint, unset: ${expected} streamed request(s)`, async () => {
      expect(await requestsFor({ provider })).toBe(expected);
    });
  }

  test("an explicit value wins: 0 means never", async () => {
    expect(await requestsFor({ provider: "anthropic", maxContinuations: 0 })).toBe(1);
  });

  test("an explicit value wins: 1 on a provider whose default is 0", async () => {
    expect(await requestsFor({ provider: "openai-responses", maxContinuations: 1 })).toBe(2);
  });
});

function patch(body: unknown) {
  return PATCH(new NextRequest("http://bos.test/api/agent/provider", { method: "PATCH", body: JSON.stringify(body) }));
}

test.describe("the setting through PATCH /api/agent/provider", () => {
  test.beforeEach(() => writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase }));

  test("a non-negative integer is stored, and null clears it", async () => {
    expect((await patch({ maxContinuations: 2 })).status).toBe(200);
    expect(((await (await GET()).json()) as { config: { maxContinuations?: number } }).config.maxContinuations).toBe(2);
    expect((await patch({ maxContinuations: 0 })).status).toBe(200);
    expect(((await (await GET()).json()) as { config: { maxContinuations?: number } }).config.maxContinuations).toBe(0);
    expect((await patch({ maxContinuations: null })).status).toBe(200);
    expect(((await (await GET()).json()) as { config: { maxContinuations?: number } }).config.maxContinuations).toBeUndefined();
  });

  for (const bad of ["3", -1, 1.5]) {
    test(`${JSON.stringify(bad)} is refused with 400, not read as "clear"`, async () => {
      expect((await patch({ maxContinuations: 2 })).status).toBe(200);
      const res = await patch({ maxContinuations: bad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/maxContinuations/);
      expect(((await (await GET()).json()) as { config: { maxContinuations?: number } }).config.maxContinuations).toBe(2);
    });
  }

  test("a damaged value in provider.json makes GET fail naming the file and the field", async () => {
    writeFileSync(join(env.dir, "provider.json"), JSON.stringify({ provider: "openai-compatible", model: "m", maxContinuations: "x" }));
    const res = await GET();
    expect(res.status).toBe(500);
    const { error } = (await res.json()) as { error: string };
    expect(error).toMatch(/provider\.json/);
    expect(error).toMatch(/maxContinuations/);
  });
});

test("the ai-provider config namespace exposes the field", () => {
  const field = getRegistration("ai-provider")?.schema.fields.find((f) => f.key === "maxContinuations");
  expect(field).toMatchObject({ type: "number" });
});

// Hosts the hermetic suite cannot reach, through the one rule the server and
// the Settings placeholder share (added with the rule, which the core needed
// for N; the reachable cases above were red first).
import { defaultMaxContinuations } from "../../src/lib/agent/provider-meta";

test.describe("the default for hosts the suite cannot reach", () => {
  for (const [provider, baseUrl, expected] of [
    ["openai", undefined, 0], // no base URL: the SDK's default host, api.openai.com
    ["openai", "https://api.openai.com/v1", 0],
    ["openai", "https://my-resource.openai.azure.com/openai/deployments/x", 0], // Azure OpenAI (decision Q-2)
    ["openai", "https://my-hub.services.ai.azure.com/models", 3], // multi-vendor Azure AI Foundry
    ["openai", "http://wingman.akhbar.lan:9090/v1", 3], // the user's llama.cpp server, typed `openai`
    ["anthropic", undefined, 3],
    ["openai-compatible", undefined, 0], // no base URL: the SDK still calls api.openai.com
    ["openai-compatible", "http://localhost:1234/v1", 3],
  ] as const) {
    test(`${provider} at ${baseUrl ?? "(no base URL)"} → ${expected}`, () => {
      expect(defaultMaxContinuations(provider, baseUrl)).toBe(expected);
    });
  }
});

// Found beside the setting (spec 056): the Settings form clears "Context window"
// by sending `maxInputTokens: null` — "null clears the field" — but the route
// mapped null to undefined and updateProviderConfig read undefined as "leave
// unchanged", so the old value stayed.
test("clearing the context window through PATCH clears it", async () => {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxInputTokens: 32_000 });
  expect((await patch({ maxInputTokens: null })).status).toBe(200);
  expect(((await (await GET()).json()) as { config: { maxInputTokens?: number } }).config.maxInputTokens).toBeUndefined();
});
