import "server-only";
import { registerRunHooks } from "@/lib/assistant/hooks";
import { loadVoiceConfig } from "./config";

/** Register the voice-mode run hook. Idempotent through the registry itself
 *  (registerRunHooks replaces a set by id) — a module-level "already
 *  registered" flag disagreed with the registry once the set was removed, and
 *  every later call then did nothing. */
export function registerVoiceModeHook(): void {
  registerRunHooks("voice-mode", {
    // No catch here: a config that cannot be read throws, and the hook
    // guard (runHook, applied by composeHooks) logs it with its cause and runs on
    // without voice guidance. Swallowing it here hid the failure entirely.
    extendSystemPrompt: async () => {
      const cfg = await loadVoiceConfig();
      // Spoken replies are the one thing the server can know for certain, and
      // the only one that changes how a reply should be WRITTEN. Whether the
      // user is dictating is client-side state we deliberately don't guess at.
      if (cfg.voiceOutput === "off") return undefined;

      // A stable, greppable status line the user can key their own agent
      // instructions off (e.g. "When replies are spoken, keep answers under
      // three sentences."). Keep these tokens stable — users' prompts may
      // depend on them.
      const statusLine = `[VOICE MODE: active | Spoken replies: on | Wake phrase: "${cfg.wakeWord}"]`;

      const guidance = [
        "Your replies are spoken aloud. Be concise and natural. Avoid markdown formatting,",
        "bullet lists, numbered lists, code blocks, and headers unless the user explicitly asks for them.",
        "Speak in complete sentences. Keep responses brief and conversational.",
        `If the user addresses you with the wake phrase "${cfg.wakeWord}" (speech-to-text may spell it differently, e.g. "hey boss"), treat it as being addressed directly — do not comment on it.`,
        "If a message consists of only the wake phrase, reply with a very short acknowledgement asking what they need (e.g. \"Yes? How can I help?\").",
      ];

      // The engine's own cue instructions are not here: they are the
      // `voiceCues` instruction block (061 FR-012), so they reach every spoken
      // run — an app's too — exactly once.
      return `${statusLine}\n${guidance.join(" ")}`;
    },
  });
}
