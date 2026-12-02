// Reproduction: a model picked from the OpenCode model list in Settings → Dev
// Harness made every `dev_delegate` fail with OpenCode's opaque
// "Unexpected server error".
//
//   npm run test:unit -- tests/agent/devharness-opencode-model-qualified.test.ts
//
// Local BOS, 2026-11-05 (self-heal case EHS-0030 stuck on it). The list comes
// from `opencode models` (src/app/api/dev-harness/models/route.ts), which
// prints every id already qualified — "<provider>/<model>" — so picking
// "LocalOpenAI/Qwen3.8-27B" stored exactly that. Both consumers then qualified
// it again, unconditionally:
//
//     `${providerId}/${opencodeModel}`        (harness-config.ts, --model)
//     ocConfig.model = `${providerId}/${model}` (generate-config.ts)
//
// and the generated opencode.json read
//
//     "model": "LocalOpenAI/LocalOpenAI/Qwen3.8-27B"
//
// — provider LocalOpenAI, model "LocalOpenAI/Qwen3.8-27B", which that provider
// does not have. The contract below: the model the CLI is told to use is
// qualified exactly once, whichever form the setting holds, and the same in
// both places.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "fs";
import { writeNamespace } from "@/lib/config/store";
import { regenerateHarnessConfigFiles } from "@/lib/devharness/generate-config";
import { getHarnessConfig, openCodeGeneratedConfigPath } from "@/lib/devharness/harness-config";
import { useTestDataDir } from "../services/_test-env";

const CUSTOM = {
  harness: "opencode",
  opencodeAuthMethod: "custom",
  opencodeCustomProviderId: "LocalOpenAI",
  opencodeCustomModelId: "Qwen3.8-27B",
  opencodeBaseUrl: "http://example.invalid:9090",
  opencodeApiKey: "sk-test",
};

async function generated(): Promise<{ model?: string; provider?: Record<string, { models?: Record<string, unknown> }> }> {
  await regenerateHarnessConfigFiles();
  return JSON.parse(readFileSync(openCodeGeneratedConfigPath(), "utf8"));
}

async function cliModel(): Promise<string | undefined> {
  const cfg = await getHarnessConfig();
  if (cfg.mode !== "cli") throw new Error(`expected the opencode CLI harness, got ${cfg.mode}`);
  return cfg.model;
}

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("oc-model-qualified");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("a model picked from the OpenCode list (already qualified) is not qualified twice", async () => {
  await writeNamespace("dev-harness", { ...CUSTOM, opencodeModel: "LocalOpenAI/Qwen3.8-27B" });

  expect((await generated()).model).toBe("LocalOpenAI/Qwen3.8-27B");
  expect(await cliModel()).toBe("LocalOpenAI/Qwen3.8-27B");
});

test("a bare model id is still qualified with the selected provider", async () => {
  await writeNamespace("dev-harness", { ...CUSTOM, opencodeModel: "Qwen3.8-27B" });

  expect((await generated()).model).toBe("LocalOpenAI/Qwen3.8-27B");
  expect(await cliModel()).toBe("LocalOpenAI/Qwen3.8-27B");
});

test("a generic provider keys its context limit by the bare model id, whichever form was stored", async () => {
  await writeNamespace("dev-harness", {
    harness: "opencode",
    opencodeAuthMethod: "openai",
    opencodeApiKey: "sk-test",
    opencodeModel: "openai/gpt-5.5",
    opencodeContextSize: 200000,
  });

  const file = await generated();
  expect(file.model).toBe("openai/gpt-5.5");
  expect(Object.keys(file.provider?.openai?.models ?? {})).toEqual(["gpt-5.5"]);
  expect(await cliModel()).toBe("openai/gpt-5.5");
});
