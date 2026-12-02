"use client";
import { Check as CheckIcon, ExternalLink, FileText, SlidersHorizontal } from "lucide-react";
import type { CapableApp, CapableEventApp, EventAnswer } from "@/os/associations";
import { AppRow, MenuDivider, MenuHeader, MenuItem, MenuSection, MenuShell } from "@/components/apps/open-with/menu";

// The right-click menu on an event row (086, mockup screen 6). The same container and
// rows as the Files menu (src/components/apps/open-with): Open, Mark read, Open with
// (every app with a handler for the event), and — for an event that refers to a file —
// that file's own Open and Open with. "Open" names what it will do: the app the user
// associated with this type, or the Event Viewer's own detail view.

export function EventMenu({
  x,
  y,
  answer,
  unread,
  onOpen,
  onMarkRead,
  onPickApp,
  onOpenFile,
  onPickFileApp,
  onChangeDefault,
}: {
  x: number;
  y: number;
  /** null while the lookup is out, or when it failed — Open and Mark read still work. */
  answer: EventAnswer | null;
  unread: boolean;
  onOpen: () => void;
  onMarkRead: () => void;
  onPickApp: (app: CapableEventApp) => void;
  onOpenFile: () => void;
  onPickFileApp: (app: CapableApp) => void;
  onChangeDefault: () => void;
}) {
  const fileAnswer = answer?.file && "answer" in answer.file ? answer.file.answer : null;
  const openHint = answer ? (answer.open?.kind === "app" ? answer.open.app.label : answer.open?.kind === "file" ? "the file" : "Event Viewer") : undefined;
  const openApp = answer?.open?.kind === "app" ? answer.open.app.appId : null;
  return (
    <MenuShell x={x} y={y} contentKey={answer ? answer.capable.length + (fileAnswer?.capable.length ?? 0) + 1 : 0} testid="event-context-menu">
      <MenuHeader>Event</MenuHeader>
      <MenuItem icon={<ExternalLink size={14} />} label="Open" hint={openHint} testid="event-menu-open" onClick={onOpen} />
      <MenuItem icon={<CheckIcon size={14} />} label="Mark read" disabled={!unread} testid="event-menu-mark-read" onClick={onMarkRead} />
      {answer && (
        <>
          <MenuDivider />
          <MenuSection>Open with</MenuSection>
          {answer.capable.length === 0 && <div className="px-3 py-1.5 text-white/35">No app handles this event</div>}
          {answer.capable.map((app) => (
            <AppRow
              key={app.appId}
              icon={app.icon}
              label={app.label}
              isDefault={openApp === app.appId}
              testid="event-open-with"
              appId={app.appId}
              defaultTestid="event-open-with-default"
              onClick={() => onPickApp(app)}
            />
          ))}
          {fileAnswer && (
            <>
              <MenuDivider />
              <MenuSection>{`The file · ${fileAnswer.path.slice(fileAnswer.path.lastIndexOf("/") + 1)}`}</MenuSection>
              <MenuItem icon={<ExternalLink size={14} />} label="Open the file" hint={fileAnswer.open?.label ?? "Files"} testid="event-menu-open-file" onClick={onOpenFile} />
              {fileAnswer.capable.map((app) => (
                <AppRow
                  key={app.appId}
                  icon={app.icon}
                  label={`Open the file with ${app.label}`}
                  isDefault={fileAnswer.open?.appId === app.appId}
                  testid="event-open-file-with"
                  appId={app.appId}
                  defaultTestid="event-open-file-with-default"
                  onClick={() => onPickFileApp(app)}
                />
              ))}
            </>
          )}
          <MenuDivider />
          <MenuItem icon={<SlidersHorizontal size={14} />} label="Change default…" testid="event-menu-change-default" onClick={onChangeDefault} />
        </>
      )}
      {answer?.file && "error" in answer.file && (
        <div className="px-3 py-1.5 text-[11px] text-amber-200" data-testid="event-menu-file-error">
          <FileText size={11} className="mr-1 inline" />
          {answer.file.error}
        </div>
      )}
    </MenuShell>
  );
}
