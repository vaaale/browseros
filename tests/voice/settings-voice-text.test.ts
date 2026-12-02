// The Assistant's voice popover names what Settings → Voice speaks with, from
// the library's `settings` (spec 067 A-7, FR-006).
//
//   npm run test:unit -- tests/voice/settings-voice-text.test.ts
//
// Before, the popover derived it in the browser from `config.ttsProvider` and
// a `default` flag (ConversationVoicePicker.tsx), so an engine with no voice
// list printed its bare id, and OmniVoice — which marked no default — never
// named its voice.

import { test, expect } from "@playwright/test";
import { settingsVoiceText } from "../../src/components/voice/settings-voice-text";

test("the engine and its voice", () => {
  expect(settingsVoiceText({ engine: "higgs-tts", engineLabel: "Higgs TTS", voice: { id: "en_woman", label: "en_woman" }, cues: [] })).toBe(
    "Settings → Voice (Higgs TTS · en_woman)",
  );
});

test("an engine that lists no voices: the engine alone, by its name", () => {
  expect(settingsVoiceText({ engine: "openai-compatible", engineLabel: "OpenAI-compatible TTS", voice: null, cues: [] })).toBe(
    "Settings → Voice (OpenAI-compatible TTS)",
  );
});
