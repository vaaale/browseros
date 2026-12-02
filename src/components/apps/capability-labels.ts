// What each app capability is called, and what it lets an app do — the one
// vocabulary for the screens that show grants: Settings → Apps' capability
// panel (grant / revoke) and the Marketplace's install consent dialog, which
// lists what a third-party app asks for (035). Framework-free on purpose.

import { APP_CAPABILITIES, type AppCapability } from "@/os/types";

export interface CapabilityLabel {
  label: string;
  description: string;
}

/** Keyed by every capability, so the type system refuses a list that falls
 *  behind `APP_CAPABILITIES`: a capability with no row here could be granted
 *  where the user cannot see or revoke it — `storage` once had none. */
export const CAPABILITY_LABELS: Record<AppCapability, CapabilityLabel> = {
  "fs:read": { label: "Read files", description: "Read files from your VFS" },
  "fs:write": { label: "Write files", description: "Create and modify files in your VFS" },
  "settings:read": { label: "Read settings", description: "Read OS settings (theme, accent, etc.)" },
  notify: { label: "Notifications", description: "Send desktop notifications" },
  "window:title": { label: "Set window title", description: "Update the window title bar" },
  storage: { label: "App storage", description: "Keep this app's own settings and state (its tabs, drafts and preferences) in BrowserOS" },
  "services:read": { label: "Read services", description: "Read a service's config (e.g. its bound port) — needed by an app bundled with its own service, like Terminal" },
  assistant: { label: "Assistant", description: "Drive the BOS assistant — start runs and see the assistant's replies for runs this app starts" },
  plugin: { label: "Talk to its own plugin", description: "Call this item's own plugin and receive its live events — never another item's. It does not switch the item's hooks on or off; that is Settings → Hooks." },
  voice: { label: "Speak aloud", description: "Have BOS speak the replies of runs this app starts, with your voice settings, and switch voice output on or off" },
};

/** Every capability with its words, in `APP_CAPABILITIES` order. */
export const ALL_CAPABILITIES: ({ id: AppCapability } & CapabilityLabel)[] = APP_CAPABILITIES.map((id) => ({ id, ...CAPABILITY_LABELS[id] }));

/** Narrow a server answer to the capabilities this client can name. */
export function capabilitiesIn(v: unknown): AppCapability[] {
  return Array.isArray(v) ? v.filter((c): c is AppCapability => typeof c === "string" && c in CAPABILITY_LABELS) : [];
}
