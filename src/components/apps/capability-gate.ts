// Which capability an app's `window.__bos` call needs — decided here, once,
// before any broker sees it (IframeApp's synchronous pre-dispatch gate).
// Framework-free, so the decision is tested without a browser.

import type { AppCapability } from "@/os/types";

export const CAP_FOR_METHOD: Record<string, AppCapability> = {
  "fs:list":        "fs:read",
  "fs:read":        "fs:read",
  "fs:write":       "fs:write",
  "fs:delete":      "fs:write",
  "settings:get":   "settings:read",
  "notify":         "notify",
  "window:title":   "window:title",
  "storage:get":    "storage",
  "storage:set":    "storage",
  "storage:remove": "storage",
  "storage:keys":   "storage",
  "services:config": "services:read",
  "services:status": "services:read",
  "services:call":   "services:read",
  // A service's own socket, opened HERE so it carries the user's session
  // (service-socket-broker.ts). Same grant as services:call: both reach the
  // app's service, one per request, one as a stream.
  "services:socket-open":  "services:read",
  "services:socket-send":  "services:read",
  "services:socket-close": "services:read",
  // 040-assistant-broker-capability. All six map to the single "assistant"
  // capability, so the existing synchronous pre-dispatch gate below rejects
  // every one of them at once when the grant is missing (SC-002). Their
  // implementations live in assistant-broker.ts, not dispatch(), because they
  // need per-run state (a live NDJSON tail + an event buffer) that a stateless
  // request/response dispatcher cannot hold.
  "assistant:list-agents":   "assistant",
  "assistant:start-run":     "assistant",
  "assistant:events-attach": "assistant",
  "assistant:tool-result":   "assistant",
  "assistant:active-run":    "assistant",
  "assistant:cancel-run":    "assistant",
  // 057: the app's OWN item's plugin — calls and its events (plugin-broker.ts).
  "plugin:call":             "plugin",
  "plugin:subscribe":        "plugin",
  "plugin:unsubscribe":      "plugin",
  // 061: the app's OWN speech — stop it, follow it — and the one voice-output
  // setting (voice-broker.ts).
  "voice:stop":              "voice",
  "voice:subscribe":         "voice",
  "voice:unsubscribe":       "voice",
  "voice:get-output":        "voice",
  "voice:set-output":        "voice",
  // 066: the engines' voices, a conversation's voice, cloning and deleting one
  // (voice-broker.ts). Cloning reads — and from bytes writes — a file, so it
  // needs the file grants too (below).
  "voice:list-voices":            "voice",
  "voice:get-conversation-voice": "voice",
  "voice:set-conversation-voice": "voice",
  "voice:create-voice":           "voice",
  "voice:delete-voice":           "voice",
  // 066 FR-015: a sample spoken in a voice — the app's own speech, so `voice`;
  // it reads and writes no file.
  "voice:preview":                "voice",
  // 061 FR-018: a reply of the app's own conversation spoken again — its
  // speech, so `voice`; the conversation route checks it is the app's.
  "voice:speak":                  "voice",
  // 067: what Settings → Voice speaks with; and a reference recorded BY BOS
  // for the app (C-3) — the app gets bytes, so `voice` alone: no file is read
  // or written (`createVoice` asks for the file grants when it saves them).
  "voice:get-settings-voice":     "voice",
  "voice:record":                 "voice",
  "voice:stop-recording":         "voice",
  // 066 FR-018: a recording's text, through BOS's one speech recognition.
  // Bytes read no file; a recording in Files needs fs:read too (below).
  "voice:transcribe":             "voice",
};

/** Methods no capability gates: each shows a BOS page (068 C-4), a window
 *  of the app ITSELF (069 FR-001), or a surface the app asked for in a BOS
 *  window named for it (Workflows US24 FR-102) — `window:state` answers a frame
 *  its own window's launch state, which it was given anyway; `open:ready` /
 *  `open:release` say a frame can take opens handed to its window (086), which
 *  grants nothing: the app still needs `fs:read` to read a path — and reads or
 *  changes nothing else; a surface hands back only what the user submits. So
 *  a zero-grant app may call them. */
export const UNGATED_METHODS: ReadonlySet<string> = new Set<string>(["settings:open", "window:open", "window:state", "surface:open", "surface:release", "open:ready", "open:release"]);

/** The first capability the call needs and the app lacks, or null when it may
 *  go ahead. An unknown method needs a capability no app has. */
export function missingCapability(method: string, params: Record<string, unknown> | undefined, granted: ReadonlySet<AppCapability>): string | null {
  // 069 FR-007: a window an app opens may be NAMED only by an app that may
  // name its windows — the title is what `setTitle` sets.
  if (method === "window:open" && params?.title !== undefined && !granted.has("window:title")) return "window:title";
  if (UNGATED_METHODS.has(method)) return null;
  const required = CAP_FOR_METHOD[method];
  if (!required || !granted.has(required)) return required ?? method;
  // Where a PARAMETER adds a requirement: a run started to be SPOKEN
  // needs `voice` too (061 C-1) — `assistant` alone must not make an app
  // audible.
  if (method === "assistant:start-run" && params?.speak === true && !granted.has("voice")) return "voice";
  // Cloning a voice READS the reference recording from the user's files, and
  // from bytes WRITES it there first (066 C-8): `voice` alone must not make
  // the VFS readable or writable, so the file grants are asked for exactly as
  // an fs:read / fs:write call would ask.
  // Transcribing a recording in Files reads it for the app (066 FR-018) —
  // the same rule as cloning from a path.
  if (method === "voice:transcribe" && (params?.audio as { path?: unknown } | undefined)?.path !== undefined && !granted.has("fs:read")) return "fs:read";
  if (method === "voice:create-voice") {
    if (!granted.has("fs:read")) return "fs:read";
    const audio = params?.audio as { bytes?: unknown } | undefined;
    if (audio?.bytes !== undefined && !granted.has("fs:write")) return "fs:write";
  }
  return null;
}
