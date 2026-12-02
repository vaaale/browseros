"use client";

import { useState } from "react";
import { ServicesTab, type ServicesTabSelection } from "./ServicesTab";
import { ServiceConfigPanel } from "./ServiceConfigPanel";
import { ServiceLogViewer } from "./ServiceLogViewer";

// Settings → Services (002-service-daemons): the installed services on the
// left, the selected one's configuration or logs on the right. Services used to
// share a page with the assistant's hook pipeline (Settings → Plugins); the two
// are unrelated systems and now have a page each.

export function ServicesPage() {
  const [selected, setSelected] = useState<ServicesTabSelection | null>(null);

  return (
    <div data-testid="services-page" className="flex h-full">
      <div className="flex w-[260px] shrink-0 flex-col overflow-y-auto border-r border-white/10 bg-white/[0.02]">
        <ServicesTab
          selected={selected}
          onOpenConfig={(id) => setSelected({ id, view: "config" })}
          onOpenLogs={(id) => setSelected({ id, view: "logs" })}
        />
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {selected ? (
          selected.view === "config" ? (
            <div className="min-h-0 flex-1 overflow-auto p-5">
              <ServiceConfigPanel key={selected.id} serviceId={selected.id} />
            </div>
          ) : (
            <div className="min-h-0 flex-1 p-5">
              <ServiceLogViewer key={selected.id} serviceId={selected.id} />
            </div>
          )
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-white/40">
            Select a service to see its configuration or logs.
          </div>
        )}
      </div>
    </div>
  );
}
