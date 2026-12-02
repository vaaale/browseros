// Memory search keeps its degradation (028 FR-016), decided at ITS call site,
// on the one embeddings function's typed errors (065 FR-003, US2; design §4,
// §8 row 7).
//
//   npm run test:unit -- tests/agent/memory-search-embeddings.test.ts
//
// Before 065, nothing tested this at all (design fact 3: no file under tests/
// imported memorySearch, getEmbedding or embed). And the degradation lived
// INSIDE the shared call — `embed()` caught every failure and answered null —
// which is exactly what made that call unusable for anyone who must tell "off"
// from "broken". Memory search also embedded the query and up to ten cold
// candidates as eleven separate, concurrent requests: on a server that keeps
// one model resident, eleven chances to evict the chat model (G-5).
//
// Through memorySearch, with the transport seam (the wire is
// tests/agent/embeddings.test.ts's business) and topics written through the
// memory store's own write path.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import OpenAI from "openai";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs } from "../_capture-logs";
import { writeProvider } from "./_model-stub";
import { _setEmbeddingsTransportForTests, type EmbeddingsWireRequest } from "../../src/lib/agent/embeddings";
import { addTopicEntry } from "../../src/lib/agent/memory/topics";
import { memorySearch } from "../../src/lib/agent/memory/search";
import { agentEmbeddingsFile } from "../../src/lib/agent/memory/paths";
import * as vfs from "../../src/os/vfs";

const AGENT = "assistant";
const ENTRIES = ["the garden needs water on fridays", "the garden gate squeaks", "buy seeds for the garden"];
const QUERY = "garden";

let env: ReturnType<typeof useTestDataDir>;
let calls: EmbeddingsWireRequest[];
test.beforeEach(async () => {
  env = useTestDataDir("memory-search-embeddings");
  calls = [];
  for (const text of ENTRIES) expect((await addTopicEntry(AGENT, "garden", text)).success).toBe(true);
});
test.afterEach(async () => {
  _setEmbeddingsTransportForTests(null);
  await env.cleanup();
});

function configure(model?: string): void {
  // The base URL is never reached: the transport is replaced.
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", ...(model ? { embeddings: { model } } : {}) });
}

function working(): void {
  _setEmbeddingsTransportForTests(async (req) => {
    calls.push(req);
    return { data: req.input.map((t, index) => ({ index, embedding: [t.length, 1] })) };
  });
}

const contents = (results: { content: string }[]) => results.map((r) => r.content).sort();

test("a cold search makes ONE embeddings call holding the query and the cache misses", async () => {
  configure("embed-a");
  working();

  const results = await memorySearch(AGENT, QUERY);

  expect(calls).toHaveLength(1);
  expect(calls[0].input[0]).toBe(QUERY);
  expect(calls[0].input.slice(1).sort()).toEqual([...ENTRIES].sort());
  expect(calls[0].caller).toBe(`memory:${AGENT}`);
  expect(calls[0].timeoutMs, "memory's FR-016 bound, passed by the caller that needs it").toBe(8_000);
  expect(contents(results)).toEqual([...ENTRIES].sort());
});

test("a second search embeds only the query — the entries come from the cache", async () => {
  configure("embed-a");
  working();
  await memorySearch(AGENT, QUERY);

  await memorySearch(AGENT, QUERY);

  expect(calls.map((c) => c.input)).toEqual([expect.any(Array), [QUERY]]);
});

test("a model change re-embeds the entries", async () => {
  configure("embed-a");
  working();
  await memorySearch(AGENT, QUERY);

  configure("embed-b");
  await memorySearch(AGENT, QUERY);

  expect(calls).toHaveLength(2);
  expect(calls[1].model).toBe("embed-b");
  expect(calls[1].input.slice(1).sort()).toEqual([...ENTRIES].sort());
});

test("a failing provider → keyword results, and the degradation warning with its cause", async () => {
  configure("embed-a");
  _setEmbeddingsTransportForTests(async (req) => {
    calls.push(req);
    throw new OpenAI.APIConnectionError({ message: "Connection error.", cause: new Error("connect ECONNREFUSED 127.0.0.1:9") });
  });

  const { result, records } = await captureLogs(() => memorySearch(AGENT, QUERY));

  expect(contents(result)).toEqual([...ENTRIES].sort());
  const warning = records.find((r) => r.level === "warn" && /degrades to keyword \+ recency \+ importance/.test(r.msg));
  expect(warning, JSON.stringify(records)).toBeDefined();
  expect(JSON.stringify(warning)).toContain("ECONNREFUSED");
});

test("embeddings not configured → keyword results, and no warning", async () => {
  configure();

  const { result, records } = await captureLogs(() => memorySearch(AGENT, QUERY));

  expect(contents(result)).toEqual([...ENTRIES].sort());
  expect(records.filter((r) => r.level === "warn" || r.level === "error")).toEqual([]);
});

test("a cache that cannot be read (not ENOENT) is an error, not a degradation", async () => {
  configure("embed-a");
  working();
  // A directory where the cache file belongs: EISDIR on read.
  await vfs.mkdir(agentEmbeddingsFile(AGENT));
  await vfs.writeText(`${agentEmbeddingsFile(AGENT)}/x`, "");

  await expect(memorySearch(AGENT, QUERY)).rejects.toThrow(/EISDIR|directory/);
});
