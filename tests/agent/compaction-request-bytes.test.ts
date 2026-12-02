// A provider enforces TWO different limits and BOS could only measure one of
// them. The token budget is deliberately pixel-billed (image-cost.ts): one
// 1.5 MB PNG is ~1K tokens, not ~520K. But the HTTP body the provider receives
// carries that image as base64 — ~2 MB of it — and a body-limited provider (or
// the proxy in front of it) answers 413 before a single token is counted. A
// transcript can therefore sit comfortably inside the token budget and still be
// refused for its SIZE (self-heal case EHS-0037, US3 / FR-006, SC-004).
//
//   npm run test:unit -- tests/agent/compaction-request-bytes.test.ts
//
// `estimateRequestBytes` is the missing second measurement: the approximate
// serialized request size in BYTES, counting base64 attachment payload, so a
// byte view and the token budget cannot disagree about fit. It must NOT change
// the token estimate — the pixel-billing fix is preserved verbatim (T015).
//
// The on-the-wire reference below is not a hand-written approximation: it is
// the REAL adapter conversion (`toOpenAiMessages`) serialized the way
// chat-completions.ts serializes it, so the contract is measured against what a
// provider actually receives.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { estimateChatTokens, estimateToolsTokens, estimateRequestBytes } from "@/lib/agent/compaction/estimate";
import { toOpenAiMessages } from "@/lib/agent/model-call/chat-completions";
import type { Attachment, ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";

/** A file's header followed by incompressible filler, so the base64 is as long
 *  as a real photo's while only the header carries meaning. */
function withFiller(header: Buffer, totalBytes: number): string {
  const filler = Buffer.alloc(Math.max(0, totalBytes - header.length));
  for (let i = 0; i < filler.length; i++) filler[i] = (i * 2654435761) >>> 24;
  return Buffer.concat([header, filler]).toString("base64");
}

function png(w: number, h: number, bytes: number): string {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  return withFiller(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]), bytes);
}

const image = (data: string): Attachment => ({ type: "image", mimeType: "image/png", data });

let nextId = 0;
const msg = (m: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage => ({ id: `m${++nextId}`, ...m });

const TOOLS: ToolDeclaration[] = [
  { name: "file_read", description: "Read a file from the VFS.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "file_write", description: "Write a file to the VFS.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } },
];

/** The bytes a provider ACTUALLY receives: the real adapter conversion,
 *  serialized the way chat-completions.ts serializes its request body. */
function onWireBytes(system: string, messages: ChatMessage[], tools: ToolDeclaration[]): number {
  const sent = {
    model: "stub-model",
    messages: toOpenAiMessages(system, messages),
    ...(tools.length
      ? { tools: tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } })) }
      : {}),
    stream: true as const,
  };
  return Buffer.byteLength(JSON.stringify(sent), "utf8");
}

// ── T013: an image-heavy transcript is measured by its base64, not its pixels ──

test("estimateRequestBytes: an image-heavy transcript measures the on-the-wire size, not the pixel cost", () => {
  // Two small images (few pixels → few tokens) with large payloads (many bytes).
  const a = png(64, 64, 1_200_000);
  const b = png(64, 64, 900_000);
  const system = "You are BrowserOS.";
  const messages = [
    msg({ role: "user", content: "What is in these screenshots?", attachments: [image(a)] }),
    msg({ role: "assistant", content: "Looking." }),
    msg({ role: "tool", toolCallId: "t1", content: "ok", attachments: [image(b)] }),
  ];

  const bytes = estimateRequestBytes(system, messages, TOOLS);
  const wire = onWireBytes(system, messages, TOOLS);

  // The measurement tracks the real body within 10%.
  expect(bytes).toBeGreaterThan(wire * 0.9);
  expect(bytes).toBeLessThan(wire * 1.1);

  // It counts the base64 payload verbatim — the term that dominates the body
  // and the one a 413 is about. Base64 inflates bytes by ~33%: 2.1 MB of
  // pixels on disk is ~2.8 MB on the wire.
  expect(bytes).toBeGreaterThan(a.length + b.length);
  expect(a.length + b.length).toBeGreaterThan(2_100_000 * 1.3);

  // And it is INDEPENDENT of the (deliberately tiny) pixel-based token
  // estimate: 64×64 images are ~6 tokens each, so the token view sees a
  // transcript of a few hundred characters while the body is ~2.8 MB.
  const tokens = estimateChatTokens(system, messages) + estimateToolsTokens(TOOLS);
  expect(tokens).toBeLessThan(200);
  expect(bytes / (tokens * 4)).toBeGreaterThan(1_000);
});

// ── T014: a text-heavy transcript is just its serialized text ────────────────

