// `sdk.embeddings.embed(texts, { signal })` — an item embeds with BOS's
// configured embeddings model (065 US1, US3, FR-001, FR-002, FR-006, FR-009;
// design §5.2, §8 row 5).
//
//   npm run test:unit -- tests/apps/sdk-embeddings.test.ts
//
// Before 065 the item SDK had `llm` and no embeddings (G-1): an item that
// wanted vectors — the role-play item recalling old passages by similarity —
// had to build its own HTTP client to a provider it was told about
// separately: a second provider configuration, and a model call BOS could not
// see.
//
// Tested as an item makes the call: a fixture item installed by the real
// install, loaded by the real loader, calling `sdk.embeddings` from a route it
// registered, reached through /api/plugin/<id>/<path>, against the loopback
// stub's /embeddings. The plugin is CommonJS and cannot `instanceof` BOS's
// classes, so it tells the errors apart by `name` — which is what it answers.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { installOwnItem, resetItemPlugins } from "./_item-fixture";
import { POST } from "../../src/app/api/plugin/[pluginId]/[...path]/route";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let seq = 0;
test.beforeEach(() => {
  env = useTestDataDir("sdk-embeddings");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await stub?.close();
  await env.cleanup();
});

const uid = (label: string) => `${label}-${process.pid}-${++seq}`;

/** The item's plugin: POST /embed → sdk.embeddings.embed(body.texts). */
const EMBEDS = `
  sdk.registerRoute(id, "POST", "/embed", async (req) => {
    const body = await req.json();
    try {
      const result = await sdk.embeddings.embed(body.texts, { signal: req.signal });
      return Response.json({ result });
    } catch (err) {
      return Response.json({ error: { name: err.name, message: err.message, kind: err.kind } });
    }
  });
  return { activate: async () => {} };`;

type Answer = {
  result?: { vectors: number[][]; model: string; dimensions: number };
  error?: { name: string; message: string; kind?: string };
};

async function embedVia(id: string, texts: unknown): Promise<Answer> {
  const res = await POST(
    new NextRequest(`http://bos.test/api/plugin/${id}/embed`, { method: "POST", body: JSON.stringify({ texts }), headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ pluginId: id, path: ["embed"] }) },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Answer;
}

async function declaringItem(): Promise<string> {
  const id = uid("recall");
  await installOwnItem({ id, plugin: EMBEDS, pluginUses: ["embeddings"] });
  return id;
}

/** The stub, and a provider pointed at it. `model: ""` leaves embeddings off. */
async function provider(opts: { model?: string } = {}) {
  stub = await startModelStub([], {
    embeddings: (req) =>
      (req.body.input as string[])[0] === "boom"
        ? { raw: { status: 500, body: JSON.stringify({ error: { message: "stub: the embedder fell over" } }) } }
        : { vectors: (req.body.input as string[]).map((t) => [t.charCodeAt(0), 1, 0]) },
  });
  writeProvider(env.dir, {
    provider: "openai-compatible",
    baseUrl: stub.openaiBase,
    apiKey: "k",
    ...(opts.model === undefined ? { embeddings: { model: "embed-model" } } : opts.model ? { embeddings: { model: opts.model } } : {}),
  });
}

const embeddingRequests = () => stub.requests.filter((r) => r.api === "embeddings");

test("an item embeds two texts: two vectors, the model and the dimension, in ONE request holding both (the spec's Independent Test)", async () => {
  await provider();
  const id = await declaringItem();

  const answer = await embedVia(id, ["a", "b"]);

  expect(answer.error).toBeUndefined();
  expect(answer.result).toEqual({ vectors: [[97, 1, 0], [98, 1, 0]], model: "embed-model", dimensions: 3 });
  expect(embeddingRequests().map((r) => r.body.input)).toEqual([["a", "b"]]);
  expect(embeddingRequests()[0].headers["x-correlation-id"]).toBe(`item:${id}`);
});

test("the provider's failure reaches the item as EmbeddingsRequestError with the provider's message — never an empty result", async () => {
  await provider();
  const id = await declaringItem();

  const answer = await embedVia(id, ["boom"]);

  expect(answer.result).toBeUndefined();
  expect(answer.error).toMatchObject({ name: "EmbeddingsRequestError", kind: "http" });
  expect(answer.error?.message).toContain("stub: the embedder fell over");
});

test("no embedding model configured → EmbeddingsNotConfiguredError, naming Settings → AI Provider", async () => {
  await provider({ model: "" });
  const id = await declaringItem();

  const answer = await embedVia(id, ["a"]);

  expect(answer.error?.name).toBe("EmbeddingsNotConfiguredError");
  expect(answer.error?.message).toContain("Settings → AI Provider");
  expect(embeddingRequests()).toHaveLength(0);
});

test("an item that did not declare embeddings is refused by name — ItemUseRefusedError naming it and the field — and nothing is sent", async () => {
  await provider();
  const id = uid("undeclared");
  await installOwnItem({ id, plugin: EMBEDS });

  const answer = await embedVia(id, ["a"]);

  expect(answer.error?.name).toBe("ItemUseRefusedError");
  expect(answer.error?.message).toContain(`"${id}"`);
  expect(answer.error?.message).toContain('"uses": ["embeddings"]');
  expect(embeddingRequests()).toHaveLength(0);
});

test("the call is logged under the item, with the model, count and outcome", async () => {
  await provider();
  const id = await declaringItem();

  const { records } = await captureLogs(() => embedVia(id, ["a", "b"]));

  const line = records.find((r) => r.component === "agent.embeddings");
  expect(line?.data).toMatchObject({ caller: `item:${id}`, model: "embed-model", count: 2, outcome: "ok" });
});
