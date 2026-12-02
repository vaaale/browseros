// Settings → AI Provider → Token counting (022 Amendment A, FR-022; mockup
// screens 1–6): the auto / on / off setting through the provider route, the
// status the subsection's header shows, and what Test connection learns.
//
//   npm run test:unit -- tests/agent/provider-token-counting-setting.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type CountStubReply } from "./_model-stub";
import { GET, PATCH } from "../../src/app/api/agent/provider/route";
import { POST as providerTest } from "../../src/app/api/agent/provider/test/route";
import { _resetCountingStateForTests } from "../../src/lib/agent/compaction/measure";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let count: () => CountStubReply;
test.beforeEach(async () => {
  env = useTestDataDir("provider-token-counting-setting");
  _resetCountingStateForTests();
  count = () => ({ tokens: 12 });
  stub = await startModelStub([{ text: ["OK"] }], { count: () => count() });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k" });
});
test.afterEach(async () => {
  _resetCountingStateForTests();
  await stub.close();
  await env.cleanup();
});

const patch = (body: Record<string, unknown>) =>
  PATCH(new NextRequest("http://localhost/api/agent/provider", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
type View = { tokenCounting?: string; countingStatus: string };
const view = async () => ((await (await GET()).json()) as { config: View }).config;
type TestResult = { counting: { status: string; tokens?: number; endpoint?: string; error?: string } };
const runTest = async () => (await (await providerTest()).json()) as TestResult;

test("the setting stores auto / on / off, and null clears it back to auto", async () => {
  for (const mode of ["on", "off", "auto"]) {
    expect((await patch({ tokenCounting: mode })).status).toBe(200);
    expect((await view()).tokenCounting).toBe(mode);
  }
  await patch({ tokenCounting: null });
  expect((await view()).tokenCounting).toBeUndefined();
});

test("anything else is refused by name", async () => {
  const res = await patch({ tokenCounting: "sometimes" });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toMatch(/tokenCounting/);
});

test("the header's status starts unknown, and Test connection learns 'supported' with the probe's count and the endpoint", async () => {
  expect((await view()).countingStatus).toBe("unknown");
  const result = await runTest();
  expect(result.counting).toMatchObject({ status: "supported", tokens: 12 });
  expect(result.counting.endpoint).toMatch(/\/responses\/input_tokens$/);
  expect((await view()).countingStatus).toBe("supported");
});

test("a 404 is 'unsupported', and the header says so from then on", async () => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  expect((await runTest()).counting).toMatchObject({ status: "unsupported" });
  expect((await view()).countingStatus).toBe("unsupported");
});

test("any other answer is 'failed', with the cause", async () => {
  count = () => ({ raw: { status: 500, body: JSON.stringify({ error: { message: "the counter fell over" } }) } });
  const result = await runTest();
  expect(result.counting.status).toBe("failed");
  expect(result.counting.error).toMatch(/could not be counted/);
});

test("off: Test connection does not ask", async () => {
  await patch({ tokenCounting: "off" });
  expect((await runTest()).counting).toEqual({ status: "off" });
  expect(stub.countRequests).toHaveLength(0);
});

test("on: a 404 is 'failed' — every turn would fail — not 'unsupported' (mockup screen 4)", async () => {
  count = () => ({ raw: { status: 404, body: "{}" } });
  await patch({ tokenCounting: "on" });
  const result = await runTest();
  expect(result.counting.status).toBe("failed");
  expect(result.counting.error).toMatch(/404/);
});
