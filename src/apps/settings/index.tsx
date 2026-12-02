"use client";

import { useCallback, useEffect, useState } from "react";
import type { ConfigSchemaView } from "@/lib/config/types";
import type { AppProps } from "@/components/apps/types";
import { settingsLinkOf, type SettingsLinkRequest } from "@/os/settings-link";
import { AppearanceTab } from "@/components/apps/settings/AppearanceTab";
import { AgentsTab } from "@/components/apps/settings/AgentsTab";
import { SkillsTab } from "@/components/apps/settings/SkillsTab";
import { ToolsTab } from "@/components/apps/settings/ToolsTab";
import { AppsTab } from "@/components/apps/settings/AppsTab";
import { AssociationsTab } from "@/components/apps/settings/AssociationsTab";
import { IntegrationsTab } from "@/components/apps/settings/IntegrationsTab";
import { DevHarnessTab } from "@/components/apps/settings/DevHarnessTab";
import { DataFsTab } from "@/components/apps/settings/DataFsTab";
import { VersionsTab } from "@/components/apps/settings/VersionsTab";
import { RepositoriesTab } from "@/components/apps/settings/RepositoriesTab";
import { McpServersTab } from "@/components/apps/settings/McpServersTab";
import { LogsTab } from "@/components/apps/settings/LogsTab";
import { BuildStudioTab } from "@/components/apps/settings/BuildStudioTab";
import { RunCommandTab } from "@/components/apps/settings/RunCommandTab";
import { VoiceTab } from "@/components/apps/settings/VoiceTab";
import { HooksTab } from "@/components/apps/settings/HooksTab";
import { ServicesPage } from "@/components/apps/settings/ServicesPage";
import { CompactionTab } from "@/components/apps/settings/CompactionTab";
import { SelfImprovementTab } from "@/components/apps/settings/SelfImprovementTab";
import { ConfigForm } from "@/components/apps/settings/ConfigForm";
import { ProviderSettings } from "@/components/apps/ProviderSettings";

// Custom tab components keyed by ConfigSchema.customComponent. Each is handed
// the Settings link that opened it (068 ADR-10); a tab that declares no `link`
// in its schema is never opened with one, and ignores the prop.
const CUSTOM_TABS: Record<string, React.ComponentType<{ link?: SettingsLinkRequest }>> = {
  appearance: AppearanceTab,
  "ai-provider": ProviderSettings,
  agents: AgentsTab,
  skills: SkillsTab,
  tools: ToolsTab,
  mcp: McpServersTab,
  apps: AppsTab,
  "app-associations": AssociationsTab,
  integrations: IntegrationsTab,
  "build-studio": BuildStudioTab,
  "dev-harness": DevHarnessTab,
  datafs: DataFsTab,
  "self-modification": RepositoriesTab,
  "supervisor-versions": VersionsTab,
  logging: LogsTab,
  "run-command": RunCommandTab,
  voice: VoiceTab,
  hooks: HooksTab,
  services: ServicesPage,
  compaction: CompactionTab,
  "self-improvement": SelfImprovementTab,
};

export default function SettingsApp({ params }: Partial<AppProps> = {}) {
  // An app's `__bos.settings.open` arrives as `params.link` (068 ADR-10): a
  // new `seq` selects its tab — during render, React's "adjust state when a
  // prop changes" — and the tab below it takes the rest.
  const link = settingsLinkOf(params);
  const [schemas, setSchemas] = useState<ConfigSchemaView[]>([]);
  const [active, setActive] = useState<string>(link?.tab ?? "");
  const [linkSeq, setLinkSeq] = useState(link?.seq);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  if (link && link.seq !== linkSeq) {
    setLinkSeq(link.seq);
    setActive(link.tab);
  }

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/config");
      const body = (await res.json()) as { schemas?: ConfigSchemaView[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? `Settings could not be loaded (HTTP ${res.status})`);
      const list = body.schemas ?? [];
      setSchemas(list);
      setActive((cur) => cur || list.find((s) => !s.drawnIn)?.namespace || "");
      setLoadFailure(null);
    } catch (e) {
      setLoadFailure((e as Error).message);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  // A link opens a tab as a nav click does, so it re-reads too.
  useEffect(() => {
    if (linkSeq === undefined) return;
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [linkSeq, load]);

  // A namespace another tab draws (066 FR-020: an item's voice-engine panel,
  // drawn under Settings → Voice) is no page of its own.
  const tabs = schemas.filter((s) => !s.drawnIn);
  const current = tabs.find((s) => s.namespace === active);
  const Custom = current?.customComponent ? CUSTOM_TABS[current.customComponent] : undefined;

  return (
    <div className="flex h-full text-sm">
      <nav className="w-44 shrink-0 overflow-auto border-r border-white/10 bg-white/[0.02] p-2">
        <h2 className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-white/40">Settings</h2>
        {tabs.map((s) => (
          <button
            key={s.namespace}
            onClick={() => {
              setActive(s.namespace);
              // Re-read on open: the page's settings may have changed on
              // another page (Settings → Voice draws an engine's item
              // settings) or through the assistant since the window loaded.
              // The form takes the new values without losing typing.
              void load();
            }}
            className={`mt-0.5 block w-full truncate rounded px-2 py-1.5 text-left text-xs transition-colors ${
              active === s.namespace ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"
            }`}
          >
            {s.title}
          </button>
        ))}
      </nav>

      <div className="flex flex-1 flex-col overflow-hidden p-5">
        {current ? (
          <>
            <h3 className="mb-3 shrink-0 text-base font-semibold">{current.title}</h3>
            {current.loadError && (
              <p data-testid="settings-load-error" className="mb-3 shrink-0 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
                These settings could not be read: {current.loadError}
              </p>
            )}
            <div className="min-h-0 flex-1 overflow-auto">
              {Custom ? (
                <Custom link={link?.tab === current.namespace ? link : undefined} />
              ) : (
                <ConfigForm key={current.namespace} schema={current} onSaved={load} />
              )}
            </div>
          </>
        ) : (
          schemas.length === 0 &&
          (loadFailure ? (
            <p className="text-xs text-red-400">{loadFailure}</p>
          ) : (
            <p className="text-xs text-white/40">Loading…</p>
          ))
        )}
      </div>
    </div>
  );
}
