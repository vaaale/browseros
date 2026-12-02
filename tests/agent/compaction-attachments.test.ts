// Compaction must account for attachments — images and every other kind.
//
// Reproduction (local BOS, 2026-11-13, conversation c-mwavevbmqiiq, 1,107
// messages): an agent checked its own video frames, so 132 tool results each
// carried an image. Compaction ran on every turn and elided 476 old tool
// results —
//
//   compaction.applied {"estBefore":676173,"estAfter":307900,"budget":407645,
//                       "clearedResults":476,"hardLimitFallback":false}
//
// — and the provider still refused the request: `413 status code (no body)`.
// Layer 1 elided a result by replacing its TEXT (render.ts:
// `{ ...m, content: placeholder }`); the result's `attachments` rode along, so
// all 132 images were sent on every turn and nothing compaction did could ever
// remove one. The emergency rung (truncate.ts forceClearAll) did the same.
//
// And the estimator priced attachments no adapter sends — a video, an audio
// file, a PDF in a tool result — at their base64 length, so one 30 MB video
// "cost" ~10M tokens and compaction threw the history away to make room for a
// file the model never receives.
//
//   npm run test:unit -- tests/agent/compaction-attachments.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { runChatTurn } from "../assistant/_chat-run";
import * as vfs from "../../src/os/vfs";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { estimateChatTokens, estimateRequestBytes } from "../../src/lib/agent/compaction/estimate";
import { formNewBlocks } from "../../src/lib/agent/compaction/summarize";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import type { Attachment, ChatMessage } from "../../src/lib/assistant/messages";

/** A PNG whose header says w×h — the estimator prices an image by its pixels. */
function png(w: number, h: number, bytes = 4_000): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length), 7)]);
}

const FRAMES = 30;

/** The agent's frame check: each round reads a frame and gets its image back,
 *  with a long text report beside it. Bytes live in the VFS, as in production. */
async function frameCheckConversation(): Promise<ChatMessage[]> {
  // A short first turn, as in a real chat: compaction pins the first turn
  // verbatim (up to a quarter of the budget), images and all.
  const messages: ChatMessage[] = [
    { id: "u-hi", role: "user", content: "Let's make the playroom scene." },
    { id: "a-hi", role: "assistant", content: "Ready when you are." },
    { id: "u0", role: "user", content: "Render the scene and check every frame." },
  ];
  for (let i = 0; i < FRAMES; i++) {
    const path = `/Documents/frames/f${i}.png`;
    await vfs.writeBuffer(path, png(512, 512));
    messages.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "file_read", arguments: JSON.stringify({ path }) } }] });
    messages.push({ id: `t${i}`, role: "tool", toolCallId: `c${i}`, content: `frame ${i} report: ${"lorem ipsum ".repeat(700)}`, attachments: [{ type: "image", mimeType: "image/png", name: `f${i}.png`, vfsPath: path }] });
  }
  messages.push({ id: "a-end", role: "assistant", content: "All frames checked." });
  return messages;
}

/** Images in an OpenAI chat-completions request (tool images ride in a
 *  synthetic user message after their tool result). */
function imagesSent(stub: ModelStub): number {
  const body = stub.requests.at(-1)?.body as { messages?: { content?: unknown }[] };
  return (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => (p as { type?: string }).type === "image_url").length;
}

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("compaction-attachments");
  _resetCompactionConfigCache();
  stub = await startModelStub([{ text: ["Next scene, then."] }]);
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await stub.close();
  await env.cleanup();
});

test("a tool result compaction elides is sent without its image, and says where the image is (c-mwavevbmqiiq)", async () => {
  // 30 × ~2,100 tokens of report text + 30 × 350-token images, in a 64K
  // window: Layer 1 runs (text over half the budget), and once the old
  // reports are elided the rest fits — no fallback, exactly as in production.
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, maxInputTokens: 64_000 });
  await saveConversationMessages("c-frames", "assistant", await frameCheckConversation());

  const run = await runChatTurn("c-frames", "Now the next scene.");

  expect(run.finished?.reason, JSON.stringify(run.finished)).toBe("completed");
  expect(imagesSent(stub), "only the results compaction kept carry their images").toBe(2);
  const sent = JSON.stringify(stub.requests.at(-1)?.body);
  expect(sent, "an elided image is named, so the model can open it again").toContain("/Documents/frames/f0.png");
  // The transcript itself keeps every attachment — compaction is a view.
  expect(run.messages.flatMap((m) => m.attachments ?? [])).toHaveLength(FRAMES);
});

test("an attachment no provider receives costs only its reference", () => {
  const big = Buffer.alloc(3_000_000, 1).toString("base64");
  const bare: ChatMessage = { id: "u", role: "user", content: "here" };
  const withFile = (a: Attachment, role: ChatMessage["role"] = "user"): ChatMessage => ({ ...bare, role, ...(role === "tool" ? { toolCallId: "c" } : {}), attachments: [a] });
  const cost = (m: ChatMessage) => estimateChatTokens("", [m]) - estimateChatTokens("", [{ ...m, attachments: [] }]);
  const bytes = (m: ChatMessage) => estimateRequestBytes("", [m], []) - estimateRequestBytes("", [{ ...m, attachments: [] }], []);

  for (const a of [
    { type: "file", mimeType: "video/mp4", data: big, name: "scene.mp4" },
    { type: "file", mimeType: "audio/wav", data: big, name: "voice.wav" },
    { type: "file", mimeType: "application/zip", data: big, name: "frames.zip" },
  ] as Attachment[]) {
    expect(cost(withFile(a)), `${a.mimeType}: no adapter sends it`).toBeLessThan(100);
    expect(bytes(withFile(a)), `${a.mimeType}: not in the request body`).toBeLessThan(200);
  }
  const pdf: Attachment = { type: "file", mimeType: "application/pdf", data: big, name: "brief.pdf" };
  expect(cost(withFile(pdf, "tool")), "a PDF in a tool result is sent by no adapter").toBeLessThan(100);
  expect(cost(withFile(pdf, "user")), "a PDF the user attached is sent (Anthropic): priced pessimistically").toBeGreaterThanOrEqual(Math.floor(big.length / 4));
});

test("a summary of turns that carried attachments records them", async () => {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 2048, maxInputTokens: 16_000 });
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `look at reference ${i}: ${"what is in the doorway? ".repeat(50)}`, attachments: [{ type: "image", mimeType: "image/png", name: `ref${i}.png`, vfsPath: `/Documents/refs/ref${i}.png` }] });
    messages.push({ id: `a${i}`, role: "assistant", content: `reference ${i} shows a doorway` });
  }
  await saveConversationMessages("c-refs", "assistant", messages);

  await formNewBlocks("c-refs", { manual: true });

  expect(stub.requests.length, "the summarizer must have asked the model").toBeGreaterThan(0);
  const prompt = JSON.stringify(stub.requests[0].body);
  expect(prompt, "the summarizer is told what was attached, and where").toContain("/Documents/refs/ref1.png");
});
