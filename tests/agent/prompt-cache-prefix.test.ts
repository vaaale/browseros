// Prompt caching was producing zero benefit. Two defects, both verified against
// the production llama.cpp server (wingman, Qwen3.8-27B) on 2026-09-26.
//
//  1. THE PREFIX CHURNS. `currentDateTimeBlock()` emitted a SECOND-resolution
//     timestamp, and every caller puts it at character 0 of the system prompt
//     — which is position 0 of the whole prompt. Every prefix-caching scheme
//     (llama.cpp's longest-common-prefix, OpenAI's automatic caching,
//     Anthropic's explicit breakpoint) matches from token 0, so a new run one
//     second later shares ~6 tokens with the last one. Measured, 2,470-token
//     prompt, 1 output token:
//
//       identical repeat        prompt_n=   4  cached_tokens=2466   378 ms
//       timestamp +1 second     prompt_n=2470  cached_tokens=   0  2173 ms
//
//     Rounding to the hour makes the prefix stable for a whole session.
//     Note it is NOT enough to move the block to the END of the system prompt:
//     the system prompt is the first element of the array, so a divergence in
//     its last line still invalidates every conversation message after it.
//
//  2. BOS COULD NOT SEE CACHE HITS. `toTokenUsage` read a FLAT `cached_tokens`,
//     but every OpenAI-compatible server nests it. The production server
//     returns exactly this:
//
//       {"prompt_tokens":2470,"prompt_tokens_details":{"cached_tokens":2466}}
//
//     so `cacheReadTokens` was never populated and "caching does nothing" was
//     unfalsifiable from inside BOS.
//
//   npm run test:unit -- tests/agent/prompt-cache-prefix.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";

import { currentDateTimeBlock } from "../../src/lib/agent/instructions";
import { _usageInternals } from "../../src/lib/agent/model-call/usage";

const { toTokenUsage } = _usageInternals;

test("the datetime block is byte-stable across an hour", () => {
  const early = currentDateTimeBlock(new Date("2026-09-26T09:00:00.000Z"));
  const late = currentDateTimeBlock(new Date("2026-09-26T09:59:59.999Z"));
  expect(early).toBe(late);
});

test("it still advances — an hour later is a different block", () => {
  const a = currentDateTimeBlock(new Date("2026-09-26T09:59:59.999Z"));
  const b = currentDateTimeBlock(new Date("2026-09-26T10:00:00.000Z"));
  expect(a).not.toBe(b);
});

test("it carries no sub-hour precision to churn the prefix with", () => {
  const block = currentDateTimeBlock(new Date("2026-09-26T09:37:41.123Z"));
  expect(block).toBe("Current date/time: 2026-09-26 09:00 UTC (rounded to the hour)");
  // The exact minute/second must not appear anywhere in it.
  expect(block).not.toContain("37");
  expect(block).not.toContain("41");
});

test("defaults to now when no clock is passed", () => {
  // The production call sites pass nothing; the seam exists only for tests.
  expect(currentDateTimeBlock()).toMatch(/^Current date\/time: \d{4}-\d{2}-\d{2} \d{2}:00 UTC \(rounded to the hour\)$/);
});

test("reads cached_tokens where OpenAI-compatible servers actually put it", () => {
  const usage = toTokenUsage({
    prompt_tokens: 2470,
    completion_tokens: 1,
    prompt_tokens_details: { cached_tokens: 2466 },
  });
  expect(usage?.inputTokens).toBe(2470);
  expect(usage?.cacheReadTokens).toBe(2466);
});

test("still reads Anthropic's flat cache fields", () => {
  const usage = toTokenUsage({
    input_tokens: 100,
    output_tokens: 5,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 20,
  });
  expect(usage?.cacheReadTokens).toBe(80);
  expect(usage?.cacheWriteTokens).toBe(20);
});

test("a zero cache read is not mistaken for an absent one", () => {
  // A reported 0 means "no hit" and is real signal; absent means "unknown".
  const miss = toTokenUsage({ prompt_tokens: 2470, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } });
  expect(miss?.cacheReadTokens).toBe(0);
  const unknown = toTokenUsage({ prompt_tokens: 2470, completion_tokens: 1 });
  expect(unknown?.cacheReadTokens).toBeUndefined();
});
