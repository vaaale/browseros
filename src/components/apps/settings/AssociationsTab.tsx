"use client";

import { useState } from "react";
import { Bell, File as FileIcon, Plus } from "lucide-react";
import type { SettingsLinkRequest } from "@/os/settings-link";
import { FilesSection } from "./associations/FilesSection";
import { EventsSection } from "./associations/EventsSection";

// Settings → Associations (086): which app Open uses — a double-click, or the
// assistant opening a file. Right-click → Open with always lists every app that can
// handle the file, and never changes what is set here. The shape (a toolbar of
// sections over one list) is the Event Viewer's. A link can open it at the Events
// section, at an event type ("Change default…" on an event).
type Section = "files" | "events";

export function AssociationsTab({ link }: { link?: SettingsLinkRequest }) {
  const [adding, setAdding] = useState(false);
  const [prefillKey, setPrefillKey] = useState("");
  // A new link selects its section — during render, React's "adjust state when a
  // prop changes" (the other tabs do the same).
  const [section, setSection] = useState<Section>(link?.section === "events" ? "events" : "files");
  const [linkSeq, setLinkSeq] = useState(link?.seq);
  if (link && link.seq !== linkSeq) {
    setLinkSeq(link.seq);
    setSection(link.section === "events" ? "events" : "files");
  }
  const sections: { id: Section; label: string; icon: typeof FileIcon }[] = [
    { id: "files", label: "Files", icon: FileIcon },
    { id: "events", label: "Events", icon: Bell },
  ];

  return (
    <div className="max-w-[900px]" data-testid="associations-tab">
      <p className="mb-3 text-xs text-white/50">
        {section === "files" ? (
          <>Which app <b className="font-medium text-white/70">Open</b> uses — a double-click in Files, or the assistant opening a file. Right-click → Open with always lists every app that can handle the file, and never changes what is set here.</>
        ) : (
          <>Which app opens an event when you click it in the Event Viewer. Right-click → Open with always lists every app that can handle it, and never changes what is set here.</>
        )}
      </p>
      <div className="mb-4 flex items-center gap-1 border-b border-white/10 pb-1.5">
        {sections.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            data-testid={`associations-section-${id}`}
            onClick={() => setSection(id)}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs transition-colors ${section === id ? "bg-white/15 text-white" : "text-white/70 hover:bg-white/10"}`}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
        {section === "files" && (
          <button
            type="button"
            data-testid="associations-add"
            onClick={() => {
              setPrefillKey("");
              setAdding(true);
            }}
            className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded bg-violet-500/80 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-violet-500"
          >
            <Plus size={12} /> Add association
          </button>
        )}
      </div>
      {section === "events" ? (
        <EventsSection link={link?.section === "events" ? link : undefined} />
      ) : (
        <FilesSection
          link={link?.section === "events" ? undefined : link}
          adding={adding}
          prefillKey={prefillKey}
          onAddStart={(key) => {
            setPrefillKey(key);
            setAdding(true);
          }}
          onAddDone={() => {
            setPrefillKey("");
            setAdding(false);
          }}
        />
      )}
    </div>
  );
}
