"use client";

import { useEffect } from "react";
import { desktopSpeech } from "@/lib/voice/client/desktop-speech";
import { useVoiceConfig } from "@/lib/voice/client/config-store";
import { setAgentSpeaking } from "@/lib/voice/client/status-store";

// The desktop's speaker, mounted once beside PresenceHost (061 design §3.1).
// It renders nothing; it ties the speech controller to the two things outside
// it: voice output switched off stops all speech (as the speaker button always
// did), and whether anyone is speaking drives the presence window's mouth.
export function SpeechControllerHost() {
  const voiceOutput = useVoiceConfig()?.voiceOutput;

  useEffect(() => desktopSpeech().onState("any", (s) => setAgentSpeaking(s.speaking)), []);

  useEffect(() => {
    if (voiceOutput === "off") desktopSpeech().stopAll();
  }, [voiceOutput]);

  return null;
}
