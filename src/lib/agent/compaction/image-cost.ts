import type { Attachment } from "@/lib/assistant/messages";

// What an attached image costs a provider, in tokens. Pure.
//
// Providers bill an image by its PIXELS, never by its bytes: the base64 of a
// 1024×1024 PNG is ~3.5M characters, and the model is charged ~1K tokens for
// it. Pricing it at the text rate (4 chars/token) made compaction see one
// image as ~870K tokens and throw away real history to make room for it
// (tests/agent/compaction-image-cost.test.ts).
//
// The rate is the densest one known, so the estimate is never below the bill:
//   - Anthropic documents tokens = width·height / 750 (and downsizes past ~1.15 MP);
//   - llama.cpp with Qwen3.8 was measured at one token per 32×32 px, capped at
//     4,096 per image (2026-11-05, wingman).
// No cap is applied: a provider caps by downsizing, which a header cannot see,
// and an overestimate only compacts a little early.
const PIXELS_PER_TOKEN = 750;

export interface ImageSize {
  width: number;
  height: number;
}

/** Width and height from a PNG, JPEG, GIF or WebP header; undefined for any
 *  other format, or a header that does not parse. */
export function imageSize(bytes: Buffer): ImageSize | undefined {
  const sized = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString("ascii", 12, 16) === "IHDR") {
    return sized(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes.length >= 10 && bytes.toString("ascii", 0, 3) === "GIF") {
    return sized(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
  }
  if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    const chunk = bytes.toString("ascii", 12, 16);
    if (chunk === "VP8X") return sized(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
    if (chunk === "VP8L") {
      const bits = bytes.readUInt32LE(21);
      return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8 ") return sized(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    return undefined;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  return undefined;
}

/** A JPEG's size is in its frame header (SOF0–SOF15, less DHT/JPG/DAC), which
 *  can sit behind any number of APPn segments — a camera's EXIF alone runs to
 *  64 KB — so walk the segments to it. */
function jpegSize(bytes: Buffer): ImageSize | undefined {
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2; // standalone marker, no length
      continue;
    }
    const length = bytes.readUInt16BE(i + 2);
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return i + 9 <= bytes.length ? { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) } : undefined;
    i += 2 + length;
  }
  return undefined;
}

// An attachment's bytes are immutable once loaded, and the estimator runs many
// times per turn (the fallback re-estimates after every collapsed group), so a
// decode is done once per attachment object.
const sizes = new WeakMap<Attachment, ImageSize | null>();

/** Tokens a provider bills for this image, or undefined when its size cannot
 *  be read (no bytes, or a format other than PNG/JPEG/GIF/WebP) — the caller
 *  then prices it some other way. */
export function imageTokens(a: Attachment): number | undefined {
  if (a.type !== "image" || !a.data) return undefined;
  let size = sizes.get(a);
  if (size === undefined) {
    size = imageSize(Buffer.from(a.data, "base64")) ?? null;
    sizes.set(a, size);
  }
  return size ? Math.ceil((size.width * size.height) / PIXELS_PER_TOKEN) : undefined;
}
