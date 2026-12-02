// BOS's ONE embeddings call (065 FR-001–FR-007; design §3, §8 rows 1–4).
//
//   npm run test:unit -- tests/agent/embeddings.test.ts
//
// Before 065 the one call was `embed(resolved, text)` in src/lib/agent/llm.ts:
//
//   if (!resolved.enabled || !resolved.model) return null;      // "off"
//   …
//   } catch (err) { logger().warn(…); return null; }           // "broken"
//
// One text per request, no signal, and the SAME `null` for "embeddings are not
// configured" and "the request failed". For memory search that was a
// deliberate degradation; for anyone else it is the plausible value from a
// failure AGENTS.md §1.2 calls the worst case: "no similar passages" when the
// truth is "the provider answered 401". It also let the openai SDK default to
// `encoding_format: "base64"`, so a server answering float arrays had its
// numbers run through Buffer.from(array) — a wrong vector, silently.
//
// Driven on the wire, against the loopback stub's /embeddings: the real
// `openai` client, the real config resolution, batching, validation, errors
// and log.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs, type LogRecord } from "../_capture-logs";
import { startModelStub, writeProvider, type ModelStub, type ModelStubOptions } from "./_model-stub";
import {
  embedTexts,
  EMBEDDING_BATCH_SIZE,
  EmbeddingsNotConfiguredError,
  EmbeddingsRequestError,
} from "../../src/lib/agent/embeddings";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
test.beforeEach(() => {
  env = useTestDataDir("embeddings");
});
test.afterEach(async () => {
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

const MODEL = "embed-model";

/** A vector that says which text it was made from: "t17" → [17, 1]. */
const vectorOf = (text: string) => [Number(text.slice(1)), 1];
const texts = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `t${from + i}`);

async function withEmbeddings(embeddings: ModelStubOptions["embeddings"]): Promise<ModelStub> {
  stub = await startModelStub([], { embeddings });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", embeddings: { model: MODEL } });
  return stub;
}

const echo: ModelStubOptions["embeddings"] = (req) => ({ vectors: (req.body.input as string[]).map(vectorOf) });
const embeddingRequests = (s: ModelStub) => s.requests.filter((r) => r.api === "embeddings");

/** The settled outcome — so "in no case a resolved value" is one assertion. */
async function rejection(p: Promise<unknown>): Promise<Error> {
  const settled = await p.then(
    (value) => ({ resolved: value }),
    (err: unknown) => ({ err }),
  );
  if ("resolved" in settled) throw new Error(`expected a rejection, got ${JSON.stringify(settled.resolved)}`);
  return settled.err as Error;
}

// ── T004: batching, order, wire shape ───────────────────────────────────────

test("130 texts go as 3 requests of 64/64/2, in order; the vectors come back in input order with the configured model and dimension (SC-001)", async () => {
  const s = await withEmbeddings(echo);

  const result = await embedTexts(texts(130), { caller: "test:batches" });

  expect(EMBEDDING_BATCH_SIZE).toBe(64);
  expect(embeddingRequests(s).map((r) => (r.body.input as string[]).length)).toEqual([64, 64, 2]);
  expect(embeddingRequests(s).map((r) => (r.body.input as string[])[0])).toEqual(["t0", "t64", "t128"]);
  expect(result.vectors).toEqual(texts(130).map(vectorOf));
  expect(result.model, "the CONFIGURED id (D-4), not the stub's echo").toBe(MODEL);
  expect(result.dimensions).toBe(2);
});

test("the wire asks for floats explicitly and names the caller", async () => {
  const s = await withEmbeddings(echo);

  await embedTexts(["t1"], { caller: "item:role-play" });

  const [req] = embeddingRequests(s);
  expect(req.body).toMatchObject({ model: MODEL, input: ["t1"], encoding_format: "float" });
  expect(req.headers["x-correlation-id"]).toBe("item:role-play");
});

test("an empty list sends nothing and answers an empty result", async () => {
  const s = await withEmbeddings(echo);

  const result = await embedTexts([], { caller: "test:empty" });

  expect(result).toEqual({ vectors: [], model: MODEL, dimensions: 0 });
  expect(embeddingRequests(s)).toHaveLength(0);
});

// ── T005: typed errors, never an empty answer ───────────────────────────────

test("no embedding model → EmbeddingsNotConfiguredError naming Settings → AI Provider; nothing is sent", async () => {
  stub = await startModelStub([], { embeddings: echo });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });

  const err = await rejection(embedTexts(["t1"], { caller: "test:off" }));

  expect(err).toBeInstanceOf(EmbeddingsNotConfiguredError);
  expect((err as EmbeddingsNotConfiguredError).reason).toBe("no-model");
  expect(err.name).toBe("EmbeddingsNotConfiguredError");
  expect(err.message).toContain("Settings → AI Provider");
  expect(embeddingRequests(stub)).toHaveLength(0);
});

