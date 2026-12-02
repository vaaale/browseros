// Native web search and web fetch stream, with the same results as before
// (spec 056 US3-AS2; design §8 row 5).
//
//   npm run test:unit -- tests/agent/model-call-web-search.test.ts
//
// src/lib/agent/web-search.ts built its own clients and asked for one JSON
// body — `client.beta.messages.create(…)` (Anthropic search),
// `client.responses.create(…)` (OpenAI search), `client.messages.create(…)`
// (Anthropic fetch) — so on Anthropic at the default budget F-1 refused all
// three, and none of them streamed. The expected outputs below are what each
// function returns for these provider replies.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { webSearch, webFetch } from "../../src/lib/agent/web-search";

const SEARCH_USE = { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "oslo weather" } };
const SEARCH_RESULT = {
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_1",
  content: [{ type: "web_search_result", url: "https://yr.no/oslo", title: "Oslo weather", encrypted_content: "enc", page_age: "1 day" }],
};
const CITED_TEXT = {
  type: "text",
  text: "It is sunny in Oslo.",
  citations: [{ type: "web_search_result_location", url: "https://yr.no/oslo", title: "Oslo weather", encrypted_index: "ei", cited_text: "sunny" }],
};

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-web-search");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

test("Anthropic native search: hits, cited text and blocks, from one streamed request", async () => {
  stub = await startModelStub([{ native: [SEARCH_USE, SEARCH_RESULT, CITED_TEXT] }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
  expect(await webSearch({ query: "oslo weather" })).toEqual({
    query: "oslo weather",
    hits: [{ title: "Oslo weather", url: "https://yr.no/oslo", page_age: "1 day", encrypted_content: "enc" }],
    text: "It is sunny in Oslo.",
    blocks: [
      { type: "server_tool_use", content: SEARCH_USE },
      { type: "web_search_tool_result", content: SEARCH_RESULT },
      { type: "text", content: CITED_TEXT },
    ],
  });
  expect(stub.requests.map((r) => r.streamed)).toEqual([true]);
});

test("OpenAI native search (Responses): url citations become hits, from one streamed request", async () => {
  stub = await startModelStub([{
    native: [
      { type: "web_search_call", id: "ws_1", status: "completed" },
      {
        type: "message", id: "msg_1", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Sunny in Oslo.", annotations: [{ type: "url_citation", url: "https://yr.no/oslo", title: "Oslo weather", start_index: 0, end_index: 5 }] }],
      },
    ],
  }]);
  writeProvider(env.dir, { provider: "openai", baseUrl: stub.openaiBase });
  expect(await webSearch({ query: "oslo weather" })).toEqual({
    query: "oslo weather",
    hits: [{ title: "Oslo weather", url: "https://yr.no/oslo" }],
    text: "Sunny in Oslo.",
    blocks: [],
  });
  expect(stub.requests.map((r) => ({ api: r.api, streamed: r.streamed }))).toEqual([{ api: "responses", streamed: true }]);
});

test("Anthropic native fetch: the fetched document, from one streamed request", async () => {
  stub = await startModelStub([{
    native: [
      { type: "server_tool_use", id: "srvtoolu_2", name: "web_fetch", input: { url: "https://example.com/a" } },
      {
        type: "web_fetch_tool_result",
        tool_use_id: "srvtoolu_2",
        content: {
          type: "web_fetch_result",
          url: "https://example.com/a",
          retrieved_at: "2026-10-18T00:00:00Z",
          content: { type: "document", source: { type: "text", media_type: "text/plain", data: "Hello page" } },
        },
      },
      { type: "text", text: "Fetched." },
    ],
  }]);
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 4096 });
  expect(await webFetch("https://example.com/a")).toEqual({
    url: "https://example.com/a",
    content: "Hello page",
    mediaType: "text/plain",
    retrievedAt: "2026-10-18T00:00:00Z",
  });
  expect(stub.requests.map((r) => r.streamed)).toEqual([true]);
});
