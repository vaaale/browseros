// On the e2e rig, a model call nobody scripted never leaves the machine.
//
//   npm run test:unit -- tests/agent/model-call-e2e-unscripted.test.ts
//
// The rig runs with BOS_E2E_SCRIPTED=1 and no provider configured. A run whose
// task carries an `@@e2e` line is answered by the scripted provider; any other
// call fell through to the real one, and the Anthropic client sends the key
// "MISSING" rather than refusing (transport.ts). Every self-heal report in
// e2e/031 started a Diagnostician whose server-composed brief had no script:
// a live request to api.anthropic.com, answered with a 401 whose speed decided
// which branch of a test ran. Found while triaging the e2e suite for 058.
//
// Refused only when the call would go to a provider's PUBLIC endpoint with no
// credentials — no API key and no base URL. A configured provider (the opt-in
// live check, e2e/056-…-live, sets both) is called as before.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { callModel } from "../../src/lib/agent/model-call";

const previous = process.env.BOS_E2E_SCRIPTED;
test.beforeEach(() => {
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(() => {
  if (previous === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previous;
});

for (const provider of ["anthropic", "openai", "openai-responses"]) {
  test(`${provider}: no key and no base URL under BOS_E2E_SCRIPTED is refused before any request`, async () => {
    const { dir, cleanup } = useTestDataDir("model-call-e2e-unscripted");
    try {
      writeFileSync(join(dir, "provider.json"), JSON.stringify({ provider, model: "some-model" }));
      await expect(callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] })).rejects.toMatchObject({
        name: "ModelCallError",
        kind: "e2e-unscripted",
        message: expect.stringMatching(/@@e2e/),
      });
    } finally {
      await cleanup();
    }
  });
}

test("a provider with a base URL is called, not refused", async () => {
  const { dir, cleanup } = useTestDataDir("model-call-e2e-configured");
  try {
    // A loopback port nothing listens on: the call is ATTEMPTED and fails to
    // connect, which is the opposite of being refused up front.
    writeFileSync(join(dir, "provider.json"), JSON.stringify({ provider: "anthropic", model: "m", baseUrl: "http://127.0.0.1:9" }));
    const outcome = await callModel({ messages: [{ id: "u1", role: "user", content: "hello" }] }).catch((e: unknown) => e);
    expect(outcome).not.toMatchObject({ kind: "e2e-unscripted" });
  } finally {
    await cleanup();
  }
});