test("an Anthropic provider with no embeddings base URL → not configured (anthropic-fallback); nothing is sent", async () => {
  stub = await startModelStub([], { embeddings: echo });
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, apiKey: "k", embeddings: { model: MODEL } });

  const err = await rejection(embedTexts(["t1"], { caller: "test:anthropic" }));

  expect(err).toBeInstanceOf(EmbeddingsNotConfiguredError);
  expect((err as EmbeddingsNotConfiguredError).reason).toBe("anthropic-fallback");
  expect(err.message).toContain("Settings → AI Provider");
  expect(stub.requests).toHaveLength(0);
});

test("a model with neither a base URL nor a key → not configured (no-endpoint), rather than a request to api.openai.com with the key \"local\"", async () => {
  // design fact 5: `resolveEmbeddingConfig` calls this `enabled`, and the old
  // client then sent to the SDK's default host. Written by hand: writeProvider
  // always supplies a base URL and a key.
  const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;
  try {
    writeFileSync(join(env.dir, "provider.json"), JSON.stringify({ provider: "openai-compatible", model: "m", embeddings: { model: MODEL } }));

    const err = await rejection(embedTexts(["t1"], { caller: "test:nowhere" }));

    expect(err).toBeInstanceOf(EmbeddingsNotConfiguredError);
    expect((err as EmbeddingsNotConfiguredError).reason).toBe("no-endpoint");
    expect(err.message).toContain("Settings → AI Provider");
  } finally {
    if (saved.key !== undefined) process.env.ANTHROPIC_API_KEY = saved.key;
    if (saved.base !== undefined) process.env.ANTHROPIC_BASE_URL = saved.base;
  }
});

for (const status of [401, 500]) {
  test(`a ${status} → EmbeddingsRequestError (http) with the status and the provider's own message`, async () => {
    await withEmbeddings(() => ({ raw: { status, body: JSON.stringify({ error: { message: `stub says no (${status})` } }) } }));

    const err = await rejection(embedTexts(["t1"], { caller: "test:http" }));

    expect(err).toBeInstanceOf(EmbeddingsRequestError);
    expect(err.name).toBe("EmbeddingsRequestError");
    expect((err as EmbeddingsRequestError).kind).toBe("http");
    expect((err as EmbeddingsRequestError).status).toBe(status);
    expect(err.message).toContain(`stub says no (${status})`);
    expect((err as EmbeddingsRequestError).batch).toEqual({ index: 1, of: 1 });
  });
}

test("a closed port → EmbeddingsRequestError (unreachable)", async () => {
  const dead = await startModelStub([]);
  const base = dead.openaiBase;
  await dead.close();
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: base, apiKey: "k", embeddings: { model: MODEL } });

  const err = await rejection(embedTexts(["t1"], { caller: "test:dead" }));

  expect(err).toBeInstanceOf(EmbeddingsRequestError);
  expect((err as EmbeddingsRequestError).kind).toBe("unreachable");
});

test("a stall past timeoutMs → EmbeddingsRequestError (timeout), naming the bound", async () => {
  await withEmbeddings(() => ({ stall: true }));

  const err = await rejection(embedTexts(["t1"], { caller: "test:stall", timeoutMs: 300 }));

  expect(err).toBeInstanceOf(EmbeddingsRequestError);
  expect((err as EmbeddingsRequestError).kind).toBe("timeout");
  expect(err.message).toContain("300");
});

const MALFORMED: { name: string; n: number; reply: ModelStubOptions["embeddings"]; says: RegExp }[] = [
  {
    name: "fewer vectors than inputs",
    n: 3,
    reply: (req) => ({ vectors: (req.body.input as string[]).slice(1).map(vectorOf) }),
    says: /answered 2 vectors for 3 inputs \(batch 1 of 1\)/,
  },
  {
    name: "an index that is not its position (out of order)",
    n: 2,
    reply: (req) => ({ vectors: (req.body.input as string[]).map(vectorOf), index: [1, 0] }),
    says: /index/,
  },
  {
    name: "a base64 string where a float array belongs",
    n: 1,
    reply: () => ({ vectors: ["AACAPwAAAEA="] }),
    says: /input 0/,
  },
  {
    name: "a dimension change in batch 2",
    n: 70,
    reply: (req, i) => ({ vectors: (req.body.input as string[]).map((t) => (i === 0 ? vectorOf(t) : [...vectorOf(t), 0])) }),
    says: /input 64.*batch 2 of 2/,
  },
];

