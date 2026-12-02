// How compaction decides whether a request is counted or estimated (022
// Amendment A, FR-022 / FR-028 / FR-031; Clarify Q1, Q2, Q6).
//
//   auto (default)  count; a 404 records "unsupported" once, then estimates
//   on              count; a 404 is a failure, like any other
//   off             never ask
//   small           a request that cannot reach the first threshold even at
//                   twice its estimate is not counted
//   identical       a request counted once is not counted again
//
//   npm run test:unit -- tests/agent/compaction-measure.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type CountStubReply } from "./_model-stub";
import { getProviderConfig } from "../../src/lib/agent/provider";
import { measureRequest, countingSupport, _resetCountingStateForTests } from "../../src/lib/agent/compaction/measure";
import { ModelCallError } from "../../src/lib/agent/model-call";
import { logger } from "../../src/lib/logging/server-logger";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BIG: ChatMessage[] = [{ id: "u", role: "user", content: JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ seq: i }))) }];
/** A threshold the BIG request's estimate is over half of — so it is counted. */
const THRESHOLD = 1000;

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let reply: (i: number) => CountStubReply;
test.beforeEach(async () => {
  env = useTestDataDir("compaction-measure");
  _resetCountingStateForTests();
  reply = () => ({ tokens: 9000 });
  stub = await startModelStub([{ text: ["ok"] }], { count: (_req, i) => reply(i) });
});
test.afterEach(async () => {
  _resetCountingStateForTests();
  await stub.close();
  await env.cleanup();
});

function provider(extra: Record<string, unknown> = {}): void {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, model: "Qwen3.8-27B" });
  if (Object.keys(extra).length) {
    const file = join(env.dir, "provider.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  }
}

test("auto (the default) counts, and the measure carries the ratio of counted to estimated", async () => {
  provider();
  const m = await measureRequest(await getProviderConfig(), { messages: BIG }, { thresholdTokens: THRESHOLD });
  expect(m.kind).toBe("counted");
  if (m.kind !== "counted") return;
  expect(m.counted).toBe(9000);
  expect(m.ratio).toBeCloseTo(9000 / m.estimated, 6);
  expect(countingSupport(await getProviderConfig())).toBe("supported");
});

test("auto: a 404 records 'unsupported' once, logs it once, and later requests are estimated without asking", async () => {
  reply = () => ({ raw: { status: 404, body: "{}" } });
  provider();
  const lines: string[] = [];
  const svc = logger();
  const original = svc.log.bind(svc);
  svc.log = (input) => void lines.push(input.msg);
  try {
    const c = await getProviderConfig();
    const first = await measureRequest(c, { messages: BIG }, { thresholdTokens: THRESHOLD });
    const second = await measureRequest(c, { messages: [...BIG, { id: "u2", role: "user", content: "more" }] }, { thresholdTokens: THRESHOLD });
    expect(first).toMatchObject({ kind: "estimated", reason: "unsupported" });
    expect(second).toMatchObject({ kind: "estimated", reason: "unsupported" });
  } finally {
    svc.log = original;
  }
  expect(stub.countRequests, "asked once").toHaveLength(1);
  expect(lines.filter((l) => /does not count tokens/.test(l)), "logged once").toHaveLength(1);
  expect(countingSupport(await getProviderConfig())).toBe("unsupported");
});

test("auto: a changed base URL or model is asked again", async () => {
  reply = (i) => (i === 0 ? { raw: { status: 404, body: "{}" } } : { tokens: 9000 });
  provider();
  await measureRequest(await getProviderConfig(), { messages: BIG }, { thresholdTokens: THRESHOLD });
  provider({ model: "another-model" });
  const m = await measureRequest(await getProviderConfig(), { messages: BIG }, { thresholdTokens: THRESHOLD });
  expect(m.kind).toBe("counted");
  expect(stub.countRequests).toHaveLength(2);
});

test("on: a 404 fails by name instead of estimating", async () => {
  reply = () => ({ raw: { status: 404, body: "{}" } });
  provider({ tokenCounting: "on" });
  const err = await measureRequest(await getProviderConfig(), { messages: BIG }, { thresholdTokens: THRESHOLD }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ModelCallError);
  expect((err as ModelCallError).kind).toBe("count-failed");
  expect((err as Error).message).toMatch(/404/);
});

test("off: never asks", async () => {
  provider({ tokenCounting: "off" });
  const m = await measureRequest(await getProviderConfig(), { messages: BIG }, { thresholdTokens: THRESHOLD });
  expect(m).toMatchObject({ kind: "estimated", reason: "off" });
  expect(stub.countRequests).toHaveLength(0);
});

test("a request whose doubled estimate is under the threshold is not counted", async () => {
  provider();
  const m = await measureRequest(await getProviderConfig(), { messages: [{ id: "u", role: "user", content: "hi" }] }, { thresholdTokens: THRESHOLD });
  expect(m).toMatchObject({ kind: "estimated", reason: "small" });
  expect(stub.countRequests).toHaveLength(0);
});

test("an identical request is counted once", async () => {
  provider();
  const c = await getProviderConfig();
  await measureRequest(c, { system: "s", messages: BIG }, { thresholdTokens: THRESHOLD });
  const again = await measureRequest(c, { system: "s", messages: BIG }, { thresholdTokens: THRESHOLD });
  expect(again.kind).toBe("counted");
  expect(stub.countRequests).toHaveLength(1);
});

test("a damaged tokenCounting value is an error naming the field, not 'auto'", async () => {
  provider({ tokenCounting: "sometimes" });
  await expect(getProviderConfig()).rejects.toThrow(/tokenCounting/);
});
