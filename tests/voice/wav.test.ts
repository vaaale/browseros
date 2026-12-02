// A 16-bit mono WAV from Float32 PCM (spec 066 design §4).
//
//   npm run test:unit -- tests/voice/wav.test.ts
//
// `encodeWAV` lived inside useVoice.ts, for speech-to-text. A voice clone's mic
// recording needs the same file — a second caller — so it moved to
// src/lib/voice/client/wav.ts rather than being copied. Pinned here: the
// header every reader of the file depends on, and the sample clamping.

import { test, expect } from "@playwright/test";
import { encodeWAV } from "../../src/lib/voice/client/wav";

test("the header is RIFF/WAVE PCM mono 16-bit at the given rate, and the data follows it", async () => {
  const blob = encodeWAV([new Float32Array([0, 1]), new Float32Array([-1, 2])], 24000);
  expect(blob.type).toBe("audio/wav");
  const b = Buffer.from(await blob.arrayBuffer());
  expect(b.length).toBe(44 + 4 * 2);
  expect(b.toString("ascii", 0, 4)).toBe("RIFF");
  expect(b.readUInt32LE(4)).toBe(36 + 8);
  expect(b.toString("ascii", 8, 16)).toBe("WAVEfmt ");
  expect([b.readUInt32LE(16), b.readUInt16LE(20), b.readUInt16LE(22)]).toEqual([16, 1, 1]);
  expect([b.readUInt32LE(24), b.readUInt32LE(28), b.readUInt16LE(32), b.readUInt16LE(34)]).toEqual([24000, 48000, 2, 16]);
  expect(b.toString("ascii", 36, 40)).toBe("data");
  expect(b.readUInt32LE(40)).toBe(8);
  // 0, full scale, negative full scale, and 2 clamped to full scale.
  expect([b.readInt16LE(44), b.readInt16LE(46), b.readInt16LE(48), b.readInt16LE(50)]).toEqual([0, 0x7fff, -0x8000, 0x7fff]);
});

test("useVoice uses the shared encoder — one implementation", async () => {
  const { readFileSync } = await import("fs");
  const src = readFileSync("src/hooks/useVoice.ts", "utf8");
  expect(src).toMatch(/from "@\/lib\/voice\/client\/wav"/);
  expect(src).not.toMatch(/function encodeWAV/);
});
