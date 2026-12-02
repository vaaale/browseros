import type { AppManifest } from "@/os/types";

const manifest: AppManifest = {
  id: "chat",
  name: "Assistant",
  icon: "Bot",
  defaultWidth: 1000,
  defaultHeight: 720,
  order: 30,
  singleton: true,
  builtin: true,
  // 086: the one handler that covers every event type. "Open with" on any event lists
  // it; it can also be an event type's association (`com.bos.self-heal.*` → Chat).
  // Launched with `params.event`, the Chat app starts a conversation about it.
  eventHandlers: [
    {
      id: "ask",
      type: "*",
      displayName: "Ask the assistant about this event",
      description: "Start a conversation about this event",
      icon: "Bot",
    },
  ],
};

export default manifest;
