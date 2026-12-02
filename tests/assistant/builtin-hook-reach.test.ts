// BOS's own run-hook sets reach exactly the runs they reach today (spec 057
// SC-002, FR-007; design §3.3's before/after matrix, §8 row 13).
//
//   npm run test:unit -- tests/assistant/builtin-hook-reach.test.ts
//
// Written GREEN, against the code before 057 changed who gets hooks, and kept
// green through every change after it: the guard that the one selection
// function (`selectRunHooks`) neither widens nor narrows BOS's reach. Today
// only `startAssistantRun` composes hooks — the inner loop (named, ephemeral
// and surface delegations) and the headless runner pass none — so the
// feature-branch hint and the voice-mode guidance reach the chat's own prompt
// and no other.
//
// Behavioural, not structural: it reads the system prompt the provider actually
// received for each run kind (the 056 loopback model stub records every
// request), so a refactor that keeps the same declared scopes but composes them
// differently is still caught.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { runEveryRunKind, RUN_KINDS, FEATURE_BRANCH_TEXT, VOICE_MODE_TEXT, type RunKindsOutcome } from "./_run-kinds-rig";

let env: ReturnType<typeof useTestDataDir>;
let outcome: RunKindsOutcome | undefined;
test.beforeEach(() => {
  env = useTestDataDir("builtin-hook-reach");
});
test.afterEach(async () => {
  await outcome?.stub.close();
  outcome = undefined;
  await env.cleanup();
});

test("the feature-branch hint and the voice-mode guidance reach the chat's prompt and no other run kind's", async () => {
  outcome = await runEveryRunKind(env.dir);

  const reach = Object.fromEntries(
    RUN_KINDS.map((kind) => [
      kind,
      { featureBranch: outcome!.systemPrompt[kind].includes(FEATURE_BRANCH_TEXT), voiceMode: outcome!.systemPrompt[kind].includes(VOICE_MODE_TEXT) },
    ]),
  );
  expect(reach).toEqual({
    chat: { featureBranch: true, voiceMode: true },
    named: { featureBranch: false, voiceMode: false },
    ephemeral: { featureBranch: false, voiceMode: false },
    surface: { featureBranch: false, voiceMode: false },
    headless: { featureBranch: false, voiceMode: false },
  });
});
