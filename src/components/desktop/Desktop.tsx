"use client";

import { useOSStore } from "@/store/os-provider";
import { wallpaperToCss } from "@/os/wallpapers";
import { Topbar } from "./Topbar";
import { Dock } from "./Dock";
import { WindowManager } from "./WindowManager";
import { SetupWizard } from "./SetupWizard";
import { PresenceHost } from "@/components/voice/PresenceHost";
import { SpeechControllerHost } from "@/components/voice/SpeechControllerHost";
import { BackgroundRunToasts } from "@/components/agent/v2/BackgroundRunToasts";
import { AppIcon } from "./icons";

export function Desktop() {
  const settings = useOSStore((s) => s.settings);
  const apps = useOSStore((s) => s.apps);
  const launch = useOSStore((s) => s.launch);

  return (
    <div
      data-testid="desktop"
      className="fixed inset-0 overflow-hidden"
      style={{ background: wallpaperToCss(settings.wallpaper, settings.wallpaperFit) }}
    >
      <Topbar />

      <div className="absolute left-3 top-11 flex h-[calc(100vh-7.5rem)] select-none flex-col flex-wrap gap-3">
        {apps.filter((app) => !app.hidden).map((app) => (
          <button
            key={app.id}
            onDoubleClick={() => launch(app.id)}
            className="group flex w-20 flex-col items-center gap-1 rounded-lg p-2 text-white/90 transition-colors hover:bg-white/10"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-xl bg-black/25 shadow-lg backdrop-blur-sm">
              <AppIcon name={app.icon} size={26} strokeWidth={1.75} />
            </span>
            <span className="max-w-full truncate text-center text-[11px] drop-shadow">{app.name}</span>
          </button>
        ))}
      </div>

      <WindowManager />
      <Dock />
      <SetupWizard />
      <PresenceHost />
      <SpeechControllerHost />
      {/* 049-chat-steering FR-013: shell-level, because a BACKGROUND run is one
          whose chat window the user may well have closed. */}
      <BackgroundRunToasts />
    </div>
  );
}
