import type { SettingsVoice } from "@/lib/voice/types";

// The "no voice of its own" choice, in words (067 A-7): what Settings → Voice
// speaks with, as the server says — never derived in the browser. Pure, so the
// popover's option is tested without React.

export function settingsVoiceText(settings: SettingsVoice): string {
  const name = [settings.engineLabel, settings.voice?.label].filter(Boolean).join(" · ");
  return `Settings → Voice (${name})`;
}
