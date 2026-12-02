// The client tool kernel's two answers about a response: JSON, or a
// model-readable error — never a throw (057 T059 moved it onto the shared
// JSON helpers and the shared settings read).
//
//   npm run test:unit -- tests/agent/tool-kernel.test.ts

import { test, expect } from "@playwright/test";
import { fetchToolJson } from "../../src/lib/agent/tool-kernel";

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const answer = (status: number, body: string) => {
  globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
};

test("a JSON answer is its data", async () => {
  answer(200, JSON.stringify({ files: ["a"] }));
  expect(await fetchToolJson("file_list", "/api/fs")).toEqual({ ok: true, data: { files: ["a"] } });
});

test("an answer that is not JSON is an error naming the tool, not a throw", async () => {
  answer(200, "<html>proxy error</html>");
  const r = await fetchToolJson("file_list", "/api/fs");
  expect(r.ok).toBe(false);
  expect(!r.ok && r.error).toMatch(/file_list.*invalid JSON in response body: <html>proxy error<\/html>/);
});

test("a refused request is an error with its status and body", async () => {
  answer(403, "outside the jail");
  const r = await fetchToolJson("file_read", "/api/fs");
  expect(!r.ok && r.error).toMatch(/file_read.*HTTP 403.*outside the jail/);
});
