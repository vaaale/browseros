import { buildLaunchParams, type CapableApp, type CapableEventApp, type FileAnswer } from "@/os/associations";
import { enqueueOpen, markWindowLoaded, setUndeliveredHandler, type OpenParams } from "@/os/open-queue";
import type { AppManifest, WindowInstance } from "@/os/types";

// 086: turning "this app, this file / this event" into a window. The ONE client place
// that builds an open's launch params, so every caller (the Files app, the Event
// Viewer, the assistant's tool) hands an app the same contract.

type Launch = (appId: string, params?: Record<string, unknown>) => string | null;

/** Open `file` in `app`. A render-capable app opens it; an edit-only app is asked to
 *  edit it. Returns the window id, or null when the app could not be launched (the
 *  caller falls back rather than leave the user staring at nothing). */
export function launchFileIn(launch: Launch, app: CapableApp, file: { path: string; mime: string }): string | null {
  const action = app.capabilities.includes("render") ? "open" : "edit";
  return launch(app.appId, buildLaunchParams(app.decl, file.path, action, file.mime));
}

/** Open an event in an app, by the event launch contract: `params.event` is
 *  `{ id, type, seq }` (an iframe app gets it as `bosEvent*` query params), and
 *  `params.handler` names the handler that matched. */
export function launchEventIn(launch: Launch, app: CapableEventApp, event: { id: string; type: string; sequence: number }): string | null {
  return launch(app.appId, { event: { id: event.id, type: event.type, seq: event.sequence }, handler: app.handlerId });
}

/** A file's Open, from its answer: its default app, or — when none is set — the Files
 *  app opened on the file (its own preview/editor, as a double-click gives). */
export function openFileAnswer(launch: Launch, answer: FileAnswer): string | null {
  if (answer.open) return launchFileIn(launch, answer.open, answer);
  const parent = answer.path.slice(0, answer.path.lastIndexOf("/")) || "/";
  return launch("files", { path: parent, openFile: answer.path });
}

// ── delivery to a running window (086 FR-017) ──────────────────────────────────

/** What `openIn` needs of the OS store — its state and two actions. */
export interface OpenStore {
  apps: AppManifest[];
  windows: WindowInstance[];
  launch: Launch;
  focus: (id: string) => void;
}

/** An open that a window never took (it said it could, in its manifest) is a broken
 *  promise: say so where the user looks — an event in the Event Viewer — and in the
 *  console with its cause. Installed when this module loads — before any open can be
 *  made. It used to be installed lazily, on the first open, where it REPLACED whatever
 *  handler was already set: a test that set its own and then made a worker's first
 *  open lost it (tests/associations/open-in.test.ts, run alone). */
function reportUndelivered(): void {
  setUndeliveredHandler((windowId, items) => {
    const appId = windowId.split("-")[0];
    const what = items.map((p) => (typeof p.path === "string" ? p.path : (p.event as { type?: string } | undefined)?.type ?? "an open")).join(", ");
    console.error(`[bos] ${items.length} open(s) for window ${windowId} were never taken — its app set opensInRunningWindow but did not register __bos.onOpen: ${what}`);
    void fetch("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "com.bos.associations.open.undelivered",
        payload: { summary: `${appId} did not take ${items.length === 1 ? "an open" : `${items.length} opens`}: ${what}`, appId, windowId, opens: items },
        source: { appId: "associations", name: "Associations", icon: "AlertTriangle" },
      }),
    }).then(
      (res) => {
        if (!res.ok) console.error(`[bos] could not report the undelivered open: HTTP ${res.status}`);
      },
      (err: unknown) => console.error("[bos] could not report the undelivered open", err),
    );
  });
}

reportUndelivered();

/** Open `params` in `appId`: in the app's most recently focused window when the app
 *  says it takes opens while running (`opensInRunningWindow`) and one is open — queued
 *  for it, the window brought forward — else `launch`, exactly as before. */
export function openIn(store: OpenStore, appId: string, params: Record<string, unknown>): string | null {
  const app = store.apps.find((a) => a.id === appId);
  if (app?.opensInRunningWindow) {
    const windows = store.windows.filter((w) => w.appId === appId);
    // Window z-order is focus order (the store raises a window on focus).
    const target = windows.reduce<WindowInstance | null>((best, w) => (!best || w.zIndex > best.zIndex ? w : best), null);
    if (target) {
      // A built-in window is loaded as it opens; an iframe app's frame says so (IframeApp).
      if (app.kind !== "iframe") markWindowLoaded(target.id);
      enqueueOpen(target.id, params as OpenParams);
      store.focus(target.id);
      return target.id;
    }
  }
  return store.launch(appId, params);
}

/** A `launch` function that is `openIn` over the store's current state — what the
 *  Files app, the Event Viewer and the assistant's tool hand to the helpers above. */
export function makeOpener(get: () => OpenStore): Launch {
  return (appId, params) => openIn(get(), appId, params ?? {});
}

/** What `bos_file_open` does with a file's answer, and what the model is told (086
 *  FR-018). Without `appId` it is Open: the file's default app, or the Files app's own
 *  viewer. With one it is Open with: that app, once — refused, naming the apps that can,
 *  unless it declared the file (the Files app always can). The default is never changed
 *  here; it is set through `config_set` on `app-associations`. An error is returned as
 *  text the model reads, the way every tool's is. */
export function openForAssistant(launch: Launch, answer: FileAnswer, appId?: string): string {
  const note = answer.configError ? ` Your associations could not be read: ${answer.configError}` : "";
  const files = (): string | null => launch("files", { path: answer.path.slice(0, answer.path.lastIndexOf("/")) || "/", openFile: answer.path });

  if (!appId) {
    if (answer.open) {
      const id = launchFileIn(launch, answer.open, answer);
      return id === null
        ? `Error: bos_file_open: ${answer.open.label} could not be launched.${note}`
        : `Opened ${answer.path} in ${answer.open.label} (window ${id}) — its default app, from your ${answer.open.key} association.${note}`;
    }
    const id = files();
    return id === null
      ? `Error: bos_file_open: the Files app could not be launched.${note}`
      : `Opened ${answer.path} in the Files app's own viewer (window ${id}) — no default app is set for it.${note}`;
  }

  if (appId === "files") {
    const id = files();
    return id === null ? `Error: bos_file_open: the Files app could not be launched.${note}` : `Opened ${answer.path} in the Files app's own viewer (window ${id}), once.${note}`;
  }
  const chosen = answer.capable.find((c) => c.appId === appId);
  if (!chosen) {
    const can = answer.capable.map((c) => `${c.appId} (${c.label})`);
    return can.length
      ? `Error: bos_file_open: "${appId}" cannot open ${answer.path} — it has not declared that it can. Apps that can: ${[...can, "files (the Files app's own viewer)"].join(", ")}.`
      : `Error: bos_file_open: "${appId}" cannot open ${answer.path} — it has not declared that it can. No installed app declared it; only files (the Files app's own viewer).`;
  }
  const id = launchFileIn(launch, chosen, answer);
  return id === null
    ? `Error: bos_file_open: ${chosen.label} could not be launched.${note}`
    : `Opened ${answer.path} in ${chosen.label} (window ${id}), once — the default app for it is unchanged.${note}`;
}
