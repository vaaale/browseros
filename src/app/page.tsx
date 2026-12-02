import { getSettings } from "@/os/settings";
import { BUILTIN_APPS } from "@/os/apps";
import { listInstalledManifests } from "@/lib/apps/store";
import { OSProvider } from "@/store/os-provider";
import { Desktop } from "@/components/desktop/Desktop";
import { LoggingInit } from "@/components/LoggingInit";

// The OS reads live settings on every request, so render dynamically.
export const dynamic = "force-dynamic";

export default async function Page() {
  const [settings, installed] = await Promise.all([getSettings(), listInstalledManifests()]);
  const apps = [...BUILTIN_APPS, ...installed];
  return (
    <OSProvider settings={settings} apps={apps}>
      {/* No app-wide chat state: each chat surface (the Assistant app, the Build
          Studio embed) is its own AssistantChatV2 with an independent agent,
          conversation and groups (012-embeddable-assistant). */}
      <LoggingInit />
      <Desktop />
    </OSProvider>
  );
}
