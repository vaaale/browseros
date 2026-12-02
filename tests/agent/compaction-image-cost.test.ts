// Reproduction: compaction treated every attached image as hundreds of
// thousands of tokens and threw real history away to "fit" them.
//
//   npm run test:unit -- tests/agent/compaction-image-cost.test.ts
//
// Local BOS, 2026-11-05. estimate.ts priced an attachment by its base64 length
// at 4 chars/token:
//
//     for (const a of m.attachments ?? []) total += a.mimeType.length + (a.data?.length ?? 0);
//
// The agent loop puts each image's bytes back before compacting, so a single
// 1.5 MB PNG weighed ~520,000 "tokens". Logged in production:
//
//   c-mvyexqawlpx6  fallback.applied {"est":1578749,"budget":967232,
//                   "messagesBefore":1,"messagesAfter":1,"overBudget":true}
//   — one user message, ~7K tokens of text and two images.
//   c-mw15tsu9mmyo  fallback.applied {"est":3241207,"afterEst":2070814,
//                   "messagesBefore":28,"messagesAfter":6,"overBudget":true}
//   — a ~32K-token conversation cut to 6 messages, and still "over budget".
//
// What a provider actually bills is set by the image's PIXELS, not its bytes.
// Measured on the local llama.cpp server (Qwen3.8-27B, 2026-11-05): one token
// per 32×32 px (1024 → 1026 tokens for 1024², 4098 for 2048²), capped at 4096.
// Anthropic documents w·h/750. The contract below: an image is priced from its
// dimensions, never below what either provider bills for it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { estimateChatTokens } from "@/lib/agent/compaction/estimate";
import { compactChatMessages } from "@/lib/agent/compaction/v2";
import { _resetCompactionConfigCache } from "@/lib/agent/compaction/config";
import type { Attachment, ChatMessage } from "@/lib/assistant/messages";
import { useTestDataDir } from "../services/_test-env";

/** What one image costs on the measured llama.cpp server: a token per 32×32 px. */
const llamaCppTokens = (w: number, h: number) => Math.ceil((w * h) / 1024);
/** What Anthropic documents for the same image. */
const anthropicTokens = (w: number, h: number) => Math.ceil((w * h) / 750);

/** A file's header followed by incompressible-looking filler, so the base64 is
 *  as long as a real photo's while only the header carries meaning. */
function withFiller(header: Buffer, totalBytes: number): string {
  const filler = Buffer.alloc(Math.max(0, totalBytes - header.length));
  for (let i = 0; i < filler.length; i++) filler[i] = (i * 2654435761) >>> 24;
  return Buffer.concat([header, filler]).toString("base64");
}

function png(w: number, h: number, bytes = 2_600_000): string {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  return withFiller(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]), bytes);
}

/** A JPEG whose frame header sits behind a large EXIF segment, as a camera's does. */
function jpeg(w: number, h: number, bytes = 1_500_000): string {
  // A segment's length counts its own two bytes but not the marker.
  const exif = Buffer.alloc(2 + 60_000);
  exif.writeUInt16BE(0xffe1, 0);
  exif.writeUInt16BE(60_000, 2);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc2, 0); // progressive — not only baseline SOF0
  sof.writeUInt16BE(17, 2);
  sof.writeUInt8(8, 4);
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return withFiller(Buffer.concat([Buffer.from([0xff, 0xd8]), exif, sof]), bytes);
}

function gif(w: number, h: number): string {
  const head = Buffer.alloc(10);
  head.write("GIF89a", 0, "ascii");
  head.writeUInt16LE(w, 6);
  head.writeUInt16LE(h, 8);
  return withFiller(head, 800_000);
}

function webp(kind: "VP8 " | "VP8L" | "VP8X", w: number, h: number): string {
  const head = Buffer.alloc(30);
  head.write("RIFF", 0, "ascii");
  head.write("WEBP", 8, "ascii");
  head.write(kind, 12, "ascii");
  if (kind === "VP8X") {
    head.writeUIntLE(w - 1, 24, 3);
    head.writeUIntLE(h - 1, 27, 3);
  } else if (kind === "VP8L") {
    head.writeUInt8(0x2f, 20);
    head.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21);
  } else {
    head.writeUIntBE(0x9d012a, 23, 3);
    head.writeUInt16LE(w, 26);
    head.writeUInt16LE(h, 28);
  }
  return withFiller(head, 900_000);
}

function image(mimeType: string, data: string): Attachment {
  return { type: "image", mimeType, data, name: "picture", vfsPath: "/Attachments/picture" };
}

function userWith(id: string, text: string, attachments: Attachment[]): ChatMessage {
  return { id, role: "user", content: text, attachments };
}

const SHAPES: [string, string, number, number][] = [
  ["png", "image/png", 1024, 1024],
  ["jpeg behind an EXIF segment", "image/jpeg", 3000, 2000],
  ["gif", "image/gif", 480, 270],
  ["webp (lossy)", "image/webp", 1600, 900],
  ["webp (lossless)", "image/webp", 1200, 1200],
  ["webp (extended)", "image/webp", 2048, 1536],
];

for (const [label, mime, w, h] of SHAPES) {
  test(`a ${label} image is priced by its pixels, not its bytes`, () => {
    const data =
      mime === "image/png" ? png(w, h)
      : mime === "image/jpeg" ? jpeg(w, h)
      : mime === "image/gif" ? gif(w, h)
      : webp(label.includes("lossless") ? "VP8L" : label.includes("extended") ? "VP8X" : "VP8 ", w, h);
    const text = estimateChatTokens("", [userWith("u", "", [])]);
    const cost = estimateChatTokens("", [userWith("u", "", [image(mime, data)])]) - text;

    expect(cost, "never below what a provider bills for this image").toBeGreaterThanOrEqual(
      Math.max(Math.min(llamaCppTokens(w, h), 4096), Math.min(anthropicTokens(w, h), 1600)),
    );
    expect(cost, "the bytes do not decide the price").toBeLessThanOrEqual(anthropicTokens(w, h) + 16);
  });
}

test("an image whose size cannot be read keeps the pessimistic byte price", () => {
  const data = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>".padEnd(40_000, " ")).toString("base64");
  const cost = estimateChatTokens("", [userWith("u", "", [image("image/svg+xml", data)])]);
  expect(cost).toBeGreaterThanOrEqual(Math.floor(data.length / 4));
});

// ── the product path ─────────────────────────────────────────────────────────

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("compaction-image-cost");
  _resetCompactionConfigCache();
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await env.cleanup();
});

test("a conversation with a few large images is not compacted away (c-mw15tsu9mmyo)", async () => {
  // Six short turns, each with a 2.6 MB PNG — a few thousand real tokens,
  // ~5.4M by the byte price. The window is 200K.
  const messages: ChatMessage[] = [];
  for (let t = 0; t < 6; t++) {
    messages.push(userWith(`u${t}`, `Here is reference ${t}; describe it.`, [image("image/png", png(1024, 1024))]));
    messages.push({ id: `a${t}`, role: "assistant", content: `Reference ${t} shows a figure in a doorway.` });
  }

  const out = await compactChatMessages("c-image-cost", "system", messages, 8_000, 200_000);

  expect(out.map((m) => m.id)).toEqual(messages.map((m) => m.id));
  expect(out.flatMap((m) => m.attachments ?? [])).toHaveLength(6);
});