test("estimateRequestBytes: a text-heavy transcript measures its serialized JSON text, with no base64 term", () => {
  const system = "You are BrowserOS. ".repeat(50);
  const messages = [
    msg({ role: "user", content: "Explain the VFS. ".repeat(200) }),
    msg({ role: "assistant", content: "Sure. ".repeat(300), toolCalls: [{ id: "c1", type: "function", function: { name: "file_read", arguments: JSON.stringify({ path: "/Documents/notes.md" }) } }] }),
    msg({ role: "tool", toolCallId: "c1", content: "notes".repeat(400) }),
  ];

  const bytes = estimateRequestBytes(system, messages, TOOLS);
  const wire = onWireBytes(system, messages, TOOLS);

  expect(bytes).toBeGreaterThan(wire * 0.9);
  expect(bytes).toBeLessThan(wire * 1.1);

  // No base64 term dominating: the byte view and the token view agree to
  // within the chars/token model when there are no attachments.
  const tokens = estimateChatTokens(system, messages) + estimateToolsTokens(TOOLS);
  expect(bytes).toBeGreaterThan(tokens * 4 * 0.9);
  expect(bytes).toBeLessThan(tokens * 4 * 1.3);
});

// ── T015: the token estimate is byte-for-byte unchanged ──────────────────────

// Fixed vectors, with the numbers the estimator produced BEFORE this change.
// If a byte term ever leaks into the token path these go red, and the
// pixel-billing fix (compaction-image-cost.test.ts) is what breaks.

test("estimateChatTokens is numerically unchanged: text vector", () => {
  const system = "You are a helpful assistant."; // 28 chars
  const messages = [
    msg({ role: "user", content: "Hello there" }), // 4 + 11
    msg({ role: "assistant", content: "Hi!", toolCalls: [{ id: "c1", type: "function", function: { name: "file_read", arguments: '{"path":"/a.txt"}' } }] }), // 9 + 3 + 9 + 17
  ];
  // 28 + 15 + 38 = 81 chars / 4 = 21 tokens.
  expect(estimateChatTokens(system, messages)).toBe(21);
});

test("estimateChatTokens is numerically unchanged: image vector (still pixel-billed, never base64)", () => {
  const data = png(64, 64, 300_000); // 400,000 base64 chars
  const messages = [msg({ role: "user", content: "look", attachments: [image(data)] })];
  // role 4 + content 4 + mimeType 9 + ceil(64*64/750)=6 tokens * 4 chars = 24
  // → 41 chars / 4 = 11 tokens. The base64 (400K chars) is NOT counted.
  expect(data.length).toBe(400_000);
  expect(estimateChatTokens("", messages)).toBe(11);

  // …while the byte view sees every one of those 400,000 characters.
  expect(estimateRequestBytes("", messages, [])).toBeGreaterThan(400_000);
});

test("estimateToolsTokens is numerically unchanged: fixed vector", () => {
  const tools: ToolDeclaration[] = [{ name: "file_read", description: "Read a file", parameters: { type: "object" } }];
  // 9 + 11 + 17 = 37 chars / 4 = 10 tokens.
  expect(estimateToolsTokens(tools)).toBe(10);
});

// ── Branch coverage on the new function ──────────────────────────────────────

test("estimateRequestBytes: an empty request is a small, non-negative number", () => {
  const bytes = estimateRequestBytes("", [], []);
  expect(bytes).toBeGreaterThanOrEqual(0);
  expect(bytes).toBeLessThan(16);
});

test("estimateRequestBytes: a message with no content, no toolCalls and no attachments still costs its envelope", () => {
  const bare = estimateRequestBytes("", [msg({ role: "user" })], []);
  const empty = estimateRequestBytes("", [], []);
  expect(bare).toBeGreaterThan(empty);
});

test("estimateRequestBytes: a payload-less attachment (a transcript reference) costs a conservative proxy, never zero", () => {
  const reference: Attachment = { type: "image", mimeType: "image/png", vfsPath: "/Documents/Images/a.png" };
  const withRef = estimateRequestBytes("", [msg({ role: "user", content: "hi", attachments: [reference] })], []);
  const without = estimateRequestBytes("", [msg({ role: "user", content: "hi" })], []);
  // The loader puts the bytes back before the request is sent, so a reference
  // is never free — under-counting it is exactly how a request slips past a
  // byte guard and comes back 413.
  expect(withRef - without).toBeGreaterThan(100_000);
});

test("estimateRequestBytes: UTF-8 is counted in bytes, not characters", () => {
  const ascii = estimateRequestBytes("", [msg({ role: "user", content: "aaaa" })], []);
  const emoji = estimateRequestBytes("", [msg({ role: "user", content: "🙂🙂" })], []);
  // Two emoji are 4 UTF-16 units but 8 UTF-8 bytes — and JSON escapes them to
  // more still; either way strictly more than four ASCII characters.
  expect(emoji).toBeGreaterThan(ascii);
});

test("estimateRequestBytes: the tools array is counted", () => {
  const messages = [msg({ role: "user", content: "hi" })];
  expect(estimateRequestBytes("", messages, TOOLS)).toBeGreaterThan(estimateRequestBytes("", messages, []) + 100);
});
