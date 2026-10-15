// Reproduction: setting a Context window in Settings → Dev Harness produced an
// opencode.json that OpenCode refuses to load, bricking the Developer agent.
//
//   npm run test:unit -- tests/agent/devharness-opencode-limits.test.ts
//
// Production, 2026-09-30. Every `dev_delegate` died in under a second with:
//
//   Error: Configuration is invalid at …/.config/opencode/opencode.json
//   ↳ Missing key provider.wingman.models.Qwen3.8-27B.limit.output
//
// BOS generated that file. `openCodeProviderFileEntry` wrote
//
//     { [modelId]: { limit: { context: cfg.contextSize } } }
//
// and OpenCode's schema requires `limit.output` whenever a `limit` block is
// present. So the single field labelled "Context window" was enough, on its
// own, to make the Developer unable to start — and because
// `regenerateHarnessConfigFiles()` rewrites the whole file (never merges), a
// hand-repair lasted only until the next settings save or MCP server change.
//
// The invariant below is the one that was missing: **BOS never emits a `limit`
// block that OpenCode will reject.** A user-supplied output size is honoured;
// a blank one falls back to a default rather than emitting a half block,
// because requiring a second field to avoid a hard failure just moves the trap.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { openCodeProviderFileEntry } from "@/lib/devharness/generate-config";
import { DEFAULT_OPENCODE_OUTPUT_TOKENS } from "@/lib/devharness/limits";
import type { OpenCodeProviderConfig } from "@/lib/devharness/provider";

const MODEL = "Qwen3.8-27B";

/** The Wingman setup from the incident: a `custom` provider with a context size. */
function customCfg(over: Partial<OpenCodeProviderConfig> = {}): OpenCodeProviderConfig {
  return {
    mode: "custom",
    customProviderId: "wingman",
    customNpmPackage: "@ai-sdk/openai-compatible",
    customModelId: MODEL,
    apiKey: "sk-test",
    baseUrl: "http://example.invalid/v1",
    contextSize: 400000,
    ...over,
  } as OpenCodeProviderConfig;
}

/** One of the nine generic providers, which take the other code path. */
function genericCfg(over: Partial<OpenCodeProviderConfig> = {}): OpenCodeProviderConfig {
  return { mode: "openai", apiKey: "sk-test", contextSize: 200000, ...over } as OpenCodeProviderConfig;
}

/** Every `limit` block anywhere in a generated provider entry. */
function limits(entry: Record<string, unknown> | undefined): Record<string, unknown>[] {
  const models = (entry?.models ?? {}) as Record<string, { limit?: Record<string, unknown> }>;
  return Object.values(models)
    .map((m) => m?.limit)
    .filter((l): l is Record<string, unknown> => !!l);
}

test("a custom provider's limit block carries output, not just context", () => {
  const found = limits(openCodeProviderFileEntry(customCfg(), MODEL));
  expect(found.length).toBe(1);
  expect(found[0].context).toBe(400000);
  expect(found[0].output).toBe(DEFAULT_OPENCODE_OUTPUT_TOKENS);
});

test("a generic provider's limit block carries output too", () => {
  const found = limits(openCodeProviderFileEntry(genericCfg(), MODEL));
  expect(found.length).toBe(1);
  expect(found[0].context).toBe(200000);
  expect(found[0].output).toBe(DEFAULT_OPENCODE_OUTPUT_TOKENS);
});

test("an explicit output size is what gets written", () => {
  for (const cfg of [customCfg({ outputSize: 8192 }), genericCfg({ outputSize: 8192 })]) {
    const found = limits(openCodeProviderFileEntry(cfg, MODEL));
    expect(found[0].output).toBe(8192);
  }
});

test("the default is only a fallback — it never overrides a real setting", () => {
  const found = limits(openCodeProviderFileEntry(customCfg({ outputSize: 1 }), MODEL));
  expect(found[0].output).toBe(1);
});

// The invariant, stated directly: this is the assertion whose absence shipped
// the outage. Any future mode that learns to emit `limit` is covered by it.
test("no generated limit block ever has context without output", () => {
  const cases: OpenCodeProviderConfig[] = [
    customCfg(),
    customCfg({ outputSize: 4096 }),
    genericCfg(),
    genericCfg({ outputSize: 4096 }),
    { mode: "google-vertex", contextSize: 100000 } as OpenCodeProviderConfig,
    { mode: "amazon-bedrock", bedrockRegion: "eu-north-1", contextSize: 100000 } as OpenCodeProviderConfig,
    { mode: "azure", apiKey: "k", contextSize: 100000 } as OpenCodeProviderConfig,
  ];
  for (const cfg of cases) {
    for (const limit of limits(openCodeProviderFileEntry(cfg, MODEL))) {
      expect(Object.keys(limit).includes("context")).toBe(true);
      expect(Object.keys(limit).includes("output"), `mode ${cfg.mode} emitted context without output`).toBe(true);
    }
  }
});

test("no context size means no limit block at all — unchanged", () => {
  // Leaving the field blank must keep deferring to OpenCode's own catalog,
  // which is a valid config. Only a HALF block is invalid.
  expect(limits(openCodeProviderFileEntry(genericCfg({ contextSize: undefined }), MODEL))).toEqual([]);
  expect(limits(openCodeProviderFileEntry(customCfg({ contextSize: undefined }), MODEL))).toEqual([]);
});

test("an output size alone does not emit a half block", () => {
  // `limit.context` is required just as `limit.output` is, so an output size
  // with no context must not produce `limit: { output }` — that is the same
  // bug with the fields swapped.
  for (const cfg of [
    genericCfg({ contextSize: undefined, outputSize: 8192 }),
    customCfg({ contextSize: undefined, outputSize: 8192 }),
  ]) {
    expect(limits(openCodeProviderFileEntry(cfg, MODEL))).toEqual([]);
  }
});
