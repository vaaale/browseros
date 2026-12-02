// Every Responses-API input item must name its `type`.
//
// Reproduction (live, 2026-11-15, the local llama.cpp server behind its OpenAI
// proxy): counting a BOS request at POST /v1/responses/input_tokens answered
//
//   400 Cannot determine type of 'item'
//
// toResponsesInput (model-call/responses.ts) wrote message items in OpenAI's
// shorthand — `{ role, content }` with no `type` — which OpenAI accepts and
// llama.cpp's Responses parser does not. The same body built every
// Responses-API model call, so an `openai-responses` provider pointed at
// llama.cpp failed the same way. With `type: "message"` the server counts it
// (verified by hand against the same server: 431 tokens).
//
//   npm run test:unit -- tests/agent/model-call-responses-input-typed.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { toResponsesInput } from "../../src/lib/agent/model-call/responses";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("every input item names its type — messages included", () => {
  const messages: ChatMessage[] = [
    { id: "u1", role: "user", content: "plain" },
    { id: "u2", role: "user", content: "with a picture", attachments: [{ type: "image", mimeType: "image/png", data: PNG_1x1 }] },
    { id: "a1", role: "assistant", content: "Checking.", toolCalls: [{ id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] },
    { id: "t1", role: "tool", toolCallId: "c1", content: "result", attachments: [{ type: "image", mimeType: "image/png", data: PNG_1x1 }] },
  ];

  const items = toResponsesInput(messages) as { type?: string; role?: string }[];

  expect(items.length).toBe(6);
  for (const item of items) expect(item.type, JSON.stringify(item).slice(0, 80)).toBeTruthy();
  expect(items.filter((i) => i.role).every((i) => i.type === "message")).toBe(true);
});