for (const m of MALFORMED) {
  test(`malformed: ${m.name} → EmbeddingsRequestError (malformed), never a misaligned result`, async () => {
    await withEmbeddings(m.reply);

    const err = await rejection(embedTexts(texts(m.n), { caller: "test:malformed" }));

    expect(err).toBeInstanceOf(EmbeddingsRequestError);
    expect((err as EmbeddingsRequestError).kind).toBe("malformed");
    expect(err.message).toMatch(m.says);
  });
}

test("a text that is not a string is refused by its index, before any request", async () => {
  const s = await withEmbeddings(echo);

  const err = await rejection(embedTexts(["t0", "t1", "t2", 7 as unknown as string], { caller: "test:input" }));

  expect(err.message).toContain("texts[3] is not a string");
  expect(embeddingRequests(s)).toHaveLength(0);
});

// ── T006: abort and the log ─────────────────────────────────────────────────

test("an abort during a stalled batch rejects with an AbortError", async () => {
  await withEmbeddings(() => ({ stall: true }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);

  const err = await rejection(embedTexts(["t1"], { caller: "test:abort", signal: controller.signal }));

  expect(err.name).toBe("AbortError");
});

test("an abort after batch 1 sends no batch 2", async () => {
  const controller = new AbortController();
  const s = await withEmbeddings((req, i) => {
    if (i === 0) controller.abort();
    return { vectors: (req.body.input as string[]).map(vectorOf) };
  });

  const err = await rejection(embedTexts(texts(100), { caller: "test:abort-between", signal: controller.signal }));

  expect(err.name).toBe("AbortError");
  expect(embeddingRequests(s)).toHaveLength(1);
});

const SENTINEL = "the-sentinel-text-that-must-never-be-logged";
const callLines = (records: LogRecord[]) => records.filter((r) => r.component === "agent.embeddings");

async function logged(run: () => Promise<unknown>): Promise<{ line: Record<string, unknown>; records: LogRecord[]; err?: Error }> {
  let err: Error | undefined;
  const { records } = await captureLogs(async () => {
    await run().catch((e: Error) => (err = e));
  });
  const lines = callLines(records);
  expect(lines, "one line per call").toHaveLength(1);
  expect(JSON.stringify(records), "the texts never enter a log record").not.toContain(SENTINEL);
  if (err) expect(err.message, "nor an error message").not.toContain(SENTINEL);
  return { line: lines[0].data as Record<string, unknown>, records, err };
}

test("the log: one line per call with caller, model, count, batches, durationMs and outcome — ok", async () => {
  await withEmbeddings((req) => ({ vectors: (req.body.input as string[]).map(() => [0.1, 0.2]) }));

  const { line } = await logged(() => embedTexts([SENTINEL, "t1"], { caller: "test:log-ok" }));

  expect(line).toMatchObject({ caller: "test:log-ok", model: MODEL, count: 2, batches: 1, dimensions: 2, outcome: "ok" });
  expect(typeof line.durationMs).toBe("number");
});

test("the log — failed, with the cause and no text", async () => {
  await withEmbeddings(() => ({ raw: { status: 500, body: JSON.stringify({ error: { message: "stub broke" } }) } }));

  const { line, records } = await logged(() => embedTexts([SENTINEL], { caller: "test:log-failed" }));

  expect(line).toMatchObject({ caller: "test:log-failed", model: MODEL, count: 1, batches: 1, outcome: "failed" });
  expect(typeof line.durationMs).toBe("number");
  expect(callLines(records)[0].level).toBe("warn");
  expect(JSON.stringify(callLines(records)[0])).toContain("stub broke");
});

test("the log — aborted", async () => {
  await withEmbeddings(() => ({ stall: true }));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);

  const { line, err } = await logged(() => embedTexts([SENTINEL], { caller: "test:log-aborted", signal: controller.signal }));

  expect(err?.name).toBe("AbortError");
  expect(line).toMatchObject({ caller: "test:log-aborted", model: MODEL, count: 1, outcome: "aborted" });
  expect(typeof line.durationMs).toBe("number");
});

test("the log — not-configured, at debug (memory searches with embeddings off would log on every search)", async () => {
  stub = await startModelStub([]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });

  const { line, records, err } = await logged(() => embedTexts([SENTINEL], { caller: "test:log-off" }));

  expect(err).toBeInstanceOf(EmbeddingsNotConfiguredError);
  expect(line).toMatchObject({ caller: "test:log-off", count: 1, outcome: "not-configured" });
  expect(typeof line.durationMs).toBe("number");
  expect(callLines(records)[0].level).toBe("debug");
});
