// Proves the unit suite's streaming guard is installed and correctly scoped
// (spec 056 FR-007, FR-019, SC-001; design §3.9, §8 row 1).
//   npm run test:unit -- tests/model-call-guard.test.ts
//
// Constitution 1.1.0: every model call MUST stream. The guard
// (tests/_streamed-model-calls.cjs, wired through NODE_OPTIONS in `test:unit`)
// refuses any non-streamed model request any test makes — whoever built the
// client — and records it, so a run-level teardown fails the suite even when
// product code caught the refusal (summaries, self-improve). A call added later
// without streaming therefore fails the suite, not just the test that made it.
//
// This test makes a deliberate violation, so it diverts the guard's log to a
// file of its own (try/finally) — otherwise it would fail every run.

import "./services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startModelStub, writeProvider, type ModelStub } from "./agent/_model-stub";
import { useTestDataDir } from "./services/_test-env";
import { callModel } from "../src/lib/agent/model-call";

const COUNTER = Symbol.for("bos.test.modelCallsSeen");
const seen = () => (globalThis as unknown as Record<symbol, number | undefined>)[COUNTER] ?? -1;

let stub: ModelStub;
let dir: string;
let previousLog: string | undefined;
test.beforeEach(async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  dir = mkdtempSync(join(tmpdir(), "model-call-guard-"));
  previousLog = process.env.BOS_TEST_MODEL_CALL_LOG;
  process.env.BOS_TEST_MODEL_CALL_LOG = join(dir, "violations.log");
});
test.afterEach(async () => {
  if (previousLog === undefined) delete process.env.BOS_TEST_MODEL_CALL_LOG;
  else process.env.BOS_TEST_MODEL_CALL_LOG = previousLog;
  rmSync(dir, { recursive: true, force: true });
  await stub.close();
});

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const MODEL_BODY = { model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] };

test("a non-streamed model request is refused before it leaves, and recorded even when the caller ignores the refusal", async () => {
  const res = await post(`${stub.anthropicBase}/v1/messages`, MODEL_BODY);
  expect(res.status).toBe(400);
  expect(res.headers.get("x-should-retry")).toBe("false");
  expect(await res.text()).toMatch(/Non-streamed model request to .*\/v1\/messages from a unit test — every model call must stream/);
  expect(stub.requests, "the request must not reach the server").toHaveLength(0);
  // The caller "swallowed" the 400 above; the violation is on record anyway.
  expect(readFileSync(process.env.BOS_TEST_MODEL_CALL_LOG!, "utf8")).toContain(`${stub.anthropicBase}/v1/messages`);
});

test("streamed model requests, embeddings and MCP's JSON-RPC to /messages pass; only model requests are counted", async () => {
  const before = seen();
  expect(before, "the guard's counter must exist").toBeGreaterThanOrEqual(0);
  expect((await post(`${stub.openaiBase}/chat/completions`, { ...MODEL_BODY, stream: true })).status).toBe(200);
  expect(seen()).toBe(before + 1);
  await post(`${stub.openaiBase}/embeddings`, { model: "e", input: "x" });
  await post(`${stub.anthropicBase}/messages`, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  expect(seen()).toBe(before + 1);
  expect(stub.requests.map((r) => r.path)).toEqual(["/v1/chat/completions", "/v1/embeddings", "/messages"]);
});

test("the core's own requests are observed by the guard", async () => {
  const env = useTestDataDir("model-call-guard");
  try {
    writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 64 });
    const before = seen();
    await callModel({ messages: [{ id: "u1", role: "user", content: "hi" }] });
    expect(seen()).toBe(before + 1);
  } finally {
    await env.cleanup();
  }
});
