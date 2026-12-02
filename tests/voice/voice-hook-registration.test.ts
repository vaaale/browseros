// Registering the voice-mode run hook registers it — every time it is asked
// to, not just the first time in a process.
//
//   npm run test:unit -- tests/voice/voice-hook-registration.test.ts
//
// registerVoiceModeHook kept a module-level `registered` flag beside the
// process-global run-hook registry. Once anything removed "voice-mode" from the
// registry (tests/assistant/hook-guard.test.ts restores the registry that way),
// the flag still said "registered" and every later call did nothing — which made
// tests/voice/engine-cue-vocabulary.test.ts fail whenever the two shared a
// worker. registerRunHooks already replaces a set by id, so the registration is
// idempotent without a flag that can disagree with the registry.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { globalRunHooks, unregisterRunHooks } from "../../src/lib/assistant/hooks";
import { registerVoiceModeHook } from "../../src/lib/voice/voice-hook";

test("after the set was removed, registering it again puts it back", () => {
  const had = globalRunHooks().some((s) => s.id === "voice-mode");
  try {
    registerVoiceModeHook();
    unregisterRunHooks("voice-mode");
    registerVoiceModeHook();
    expect(globalRunHooks().filter((s) => s.id === "voice-mode")).toHaveLength(1);
  } finally {
    if (!had) unregisterRunHooks("voice-mode");
  }
});
